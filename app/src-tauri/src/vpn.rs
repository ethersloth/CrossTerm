//! OpenVPN profiles.
//!
//! Profiles imported into CrossTerm (.ovpn text, certificates inline) are kept
//! in `<config>/vpn/` (mode 0600). How they connect depends on the platform:
//!
//! - Android: CrossTerm's built-in client. The bundled OpenVPN runs under
//!   CtVpnService.kt, which owns the tun device (VpnService); this module
//!   talks to it through the `vpn` mobile plugin (VpnPlugin.kt).
//! - Linux: NetworkManager. Its existing VPN connections are listed too, and
//!   a CrossTerm profile is added to it on first connect (`nmcli connection
//!   import`), so DNS, routes and password prompts work as for any other
//!   NetworkManager VPN, without root.
//! - macOS / Windows: the profile is handed to the installed OpenVPN client
//!   (Tunnelblick, OpenVPN Connect / GUI), which imports it.
//!
//! Passwords are never written into profiles: the user types them at connect
//! time, and "remember" keeps them in the secret store.

use crate::{err, AppState, Res};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::State;

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Stored {
    pub id: String,
    pub name: String,
    /// The profile asks for a user name and password (auth-user-pass).
    pub needs_auth: bool,
    /// The private key is encrypted and needs its passphrase.
    pub needs_key_pass: bool,
    pub user: String,
    /// The NetworkManager connection made from it (Linux).
    pub nm_uuid: String,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    /// `ct:<id>` for CrossTerm profiles, `nm:<uuid>` for NetworkManager ones.
    pub id: String,
    pub name: String,
    pub source: &'static str,
    pub active: bool,
    pub needs_auth: bool,
    pub needs_key_pass: bool,
    pub user: String,
    pub has_password: bool,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub profiles: Vec<Entry>,
    /// "android", "nm", "system" or "none".
    pub method: &'static str,
    pub note: String,
}

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct Status {
    pub state: String,
    pub detail: String,
    pub profile: String,
    pub ip: String,
    pub log: Vec<String>,
}

fn dir(st: &AppState) -> PathBuf {
    st.config_dir.join("vpn")
}

fn index_path(st: &AppState) -> PathBuf {
    dir(st).join("profiles.json")
}

fn load(st: &AppState) -> Vec<Stored> {
    std::fs::read_to_string(index_path(st)).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn write_private(path: &Path, data: &[u8]) -> Res<()> {
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    use std::io::Write;
    o.open(&tmp).and_then(|mut f| f.write_all(data)).map_err(err)?;
    std::fs::rename(&tmp, path).map_err(err)
}

fn save(st: &AppState, list: &[Stored]) -> Res<()> {
    std::fs::create_dir_all(dir(st)).map_err(err)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir(st), std::fs::Permissions::from_mode(0o700));
    }
    write_private(&index_path(st), &serde_json::to_vec_pretty(list).map_err(err)?)
}

fn conf_path(st: &AppState, id: &str) -> PathBuf {
    dir(st).join(format!("{id}.ovpn"))
}

fn secret_key(id: &str) -> String {
    format!("vpn:{id}")
}

// ---- checking a profile ----

/// Directives that run programs, write files or change who OpenVPN runs as:
/// dropped before the built-in client uses a profile.
const DROP: &[&str] = &[
    "up", "down", "route-up", "route-pre-down", "ipchange", "learn-address", "tls-verify", "auth-user-pass-verify",
    "client-connect", "client-disconnect", "script-security", "management", "management-client", "management-hold",
    "management-query-passwords", "daemon", "log", "log-append", "status", "writepid", "user", "group", "chroot",
    "cd", "plugin", "dev-node", "tmp-dir", "syslog", "iproute", "askpass", "auth-user-pass",
];

/// Directives whose argument is a file unless given inline (<name>...</name>).
const FILE_ARGS: &[&str] = &["ca", "cert", "key", "tls-auth", "tls-crypt", "tls-crypt-v2", "pkcs12", "extra-certs", "dh", "secret", "crl-verify", "auth-user-pass"];

pub struct Checked {
    pub needs_auth: bool,
    pub needs_key_pass: bool,
    /// The profile as the built-in client runs it.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub for_android: String,
}

