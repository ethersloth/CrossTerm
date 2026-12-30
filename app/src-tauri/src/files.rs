//! Project files (local, contained in the project root) and remote files over
//! the user's already-authenticated SSH session. Remote operations never
//! prompt, never install anything and only use POSIX sh + coreutils/BusyBox.

use crate::sessions::ssh_for;
#[cfg(not(windows))]
use crate::sessions::{master_alive, ssh_args};
use crate::{err, inside, sq, AppState, Res};
use serde::Serialize;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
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

pub(crate) fn remote_path_ok(p: &str) -> Res<()> {
    if p.is_empty() || p.len() > 4096 || p.contains(['\0', '\n', '\r']) {
        return Err("invalid remote path".into());
    }
    Ok(())
}

/// Windows: the open terminal's connection to this target, or why there is none.
#[cfg(windows)]
fn shared(st: &AppState, cfg: &crate::profiles::SshCfg, name: &str) -> Res<Arc<crate::winssh::Conn>> {
    use crate::sessions::Live;
    match crate::sessions::live(st, cfg) {
        Live::Yes(c) => Ok(c),
        Live::External => Err(format!("{name} uses SSH settings (such as ProxyCommand or port forwarding) that CrossTerm leaves to Windows' ssh, which cannot share its connection for files and metrics.")),
        Live::No => Err(format!("No open SSH session to {name}. Connect a terminal first; it handles the login.")),
    }
}

/// Fails with a readable reason unless transfers can use an open login.
pub(crate) fn need_session(st: &AppState, target: &str) -> Res<()> {
    let (cfg, name) = ssh_for(st, target)?;
    #[cfg(windows)]
    return shared(st, &cfg, &name).map(|_| ());
    #[cfg(not(windows))]
    {
        if !master_alive(&cfg, &st.control_dir) {
            return Err(format!("No open SSH session to {name}. Connect a terminal first; it handles the login."));
        }
        Ok(())
    }
}

#[cfg(windows)]
pub(crate) type RemoteChild = crate::winssh::Child;
#[cfg(not(windows))]
pub(crate) type RemoteChild = std::process::Child;

/// Start a script on the target with streamed input (`upload`) or output.
pub(crate) fn remote_spawn(st: &AppState, target: &str, script: &str, upload: bool) -> Res<RemoteChild> {
    let (cfg, _name) = ssh_for(st, target)?;
    let command = format!("sh -c {}", sq(script));
    #[cfg(windows)]
    {
        let mut child = crate::winssh::spawn(shared(st, &cfg, &_name)?, command);
        if upload {
            child.stdout = None;
        } else {
            child.stdin = None;
        }
        Ok(child)
    }
    #[cfg(not(windows))]
    {
        let mut cmd = Command::new(crate::platform::ssh_program());
        cmd.args(ssh_args(&cfg, &st.control_dir, false)?).arg(command);
        crate::clean_command(&mut cmd);
        let (i, o) = if upload { (Stdio::piped(), Stdio::null()) } else { (Stdio::null(), Stdio::piped()) };
        cmd.stdin(i).stdout(o).stderr(Stdio::piped()).spawn().map_err(err)
    }
}

