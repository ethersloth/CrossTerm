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

// ---------- export / import between devices ----------

/// The export file: profiles only. Nothing secret exists to leave out
/// (passwords are never stored), but key *paths* are included as written.
#[derive(Serialize, Deserialize)]
struct ExportFile {
    format: String,
    version: u32,
    exported: String,
    profiles: Vec<Profile>,
}
const EXPORT_FORMAT: &str = "crossterm-profiles";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    text: String,
    count: usize,
    /// Where it was written, if anywhere.
    path: Option<String>,
}

fn export_text(st: &AppState, ids: &Option<Vec<String>>) -> Res<(String, usize)> {
    let profiles: Vec<Profile> = load(st).into_iter().filter(|p| ids.as_ref().is_none_or(|ids| ids.contains(&p.id))).collect();
    let n = profiles.len();
    let file = ExportFile {
        format: EXPORT_FORMAT.into(),
        version: 1,
        exported: chrono::Local::now().format("%Y-%m-%d %H:%M").to_string(),
        profiles,
    };
    Ok((serde_json::to_string_pretty(&file).map_err(err)?, n))
}

/// Android: a new file in the shared Download folder (apps may create files
/// there without a storage permission on Android 11+).
#[cfg(target_os = "android")]
fn default_export_path() -> Option<PathBuf> {
    let dir = PathBuf::from("/storage/emulated/0/Download");
    dir.is_dir().then(|| {
        let stem = format!("crossterm-profiles-{}", chrono::Local::now().format("%Y%m%d-%H%M"));
        (0..100)
            .map(|i| dir.join(if i == 0 { format!("{stem}.json") } else { format!("{stem}-{i}.json") }))
            .find(|p| !p.exists())
            .unwrap_or_else(|| dir.join(format!("{stem}.json")))
    })
}
#[cfg(not(target_os = "android"))]
fn default_export_path() -> Option<PathBuf> {
    None
}

/// Exports the chosen profiles (all when `ids` is None). Writes to `dest`
/// when given (desktop Save dialog), else on Android to Download; always
/// returns the text so it can be copied instead.
#[tauri::command]
pub fn ct_profiles_export(st: State<AppState>, ids: Option<Vec<String>>, dest: Option<String>) -> Res<ExportResult> {
    let (text, count) = export_text(&st, &ids)?;
    let target = dest.map(PathBuf::from).or_else(default_export_path);
    let path = match target {
        Some(p) => {
            if p.extension().and_then(|e| e.to_str()) != Some("json") {
                return Err("export files end in .json".into());
            }
            let tmp = p.with_extension("json.tmp");
            std::fs::write(&tmp, &text).and_then(|_| std::fs::rename(&tmp, &p)).map_err(|e| {
                let _ = std::fs::remove_file(&tmp);
                format!("could not write {}: {e}", p.display())
            })?;
            Some(p.display().to_string())
        }
        None => None,
    };
    Ok(ExportResult { text, count, path })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileImportReport {
    /// What the file was: CrossTerm 2 export, CrossTerm 2 profiles.json, or CrossTerm 0.x.
    source: String,
    added: Vec<String>,
    replaced: Vec<String>,
    skipped: Vec<String>,
    warnings: Vec<String>,
    dry_run: bool,
}

fn match_key(p: &Profile) -> String {
    format!("{}|{}|{}|{}|{}", p.kind, p.name.to_lowercase(), p.ssh.host.to_lowercase(), p.ssh.port, p.serial.port)
}

/// Imports profiles from text: a CrossTerm export, a CrossTerm 2
/// profiles.json, or a CrossTerm 0.x profile file. A profile already present
/// (same id, or same kind, name and address) is kept (`skip`), overwritten
/// keeping its id (`replace`), or added again as a copy (`copy`).
#[tauri::command]
pub fn ct_profiles_import(st: State<AppState>, text: String, mode: String, dry_run: bool) -> Res<ProfileImportReport> {
    let _g = st.profiles_lock.lock().unwrap();
    let mut all = load(&st);
    let report = import_into(&mut all, &text, &mode, dry_run)?;
    if !dry_run && (!report.added.is_empty() || !report.replaced.is_empty()) {
        write(&st, &all)?;
    }
    Ok(report)
}

/// A key path from another device (`/home/me/.ssh/id_ed25519`) rarely exists
/// here. When it does not but a key with the same file name is in this
/// device's ~/.ssh, use that; otherwise leave it and say so.
fn localise_key(p: &mut Profile, home: Option<&Path>) -> Option<String> {
    if p.kind != "ssh" || p.ssh.identity_file.is_empty() {
        return None;
    }
    let f = p.ssh.identity_file.clone();
    let expand = |f: &str| f.strip_prefix("~/").and_then(|r| home.map(|h| h.join(r))).unwrap_or_else(|| PathBuf::from(f));
    if expand(&f).is_file() {
        return None;
    }
    let name = Path::new(&f).file_name().and_then(|n| n.to_str()).unwrap_or("");
    if !name.is_empty() && home.is_some_and(|h| h.join(".ssh").join(name).is_file()) {
        p.ssh.identity_file = format!("~/.ssh/{name}");
        return Some(format!("{}: key {f} is not here; using ~/.ssh/{name} instead", p.name));
    }
    Some(format!("{}: key file {f} is not on this device; add it under Keys this device needs below", p.name))
}

fn expand_key(f: &str, home: Option<&Path>) -> PathBuf {
    f.strip_prefix("~/").and_then(|r| home.map(|h| h.join(r))).unwrap_or_else(|| PathBuf::from(f))
}

/// A key that profiles point at but this device does not have.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MissingKey {
    /// File name the profiles expect (e.g. id_ed25519).
    name: String,
    profiles: Vec<String>,
}

