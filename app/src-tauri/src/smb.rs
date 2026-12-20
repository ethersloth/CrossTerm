//! Music from an SMB share (a NAS) for the built-in player.
//!
//! Uses Samba's `smbclient` where it is installed, and otherwise (always on
//! Android) the built-in Rust client in smb_native; either way nothing is
//! mounted and no root is needed.
//! Scanning lists the share; playing copies the song into a local cache
//! (seeking and the visualiser then work as for local files). Commands go to
//! smbclient on stdin, one per line: its -c option splits on ';' even inside
//! quotes. The password lives in the OS keyring and reaches smbclient through
//! a mode-0600 credentials file that is removed straight after.

use crate::{err, AppState, Res};
use serde::{Deserialize, Serialize};
use sha2::Digest;
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};

const AUDIO: &[&str] = &["mp3", "flac", "ogg", "oga", "opus", "m4a", "aac", "wav"];
const MAX_TRACKS: usize = 20_000;
const CACHE_MAX: u64 = 2 << 30;
const FILE_MAX: u64 = 1 << 30;

#[derive(Serialize, Deserialize, Clone, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Source {
    /// Host name or address, optionally with :port.
    pub host: String,
    pub share: String,
    /// Folder inside the share, '/'-separated; empty for the whole share.
    pub folder: String,
    pub user: String,
    pub domain: String,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
struct Stored {
    source: Option<Source>,
    /// The player shows the network folder rather than the local one.
    active: bool,
}

fn stored_path(dir: &Path) -> PathBuf {
    dir.join("smb.json")
}

fn load(dir: &Path) -> Stored {
    std::fs::read_to_string(stored_path(dir)).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn save(dir: &Path, s: &Stored) -> Res<()> {
    let p = stored_path(dir);
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(s).map_err(err)?).map_err(err)?;
    std::fs::rename(&tmp, p).map_err(err)
}

fn bad_char(s: &str) -> bool {
    s.chars().any(|c| c.is_control() || c == '"')
}

pub(crate) fn split_host(host: &str) -> Res<(String, Option<u16>)> {
    let (h, port) = match host.rsplit_once(':') {
        Some((h, p)) => (h, Some(p.parse::<u16>().map_err(|_| "invalid port")?)),
        None => (host, None),
    };
    if h.is_empty() || h.len() > 253 || !h.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_') {
        return Err("Enter the NAS name or IP address, such as nas.local or 192.168.1.20".into());
    }
    Ok((h.to_string(), port))
}

/// Use the built-in client: always on Android, elsewhere when smbclient is missing.
fn native() -> bool {
    #[cfg(target_os = "android")]
    {
        true
    }
    #[cfg(not(target_os = "android"))]
    {
        static N: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        *N.get_or_init(|| {
            if std::env::var_os("CT2_SMB_NATIVE").is_some() {
                return true;
            }
            let exe = if cfg!(windows) { "smbclient.exe" } else { "smbclient" };
            !std::env::var_os("PATH").is_some_and(|p| std::env::split_paths(&p).any(|d| d.join(exe).is_file()))
        })
    }
}

fn check(s: &Source) -> Res<()> {
    split_host(&s.host)?;
    if s.share.is_empty() || s.share.len() > 80 || bad_char(&s.share) || s.share.contains(['/', '\\']) {
        return Err("Choose a share".into());
    }
    if s.folder.len() > 400 || bad_char(&s.folder) || s.folder.split(['/', '\\']).any(|p| p == "..") {
        return Err("invalid folder".into());
    }
    if s.user.len() > 64 || bad_char(&s.user) || s.user.contains(['%', '\\', '/']) || s.domain.len() > 64 || bad_char(&s.domain) {
        return Err("invalid user name or domain".into());
    }
    Ok(())
}

fn key_user(s: &Source) -> String {
    format!("smb:{}@{}/{}", s.user, s.host.to_lowercase(), s.share.to_lowercase())
}