/// Run a script on the target over the existing master connection.
pub fn remote_exec(st: &AppState, target: &str, script: &str, stdin: Option<Vec<u8>>, secs: u64) -> Res<(i32, Vec<u8>, String)> {
    let (cfg, name) = ssh_for(st, target)?;
    #[cfg(windows)]
    return crate::winssh::exec_wait(shared(st, &cfg, &name)?, format!("sh -c {}", sq(script)), stdin, secs);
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

/// Lists any folder on this computer for the file browser of a local
/// terminal (absolute paths; empty = the home folder). Listing only: opening
/// files in the editor stays limited to the project folder.
#[tauri::command]
pub fn ct_local_list(dir: String) -> Res<RemoteListing> {
    let base = if dir.is_empty() { crate::home_dir().ok_or("no home folder")? } else { std::path::PathBuf::from(&dir) };
    if !base.is_absolute() {
        return Err("needs a full path".into());
    }
    let abs = std::fs::canonicalize(&base).map_err(|e| format!("cannot open {}: {e}", base.display()))?;
    let mut entries: Vec<RemoteEntry> = std::fs::read_dir(&abs)
        .map_err(|e| format!("cannot list {}: {e}", abs.display()))?
        .filter_map(|e| e.ok())
        .map(|e| {
            let p = e.path();
            RemoteEntry { name: e.file_name().to_string_lossy().into_owned(), dir: p.is_dir(), path: p.to_string_lossy().into_owned() }
        })
        .collect();
    entries.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(RemoteListing { dir: abs.to_string_lossy().into_owned(), entries })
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

const MAX_UPLOAD: u64 = 4 * 1024 * 1024 * 1024;
/// An upload with no bytes arriving for this long is stopped.
const UPLOAD_STALL_SECS: u64 = 60;

/// Cancel flags of running uploads, by job id.
pub(crate) static UPLOAD_JOBS: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<String, Arc<AtomicBool>>>> =
    std::sync::LazyLock::new(Default::default);

/// Progress of one upload or download job, emitted as `transfer-progress`.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UploadEvent {
    pub(crate) job: String,
    /// File being sent (name only), its 1-based position and the file count.
    pub(crate) file: String,
    pub(crate) index: usize,
    pub(crate) count: usize,
    /// Bytes of this file confirmed on the device (downloads: written here), and its size.
    pub(crate) done: u64,
    pub(crate) total: u64,
    /// sending | finishing | file-done | skipped
    pub(crate) state: String,
}

/// Remote side of one file: refuse existing names, write to a temporary
/// name, and only rename it when exactly `size` bytes arrived. Anything else
/// (cancel, dropped connection, full disk) removes the partial file.
pub(crate) fn upload_script(dest: &str, size: u64) -> String {
    let (d, t) = (sq(dest), sq(&format!("{dest}.ct2tmp")));
    format!(
        "if [ -e {d} ] || [ -L {d} ]; then echo 'already exists' >&2; exit 9; fi; \
         trap \"rm -f -- {t}\" HUP INT TERM PIPE; \
         cat > {t} || {{ rm -f {t}; echo 'cannot write here' >&2; exit 5; }}; \
         n=$(wc -c < {t} | tr -d ' '); \
         if [ \"$n\" != \"{size}\" ]; then rm -f {t}; echo \"incomplete: $n of {size} bytes arrived, nothing kept\" >&2; exit 6; fi; \
         mv -- {t} {d}"
    )
}

enum Sent {
    Ok,
    Failed(String),
    Stopped(String),
}

/// Streams one file over the session while polling the device for how much has arrived.
fn upload_one(app: &tauri::AppHandle, st: &AppState, target: &str, local: &Path, dest: &str, ev: &mut UploadEvent, cancel: &AtomicBool) -> Res<Sent> {
    use std::io::{Read, Write};
    use tauri::Emitter;
    let mut child = remote_spawn(st, target, &upload_script(dest, ev.total), true)?;
    let mut stdin = child.stdin.take().unwrap();
    let mut se = child.stderr.take().unwrap();
    // The control master holds these pipes too, so they may stay open after
    // the client is gone: read stderr on a thread and never wait on it for long.
    let (err_tx, err_rx) = std::sync::mpsc::channel::<String>();
    std::thread::spawn(move || {
        let mut s = String::new();
        let _ = se.read_to_string(&mut s);
        let _ = err_tx.send(s);
    });
    // Set when the transfer is stopped: the writer quits at its next chunk.
    let halt = Arc::new(AtomicBool::new(false));
    // Writer: local file → ssh. `written` runs ahead of the network by ssh's buffers.
    let written = Arc::new(AtomicU64::new(0));
    let writer_done = Arc::new(AtomicBool::new(false));
    let mut file = std::fs::File::open(local).map_err(err)?;
    let (w, wd, h) = (written.clone(), writer_done.clone(), halt.clone());
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        while !h.load(Ordering::Relaxed) {
            match file.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if stdin.write_all(&buf[..n]).is_err() {
                        break;
                    }
                    w.fetch_add(n as u64, Ordering::Relaxed);
                }
            }
        }
        drop(stdin); // EOF: the remote cat finishes
        wd.store(true, Ordering::Relaxed);
    });
    // Poller: size of the temporary file on the device = real progress.
    let arrived = Arc::new(AtomicU64::new(0));
    let stop_poll = Arc::new(AtomicBool::new(false));
    {
        let (a, sp, app2, target2) = (arrived.clone(), stop_poll.clone(), app.clone(), target.to_string());
        let probe = format!("wc -c < {} 2>/dev/null || echo 0", sq(&format!("{dest}.ct2tmp")));
        std::thread::spawn(move || {
            use tauri::Manager;
            while !sp.load(Ordering::Relaxed) {
                std::thread::sleep(std::time::Duration::from_millis(1000));
                if sp.load(Ordering::Relaxed) {
                    break;
                }
                if let Ok((0, out, _)) = remote_exec(&app2.state::<AppState>(), &target2, &probe, None, 8) {
                    if let Ok(n) = String::from_utf8_lossy(&out).trim().parse::<u64>() {
                        a.fetch_max(n, Ordering::Relaxed);
                    }
                }
            }
        });
    }
    let mut last_change = std::time::Instant::now();
    let mut last_seen = (0u64, 0u64);
    let mut last_emit = std::time::Instant::now() - std::time::Duration::from_secs(1);
    let outcome = loop {
        if let Some(status) = child.try_wait().map_err(err)? {
            break if status.success() { Sent::Ok } else { Sent::Failed(String::new()) };
        }
        if cancel.load(Ordering::Relaxed) {
            let _ = child.kill();
            break Sent::Stopped("cancelled".into());
        }
        let seen = (written.load(Ordering::Relaxed), arrived.load(Ordering::Relaxed));
        if seen != last_seen {
            last_seen = seen;
            last_change = std::time::Instant::now();
        } else if last_change.elapsed().as_secs() >= UPLOAD_STALL_SECS {
            let _ = child.kill();
            break Sent::Stopped(format!("no data moved for {UPLOAD_STALL_SECS} s, stopped"));
        }
        if last_emit.elapsed().as_millis() >= 250 {
            last_emit = std::time::Instant::now();
            ev.done = seen.1.min(ev.total);
            ev.state = if writer_done.load(Ordering::Relaxed) { "finishing" } else { "sending" }.into();
            let _ = app.emit("transfer-progress", ev.clone());
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    };
    halt.store(true, Ordering::Relaxed);
    stop_poll.store(true, Ordering::Relaxed);
    let _ = child.wait();
    let e = err_rx.recv_timeout(std::time::Duration::from_secs(3)).unwrap_or_default();
    Ok(match outcome {
        Sent::Failed(_) => Sent::Failed(match e.trim().lines().last() {
            Some(l) if !l.is_empty() => l.to_string(),
            // ssh says nothing when the connection drops (keepalive timeout).
            _ => "the connection was lost before it finished; the partial copy is not kept".into(),
        }),
        other => other,
    })
}

