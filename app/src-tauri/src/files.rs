//! Project files (local, contained in the project root) and remote files over
//! the user's already-authenticated SSH session. Remote operations never
//! prompt, never install anything and only use POSIX sh + coreutils/BusyBox.

use crate::sessions::{master_alive, ssh_args, ssh_for};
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
}

#[tauri::command]
pub fn ct_read_file(st: State<AppState>, file: String) -> Res<FileData> {
    let full = inside(&st.root(), &file)?;
    let meta = std::fs::metadata(&full).map_err(err)?;
    if meta.len() > MAX_FILE {
        return Err("file too large for the editor (4 MiB limit)".into());
    }
    let content = String::from_utf8(std::fs::read(&full).map_err(err)?).map_err(|_| "file is not UTF-8 text".to_string())?;
    Ok(FileData { content, mtime_ms: mtime_ms(&full)?, read_only: meta.permissions().readonly() })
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
    if !master_alive(&cfg, &st.control_dir) {
        return Err(format!("No open SSH session to {name}. Connect a terminal first; it handles the login."));
    }
    let mut cmd = Command::new("ssh");
    // Always POSIX sh, whatever the login shell is (bash, fish, BusyBox ash...).
    cmd.args(ssh_args(&cfg, &st.control_dir, false)?).arg(format!("sh -c {}", sq(script)));
    crate::run_with_timeout(cmd, stdin, secs)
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

fn remote_read(st: &AppState, target: String, file: String) -> Res<FileData> {
    remote_path_ok(&file)?;
    let p = sq(&file);
    let script = format!(
        "[ -f {p} ] || {{ echo 'not a regular file' >&2; exit 3; }}; s=$(wc -c < {p}) || exit 4; \
         [ \"$s\" -le {MAX_FILE} ] || {{ echo 'file too large for the editor (4 MiB limit)' >&2; exit 5; }}; \
         m=$(date -r {p} +%s 2>/dev/null || stat -c %Y {p}); w=0; [ -w {p} ] && w=1; echo \"$m $w\"; cat -- {p}"
    );
    let (code, out, e) = remote_exec(st, &target, &script, None, 30)?;
    if code != 0 {
        return Err(e.trim().to_string());
    }
    let nl = out.iter().position(|b| *b == b'\n').ok_or("unexpected reply")?;
    let head = String::from_utf8_lossy(&out[..nl]).to_string();
    let mut it = head.split_whitespace();
    let mtime: f64 = it.next().and_then(|m| m.parse().ok()).unwrap_or(0.0);
    let writable = it.next() == Some("1");
    let content = String::from_utf8(out[nl + 1..].to_vec()).map_err(|_| "file is not UTF-8 text".to_string())?;
    Ok(FileData { content, mtime_ms: mtime * 1000.0, read_only: !writable })
}

/// Conflict-checked remote save: refuse if the file changed since it was read,
/// write a sibling temp file with the same mode, then rename over.
fn remote_write(st: &AppState, target: String, file: String, content: String, expect_mtime_ms: f64) -> Res<Saved> {
    remote_path_ok(&file)?;
    let p = sq(&file);
    let tmp = sq(&format!("{file}.ct2tmp"));
    let expect = (expect_mtime_ms / 1000.0).round() as i64;
    let script = format!(
        "m=$(date -r {p} +%s 2>/dev/null || stat -c %Y {p}) || exit 3; \
         [ \"$m\" = '{expect}' ] || {{ echo 'file changed on the device since it was opened; reopen it before saving' >&2; exit 4; }}; \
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

/// Runs off the main thread: remote round trips can take seconds.
#[tauri::command]
pub async fn ct_remote_list(app: tauri::AppHandle, target: String, dir: String) -> Res<RemoteListing> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<AppState>();
        remote_list(&st, target, dir)
    })
    .await
    .map_err(err)?
}

/// Runs off the main thread: remote round trips can take seconds.
#[tauri::command]
pub async fn ct_remote_read(app: tauri::AppHandle, target: String, file: String) -> Res<FileData> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<AppState>();
        remote_read(&st, target, file)
    })
    .await
    .map_err(err)?
}

/// Runs off the main thread: remote round trips can take seconds.
#[tauri::command]
pub async fn ct_remote_write(app: tauri::AppHandle, target: String, file: String, content: String, expect_mtime_ms: f64) -> Res<Saved> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<AppState>();
        remote_write(&st, target, file, content, expect_mtime_ms)
    })
    .await
    .map_err(err)?
}
