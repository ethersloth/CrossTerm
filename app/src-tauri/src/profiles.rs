//! Connection profiles: typed, validated, stored in the app config folder.
//! Passwords are never stored: OpenSSH asks for them in the terminal.

use crate::{err, home_dir, AppState, Res};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use tauri::State;

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SshCfg {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub identity_file: String,
    pub jump_host: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct SerialCfg {
    pub port: String,
    pub baud: u32,
    pub data_bits: u8,
    /// none | even | odd
    pub parity: String,
    pub stop_bits: u8,
    /// none | rtscts | xonxoff
    pub flow: String,
    /// cr | lf | crlf
    pub line_ending: String,
    pub local_echo: bool,
}

impl Default for SerialCfg {
    fn default() -> Self {
        SerialCfg {
            port: String::new(),
            baud: 115200,
            data_bits: 8,
            parity: "none".into(),
            stop_bits: 1,
            flow: "none".into(),
            line_ending: "cr".into(),
            local_echo: false,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalCfg {
    pub shell: String,
    pub cwd: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct SavedCommand {
    pub name: String,
    pub command: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Profile {
    pub id: String,
    pub name: String,
    /// local | ssh | serial
    pub kind: String,
    pub folder: String,
    pub color: String,
    pub pinned: bool,
    pub ssh: SshCfg,
    pub serial: SerialCfg,
    pub local: LocalCfg,
    pub saved_commands: Vec<SavedCommand>,
    pub log_enabled: bool,
    /// Imported metadata that has no CrossTerm 2 equivalent yet.
    pub notes: String,
    pub appearance: ProfileAppearance,
}

/// Optional per-connection look: a theme for this connection's terminal,
/// editor and tab, and a text label (e.g. PROD) so identification never
/// relies on colour alone.
#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct ProfileAppearance {
    /// Theme id; empty = follow the app.
    pub theme: String,
    pub label: String,
}

#[derive(Serialize, Deserialize, Default)]
struct Store {
    version: u32,
    profiles: Vec<Profile>,
}

fn store_path(st: &AppState) -> PathBuf {
    st.config_dir.join("profiles.json")
}

pub fn load(st: &AppState) -> Vec<Profile> {
    std::fs::read_to_string(store_path(st))
        .ok()
        .and_then(|s| serde_json::from_str::<Store>(&s).ok())
        .map(|s| s.profiles)
        .unwrap_or_default()
}

fn write(st: &AppState, profiles: &[Profile]) -> Res<()> {
    let path = store_path(st);
    if path.exists() {
        // One rolling safety copy of the previous state.
        let _ = std::fs::copy(&path, path.with_extension("json.bak"));
    }
    let tmp = path.with_extension("json.tmp");
    let data = serde_json::to_vec_pretty(&Store { version: 1, profiles: profiles.to_vec() }).map_err(err)?;
    std::fs::write(&tmp, data).map_err(err)?;
    std::fs::rename(&tmp, &path).map_err(err)
}

pub fn find(st: &AppState, id: &str) -> Res<Profile> {
    load(st).into_iter().find(|p| p.id == id).ok_or_else(|| "profile not found".into())
}

fn plain(s: &str, what: &str, max: usize) -> Res<()> {
    if s.len() > max || s.chars().any(|c| c.is_control()) {
        return Err(format!("{what} is too long or contains control characters"));
    }
    Ok(())
}

/// Host names, aliases and jump specs end up as ssh argv entries: no leading
/// dash (option injection), no whitespace.
pub fn valid_host(h: &str) -> Res<()> {
    if h.is_empty() || h.starts_with('-') || h.len() > 255 || h.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(format!("invalid host \"{h}\""));
    }
    Ok(())
}

pub fn validate(p: &Profile) -> Res<()> {
    plain(&p.name, "name", 120)?;
    if p.name.trim().is_empty() {
        return Err("name is required".into());
    }
    plain(&p.folder, "folder", 200)?;
    plain(&p.appearance.label, "label", 24)?;
    if p.appearance.theme.len() > 64 || !p.appearance.theme.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') {
        return Err("appearance theme id is invalid".into());
    }
    if p.notes.len() > 2000 || p.notes.chars().any(|c| c.is_control() && c != '\n' && c != '\t') {
        return Err("notes are too long or contain control characters".into());
    }
    match p.kind.as_str() {
        "local" => {
            plain(&p.local.shell, "shell", 400)?;
            plain(&p.local.cwd, "working folder", 1000)?;
        }
        "ssh" => {
            valid_host(&p.ssh.host)?;
            plain(&p.ssh.user, "user", 100)?;
            if p.ssh.user.starts_with('-') {
                return Err("invalid user".into());
            }
            if !p.ssh.jump_host.is_empty() {
                valid_host(&p.ssh.jump_host)?;
            }
            plain(&p.ssh.identity_file, "key file", 1000)?;
        }
        "serial" => {
            let s = &p.serial;
            plain(&s.port, "serial port", 200)?;
            if s.port.is_empty() {
                return Err("serial port is required".into());
            }
            if !(50..=4_000_000).contains(&s.baud) {
                return Err("baud rate out of range".into());
            }
            if !(5..=8).contains(&s.data_bits) || !(1..=2).contains(&s.stop_bits) {
                return Err("data/stop bits out of range".into());
            }
            if !["none", "even", "odd"].contains(&s.parity.as_str())
                || !["none", "rtscts", "xonxoff"].contains(&s.flow.as_str())
                || !["cr", "lf", "crlf"].contains(&s.line_ending.as_str())
            {
                return Err("invalid serial settings".into());
            }
        }
        _ => return Err("unknown profile kind".into()),
    }
    if p.saved_commands.len() > 200 {
        return Err("too many saved commands".into());
    }
    for c in &p.saved_commands {
        plain(&c.name, "command name", 120)?;
        if c.command.len() > 4000 {
            return Err("saved command too long".into());
        }
    }
    Ok(())
}

// ---------- commands ----------

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SshHost {
    pub alias: String,
    pub host_name: String,
    pub user: String,
}

pub fn ssh_config_hosts() -> Vec<SshHost> {
    let Some(home) = home_dir() else { return vec![] };
    let Ok(text) = std::fs::read_to_string(home.join(".ssh").join("config")) else { return vec![] };
    let mut hosts: Vec<SshHost> = vec![];
    let mut current: Vec<usize> = vec![];
    for raw in text.lines() {
        let line = raw.trim();
        let mut parts = line.splitn(2, |c: char| c.is_whitespace() || c == '=');
        let (Some(key), Some(val)) = (parts.next(), parts.next()) else { continue };
        let val = val.trim().trim_start_matches('=').trim();
        match key.to_ascii_lowercase().as_str() {
            "host" => {
                current.clear();
                for alias in val.split_whitespace() {
                    if alias.contains(['*', '?', '!']) || valid_host(alias).is_err() {
                        continue;
                    }
                    hosts.push(SshHost { alias: alias.into(), host_name: alias.into(), user: String::new() });
                    current.push(hosts.len() - 1);
                }
            }
            "hostname" => current.iter().for_each(|&i| hosts[i].host_name = val.into()),
            "user" => current.iter().for_each(|&i| hosts[i].user = val.into()),
            _ => {}
        }
    }
    hosts
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SerialPortInfo {
    pub path: String,
    pub description: String,
}

pub fn serial_ports() -> Vec<SerialPortInfo> {
    let mut v: Vec<SerialPortInfo> = serialport::available_ports()
        .unwrap_or_default()
        .into_iter()
        .filter(|p| !matches!(p.port_type, serialport::SerialPortType::Unknown) || !p.port_name.contains("ttyS"))
        .map(|p| {
            let description = match &p.port_type {
                serialport::SerialPortType::UsbPort(u) => format!(
                    "{} {}",
                    u.manufacturer.clone().unwrap_or_default(),
                    u.product.clone().unwrap_or_else(|| format!("{:04x}:{:04x}", u.vid, u.pid))
                )
                .trim()
                .to_string(),
                serialport::SerialPortType::PciPort => "PCI serial".into(),
                serialport::SerialPortType::BluetoothPort => "Bluetooth serial".into(),
                serialport::SerialPortType::Unknown => "serial".into(),
            };
            SerialPortInfo { path: p.port_name, description }
        })
        .collect();
    // Pseudo-terminal test ports (socat) are not enumerated; include ones the
    // user configured explicitly via profiles instead.
    v.sort_by(|a, b| a.path.cmp(&b.path));
    v
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inventory {
    ssh: Vec<SshHost>,
    serial: Vec<SerialPortInfo>,
    shell: String,
}

#[tauri::command]
pub fn ct_connections() -> Inventory {
    Inventory { ssh: ssh_config_hosts(), serial: serial_ports(), shell: crate::sessions::default_shell() }
}

#[tauri::command]
pub fn ct_profiles_list(st: State<AppState>) -> Vec<Profile> {
    load(&st)
}

#[tauri::command]
pub fn ct_profile_save(st: State<AppState>, mut profile: Profile) -> Res<Profile> {
    let _g = st.profiles_lock.lock().unwrap();
    if profile.id.is_empty() {
        profile.id = uuid::Uuid::new_v4().to_string();
    }
    crate::valid_id(&profile.id)?;
    profile.name = profile.name.trim().to_string();
    validate(&profile)?;
    let mut all = load(&st);
    match all.iter_mut().find(|p| p.id == profile.id) {
        Some(existing) => *existing = profile.clone(),
        None => all.push(profile.clone()),
    }
    write(&st, &all)?;
    Ok(profile)
}

#[tauri::command]
pub fn ct_profile_delete(st: State<AppState>, id: String) -> Res<()> {
    let _g = st.profiles_lock.lock().unwrap();
    let mut all = load(&st);
    all.retain(|p| p.id != id);
    write(&st, &all)
}

// ---------- legacy CrossTerm 0.7.x import ----------

fn legacy_candidates() -> Vec<PathBuf> {
    let mut v = vec![];
    if let Some(h) = home_dir() {
        v.push(h.join(".config/CrossTerm/CrossTerm/profiles.json"));
        v.push(h.join(".config/EtherSloth/CrossTerm/profiles.json"));
        v.push(h.join(".local/share/CrossTerm/CrossTerm/profiles.json"));
    }
    if let Some(a) = std::env::var_os("APPDATA") {
        v.push(Path::new(&a).join("CrossTerm/CrossTerm/profiles.json"));
        v.push(Path::new(&a).join("EtherSloth/CrossTerm/profiles.json"));
    }
    if let Some(a) = std::env::var_os("LOCALAPPDATA") {
        v.push(Path::new(&a).join("CrossTerm/CrossTerm/profiles.json"));
    }
    v
}

fn prop<'a>(props: &'a serde_json::Value, k: &str) -> &'a str {
    props.get(k).and_then(|v| v.as_str()).unwrap_or("")
}

/// Convert one legacy profile. Plain-text passwords and keychain references
/// are deliberately not carried over.
fn convert_legacy(v: &serde_json::Value) -> Result<Profile, String> {
    let name = v.get("name").and_then(|n| n.as_str()).unwrap_or("").trim().to_string();
    let props = v.get("properties").cloned().unwrap_or(serde_json::Value::Null);
    let kind = match v.get("type").and_then(|t| t.as_i64()) {
        Some(0) => "local",
        Some(1) => "ssh",
        Some(2) => "serial",
        Some(3) => return Err(format!("{name}: Telnet profiles are not supported")),
        _ => return Err(format!("{name}: unknown profile type")),
    };
    let mut notes = vec![];
    let mut p = Profile {
        id: uuid::Uuid::new_v4().to_string(),
        name: name.clone(),
        kind: kind.into(),
        folder: prop(&props, "folder").into(),
        color: prop(&props, "color").into(),
        pinned: prop(&props, "pinned") == "true",
        log_enabled: prop(&props, "session_log_enabled") == "true",
        ..Default::default()
    };
    match kind {
        "ssh" => {
            p.ssh = SshCfg {
                host: prop(&props, "ssh_host").trim().into(),
                port: prop(&props, "ssh_port").parse().unwrap_or(22),
                user: prop(&props, "ssh_username").trim().into(),
                identity_file: prop(&props, "ssh_private_key").trim().into(),
                jump_host: String::new(),
            };
            if !prop(&props, "ssh_password").is_empty() || prop(&props, "ssh_password_store") == "keychain" {
                notes.push("Password not imported: OpenSSH will ask for it when you connect.".to_string());
            }
        }
        "serial" => {
            let d = SerialCfg::default();
            p.serial = SerialCfg {
                port: prop(&props, "serial_port").into(),
                baud: prop(&props, "serial_baud").parse().unwrap_or(d.baud),
                data_bits: prop(&props, "serial_databits").parse().unwrap_or(d.data_bits),
                parity: match prop(&props, "serial_parity").to_lowercase().as_str() {
                    "even" | "1" | "2" => "even".into(),
                    "odd" | "3" => "odd".into(),
                    _ => "none".into(),
                },
                stop_bits: prop(&props, "serial_stopbits").parse().unwrap_or(1).clamp(1, 2),
                ..d
            };
        }
        _ => {}
    }
    if let Ok(cmds) = serde_json::from_str::<Vec<SavedCommand>>(prop(&props, "saved_commands")) {
        p.saved_commands = cmds.into_iter().filter(|c| !c.command.is_empty()).collect();
    }
    let dl = prop(&props, "download_directory");
    if !dl.is_empty() {
        notes.push(format!("Legacy download folder: {dl}"));
    }
    p.notes = notes.join("\n");
    validate(&p).map_err(|e| format!("{name}: {e}"))?;
    Ok(p)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    source: Option<String>,
    added: Vec<String>,
    skipped: Vec<String>,
    dry_run: bool,
}

/// Dry run by default: reports what would change. The legacy file is only
/// read, never modified.
#[tauri::command]
pub fn ct_legacy_import(st: State<AppState>, path: Option<String>, dry_run: bool) -> Res<ImportReport> {
    let _g = st.profiles_lock.lock().unwrap();
    let source = match path {
        Some(p) => Some(PathBuf::from(p)),
        None => legacy_candidates().into_iter().find(|p| p.is_file()),
    };
    let Some(source) = source else {
        return Ok(ImportReport { source: None, added: vec![], skipped: vec![], dry_run });
    };
    let meta = std::fs::metadata(&source).map_err(err)?;
    if meta.len() > 8 * 1024 * 1024 {
        return Err("legacy profile file is unexpectedly large".into());
    }
    let json: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&source).map_err(err)?).map_err(err)?;
    let list = match &json {
        serde_json::Value::Array(a) => a.clone(),
        serde_json::Value::Object(o) => o.get("profiles").and_then(|p| p.as_array()).cloned().unwrap_or_default(),
        _ => return Err("not a CrossTerm profile file".into()),
    };
    let mut all = load(&st);
    let key = |p: &Profile| format!("{}|{}|{}|{}", p.kind, p.name.to_lowercase(), p.ssh.host, p.serial.port);
    let mut seen: HashSet<String> = all.iter().map(key).collect();
    let (mut added, mut skipped) = (vec![], vec![]);
    for v in list.iter().take(2000) {
        match convert_legacy(v) {
            Ok(p) => {
                if seen.insert(key(&p)) {
                    added.push(p.name.clone());
                    all.push(p);
                } else {
                    skipped.push(format!("{}: already present", p.name));
                }
            }
            Err(e) => skipped.push(e),
        }
    }
    if !dry_run && !added.is_empty() {
        write(&st, &all)?;
    }
    Ok(ImportReport { source: Some(source.display().to_string()), added, skipped, dry_run })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_ssh_profile_converts_without_password() {
        let v = serde_json::json!({"name":"Lab","type":1,"properties":{
            "ssh_host":"10.0.0.5","ssh_port":"2222","ssh_username":"root","ssh_password":"hunter2",
            "saved_commands":"[{\"name\":\"up\",\"command\":\"uptime\"}]"}});
        let p = convert_legacy(&v).unwrap();
        assert_eq!(p.ssh.port, 2222);
        assert_eq!(p.saved_commands.len(), 1);
        assert!(!serde_json::to_string(&p).unwrap().contains("hunter2"));
        assert!(p.notes.contains("Password not imported"));
        // Multi-line notes (password + download folder) must still validate.
        let v = serde_json::json!({"name":"Two","type":1,"properties":{
            "ssh_host":"h","ssh_password_store":"keychain","download_directory":"/tmp/x"}});
        assert!(convert_legacy(&v).unwrap().notes.contains('\n'));
    }

    #[test]
    fn option_injection_hosts_are_rejected() {
        assert!(valid_host("-oProxyCommand=evil").is_err());
        assert!(valid_host("a b").is_err());
        assert!(valid_host("router.lan").is_ok());
    }

    #[test]
    fn telnet_is_reported_not_imported() {
        let v = serde_json::json!({"name":"Old","type":3,"properties":{}});
        assert!(convert_legacy(&v).is_err());
    }
}