/// Copies local files into a remote folder over the session, one at a time,
/// with progress events. Existing names are skipped, never overwritten.
fn remote_upload(app: tauri::AppHandle, st: &AppState, job: String, target: String, dir: String, files: Vec<String>) -> Res<Vec<String>> {
    use tauri::Emitter;
    crate::valid_id(&job)?;
    remote_path_ok(&dir)?;
    need_session(st, &target)?;
    let cancel = Arc::new(AtomicBool::new(false));
    UPLOAD_JOBS.lock().unwrap().insert(job.clone(), cancel.clone());
    let mut done = vec![];
    let mut problems = vec![];
    let count = files.len();
    for (i, f) in files.iter().enumerate() {
        let local = Path::new(f);
        let Some(fname) = local.file_name().and_then(|n| n.to_str()) else { continue };
        let mut ev = UploadEvent { job: job.clone(), file: fname.into(), index: i + 1, count, done: 0, total: 0, state: "sending".into() };
        if cancel.load(Ordering::Relaxed) {
            problems.push(format!("{fname}: cancelled"));
            continue;
        }
        let meta = match std::fs::metadata(local) {
            Ok(m) => m,
            Err(e) => {
                problems.push(format!("{fname}: {e}"));
                continue;
            }
        };
        let skip = if meta.is_dir() {
            Some("folders are not uploaded (files only)")
        } else if !meta.is_file() {
            Some("not a regular file (pipe, device or socket)")
        } else if meta.len() > MAX_UPLOAD {
            Some("larger than 4 GiB")
        } else {
            None
        };
        if let Some(why) = skip {
            problems.push(format!("{fname}: {why}"));
            ev.state = "skipped".into();
            let _ = app.emit("transfer-progress", ev);
            continue;
        }
        ev.total = meta.len();
        let dest = if dir.ends_with('/') { format!("{dir}{fname}") } else { format!("{dir}/{fname}") };
        let r = upload_one(&app, st, &target, local, &dest, &mut ev, &cancel);
        match r {
            Ok(Sent::Ok) => {
                done.push(fname.to_string());
                ev.done = ev.total;
                ev.state = "file-done".into();
                let _ = app.emit("transfer-progress", ev);
            }
            Ok(Sent::Failed(e)) => problems.push(format!("{fname}: {e}")),
            Ok(Sent::Stopped(e)) => {
                problems.push(format!("{fname}: {e}"));
                if e == "cancelled" {
                    // The rest of the batch is cancelled too.
                    cancel.store(true, Ordering::Relaxed);
                }
            }
            Err(e) => problems.push(format!("{fname}: {e}")),
        }
    }
    UPLOAD_JOBS.lock().unwrap().remove(&job);
    if !problems.is_empty() {
        return Err(format!(
            "{}{}",
            if done.is_empty() { String::new() } else { format!("Uploaded {}. ", done.join(", ")) },
            problems.join("; ")
        ));
    }
    Ok(done)
}