/// Passwords the keyring refused, kept for this run only.
static SESSION_PW: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

fn password(s: &Source) -> Option<String> {
    if s.user.is_empty() {
        return None;
    }
    let k = key_user(s);
    if let Some(p) = SESSION_PW.lock().unwrap().as_ref().and_then(|m| m.get(&k).cloned()) {
        return Some(p);
    }
    crate::secrets::get(&k)
}

/// Returns false when only this session will remember it.
fn store_password(s: &Source, pw: &str) -> bool {
    let k = key_user(s);
    let ok = crate::secrets::set(&k, pw).is_ok();
    let mut m = SESSION_PW.lock().unwrap();
    let m = m.get_or_insert_with(HashMap::new);
    if ok {
        m.remove(&k);
    } else {
        m.insert(k, pw.to_string());
    }
    ok
}

/// The saved password, or an error telling the user where to enter it.
fn need_password(s: &Source) -> Res<Option<String>> {
    match password(s) {
        None if !s.user.is_empty() => Err("The NAS password is not saved on this device. Open NAS… and enter it.".into()),
        p => Ok(p),
    }
}

fn forget_password(s: &Source) {
    let k = key_user(s);
    if let Some(m) = SESSION_PW.lock().unwrap().as_mut() {
        m.remove(&k);
    }
    crate::secrets::delete(&k);
}

/// A credentials file only this user can read, removed on drop.
struct AuthFile(PathBuf);

impl AuthFile {
    fn new(s: &Source, pw: Option<&str>) -> Res<Option<AuthFile>> {
        if s.user.is_empty() {
            return Ok(None);
        }
        let pw = pw.unwrap_or("");
        if pw.contains(['\n', '\r']) {
            return Err("the password cannot contain line breaks".into());
        }
        let dir = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).filter(|d| d.is_dir()).unwrap_or_else(std::env::temp_dir);
        let path = dir.join(format!("crossterm-smb-{}", uuid::Uuid::new_v4().simple()));
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600);
        }
        let mut f = o.open(&path).map_err(err)?;
        let mut body = format!("username = {}\npassword = {}\n", s.user, pw);
        if !s.domain.is_empty() {
            body.push_str(&format!("domain = {}\n", s.domain));
        }
        f.write_all(body.as_bytes()).map_err(err)?;
        Ok(Some(AuthFile(path)))
    }
}

impl Drop for AuthFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn explain(stderr: &str, stdout: &str, s: &Source) -> String {
    let all = format!("{stderr}\n{stdout}");
    let host = &s.host;
    if all.contains("NT_STATUS_LOGON_FAILURE") || all.contains("NT_STATUS_WRONG_PASSWORD") {
        "The NAS refused the user name or password.".into()
    } else if all.contains("NT_STATUS_ACCESS_DENIED") {
        if s.user.is_empty() { "This share needs a user name and password.".into() } else { "Access denied by the NAS.".into() }
    } else if all.contains("NT_STATUS_BAD_NETWORK_NAME") || (all.contains("NT_STATUS_OBJECT_PATH_NOT_FOUND") && all.contains("tree connect")) {
        format!("{host} has no share named {}.", s.share)
    } else if all.contains("NT_STATUS_OBJECT_NAME_NOT_FOUND") || all.contains("NT_STATUS_OBJECT_PATH_NOT_FOUND") || all.contains("NT_STATUS_NO_SUCH_FILE") {
        "That folder or file is not on the share.".into()
    } else if all.contains("NT_STATUS_CONNECTION_REFUSED") || all.contains("NT_STATUS_HOST_UNREACHABLE") || all.contains("NT_STATUS_IO_TIMEOUT") || all.contains("NT_STATUS_UNSUCCESSFUL") || all.contains("NT_STATUS_RESOURCE_NAME_NOT_FOUND") {
        format!("Could not reach {host} over SMB.")
    } else {
        let line = all.lines().map(str::trim).find(|l| l.contains("NT_STATUS") || l.contains("failed")).unwrap_or("smbclient failed");
        format!("SMB: {}", line.chars().take(200).collect::<String>())
    }
}