fn directive(line: &str) -> Option<(&str, Vec<&str>)> {
    let t = line.trim();
    if t.is_empty() || t.starts_with('#') || t.starts_with(';') || t.starts_with('<') {
        return None;
    }
    let t = t.trim_start_matches("--");
    let mut it = t.split_whitespace();
    let name = it.next()?;
    Some((name, it.collect()))
}

pub fn check(text: &str) -> Res<Checked> {
    if text.len() > 512 * 1024 {
        return Err("That file is too large for an OpenVPN profile".into());
    }
    if text.contains('\0') {
        return Err("That is not a text OpenVPN profile".into());
    }
    let mut has_remote = false;
    let mut client = false;
    let mut needs_auth = false;
    let mut missing: Vec<String> = vec![];
    let mut out = String::new();
    let mut in_block: Option<String> = None;
    for line in text.lines() {
        let t = line.trim();
        if let Some(b) = &in_block {
            out.push_str(line);
            out.push('\n');
            if t.eq_ignore_ascii_case(&format!("</{b}>")) {
                in_block = None;
            }
            continue;
        }
        if t.starts_with('<') && t.ends_with('>') && !t.starts_with("</") {
            in_block = Some(t[1..t.len() - 1].to_string());
            out.push_str(line);
            out.push('\n');
            continue;
        }
        let Some((name, args)) = directive(line) else {
            out.push_str(line);
            out.push('\n');
            continue;
        };
        match name {
            "remote" => has_remote = true,
            "client" | "pull" | "tls-client" => client = true,
            "dev" if args.first().is_some_and(|d| d.starts_with("tap")) => {
                return Err("This is a TAP (layer 2) profile. Only TUN profiles work here (Android VPNs are TUN only).".into())
            }
            "dev-type" if args.first() == Some(&"tap") => return Err("This is a TAP (layer 2) profile. Only TUN profiles work here.".into()),
            "auth-user-pass" => needs_auth = true,
            _ => {}
        }
        if FILE_ARGS.contains(&name) && name != "auth-user-pass" {
            if let Some(f) = args.first().filter(|a| **a != "[inline]") {
                // A path to a file that would not travel with the profile.
                missing.push(format!("{name} {f}"));
            }
        }
        if DROP.contains(&name) {
            out.push_str("# (removed by CrossTerm) ");
        }
        out.push_str(line);
        out.push('\n');
    }
    if !missing.is_empty() {
        return Err(format!(
            "This profile points at files ({}). Use a profile with the certificates and keys inline, as <ca>…</ca>, <cert>…</cert>, <key>…</key> blocks (most VPN servers export one).",
            missing.join(", ")
        ));
    }
    if !has_remote {
        return Err("This profile has no remote server line".into());
    }
    if !client {
        return Err("This looks like a server profile; CrossTerm connects as a client".into());
    }
    let needs_key_pass = text.contains("ENCRYPTED PRIVATE KEY") || text.contains("Proc-Type: 4,ENCRYPTED");
    if needs_auth {
        out.push_str("auth-user-pass\n");
    }
    // Retry quietly and keep the tunnel across short network changes.
    out.push_str("auth-nocache\n");
    Ok(Checked { needs_auth, needs_key_pass, for_android: out })
}

fn clean_name(name: &str) -> String {
    let n: String = name.trim().trim_end_matches(".ovpn").trim_end_matches(".conf").chars().filter(|c| !c.is_control()).take(60).collect();
    if n.trim().is_empty() { "VPN".into() } else { n.trim().to_string() }
}

// ---- commands ----

#[tauri::command]
pub fn ct_vpn_import(st: State<AppState>, name: String, text: String) -> Res<Entry> {
    let c = check(&text)?;
    let mut list = load(&st);
    let name = clean_name(&name);
    if list.iter().any(|p| p.name.eq_ignore_ascii_case(&name)) {
        return Err(format!("There is already a VPN profile named {name}; delete it first or rename the file."));
    }
    let id = uuid::Uuid::new_v4().simple().to_string()[..12].to_string();
    std::fs::create_dir_all(dir(&st)).map_err(err)?;
    write_private(&conf_path(&st, &id), text.as_bytes())?;
    let s = Stored { id: id.clone(), name, needs_auth: c.needs_auth, needs_key_pass: c.needs_key_pass, ..Default::default() };
    list.push(s.clone());
    save(&st, &list)?;
    Ok(entry(&s, false))
}

