//! Project files (local, contained in the project root) and remote files over
//! the user's already-authenticated SSH session. Remote operations never
//! prompt, never install anything and only use POSIX sh + coreutils/BusyBox.

use crate::sessions::ssh_for;
#[cfg(not(windows))]
use crate::sessions::{master_alive, ssh_args};
use crate::{err, inside, sq, AppState, Res};
use serde::Serialize;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::UNIX_EPOCH;
use tauri::State;

const MAX_FILE: u64 = 4 * 1024 * 1024;

fn mtime_ms(p: &Path) -> Res<f64> {
    let m = std::fs::metadata(p).map_err(err)?.modified().map_err(err)?;
    Ok(m.duration_since(UNIX_EPOCH).map_err(err)?.as_secs_f64() * 1000.0)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InitInfo {
    hostname: String,
    user: String,
    platform: String,
    arch: String,
    project_root: String,
    project_name: String,
    data_dir: String,
}

#[tauri::command]
pub fn ct_init(st: State<AppState>) -> InitInfo {
    let root = st.root();
    InitInfo {
        hostname: crate::telemetry::hostname(),
        user: std::env::var("USER").or_else(|_| std::env::var("USERNAME")).unwrap_or_default(),
        platform: format!("{} {}", std::env::consts::OS, crate::telemetry::read_trim("/proc/sys/kernel/osrelease")),
        arch: std::env::consts::ARCH.into(),
        project_name: root.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| root.display().to_string()),
        project_root: root.display().to_string(),
        data_dir: st.data_dir.display().to_string(),
    }
}

#[derive(Serialize)]
pub struct FsEntry {
    name: String,
    path: String,
    dir: bool,
}

#[tauri::command]
pub fn ct_read_dir(st: State<AppState>, dir: String) -> Res<Vec<FsEntry>> {
    let root = st.root();
    let full = inside(&root, if dir.is_empty() { "." } else { &dir })?;
    let mut out: Vec<FsEntry> = std::fs::read_dir(&full)
        .map_err(err)?
        .filter_map(|e| e.ok())
        .filter(|e| !matches!(e.file_name().to_str(), Some(".git" | "node_modules" | "target" | "dist")))
        .map(|e| {
            let p = e.path();
            FsEntry {
                name: e.file_name().to_string_lossy().into_owned(),
                path: p.strip_prefix(&root).unwrap_or(&p).to_string_lossy().replace('\\', "/"),
                dir: e.file_type().map(|t| t.is_dir()).unwrap_or(false),
            }
        })
        .collect();
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileData {
    content: String,
    mtime_ms: f64,
    read_only: bool,
    /// Remote files: who answered (see IDENTITY_SH), checked again before every save.
    #[serde(skip_serializing_if = "Option::is_none")]
    identity: Option<String>,
}

#[tauri::command]
pub fn ct_read_file(st: State<AppState>, file: String) -> Res<FileData> {
    let full = inside(&st.root(), &file)?;
    let meta = std::fs::metadata(&full).map_err(err)?;
    if meta.len() > MAX_FILE {
        return Err("file too large for the editor (4 MiB limit)".into());
    }
    let content = String::from_utf8(std::fs::read(&full).map_err(err)?).map_err(|_| "file is not UTF-8 text".to_string())?;
    Ok(FileData { content, mtime_ms: mtime_ms(&full)?, read_only: meta.permissions().readonly(), identity: None })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    mtime_ms: f64,
}

#[tauri::command]
pub fn ct_write_file(st: State<AppState>, file: String, content: String, expect_mtime_ms: f64) -> Res<Saved> {
    let full = inside(&st.root(), &file)?;
    let meta = std::fs::metadata(&full).map_err(err)?;
    if expect_mtime_ms > 0.0 && (mtime_ms(&full)? - expect_mtime_ms).abs() > 1.0 {
        return Err("file changed on disk since it was opened; reopen it before saving".into());
    }
    let tmp = full.with_file_name(format!(
        ".{}.crossterm-tmp-{}",
        full.file_name().unwrap_or_default().to_string_lossy(),
        std::process::id()
    ));
    std::fs::write(&tmp, content.as_bytes()).map_err(err)?;
    std::fs::set_permissions(&tmp, meta.permissions()).map_err(err)?;
    std::fs::rename(&tmp, &full).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        err(e)
    })?;
    Ok(Saved { mtime_ms: mtime_ms(&full)? })
}