#[tauri::command]
pub fn ct_upload_cancel(job: String) {
    if let Some(c) = UPLOAD_JOBS.lock().unwrap().get(&job) {
        c.store(true, Ordering::Relaxed);
    }
}

/// Runs a remote round trip off the main thread: they can take seconds.
pub(crate) async fn blocking<T: Send + 'static>(app: tauri::AppHandle, f: impl FnOnce(&AppState) -> Res<T> + Send + 'static) -> Res<T> {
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
pub async fn ct_remote_upload(app: tauri::AppHandle, job: String, target: String, dir: String, files: Vec<String>) -> Res<Vec<String>> {
    let handle = app.clone();
    blocking(app, move |st| remote_upload(handle, st, job, target, dir, files)).await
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

    /// The upload script under sh: full data is kept, short data and existing names are not.
    #[cfg(unix)]
    #[test]
    fn upload_script_keeps_only_complete_files() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!("ct2-upload-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let dest = dir.join("it's a file.bin").to_string_lossy().to_string();
        let run = |data: &[u8], size: u64| {
            let mut c = std::process::Command::new("sh")
                .arg("-c")
                .arg(upload_script(&dest, size))
                .stdin(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            c.stdin.take().unwrap().write_all(data).unwrap();
            let o = c.wait_with_output().unwrap();
            (o.status.code(), String::from_utf8_lossy(&o.stderr).to_string())
        };
        // Cut short (e.g. connection dropped): nothing kept, no temp file left.
        let (code, e) = run(b"half", 8);
        assert_eq!(code, Some(6), "{e}");
        assert!(!Path::new(&dest).exists() && !Path::new(&format!("{dest}.ct2tmp")).exists());
        // Complete: renamed into place.
        assert_eq!(run(b"complete", 8).0, Some(0));
        assert_eq!(std::fs::read(&dest).unwrap(), b"complete");
        // Existing name: refused, content unchanged.
        let (code, e) = run(b"overwrite", 9);
        assert_eq!(code, Some(9), "{e}");
        assert_eq!(std::fs::read(&dest).unwrap(), b"complete");
        let _ = std::fs::remove_dir_all(&dir);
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