/// Runs smbclient against a share (`share` = Some) or lists shares (None).
fn run(s: &Source, pw: Option<&str>, share: bool, dir: Option<&str>, commands: &[String], secs: u64) -> Res<String> {
    let (host, port) = split_host(&s.host)?;
    let auth = AuthFile::new(s, pw)?;
    let mut c = Command::new("smbclient");
    crate::clean_command(&mut c);
    if share {
        c.arg(format!("//{host}/{}", s.share));
    } else {
        c.args(["-L", &format!("//{host}"), "-g"]);
    }
    if let Some(p) = port {
        c.args(["-p", &p.to_string()]);
    }
    match &auth {
        Some(a) => c.arg("-A").arg(&a.0),
        None => c.arg("-N"),
    };
    if let Some(d) = dir.filter(|d| !d.is_empty()) {
        c.args(["-D", d]);
    }
    let input = commands.iter().map(|l| format!("{l}\n")).collect::<String>();
    let (code, out, errs) = match crate::run_with_timeout(c, Some(input.into_bytes()), secs) {
        Ok(r) => r,
        Err(e) if e.contains("No such file") || e.contains("not found") => {
            return Err("SMB needs Samba's smbclient (Fedora: sudo dnf install samba-client; Debian/Ubuntu: sudo apt install smbclient).".into())
        }
        Err(e) => return Err(e),
    };
    let out = String::from_utf8_lossy(&out).into_owned();
    // smbclient reports some failures on stdout and still exits 0 in stdin mode.
    let failed = code != 0 || out.lines().chain(errs.lines()).any(|l| l.contains("NT_STATUS_") && !l.contains("NT_STATUS_OK"));
    if failed {
        return Err(explain(&errs, &out, s));
    }
    Ok(out)
}

// ---- parsing ----

/// Shares from `smbclient -L -g` output (disk shares, without admin ones).
fn parse_shares(out: &str) -> Vec<String> {
    out.lines()
        .filter_map(|l| l.strip_prefix("Disk|"))
        .filter_map(|l| l.split('|').next())
        .filter(|n| !n.is_empty() && !n.ends_with('$'))
        .map(str::to_string)
        .collect()
}

pub struct Entry {
    /// '/'-separated path from the share root.
    pub path: String,
    pub size: u64,
}

/// Files from a recursive `ls`: entries are "  name  ATTRS  size  date", and
/// each subfolder block starts with its path from the share root.
fn parse_listing(out: &str, base: &str) -> Vec<Entry> {
    let mut dir = base.trim_matches('/').to_string();
    let mut files = vec![];
    for line in out.lines() {
        if let Some(h) = line.strip_prefix('\\') {
            dir = h.replace('\\', "/").trim_matches('/').to_string();
            continue;
        }
        let Some(rest) = line.strip_prefix("  ") else { continue };
        // From the right: year, time, day, month, weekday, size, attributes.
        let parts: Vec<&str> = rest.split_whitespace().collect();
        if parts.len() < 8 {
            continue;
        }
        let n = parts.len();
        let (attrs, size) = (parts[n - 7], parts[n - 6]);
        let Ok(size) = size.parse::<u64>() else { continue };
        if !attrs.chars().all(|c| c.is_ascii_uppercase()) || attrs.contains('D') {
            continue;
        }
        // The name is everything before the attribute column.
        let Some(idx) = rest.rfind(&format!(" {attrs} ")).or_else(|| rest.rfind(&format!(" {attrs}"))) else { continue };
        let name = rest[..idx].trim_end();
        if name.is_empty() || name == "." || name == ".." {
            continue;
        }
        files.push(Entry { path: if dir.is_empty() { name.to_string() } else { format!("{dir}/{name}") }, size });
    }
    files
}