fn entry(s: &Stored, active: bool) -> Entry {
    Entry {
        id: format!("ct:{}", s.id),
        name: s.name.clone(),
        source: "crossterm",
        active,
        needs_auth: s.needs_auth,
        needs_key_pass: s.needs_key_pass,
        user: s.user.clone(),
        has_password: crate::secrets::get(&secret_key(&s.id)).is_some(),
    }
}

#[tauri::command]
pub fn ct_vpn_delete(st: State<AppState>, id: String) -> Res<()> {
    let id = id.strip_prefix("ct:").ok_or("Only profiles imported into CrossTerm can be deleted here")?;
    let mut list = load(&st);
    let before = list.len();
    list.retain(|p| p.id != id);
    if list.len() == before {
        return Err("No such VPN profile".into());
    }
    let _ = std::fs::remove_file(conf_path(&st, id));
    crate::secrets::delete(&secret_key(id));
    save(&st, &list)
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Creds {
    pub user: String,
    pub password: String,
    pub key_pass: String,
    pub remember: bool,
}

#[tauri::command]
pub async fn ct_vpn_list(app: tauri::AppHandle, st: State<'_, AppState>) -> Res<Listing> {
    let list = load(&st);
    #[cfg(target_os = "android")]
    {
        let s = android::status(&app).await.unwrap_or_default();
        let live = s.state == "connected" || s.state == "connecting";
        return Ok(Listing {
            profiles: list.iter().map(|p| entry(p, live && s.profile == p.name)).collect(),
            method: "android",
            note: String::new(),
        });
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = &app;
        desktop::list(&list).await
    }
}

#[tauri::command]
pub async fn ct_vpn_connect(app: tauri::AppHandle, st: State<'_, AppState>, id: String, creds: Creds) -> Res<()> {
    let _ = &app;
    if let Some(uuid) = id.strip_prefix("nm:") {
        #[cfg(not(target_os = "android"))]
        return desktop::nm_up(uuid).await;
        #[cfg(target_os = "android")]
        return Err(format!("no NetworkManager here ({uuid})"));
    }
    let pid = id.strip_prefix("ct:").ok_or("No such VPN profile")?.to_string();
    let mut list = load(&st);
    let idx = list.iter().position(|p| p.id == pid).ok_or("No such VPN profile")?;
    let text = std::fs::read_to_string(conf_path(&st, &pid)).map_err(|e| format!("Could not read the profile: {e}"))?;
    let c = check(&text)?;
    // Credentials: typed now, else remembered. Only the built-in client
    // needs them up front; NetworkManager and the other clients ask for them.
    let needs_auth = c.needs_auth && cfg!(target_os = "android");
    let saved = crate::secrets::get(&secret_key(&pid));
    let password = if creds.password.is_empty() { saved.clone().unwrap_or_default() } else { creds.password.clone() };
    let user = if creds.user.trim().is_empty() { list[idx].user.clone() } else { creds.user.trim().to_string() };
    if needs_auth && (user.is_empty() || password.is_empty()) {
        return Err("Enter the VPN user name and password".into());
    }
    if needs_auth {
        if creds.remember && !creds.password.is_empty() {
            let _ = crate::secrets::set(&secret_key(&pid), &creds.password);
        } else if !creds.remember && !creds.password.is_empty() {
            crate::secrets::delete(&secret_key(&pid));
        }
        if list[idx].user != user {
            list[idx].user = user.clone();
            save(&st, &list)?;
        }
    }
    let p = list[idx].clone();
    #[cfg(target_os = "android")]
    {
        let run = st.data_dir.join("vpn-run.ovpn");
        write_private(&run, c.for_android.as_bytes())?;
        return android::start(&app, &run, &p.name, c.needs_auth.then_some((user, password)), (!creds.key_pass.is_empty()).then_some(creds.key_pass)).await;
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (&c, &password);
        let uuid = desktop::connect_profile(&st, &p, &conf_path(&st, &pid)).await?;
        if !uuid.is_empty() && uuid != p.nm_uuid {
            let mut list = load(&st);
            if let Some(x) = list.iter_mut().find(|x| x.id == pid) {
                x.nm_uuid = uuid;
            }
            save(&st, &list)?;
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn ct_vpn_disconnect(app: tauri::AppHandle, st: State<'_, AppState>, id: String) -> Res<()> {
    let _ = (&app, &st);
    #[cfg(target_os = "android")]
    {
        let _ = id;
        return android::stop(&app).await;
    }
    #[cfg(not(target_os = "android"))]
    {
        let uuid = match id.strip_prefix("nm:") {
            Some(u) => u.to_string(),
            None => {
                let pid = id.strip_prefix("ct:").unwrap_or(&id);
                load(&st).into_iter().find(|p| p.id == pid).map(|p| p.nm_uuid).filter(|u| !u.is_empty()).ok_or("That profile is not connected")?
            }
        };
        desktop::nm_down(&uuid).await
    }
}

#[tauri::command]
pub async fn ct_vpn_status(app: tauri::AppHandle) -> Res<Status> {
    #[cfg(target_os = "android")]
    return android::status(&app).await;
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(Status::default())
    }
}

/// Registers the Android side (VpnPlugin.kt); a no-op elsewhere.
pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("vpn")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                use tauri::Manager;
                let h = _api.register_android_plugin("com.ethersloth.crossterm2", "VpnPlugin")?;
                _app.manage(android::Handle(h));
            }
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
mod android {
    use super::Status;
    use crate::Res;
    use serde::{Deserialize, Serialize};
    use std::path::Path;
    use tauri::Manager;

    pub struct Handle(pub tauri::plugin::PluginHandle<tauri::Wry>);

    fn h(app: &tauri::AppHandle) -> Res<&tauri::plugin::PluginHandle<tauri::Wry>> {
        app.try_state::<Handle>().map(|s| &s.inner().0).ok_or_else(|| "the VPN service is not available".to_string())
    }

    #[derive(Deserialize)]
    struct Ok_ {
        ok: bool,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct StartArgs {
        config: String,
        name: String,
        user: Option<String>,
        pass: Option<String>,
        key_pass: Option<String>,
    }

    pub async fn start(app: &tauri::AppHandle, config: &Path, name: &str, auth: Option<(String, String)>, key_pass: Option<String>) -> Res<()> {
        let p = h(app)?;
        let ok: Ok_ = p.run_mobile_plugin_async("prepare", ()).await.map_err(|e| e.to_string())?;
        if !ok.ok {
            return Err("Android's VPN permission was not given".into());
        }
        let (user, pass) = auth.map(|(u, p)| (Some(u), Some(p))).unwrap_or((None, None));
        p.run_mobile_plugin_async::<()>("start", StartArgs { config: config.display().to_string(), name: name.into(), user, pass, key_pass })
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn stop(app: &tauri::AppHandle) -> Res<()> {
        h(app)?.run_mobile_plugin_async::<()>("stop", ()).await.map_err(|e| e.to_string())
    }

    pub async fn status(app: &tauri::AppHandle) -> Res<Status> {
        h(app)?.run_mobile_plugin_async::<Status>("status", ()).await.map_err(|e| e.to_string())
    }
}

#[cfg(not(target_os = "android"))]
mod desktop {
    use super::{entry, Entry, Listing, Stored};
    use crate::{AppState, Res};
    use std::path::Path;
    use std::process::Command;

    fn nmcli(args: &[&str], secs: u64) -> Res<String> {
        let mut c = Command::new("nmcli");
        c.args(args);
        let (code, out, errs) = crate::run_with_timeout(c, None, secs).map_err(|e| if e.contains("No such file") || e.contains("not found") { "NetworkManager (nmcli) is not installed".to_string() } else { e })?;
        if code != 0 {
            let e = errs.trim().trim_start_matches("Error: ").to_string();
            return Err(if e.is_empty() { format!("nmcli failed ({code})") } else { e });
        }
        Ok(String::from_utf8_lossy(&out).into_owned())
    }

    fn has_nm() -> bool {
        cfg!(target_os = "linux") && nmcli(&["-t", "-f", "RUNNING", "general"], 5).is_ok_and(|o| o.trim() == "running")
    }

    /// Splits nmcli's terse output, where ':' separates fields and '\:' is a literal colon.
    fn fields(line: &str) -> Vec<String> {
        let mut v = vec![String::new()];
        let mut esc = false;
        for ch in line.chars() {
            if esc {
                v.last_mut().unwrap().push(ch);
                esc = false;
            } else if ch == '\\' {
                esc = true;
            } else if ch == ':' {
                v.push(String::new());
            } else {
                v.last_mut().unwrap().push(ch);
            }
        }
        v
    }

    pub async fn list(stored: &[Stored]) -> Res<Listing> {
        let stored = stored.to_vec();
        tauri::async_runtime::spawn_blocking(move || {
            if !has_nm() {
                let method = if cfg!(target_os = "linux") { "none" } else { "system" };
                let note = match method {
                    "none" => "NetworkManager is not running, so CrossTerm cannot connect VPNs here. Install NetworkManager-openvpn (or network-manager-openvpn), or run openvpn yourself.".into(),
                    _ => "Connect hands the profile to your OpenVPN client (Tunnelblick on macOS, OpenVPN Connect or OpenVPN GUI on Windows).".into(),
                };
                return Ok(Listing { profiles: stored.iter().map(|s| entry(s, false)).collect(), method, note });
            }
            let out = nmcli(&["-t", "-f", "NAME,UUID,TYPE,ACTIVE", "connection", "show"], 10)?;
            let mut nm: Vec<(String, String, bool)> = vec![];
            for l in out.lines() {
                let f = fields(l);
                if f.len() >= 4 && (f[2] == "vpn" || f[2] == "wireguard") {
                    nm.push((f[0].clone(), f[1].clone(), f[3] == "yes"));
                }
            }
            let mut profiles: Vec<Entry> = vec![];
            for s in &stored {
                let active = nm.iter().any(|(_, u, a)| *a && *u == s.nm_uuid);
                profiles.push(entry(s, active));
            }
            for (name, uuid, active) in nm {
                if stored.iter().any(|s| s.nm_uuid == uuid) {
                    continue;
                }
                profiles.push(Entry { id: format!("nm:{uuid}"), name, source: "networkmanager", active, ..Default::default() });
            }
            let ovpn_plugin = std::path::Path::new("/usr/lib/NetworkManager/VPN/nm-openvpn-service.name").exists()
                || std::path::Path::new("/usr/lib64/NetworkManager/VPN/nm-openvpn-service.name").exists();
            let note = if ovpn_plugin {
                "Connections run through NetworkManager; it asks for VPN passwords itself.".into()
            } else {
                "Install NetworkManager-openvpn (Fedora) or network-manager-openvpn (Debian/Ubuntu) to connect OpenVPN profiles.".into()
            };
            Ok(Listing { profiles, method: "nm", note })
        })
        .await
        .map_err(crate::err)?
    }

    fn valid_uuid(u: &str) -> Res<()> {
        if u.len() == 36 && u.chars().all(|c| c.is_ascii_hexdigit() || c == '-') { Ok(()) } else { Err("bad connection id".into()) }
    }

    pub async fn nm_up(uuid: &str) -> Res<()> {
        valid_uuid(uuid)?;
        let u = uuid.to_string();
        tauri::async_runtime::spawn_blocking(move || nmcli(&["connection", "up", "uuid", &u], 120).map(|_| ())).await.map_err(crate::err)?
    }

    pub async fn nm_down(uuid: &str) -> Res<()> {
        valid_uuid(uuid)?;
        let u = uuid.to_string();
        tauri::async_runtime::spawn_blocking(move || nmcli(&["connection", "down", "uuid", &u], 30).map(|_| ())).await.map_err(crate::err)?
    }

    /// Connects a CrossTerm profile; returns its NetworkManager uuid, if any.
    pub async fn connect_profile(st: &AppState, p: &Stored, conf: &Path) -> Res<String> {
        let p = p.clone();
        let conf = conf.to_path_buf();
        let tmp = st.data_dir.join("vpn-import");
        tauri::async_runtime::spawn_blocking(move || {
            if !has_nm() {
                if cfg!(target_os = "linux") {
                    return Err("NetworkManager is not running; CrossTerm cannot connect this profile.".to_string());
                }
                // macOS / Windows: let the installed OpenVPN client import it.
                let named = tmp.join(format!("{}.ovpn", p.name.replace(['/', '\\', ':'], "_")));
                std::fs::create_dir_all(&tmp).map_err(crate::err)?;
                std::fs::copy(&conf, &named).map_err(crate::err)?;
                return if crate::copilot::open_url(&named.display().to_string()) {
                    Ok(String::new())
                } else {
                    Err("No OpenVPN client opened the profile. Install Tunnelblick (macOS) or OpenVPN Connect (Windows).".into())
                };
            }
            let mut uuid = p.nm_uuid.clone();
            let exists = !uuid.is_empty() && nmcli(&["-t", "-f", "UUID", "connection", "show"], 10)?.lines().any(|l| l.trim() == uuid);
            if !exists {
                // NetworkManager names the connection after the file.
                std::fs::create_dir_all(&tmp).map_err(crate::err)?;
                let named = tmp.join(format!("{}.ovpn", p.name.replace(['/', '\\', ':', ' '], "_")));
                std::fs::copy(&conf, &named).map_err(crate::err)?;
                let r = nmcli(&["connection", "import", "type", "openvpn", "file", &named.display().to_string()], 30);
                let _ = std::fs::remove_file(&named);
                let out = r.map_err(|e| if e.contains("plugin") || e.contains("Unknown") { "NetworkManager has no OpenVPN plugin: install NetworkManager-openvpn".to_string() } else { e })?;
                // "Connection 'name' (uuid) successfully added."
                uuid = out.split('(').nth(1).and_then(|s| s.split(')').next()).unwrap_or("").to_string();
                valid_uuid(&uuid).map_err(|_| format!("NetworkManager did not report the new connection: {}", out.trim()))?;
            }
            nmcli(&["connection", "up", "uuid", &uuid], 120)?;
            Ok(uuid)
        })
        .await
        .map_err(crate::err)?
    }

    #[cfg(test)]
    mod tests {
        #[test]
        fn splits_terse_fields() {
            assert_eq!(super::fields(r"Home\: VPN:1234:vpn:yes"), vec!["Home: VPN", "1234", "vpn", "yes"]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOOD: &str = "client\ndev tun\nproto udp\nremote vpn.example.net 1194\nauth-user-pass\nup /etc/openvpn/update-resolv-conf\nscript-security 2\n<ca>\n-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n</ca>\n";

    #[test]
    fn checks_profiles() {
        let c = check(GOOD).unwrap();
        assert!(c.needs_auth && !c.needs_key_pass);
        assert!(c.for_android.contains("# (removed by CrossTerm) up /etc/openvpn/update-resolv-conf"));
        assert!(c.for_android.contains("# (removed by CrossTerm) script-security 2"));
        assert!(c.for_android.contains("-----BEGIN CERTIFICATE-----\nMIIB"));
        assert!(c.for_android.ends_with("auth-user-pass\nauth-nocache\n"));
        let e = check("client\ndev tun\nremote x 1194\nca ca.crt\n").err().unwrap();
        assert!(e.contains("ca ca.crt"), "{e}");
        assert!(check("client\ndev tap0\nremote x 1194\n").err().unwrap().contains("TAP"));
        assert!(check("client\ndev tun\n").err().unwrap().contains("remote"));
        assert!(check("dev tun\nremote x\nserver 10.8.0.0 255.255.255.0\n").err().unwrap().contains("server"));
        let k = check("client\nremote x 1194\n<key>\n-----BEGIN ENCRYPTED PRIVATE KEY-----\nx\n-----END ENCRYPTED PRIVATE KEY-----\n</key>\n").unwrap();
        assert!(k.needs_key_pass && !k.needs_auth);
        assert_eq!(clean_name(" home.ovpn "), "home");
    }
}