#[derive(Serialize)]
pub struct GitInfo {
    branch: String,
    changed: usize,
}

#[tauri::command]
pub fn ct_git(st: State<AppState>) -> Option<GitInfo> {
    let root = st.root();
    let run = |args: &[&str]| {
        let mut c = Command::new("git");
        crate::clean_command(&mut c);
        c.arg("-C")
            .arg(&root)
            .args(args)
            .stdin(Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
    };
    let branch = run(&["rev-parse", "--abbrev-ref", "HEAD"])?.trim().to_string();
    let changed = run(&["status", "--porcelain"])?.lines().filter(|l| !l.is_empty()).count();
    Some(GitInfo { branch, changed })
}

// ---------- remote (SSH) ----------

fn remote_path_ok(p: &str) -> Res<()> {
    if p.is_empty() || p.len() > 4096 || p.contains(['\0', '\n', '\r']) {
        return Err("invalid remote path".into());
    }
    Ok(())
}

/// Run a script on the target over the existing master connection.
pub fn remote_exec(st: &AppState, target: &str, script: &str, stdin: Option<Vec<u8>>, secs: u64) -> Res<(i32, Vec<u8>, String)> {
    let (cfg, name) = ssh_for(st, target)?;
    #[cfg(windows)]
    {
        let command = format!("sh -c {}", sq(script));
        return match crate::sessions::live(st, &cfg) {
            crate::sessions::Live::Yes(c) => crate::winssh::exec_wait(c, command, stdin, secs),
            crate::sessions::Live::External => Err(format!("{name} uses SSH settings (such as ProxyCommand or port forwarding) that CrossTerm leaves to Windows' ssh, which cannot share its connection for files and metrics.")),
            crate::sessions::Live::No => Err(format!("No open SSH session to {name}. Connect a terminal first; it handles the login.")),
        };
    }
    #[cfg(not(windows))]
    {
    if !master_alive(&cfg, &st.control_dir) {
        return Err(format!("No open SSH session to {name}. Connect a terminal first; it handles the login."));
    }
    let mut cmd = Command::new(crate::platform::ssh_program());
    // Always POSIX sh, whatever the login shell is (bash, fish, BusyBox ash...).
    cmd.args(ssh_args(&cfg, &st.control_dir, false)?).arg(format!("sh -c {}", sq(script)));
    crate::run_with_timeout(cmd, stdin, secs)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteListing {
    /// Absolute directory that was listed.
    dir: String,
    entries: Vec<RemoteEntry>,
}

#[derive(Serialize)]
pub struct RemoteEntry {
    name: String,
    path: String,
    dir: bool,
}

fn remote_list(st: &AppState, target: String, dir: String) -> Res<RemoteListing> {
    let dir = if dir.is_empty() { ".".to_string() } else { dir };
    remote_path_ok(&dir)?;
    // Glob over visible and dot entries; print type and name per line.
    let script = format!(
        "cd -- {} || exit 3; pwd; for f in * .[!.]* ..?*; do [ -e \"$f\" ] || [ -L \"$f\" ] || continue; \
         if [ -d \"$f\" ]; then printf 'd\\t%s\\n' \"$f\"; else printf 'f\\t%s\\n' \"$f\"; fi; done",
        sq(&dir)
    );
    let (code, out, e) = remote_exec(st, &target, &script, None, 20)?;
    if code != 0 {
        return Err(format!("cannot list {dir}: {}", e.trim()));
    }
    let text = String::from_utf8_lossy(&out);
    let mut lines = text.lines();
    let abs = lines.next().unwrap_or("/").to_string();
    let mut entries: Vec<RemoteEntry> = lines
        .filter_map(|l| l.split_once('\t'))
        .map(|(t, name)| RemoteEntry {
            name: name.to_string(),
            path: if abs == "/" { format!("/{name}") } else { format!("{abs}/{name}") },
            dir: t == "d",
        })
        .collect();
    entries.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(RemoteListing { dir: abs, entries })
}

/// Prints one line naming the machine that answered: host name, machine-id
/// and the lowest MAC address. Devices cloned from one image can share a host
/// name and even a machine-id; their MACs still differ.
const IDENTITY_SH: &str = "id_h=$(uname -n 2>/dev/null || hostname); id_m=$(head -c 32 /etc/machine-id 2>/dev/null); \
     id_a=$(for a in /sys/class/net/*/address; do v=$(cat \"$a\" 2>/dev/null); case \"$v\" in ''|00:00:00:00:00:00) ;; *) echo \"$v\";; esac; done | sort | head -n 1); \
     ident=\"$id_h|$id_m|$id_a\"";

/// Error prefixes the editor recognises to offer the right choices.
const CONFLICT: &str = "CONFLICT: ";
const WRONG_DEVICE: &str = "WRONG_DEVICE: ";

fn remote_read(st: &AppState, target: String, file: String) -> Res<FileData> {
    remote_path_ok(&file)?;
    let p = sq(&file);
    let script = format!(
        "[ -f {p} ] || {{ echo 'not a regular file' >&2; exit 3; }}; s=$(wc -c < {p}) || exit 4; \
         [ \"$s\" -le {MAX_FILE} ] || {{ echo 'file too large for the editor (4 MiB limit)' >&2; exit 5; }}; \
         {IDENTITY_SH}; printf '%s\\n' \"$ident\"; \
         m=$(date -r {p} +%s 2>/dev/null || stat -c %Y {p}); w=0; [ -w {p} ] && w=1; echo \"$m $w\"; cat -- {p}"
    );
    let (code, out, e) = remote_exec(st, &target, &script, None, 30)?;
    if code != 0 {
        return Err(e.trim().to_string());
    }
    let (ident, rest) = split_line(&out)?;
    let (head, body) = split_line(rest)?;
    let mut it = head.split_whitespace();
    let mtime: f64 = it.next().and_then(|m| m.parse().ok()).unwrap_or(0.0);
    let writable = it.next() == Some("1");
    let content = String::from_utf8(body.to_vec()).map_err(|_| "file is not UTF-8 text".to_string())?;
    Ok(FileData { content, mtime_ms: mtime * 1000.0, read_only: !writable, identity: Some(ident) })
}

fn split_line(b: &[u8]) -> Res<(String, &[u8])> {
    let nl = b.iter().position(|c| *c == b'\n').ok_or("unexpected reply")?;
    Ok((String::from_utf8_lossy(&b[..nl]).to_string(), &b[nl + 1..]))
}

/// Shell test that stops with WRONG_DEVICE unless the same machine answers.
fn identity_guard(expect: &Option<String>) -> String {
    match expect {
        Some(id) if !id.is_empty() => format!(
            "{IDENTITY_SH}; [ \"$ident\" = {} ] || {{ echo '{WRONG_DEVICE}a different device answered for this connection; the file was not saved' >&2; exit 7; }}; ",
            sq(id)
        ),
        _ => String::new(),
    }
}

/// Conflict-checked remote save on the file's own connection: refuse if a
/// different machine answers, or (unless `force`) if the file changed since
/// it was read; write a sibling temp file with the same mode, then rename over.
fn remote_write(st: &AppState, target: String, file: String, content: String, expect_mtime_ms: f64, expect_identity: Option<String>, force: bool) -> Res<Saved> {
    remote_path_ok(&file)?;
    let p = sq(&file);
    let tmp = sq(&format!("{file}.ct2tmp"));
    let expect = (expect_mtime_ms / 1000.0).round() as i64;
    let guard = identity_guard(&expect_identity);
    let check = if force {
        String::new()
    } else {
        format!(
            "m=$(date -r {p} +%s 2>/dev/null || stat -c %Y {p}) || {{ echo '{CONFLICT}the file is gone from the device' >&2; exit 4; }}; \
             [ \"$m\" = '{expect}' ] || {{ echo '{CONFLICT}the file changed on the device since it was opened' >&2; exit 4; }}; "
        )
    };
    let script = format!(
        "{guard}{check}\
         cat > {tmp} || {{ rm -f {tmp}; echo 'cannot write (read-only filesystem or no permission)' >&2; exit 5; }}; \
         mode=$(stat -c %a {p} 2>/dev/null) && chmod \"$mode\" {tmp}; \
         mv -f {tmp} {p} || {{ rm -f {tmp}; exit 6; }}; date -r {p} +%s 2>/dev/null || stat -c %Y {p}"
    );
    let (code, out, e) = remote_exec(st, &target, &script, Some(content.into_bytes()), 60)?;
    if code != 0 {
        return Err(e.trim().to_string());
    }
    let m: f64 = String::from_utf8_lossy(&out).trim().parse().unwrap_or(0.0);
    Ok(Saved { mtime_ms: m * 1000.0 })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStat {
    identity: String,
    exists: bool,
    mtime_ms: f64,
}

/// Who answers for this connection, and the file's modification time (if a file is given).
fn remote_stat(st: &AppState, target: String, file: String) -> Res<RemoteStat> {
    let tail = if file.is_empty() {
        "echo".to_string()
    } else {
        remote_path_ok(&file)?;
        let p = sq(&file);
        format!("if [ -e {p} ]; then date -r {p} +%s 2>/dev/null || stat -c %Y {p}; else echo none; fi")
    };
    let script = format!("{IDENTITY_SH}; printf '%s\\n' \"$ident\"; {tail}");
    let (code, out, e) = remote_exec(st, &target, &script, None, 20)?;
    if code != 0 {
        return Err(e.trim().to_string());
    }
    let (identity, rest) = split_line(&out)?;
    let m = String::from_utf8_lossy(rest).trim().to_string();
    Ok(RemoteStat { identity, exists: m != "none", mtime_ms: m.parse::<f64>().unwrap_or(0.0) * 1000.0 })
}

/// Script for one file operation. Nothing is overwritten, and folders are only
/// removed when empty: a mistaken click must not wipe a device's directory.
fn op_script(op: &str, path: &str, to: &str) -> Res<String> {
    remote_path_ok(path)?;
    if !path.starts_with('/') || path == "/" {
        return Err("needs an absolute path below /".into());
    }
    let p = sq(path);
    let exists = |q: &str| format!("if [ -e {q} ] || [ -L {q} ]; then echo 'something with that name already exists' >&2; exit 9; fi; ");
    Ok(match op {
        "mkdir" => format!("{}mkdir -- {p}", exists(&p)),
        "touch" => format!("{}: > {p}", exists(&p)),
        "rename" => {
            remote_path_ok(to)?;
            if !to.starts_with('/') || to == "/" {
                return Err("the new name needs an absolute path below /".into());
            }
            let t = sq(to);
            format!("{}mv -- {p} {t}", exists(&t))
        }
        "delete" => format!(
            "if [ -d {p} ] && [ ! -L {p} ]; then rmdir -- {p} 2>/dev/null || {{ echo 'the folder is not empty; CrossTerm only removes empty folders' >&2; exit 8; }}; \
             else rm -f -- {p}; fi"
        ),
        _ => return Err("unknown operation".into()),
    })
}

fn remote_op(st: &AppState, target: String, op: String, path: String, to: String) -> Res<()> {
    let script = op_script(&op, &path, &to)?;
    let (code, _, e) = remote_exec(st, &target, &script, None, 30)?;
    if code != 0 {
        return Err(e.trim().to_string());
    }
    Ok(())
}

const MAX_UPLOAD: u64 = 256 * 1024 * 1024;

/// Copies local files into a remote folder over the session; existing names are skipped.
fn remote_upload(st: &AppState, target: String, dir: String, files: Vec<String>) -> Res<Vec<String>> {
    remote_path_ok(&dir)?;
    let mut done = vec![];
    let mut problems = vec![];
    for f in files {
        let local = Path::new(&f);
        let Some(name) = local.file_name().and_then(|n| n.to_str()) else { continue };
        let size = std::fs::metadata(local).map_err(err)?.len();
        if size > MAX_UPLOAD {
            problems.push(format!("{name}: larger than 256 MiB"));
            continue;
        }
        let dest = if dir.ends_with('/') { format!("{dir}{name}") } else { format!("{dir}/{name}") };
        let (d, t) = (sq(&dest), sq(&format!("{dest}.ct2tmp")));
        let script = format!(
            "if [ -e {d} ] || [ -L {d} ]; then echo 'already exists' >&2; exit 9; fi; \
             cat > {t} || {{ rm -f {t}; echo 'cannot write here' >&2; exit 5; }}; mv -- {t} {d}"
        );
        let bytes = std::fs::read(local).map_err(err)?;
        let secs = 60 + size / (512 * 1024);
        match remote_exec(st, &target, &script, Some(bytes), secs) {
            Ok((0, _, _)) => done.push(name.to_string()),
            Ok((_, _, e)) => problems.push(format!("{name}: {}", e.trim())),
            Err(e) => return Err(e),
        }
    }
    if !problems.is_empty() {
        return Err(format!(
            "{}{}",
            if done.is_empty() { String::new() } else { format!("Uploaded {}. ", done.join(", ")) },
            problems.join("; ")
        ));
    }
    Ok(done)
}

/// Runs a remote round trip off the main thread: they can take seconds.
async fn blocking<T: Send + 'static>(app: tauri::AppHandle, f: impl FnOnce(&AppState) -> Res<T> + Send + 'static) -> Res<T> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || f(&app.state::<AppState>())).await.map_err(err)?
}

#[tauri::command]
pub async fn ct_remote_list(app: tauri::AppHandle, target: String, dir: String) -> Res<RemoteListing> {
    blocking(app, move |st| remote_list(st, target, dir)).await
}

#[tauri::command]
pub async fn ct_remote_read(app: tauri::AppHandle, target: String, file: String) -> Res<FileData> {
    blocking(app, move |st| remote_read(st, target, file)).await
}

#[tauri::command]
pub async fn ct_remote_write(
    app: tauri::AppHandle,
    target: String,
    file: String,
    content: String,
    expect_mtime_ms: f64,
    expect_identity: Option<String>,
    force: Option<bool>,
) -> Res<Saved> {
    blocking(app, move |st| remote_write(st, target, file, content, expect_mtime_ms, expect_identity, force.unwrap_or(false))).await
}

#[tauri::command]
pub async fn ct_remote_stat(app: tauri::AppHandle, target: String, file: String) -> Res<RemoteStat> {
    blocking(app, move |st| remote_stat(st, target, file)).await
}

#[tauri::command]
pub async fn ct_remote_op(app: tauri::AppHandle, target: String, op: String, path: String, to: Option<String>) -> Res<()> {
    blocking(app, move |st| remote_op(st, target, op, path, to.unwrap_or_default())).await
}

#[tauri::command]
pub async fn ct_remote_upload(app: tauri::AppHandle, target: String, dir: String, files: Vec<String>) -> Res<Vec<String>> {
    blocking(app, move |st| remote_upload(st, target, dir, files)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_ops_quote_and_refuse_overwrites() {
        let s = op_script("rename", "/etc/a b", "/etc/it's").unwrap();
        assert!(s.contains("mv -- '/etc/a b' '/etc/it'\\''s'"));
        assert!(s.contains("[ -e '/etc/it'\\''s' ]"), "rename must not overwrite: {s}");
        assert!(op_script("mkdir", "/tmp/x", "").unwrap().contains("[ -e '/tmp/x' ]"));
        // Folders only when empty; never rm -r.
        let d = op_script("delete", "/data", "").unwrap();
        assert!(d.contains("rmdir -- '/data'") && !d.contains("rm -r"));
    }

    #[test]
    fn file_ops_reject_bad_paths() {
        assert!(op_script("delete", "/", "").is_err());
        assert!(op_script("delete", "relative", "").is_err());
        assert!(op_script("touch", "/a\nb", "").is_err());
        assert!(op_script("rename", "/a", "b").is_err());
        assert!(op_script("chmod", "/a", "").is_err());
    }

    /// Runs the real guard under sh: the same machine passes, any other identity stops with 7.
    #[cfg(unix)]
    #[test]
    fn identity_guard_runs_in_sh() {
        let run = |script: String| std::process::Command::new("sh").arg("-c").arg(script).output().unwrap();
        let me = String::from_utf8(run(format!("{IDENTITY_SH}; printf '%s' \"$ident\"")).stdout).unwrap();
        assert!(me.contains('|'), "identity: {me}");
        let ok = run(format!("{}echo saved", identity_guard(&Some(me.clone()))));
        assert_eq!(ok.status.code(), Some(0));
        assert_eq!(String::from_utf8_lossy(&ok.stdout).trim(), "saved");
        let other = run(format!("{}echo saved", identity_guard(&Some(format!("plc-b{me}")))));
        assert_eq!(other.status.code(), Some(7));
        assert!(other.stdout.is_empty() && String::from_utf8_lossy(&other.stderr).starts_with(WRONG_DEVICE));
    }

    #[test]
    fn identity_guard_only_when_known() {
        assert_eq!(identity_guard(&None), "");
        let g = identity_guard(&Some("dev|abc|00:11".into()));
        assert!(g.contains("'dev|abc|00:11'") && g.contains(WRONG_DEVICE));
    }
}