fn is_audio(p: &str) -> bool {
    p.rsplit_once('.').is_some_and(|(_, x)| AUDIO.contains(&x.to_lowercase().as_str()))
}

fn url(s: &Source, path: &str) -> String {
    format!("smb://{}/{}/{}", s.host, s.share, path)
}

// ---- cache ----

fn cache_dir(st: &AppState) -> PathBuf {
    st.data_dir.join("smb-cache")
}

pub fn allow_cache(app: &AppHandle, data_dir: &Path) {
    let d = data_dir.join("smb-cache");
    let _ = std::fs::create_dir_all(&d);
    let _ = app.asset_protocol_scope().allow_directory(&d, false);
}

fn trim_cache(dir: &Path, keep: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<(std::time::SystemTime, u64, PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            m.is_file().then(|| (m.modified().unwrap_or(std::time::UNIX_EPOCH), m.len(), e.path()))
        })
        .collect();
    let mut total: u64 = files.iter().map(|f| f.1).sum();
    files.sort();
    for (_, len, p) in files {
        if total <= CACHE_MAX {
            break;
        }
        if p != keep {
            let _ = std::fs::remove_file(&p);
            total = total.saturating_sub(len);
        }
    }
}

// ---- commands ----

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    source: Option<Source>,
    active: bool,
    has_password: bool,
}

fn status(dir: &Path) -> Status {
    let s = load(dir);
    let has_password = s.source.as_ref().is_some_and(|src| password(src).is_some());
    Status { source: s.source, active: s.active, has_password }
}

#[tauri::command]
pub fn ct_smb_status(st: State<AppState>) -> Status {
    status(&st.config_dir)
}

/// Lists a server's shares. `password` empty means the saved one (if any).
#[tauri::command]
pub async fn ct_smb_shares(source: Source, password: String) -> Res<Vec<String>> {
    let mut probe = source.clone();
    probe.share = "x".into();
    check(&probe)?;
    let pw = if password.is_empty() { None } else { Some(password) };
    if native() {
        let pw = pw.or_else(|| password_for_host(&source));
        return crate::smb_native::shares(&source, pw.as_deref()).await;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let pw = pw.or_else(|| password_for_host(&source));
        run(&source, pw.as_deref(), false, None, &[], 20).map(|o| parse_shares(&o))
    })
    .await
    .map_err(err)?
}

/// A saved password for this user on this host (any share), for listing shares.
fn password_for_host(s: &Source) -> Option<String> {
    let mut t = s.clone();
    if !t.share.is_empty() {
        if let Some(p) = password(&t) {
            return Some(p);
        }
    }
    t.share = String::new();
    password(&t)
}

/// Saves the network music folder (checking it can be read) and makes it the
/// player's source. `password` empty keeps the saved one.
#[tauri::command]
pub async fn ct_smb_save(st: State<'_, AppState>, source: Source, password: String) -> Res<Status> {
    let mut source = source;
    source.folder = source.folder.trim().trim_matches(['/', '\\']).replace('\\', "/");
    source.host = source.host.trim().to_string();
    source.user = source.user.trim().to_string();
    check(&source)?;
    let pw = if password.is_empty() { password_for_host(&source) } else { Some(password.clone()) };
    let src = source.clone();
    let pw2 = pw.clone();
    if native() {
        crate::smb_native::check_folder(&src, pw2.as_deref()).await?;
    } else {
        tauri::async_runtime::spawn_blocking(move || run(&src, pw2.as_deref(), true, Some(&src.folder), &["ls".into()], 20)).await.map_err(err)??;
    }
    let old = load(&st.config_dir).source;
    if let Some(old) = old.filter(|o| key_user(o) != key_user(&source)) {
        forget_password(&old);
    }
    if !password.is_empty() || pw.is_some() {
        store_password(&source, pw.as_deref().unwrap_or(""));
    }
    save(&st.config_dir, &Stored { source: Some(source), active: true })?;
    Ok(status(&st.config_dir))
}