fn missing_keys(all: &[Profile], home: Option<&Path>) -> Vec<MissingKey> {
    let mut out: Vec<MissingKey> = vec![];
    for p in all.iter().filter(|p| p.kind == "ssh" && !p.ssh.identity_file.is_empty()) {
        if expand_key(&p.ssh.identity_file, home).is_file() {
            continue;
        }
        let Some(name) = Path::new(&p.ssh.identity_file).file_name().and_then(|n| n.to_str()) else { continue };
        match out.iter_mut().find(|m| m.name == name) {
            Some(m) => m.profiles.push(p.name.clone()),
            None => out.push(MissingKey { name: name.into(), profiles: vec![p.name.clone()] }),
        }
    }
    out
}

/// Profiles whose key file is missing on this device, grouped by file name.
#[tauri::command]
pub fn ct_keys_missing(st: State<AppState>) -> Vec<MissingKey> {
    missing_keys(&load(&st), home_dir().as_deref())
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct KeyAdded {
    /// Path as profiles store it: ~/.ssh/<name>.
    path: String,
    /// Profiles now pointing at it.
    relinked: Vec<String>,
}

/// Check a picked key file and return it with LF line ends. Only OpenSSH or
/// PEM private keys are accepted; the text never leaves this function in errors.
fn clean_key(text: &str) -> Res<String> {
    if text.len() > 64 * 1024 {
        return Err("that file is too large to be an SSH key".into());
    }
    let t = text.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    let t = t.trim();
    if t.starts_with("ssh-") || t.starts_with("ecdsa-") || t.starts_with("sk-") {
        return Err("that is a public key (.pub); choose the private key file next to it".into());
    }
    if t.starts_with("PuTTY-User-Key-File") {
        return Err("that is a PuTTY .ppk key; export it in OpenSSH format with PuTTYgen first".into());
    }
    let first = t.lines().next().unwrap_or("");
    let ok = first.starts_with("-----BEGIN ") && first.ends_with("PRIVATE KEY-----") && t.lines().last().is_some_and(|l| l.starts_with("-----END ") && l.ends_with("PRIVATE KEY-----"));
    if !ok {
        return Err("that does not look like an SSH private key (expected -----BEGIN … PRIVATE KEY-----)".into());
    }
    Ok(format!("{t}\n"))
}

fn key_file_name(name: &str) -> Res<String> {
    let n = Path::new(name.trim()).file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
    let reserved = ["config", "known_hosts", "known_hosts.old", "authorized_keys", "authorized_keys2", "environment"];
    if n.is_empty() || n.len() > 100 || n.starts_with('.') || n.starts_with('-') || n.ends_with(".pub") || reserved.contains(&n.as_str()) || !n.chars().all(|c| c.is_ascii_alphanumeric() || "._-@".contains(c)) {
        return Err(format!("{n:?} is not a usable key file name"));
    }
    Ok(n)
}

/// Store a private key in ~/.ssh (0600, never replacing a different key) and
/// point profiles that expect a key of that name, and cannot find it, at it.
fn add_key(all: &mut [Profile], home: &Path, name: &str, text: &str) -> Res<KeyAdded> {
    let name = key_file_name(name)?;
    let body = clean_key(text)?;
    let dir = home.join(".ssh");
    std::fs::create_dir_all(&dir).map_err(err)?;
    let dest = dir.join(&name);
    match std::fs::read_to_string(&dest) {
        Ok(cur) if cur.replace("\r\n", "\n").trim() == body.trim() => {}
        Ok(_) => return Err(format!("a different key named {name} is already in ~/.ssh; rename the file you picked and try again")),
        Err(_) => {
            let tmp = dir.join(format!(".{name}.tmp"));
            let mut o = std::fs::OpenOptions::new();
            o.write(true).create(true).truncate(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
            let res = o.open(&tmp).and_then(|mut f| std::io::Write::write_all(&mut f, body.as_bytes())).and_then(|_| std::fs::rename(&tmp, &dest));
            if let Err(e) = res {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("could not save the key: {e}"));
            }
        }
    }
    let path = format!("~/.ssh/{name}");
    let mut relinked = vec![];
    for p in all.iter_mut().filter(|p| p.kind == "ssh" && !p.ssh.identity_file.is_empty()) {
        let same = Path::new(&p.ssh.identity_file).file_name().and_then(|n| n.to_str()) == Some(name.as_str());
        if same && !expand_key(&p.ssh.identity_file, Some(home)).is_file() {
            p.ssh.identity_file = path.clone();
            relinked.push(p.name.clone());
        }
    }
    Ok(KeyAdded { path, relinked })
}

#[tauri::command]
pub fn ct_keys_add(st: State<AppState>, name: String, text: String) -> Res<KeyAdded> {
    let home = home_dir().ok_or("no home folder on this device")?;
    let _g = st.profiles_lock.lock().unwrap();
    let mut all = load(&st);
    let r = add_key(&mut all, &home, &name, &text)?;
    if !r.relinked.is_empty() {
        write(&st, &all)?;
    }
    Ok(r)
}

fn import_into(all: &mut Vec<Profile>, text: &str, mode: &str, dry_run: bool) -> Res<ProfileImportReport> {
    if text.len() > 8 * 1024 * 1024 {
        return Err("that file is unexpectedly large for a profile list".into());
    }
    if !["skip", "replace", "copy"].contains(&mode) {
        return Err("unknown import mode".into());
    }
    let json: serde_json::Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| format!("not a JSON profile file ({e})"))?;
    let (list, is_export) = match &json {
        serde_json::Value::Array(a) => (a.clone(), false),
        serde_json::Value::Object(o) => (
            o.get("profiles").and_then(|p| p.as_array()).cloned().ok_or("no profiles in this file")?,
            o.get("format").and_then(|f| f.as_str()) == Some(EXPORT_FORMAT),
        ),
        _ => return Err("not a CrossTerm profile file".into()),
    };
    // CrossTerm 2 profiles carry a `kind`; CrossTerm 0.x ones do not.
    let modern = list.first().is_some_and(|v| v.get("kind").is_some());
    let source = if is_export { "CrossTerm export" } else if modern { "CrossTerm 2 profiles.json" } else { "CrossTerm 0.x profiles" };

    let (mut added, mut replaced, mut skipped, mut warnings) = (vec![], vec![], vec![], vec![]);
    for v in list.iter().take(2000) {
        let parsed = if modern {
            serde_json::from_value::<Profile>(v.clone()).map_err(|e| format!("a profile could not be read: {e}"))
        } else {
            convert_legacy(v)
        };
        let mut p = match parsed {
            Ok(p) => p,
            Err(e) => {
                skipped.push(e);
                continue;
            }
        };
        p.name = p.name.trim().to_string();
        if p.id.is_empty() || crate::valid_id(&p.id).is_err() {
            p.id = uuid::Uuid::new_v4().to_string();
        }
        if let Err(e) = validate(&p) {
            skipped.push(format!("{}: {e}", if p.name.is_empty() { "unnamed" } else { &p.name }));
            continue;
        }
        let existing = all.iter().position(|e| e.id == p.id).or_else(|| all.iter().position(|e| match_key(e) == match_key(&p)));
        if existing.is_some() && mode == "skip" {
            skipped.push(format!("{}: already here (kept yours)", p.name));
            continue;
        }
        if let Some(w) = localise_key(&mut p, home_dir().as_deref()) {
            warnings.push(w);
        }
        match (existing, mode) {
            (Some(i), "replace") => {
                p.id = all[i].id.clone();
                replaced.push(p.name.clone());
                all[i] = p;
            }
            (Some(_), _) => {
                // copy
                p.id = uuid::Uuid::new_v4().to_string();
                p.name = format!("{} (imported)", p.name);
                added.push(p.name.clone());
                all.push(p);
            }
            (None, _) => {
                added.push(p.name.clone());
                all.push(p);
            }
        }
    }
    Ok(ProfileImportReport { source: source.into(), added, replaced, skipped, warnings, dry_run })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ssh(id: &str, name: &str, host: &str) -> Profile {
        Profile { id: id.into(), name: name.into(), kind: "ssh".into(), ssh: SshCfg { host: host.into(), port: 22, ..Default::default() }, ..Default::default() }
    }

    fn export_of(ps: Vec<Profile>) -> String {
        serde_json::to_string(&ExportFile { format: EXPORT_FORMAT.into(), version: 1, exported: String::new(), profiles: ps }).unwrap()
    }

    #[test]
    fn import_modes_handle_existing_profiles() {
        let mine = vec![ssh("a", "PLC", "10.0.0.5")];
        // Same name and address under another id counts as the same profile.
        let text = export_of(vec![ssh("zz", "PLC", "10.0.0.5"), ssh("b", "Gateway", "10.0.0.1")]);

        let mut all = mine.clone();
        let r = import_into(&mut all, &text, "skip", false).unwrap();
        assert_eq!((r.added.len(), r.replaced.len(), r.skipped.len(), all.len()), (1, 0, 1, 2));
        assert_eq!(r.source, "CrossTerm export");

        let mut all = mine.clone();
        let mut changed = ssh("zz", "PLC", "10.0.0.5");
        changed.ssh.user = "admin".into();
        let r = import_into(&mut all, &export_of(vec![changed]), "replace", false).unwrap();
        assert_eq!(r.replaced, vec!["PLC"]);
        assert_eq!((all.len(), all[0].id.as_str(), all[0].ssh.user.as_str()), (1, "a", "admin"));

        let mut all = mine.clone();
        let r = import_into(&mut all, &text, "copy", false).unwrap();
        assert_eq!(all.len(), 3);
        assert!(r.added.contains(&"PLC (imported)".to_string()));
        assert_ne!(all[1].id, "a");
    }

    #[test]
    fn import_rejects_bad_profiles_and_files() {
        let mut all = vec![];
        // Option injection through the host is refused, the rest still imports.
        let text = export_of(vec![ssh("x", "Evil", "-oProxyCommand=sh"), ssh("y", "Fine", "host.example")]);
        let r = import_into(&mut all, &text, "skip", false).unwrap();
        assert_eq!(r.added, vec!["Fine"]);
        assert_eq!(r.skipped.len(), 1);
        assert!(import_into(&mut all, "not json", "skip", false).is_err());
        assert!(import_into(&mut all, "{\"x\":1}", "skip", false).is_err());
        assert!(import_into(&mut all, &text, "merge-everything", false).is_err());
        // A plain profiles.json (no format marker) is accepted too.
        let store = serde_json::to_string(&Store { version: 1, profiles: vec![ssh("q", "Plain", "h.example")] }).unwrap();
        let r = import_into(&mut all, &store, "skip", true).unwrap();
        assert_eq!((r.source.as_str(), r.added.len()), ("CrossTerm 2 profiles.json", 1));
    }

    #[test]
    fn import_warns_about_missing_key_files() {
        let mut p = ssh("k", "Keyed", "h.example");
        p.ssh.identity_file = "/nonexistent/ct-test/id_ed25519".into();
        let r = import_into(&mut vec![], &export_of(vec![p.clone()]), "skip", true).unwrap();
        assert_eq!(r.warnings.len(), 1);
        // A skipped profile is not imported, so it gets no warning.
        let mut mine = vec![ssh("k", "Keyed", "h.example")];
        let r = import_into(&mut mine, &export_of(vec![p]), "skip", true).unwrap();
        assert!(r.warnings.is_empty());
    }

    #[test]
    fn key_paths_from_another_device_are_mapped_to_this_one() {
        let home = std::env::temp_dir().join(format!("ct-key-test-{}", std::process::id()));
        std::fs::create_dir_all(home.join(".ssh")).unwrap();
        std::fs::write(home.join(".ssh/id_work"), "k").unwrap();
        let mut p = ssh("k", "Keyed", "h.example");
        p.ssh.identity_file = "/home/someone-else/.ssh/id_work".into();
        assert!(localise_key(&mut p, Some(&home)).unwrap().contains("using ~/.ssh/id_work"));
        assert_eq!(p.ssh.identity_file, "~/.ssh/id_work");
        // Already valid here: untouched, no warning.
        assert!(localise_key(&mut p, Some(&home)).is_none());
        p.ssh.identity_file = "/elsewhere/id_missing".into();
        assert!(localise_key(&mut p, Some(&home)).unwrap().contains("not on this device"));
        assert_eq!(p.ssh.identity_file, "/elsewhere/id_missing");
        std::fs::remove_dir_all(&home).unwrap();
    }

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
    #[test]
    fn picked_keys_are_stored_privately_and_relink_profiles() {
        let home = std::env::temp_dir().join(format!("ct-keys-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&home).unwrap();
        let key = "-----BEGIN OPENSSH PRIVATE KEY-----\r\nAAAA\r\n-----END OPENSSH PRIVATE KEY-----\r\n";
        let mut a = ssh("a", "A", "10.0.0.1");
        a.ssh.identity_file = "/home/other/.ssh/work_key".into();
        let mut b = ssh("b", "B", "10.0.0.2");
        b.ssh.identity_file = "/home/other/.ssh/other_key".into();
        let mut all = vec![a, b];
        let miss = missing_keys(&all, Some(&home));
        assert_eq!(miss.iter().map(|m| m.name.as_str()).collect::<Vec<_>>(), ["work_key", "other_key"]);

        let r = add_key(&mut all, &home, "work_key", key).unwrap();
        assert_eq!((r.path.as_str(), r.relinked.clone()), ("~/.ssh/work_key", vec!["A".to_string()]));
        assert_eq!(all[0].ssh.identity_file, "~/.ssh/work_key");
        let saved = std::fs::read_to_string(home.join(".ssh/work_key")).unwrap();
        assert!(saved.ends_with("-----\n") && !saved.contains('\r'));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(home.join(".ssh/work_key")).unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert_eq!(missing_keys(&all, Some(&home)).len(), 1);
        // Same key again is fine; a different key under that name is refused.
        assert!(add_key(&mut all, &home, "work_key", key).is_ok());
        let other = key.replace("AAAA", "BBBB");
        assert!(add_key(&mut all, &home, "work_key", &other).is_err());
        // Not keys, or names that would clobber ssh's own files.
        assert!(add_key(&mut all, &home, "x", "ssh-ed25519 AAAA me@pc").unwrap_err().contains("public key"));
        assert!(add_key(&mut all, &home, "x", "hello").is_err());
        for bad in ["config", "known_hosts", "../evil", ".hidden", "k.pub", "a b"] {
            assert!(key_file_name(bad).is_err() || bad == "../evil", "{bad}");
        }
        assert_eq!(key_file_name("../evil").unwrap(), "evil");
        let _ = std::fs::remove_dir_all(&home);
    }

}