/// Switches the player between the local folder and the network one.
#[tauri::command]
pub fn ct_smb_use(st: State<AppState>, active: bool) -> Res<Status> {
    let mut s = load(&st.config_dir);
    s.active = active && s.source.is_some();
    save(&st.config_dir, &s)?;
    Ok(status(&st.config_dir))
}

#[tauri::command]
pub fn ct_smb_forget(st: State<AppState>) -> Res<Status> {
    if let Some(src) = load(&st.config_dir).source {
        forget_password(&src);
    }
    save(&st.config_dir, &Stored::default())?;
    Ok(status(&st.config_dir))
}

#[tauri::command]
pub async fn ct_smb_scan(st: State<'_, AppState>) -> Res<Vec<crate::media::Track>> {
    let src = load(&st.config_dir).source.ok_or("No network music folder set")?;
    check(&src)?;
    let base = src.folder.trim_matches('/').to_string();
    let entries = if native() {
        let pw = need_password(&src)?;
        crate::smb_native::list_files(&src, pw.as_deref(), MAX_TRACKS).await?
    } else {
        let (src, base) = (src.clone(), base.clone());
        tauri::async_runtime::spawn_blocking(move || -> Res<Vec<Entry>> {
            let pw = need_password(&src)?;
            let out = run(&src, pw.as_deref(), true, Some(&src.folder), &["recurse ON".into(), "ls".into()], 180)?;
            Ok(parse_listing(&out, &base))
        })
        .await
        .map_err(err)??
    };
    tauri::async_runtime::spawn_blocking(move || {
        let mut tracks = vec![];
        for e in entries.into_iter().filter(|e| is_audio(&e.path) && e.size <= FILE_MAX && !bad_char(&e.path)) {
            if tracks.len() >= MAX_TRACKS {
                break;
            }
            let rel = e.path.strip_prefix(&base).map(|p| p.trim_start_matches('/')).unwrap_or(&e.path);
            let (folder, file) = rel.rsplit_once('/').unwrap_or(("", rel));
            let name = file.rsplit_once('.').map(|(n, _)| n).unwrap_or(file);
            tracks.push(crate::media::Track::new(url(&src, &e.path), name.to_string(), folder.to_string()));
        }
        tracks.sort_by(|a, b| a.sort_key().cmp(&b.sort_key()));
        Ok(tracks)
    })
    .await
    .map_err(err)?
}

/// Copies one song from the share into the cache and returns its local path.
#[tauri::command]
pub async fn ct_smb_fetch(app: AppHandle, st: State<'_, AppState>, url: String) -> Res<String> {
    let src = load(&st.config_dir).source.ok_or("No network music folder set")?;
    let prefix = format!("smb://{}/{}/", src.host, src.share);
    let path = url.strip_prefix(&prefix).ok_or("That song is not in the network music folder")?.to_string();
    if path.is_empty() || bad_char(&path) || path.split('/').any(|p| p == ".." || p.is_empty()) || !is_audio(&path) {
        return Err("invalid song path".into());
    }
    let dir = cache_dir(&st);
    std::fs::create_dir_all(&dir).map_err(err)?;
    let ext = path.rsplit_once('.').map(|(_, x)| x.to_lowercase()).unwrap_or_default();
    let hash = sha2::Sha256::digest(url.as_bytes());
    let name: String = hash.iter().take(12).map(|b| format!("{b:02x}")).collect();
    let dest = dir.join(format!("{name}.{ext}"));
    if dest.is_file() {
        // Mark it recently used for the cache trim.
        let _ = std::fs::File::options().append(true).open(&dest).and_then(|f| f.set_modified(std::time::SystemTime::now()));
        allow_cache(&app, &st.data_dir);
        return Ok(dest.display().to_string());
    }
    let part = dir.join(format!("{name}.{}.part", uuid::Uuid::new_v4().simple()));
    let (part2, dest2) = (part.clone(), dest.clone());
    let fetched = if native() {
        match need_password(&src) {
            Ok(pw) => crate::smb_native::fetch(&src, pw.as_deref(), &path, &part, FILE_MAX).await,
            Err(e) => Err(e),
        }
    } else {
        Ok(())
    };
    let nat = native();
    let r = tauri::async_runtime::spawn_blocking(move || {
        fetched?;
        if !nat {
            let pw = need_password(&src)?;
            let cmd = format!("get \"{}\" \"{}\"", path, part2.display());
            run(&src, pw.as_deref(), true, None, &[cmd], 600)?;
        }
        if !part2.is_file() {
            return Err("The NAS sent nothing for that song.".to_string());
        }
        std::fs::rename(&part2, &dest2).map_err(err)?;
        trim_cache(dest2.parent().unwrap(), &dest2);
        Ok(())
    })
    .await
    .map_err(err)?;
    if r.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    r?;
    allow_cache(&app, &st.data_dir);
    Ok(dest.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const LISTING: &str = "  .                                   D        0  Thu Dec 18 10:00:00 2026
  ..                                  D        0  Thu Dec 18 10:00:00 2026
  readme.txt                         AN        6  Fri Dec 18 21:16:56 2026
  B-Side                              D       80  Fri Dec 18 21:16:56 2026
  Top level.mp3                       A     1234  Fri Dec  5 01:02:03 2026

\\Music\\B-Side
  Phosphor Drift.wav                 AN   352844  Fri Dec 18 21:16:56 2026
  Track; with semicolon.mp3          AN    97219  Fri Dec 18 21:16:56 2026
  Hidden  A  spacing.flac           AHN       42  Mon Jan  1 00:00:00 2024

\\Music\\Artist A\\Album One
  02 Don't Stop.mp3                  AN   129610  Fri Dec 18 21:16:56 2026

\t\t148529400 blocks of size 1024. 14851044 blocks available
";

    #[test]
    fn parses_recursive_listing() {
        let e = parse_listing(LISTING, "Music");
        let got: Vec<(&str, u64)> = e.iter().map(|e| (e.path.as_str(), e.size)).collect();
        assert_eq!(
            got,
            vec![
                ("Music/readme.txt", 6),
                ("Music/Top level.mp3", 1234),
                ("Music/B-Side/Phosphor Drift.wav", 352844),
                ("Music/B-Side/Track; with semicolon.mp3", 97219),
                ("Music/B-Side/Hidden  A  spacing.flac", 42),
                ("Music/Artist A/Album One/02 Don't Stop.mp3", 129610),
            ]
        );
    }

    #[test]
    fn parses_share_list() {
        let out = "Disk|IPC$|\nDisk|Stuff|\nIPC|IPC$|IPC Service (Debian NAS)\nDisk|ADMIN$|\nPrinter|lp|\n";
        assert_eq!(parse_shares(out), vec!["Stuff".to_string()]);
    }

    #[test]
    fn checks_sources() {
        let ok = Source { host: "nas.local:4450".into(), share: "Stuff".into(), folder: "Music/Rock".into(), user: "greg".into(), domain: String::new() };
        assert!(check(&ok).is_ok());
        for bad in [
            Source { host: "nas;rm".into(), ..ok.clone() },
            Source { host: "nas:99999".into(), ..ok.clone() },
            Source { share: "a/b".into(), ..ok.clone() },
            Source { folder: "../etc".into(), ..ok.clone() },
            Source { folder: "a\"b".into(), ..ok.clone() },
            Source { user: "a%b".into(), ..ok.clone() },
            Source { user: "a\nb".into(), ..ok.clone() },
        ] {
            assert!(check(&bad).is_err());
        }
    }
}
