//! Downloads from a device to this computer over the connection's existing
//! authenticated SSH master: each file is its own channel (`cat` under POSIX
//! sh), so terminals on the same connection keep working while it runs, no
//! credentials are passed on any command line, and devices without an SFTP
//! server (BusyBox) work too.
//!
//! Safety rules:
//! - Two steps: `plan` lists what would be copied (folders are walked on the
//!   device without following symbolic links) and which local names already
//!   exist; the user decides per name; `download` copies with those decisions.
//! - Every local path is built from checked relative parts below the chosen
//!   folder, and the real (canonical) parent folder must still be inside it,
//!   so a crafted remote name or a local symlink cannot write elsewhere.
//! - Bytes go to a temporary `.ct2part` file next to the destination; it only
//!   gets its real name when exactly the size the device announced arrived.
//!   Cancelled, stalled or failed files leave nothing behind.
//! - An existing local file is only replaced when the user chose Overwrite.

use crate::files::{remote_exec, remote_path_ok, UploadEvent, UPLOAD_JOBS};
use crate::sessions::{master_alive, ssh_args, ssh_for};
use crate::{err, sq, AppState, Res};
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tauri::Emitter;

/// No bytes arriving for this long stops a file.
const STALL_SECS: u64 = 60;
/// More entries than this in one download is refused (walk a smaller folder).
const MAX_ITEMS: usize = 50_000;

/// Paths this run downloaded: only these can be opened with the system app.
static DOWNLOADED: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<PathBuf>>> = std::sync::LazyLock::new(Default::default);

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlanItem {
    /// Path below the destination folder, `/`-separated.
    rel: String,
    /// Absolute path on the device.
    remote: String,
    size: u64,
    dir: bool,
    /// Something with this name is already in the destination.
    exists: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    items: Vec<PlanItem>,
    /// Entries left out, with the reason (symbolic links, devices, unreadable folders).
    skipped: Vec<String>,
    total: u64,
    files: usize,
}

/// Walks each root on the device. One record per entry: type, size, path.
/// GNU find prints NUL-terminated records (any file name survives); other
/// finds (BusyBox) fall back to a newline-separated loop. Symbolic links are
/// never followed below a selected folder; a selected link to a file is
/// copied as that file's contents.
fn walk_script(roots: &[String]) -> String {
    let mut s = String::from(
        "if find / -maxdepth 0 -printf '' >/dev/null 2>&1; then G=1; echo G; else G=0; echo B; fi; \
         rec() { if [ $G = 1 ]; then printf '%s\\t%s\\t%s\\000' \"$1\" \"$2\" \"$3\"; else printf '%s\\t%s\\t%s\\n' \"$1\" \"$2\" \"$3\"; fi; }; \
         size() { stat -L -c %s -- \"$1\" 2>/dev/null || wc -c < \"$1\" | tr -d ' '; }; \
         walk() { \
           if [ -L \"$1\" ]; then \
             if [ -d \"$1\" ]; then rec L 0 \"$1\"; elif [ -f \"$1\" ]; then rec f \"$(size \"$1\")\" \"$1\"; else rec o 0 \"$1\"; fi; return; \
           fi; \
           if [ ! -e \"$1\" ]; then echo \"$1: no such file or folder\" >&2; return; fi; \
           if [ $G = 1 ]; then find -P \"$1\" -printf '%y\\t%s\\t%p\\000'; return; fi; \
           find \"$1\" | while IFS= read -r f; do \
             if [ -L \"$f\" ]; then t=l; elif [ -d \"$f\" ]; then t=d; elif [ -f \"$f\" ]; then t=f; else t=o; fi; \
             z=0; [ $t = f ] && z=$(size \"$f\"); rec $t \"$z\" \"$f\"; \
           done; \
         }; ",
    );
    for r in roots {
        s.push_str(&format!("walk {}; ", sq(r)));
    }
    s.push_str("exit 0");
    s
}

/// A relative destination path made only of ordinary names.
fn safe_rel(rel: &str) -> Res<Vec<&str>> {
    let parts: Vec<&str> = rel.split('/').collect();
    if rel.is_empty() || rel.len() > 4096 || parts.len() > 256 {
        return Err(format!("unsafe name: {rel}"));
    }
    for p in &parts {
        let bad = p.is_empty() || *p == "." || *p == ".." || p.contains(['\0', '\\']) || (cfg!(windows) && p.contains([':', '<', '>', '"', '|', '?', '*']));
        if bad {
            return Err(format!("unsafe name: {rel}"));
        }
    }
    Ok(parts)
}

/// Parent folder of an absolute remote path ("/a/b" → "/a").
fn remote_parent(p: &str) -> &str {
    match p.trim_end_matches('/').rfind('/') {
        Some(0) | None => "/",
        Some(i) => &p[..i],
    }
}

/// Turns the device's records into plan items relative to each root's parent.
/// `rename` gives the single selected file another local name (Save As).
fn parse_walk(out: &[u8], roots: &[String], rename: Option<&str>) -> Res<(Vec<PlanItem>, Vec<String>)> {
    let nl = out.iter().position(|c| *c == b'\n').ok_or("unexpected reply from the device")?;
    let sep = if &out[..nl] == b"G" { b'\0' } else { b'\n' };
    let mut items = vec![];
    let mut skipped = vec![];
    for rec in out[nl + 1..].split(|c| *c == sep).filter(|r| !r.is_empty()) {
        let rec = String::from_utf8_lossy(rec);
        let mut it = rec.splitn(3, '\t');
        let (Some(t), Some(z), Some(path)) = (it.next(), it.next(), it.next()) else { continue };
        let Some(root) = roots.iter().find(|r| path == r.as_str() || path.starts_with(&format!("{}/", r.trim_end_matches('/')))) else {
            continue;
        };
        let base = remote_parent(root);
        let tail = if base == "/" { &path[1..] } else { path.get(base.len() + 1..).unwrap_or("") };
        let rel = match rename {
            Some(n) if path == root.as_str() => n.to_string(),
            _ => tail.to_string(),
        };
        if safe_rel(&rel).is_err() {
            skipped.push(format!("{path}: name cannot be used on this computer"));
            continue;
        }
        match t {
            "f" => items.push(PlanItem { rel, remote: path.into(), size: z.trim().parse().unwrap_or(0), dir: false, exists: false }),
            "d" => items.push(PlanItem { rel, remote: path.into(), size: 0, dir: true, exists: false }),
            "l" | "L" => skipped.push(format!("{path}: symbolic link, not followed")),
            _ => skipped.push(format!("{path}: not a regular file (device, pipe or socket)")),
        }
        if items.len() > MAX_ITEMS {
            return Err(format!("more than {MAX_ITEMS} entries; download a smaller folder"));
        }
    }
    Ok((items, skipped))
}

/// Resolves `rel` below `dest` and checks that it really stays there.
fn local_path(dest: &Path, rel: &str) -> Res<PathBuf> {
    let mut p = dest.to_path_buf();
    for part in safe_rel(rel)? {
        p.push(part);
    }
    Ok(p)
}

/// Creates the parent folders of `path` (below `dest`) and confirms, after
/// resolving symbolic links, that the parent is inside `dest`.
fn prepare_parent(dest_real: &Path, path: &Path) -> Res<()> {
    let parent = path.parent().ok_or("bad destination")?;
    std::fs::create_dir_all(parent).map_err(|e| local_err(&e, parent))?;
    let real = std::fs::canonicalize(parent).map_err(err)?;
    if !real.starts_with(dest_real) {
        return Err(format!("{} leads outside the destination folder; skipped", parent.display()));
    }
    Ok(())
}

fn local_err(e: &std::io::Error, at: &Path) -> String {
    match e.raw_os_error() {
        Some(28) => "the disk on this computer is full".into(),
        Some(13) | Some(1) => format!("no permission to write in {}", at.display()),
        Some(30) => "the destination is on a read-only disk".into(),
        _ => format!("{}: {e}", at.display()),
    }
}

fn download_plan(st: &AppState, target: &str, paths: &[String], dest: &str, rename: Option<String>) -> Res<Plan> {
    if paths.is_empty() {
        return Err("nothing selected".into());
    }
    for p in paths {
        remote_path_ok(p)?;
        if !p.starts_with('/') || p.trim_end_matches('/').is_empty() {
            return Err("needs absolute paths below /".into());
        }
    }
    if rename.is_some() && paths.len() != 1 {
        return Err("a new name needs exactly one file".into());
    }
    if let Some(n) = &rename {
        if n.contains('/') {
            return Err("unsafe name".into());
        }
        safe_rel(n)?;
    }
    let roots: Vec<String> = paths.iter().map(|p| p.trim_end_matches('/').to_string()).collect();
    let dest = PathBuf::from(dest);
    if !dest.is_absolute() {
        return Err("the destination must be a full path".into());
    }
    let (code, out, e) = remote_exec(st, target, &walk_script(&roots), None, 120)?;
    if code != 0 {
        return Err(e.trim().to_string());
    }
    let (mut items, mut skipped) = parse_walk(&out, &roots, rename.as_deref())?;
    // Folders the device would not let us read, and roots that are gone.
    skipped.extend(e.lines().filter(|l| !l.trim().is_empty()).map(|l| l.trim().trim_start_matches("find: ").to_string()));
    if items.is_empty() && !skipped.is_empty() {
        return Err(skipped.join("; "));
    }
    for i in items.iter_mut() {
        if let Ok(p) = local_path(&dest, &i.rel) {
            i.exists = !i.dir && std::fs::symlink_metadata(&p).is_ok();
        }
    }
    let total = items.iter().map(|i| i.size).sum();
    let files = items.iter().filter(|i| !i.dir).count();
    Ok(Plan { items, skipped, total, files })
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Want {
    rel: String,
    remote: String,
    #[serde(default)]
    dir: bool,
    /// new | overwrite | rename | skip
    mode: String,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DlResult {
    /// Local paths written.
    done: Vec<String>,
    skipped: Vec<String>,
    failed: Vec<String>,
    cancelled: bool,
    bytes: u64,
}

/// `name (1).ext`, `name (2).ext`, ... the first that does not exist.
fn free_name(p: &Path) -> PathBuf {
    let stem = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = p.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    // Dot files (".bashrc") have no extension in Rust's view: the whole name is the stem.
    for n in 1.. {
        let c = p.with_file_name(format!("{stem} ({n}){ext}"));
        if std::fs::symlink_metadata(&c).is_err() {
            return c;
        }
    }
    unreachable!()
}

enum Got {
    Ok(u64),
    Failed(String),
    Stopped(String),
}

/// The device side of one file: announce its size, then send it.
fn send_script(remote: &str) -> String {
    let p = sq(remote);
    format!(
        "[ -f {p} ] || {{ echo 'not a regular file (or it is gone)' >&2; exit 3; }}; \
         [ -r {p} ] || {{ echo 'no permission to read it on the device' >&2; exit 4; }}; \
         s=$(stat -L -c %s -- {p} 2>/dev/null || wc -c < {p} | tr -d ' ') || exit 5; printf '%s\\n' \"$s\"; exec cat -- {p}"
    )
}

/// Streams one file into `part`. Progress is the bytes written here.
fn fetch_one(app: &tauri::AppHandle, st: &AppState, target: &str, remote: &str, part: &Path, ev: &mut UploadEvent, cancel: &AtomicBool) -> Res<Got> {
    let (cfg, _) = ssh_for(st, target)?;
    let mut cmd = Command::new(crate::platform::ssh_program());
    cmd.args(ssh_args(&cfg, &st.control_dir, false)?).arg(format!("sh -c {}", sq(&send_script(remote))));
    crate::clean_command(&mut cmd);
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(err)?;
    let mut so = child.stdout.take().unwrap();
    let mut se = child.stderr.take().unwrap();
    let (err_tx, err_rx) = std::sync::mpsc::channel::<String>();
    std::thread::spawn(move || {
        let mut s = String::new();
        let _ = se.read_to_string(&mut s);
        let _ = err_tx.send(s);
    });
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(part).map_err(|e| local_err(&e, part))?;
    let got = Arc::new(AtomicU64::new(0));
    let announced = Arc::new(AtomicU64::new(u64::MAX));
    let halt = Arc::new(AtomicBool::new(false));
    // Reader: device → temporary file. Reports a write error (disk full) through the channel.
    let (done_tx, done_rx) = std::sync::mpsc::channel::<Result<(), String>>();
    {
        let (g, a, h, part2) = (got.clone(), announced.clone(), halt.clone(), part.to_path_buf());
        std::thread::spawn(move || {
            let mut buf = vec![0u8; 64 * 1024];
            let mut head = Vec::new();
            let mut have_size = false;
            let r = loop {
                if h.load(Ordering::Relaxed) {
                    break Ok(());
                }
                let n = match so.read(&mut buf) {
                    Ok(0) => break Ok(()),
                    Ok(n) => n,
                    Err(e) => break Err(e.to_string()),
                };
                let mut chunk = &buf[..n];
                if !have_size {
                    // First line: the size the device announced.
                    match chunk.iter().position(|c| *c == b'\n') {
                        Some(i) => {
                            head.extend_from_slice(&chunk[..i]);
                            a.store(String::from_utf8_lossy(&head).trim().parse().unwrap_or(u64::MAX - 1), Ordering::Relaxed);
                            have_size = true;
                            chunk = &chunk[i + 1..];
                        }
                        None => {
                            head.extend_from_slice(chunk);
                            if head.len() > 64 {
                                break Err("unexpected reply from the device".into());
                            }
                            continue;
                        }
                    }
                }
                if let Err(e) = file.write_all(chunk) {
                    break Err(local_err(&e, &part2));
                }
                g.fetch_add(chunk.len() as u64, Ordering::Relaxed);
            };
            let r = r.and_then(|_| file.sync_all().map_err(|e| local_err(&e, &part2)));
            let _ = done_tx.send(r);
        });
    }
    let mut last_change = std::time::Instant::now();
    let mut last_seen = 0u64;
    let mut last_emit = std::time::Instant::now() - std::time::Duration::from_secs(1);
    let mut write_err: Option<String> = None;
    let outcome = loop {
        if let Ok(r) = done_rx.try_recv() {
            // Reader finished (EOF or a local write error).
            if let Err(e) = r {
                write_err = Some(e.clone());
                let _ = child.kill();
                break Got::Failed(e);
            }
            let _ = child.wait();
            break Got::Ok(got.load(Ordering::Relaxed));
        }
        if cancel.load(Ordering::Relaxed) {
            let _ = child.kill();
            break Got::Stopped("cancelled".into());
        }
        let seen = got.load(Ordering::Relaxed);
        if seen != last_seen {
            last_seen = seen;
            last_change = std::time::Instant::now();
        } else if last_change.elapsed().as_secs() >= STALL_SECS {
            let _ = child.kill();
            break Got::Stopped(format!("no data moved for {STALL_SECS} s, stopped"));
        }
        if last_emit.elapsed().as_millis() >= 250 {
            last_emit = std::time::Instant::now();
            let a = announced.load(Ordering::Relaxed);
            if a < u64::MAX - 1 {
                ev.total = a;
            }
            ev.done = seen;
            ev.state = "sending".into();
            let _ = app.emit("transfer-progress", ev.clone());
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    };
    halt.store(true, Ordering::Relaxed);
    let status = child.wait().ok();
    let e = err_rx.recv_timeout(std::time::Duration::from_secs(3)).unwrap_or_default();
    Ok(match outcome {
        Got::Ok(n) => {
            let a = announced.load(Ordering::Relaxed);
            if !status.map(|s| s.success()).unwrap_or(false) || a >= u64::MAX - 1 {
                Got::Failed(match e.trim().lines().last() {
                    Some(l) if !l.is_empty() => l.to_string(),
                    _ => "the connection was lost before it finished; the partial copy is not kept".into(),
                })
            } else if n != a {
                Got::Failed(format!("incomplete: {n} of {a} bytes arrived (the file may have changed while copying); nothing kept"))
            } else {
                Got::Ok(n)
            }
        }
        Got::Failed(m) => Got::Failed(write_err.unwrap_or(m)),
        other => other,
    })
}

fn download(app: tauri::AppHandle, st: &AppState, job: String, target: String, dest: String, wants: Vec<Want>) -> Res<DlResult> {
    crate::valid_id(&job)?;
    let (cfg, name) = ssh_for(st, &target)?;
    if !master_alive(&cfg, &st.control_dir) {
        return Err(format!("No open SSH session to {name}. Connect a terminal first; it handles the login."));
    }
    let dest = PathBuf::from(&dest);
    if !dest.is_absolute() {
        return Err("the destination must be a full path".into());
    }
    std::fs::create_dir_all(&dest).map_err(|e| local_err(&e, &dest))?;
    let dest_real = std::fs::canonicalize(&dest).map_err(err)?;
    let cancel = Arc::new(AtomicBool::new(false));
    UPLOAD_JOBS.lock().unwrap().insert(job.clone(), cancel.clone());
    let mut res = DlResult::default();
    let count = wants.iter().filter(|w| !w.dir).count();
    let mut index = 0;
    let tag: String = job.chars().rev().take(6).collect();
    for w in &wants {
        if w.mode == "skip" {
            res.skipped.push(format!("{}: kept the existing file", w.rel));
            continue;
        }
        if cancel.load(Ordering::Relaxed) {
            res.cancelled = true;
            break;
        }
        let path = match local_path(&dest, &w.rel).and_then(|p| remote_path_ok(&w.remote).map(|_| p)) {
            Ok(p) => p,
            Err(e) => {
                res.failed.push(e);
                continue;
            }
        };
        if w.dir {
            let r = prepare_parent(&dest_real, &path.join("x")).and_then(|_| {
                let real = std::fs::canonicalize(&path).map_err(err)?;
                if real.starts_with(&dest_real) { Ok(()) } else { Err(format!("{} leads outside the destination folder", path.display())) }
            });
            if let Err(e) = r {
                res.failed.push(format!("{}: {e}", w.rel));
            }
            continue;
        }
        index += 1;
        let fname = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let mut ev = UploadEvent { job: job.clone(), file: w.rel.clone(), index, count, done: 0, total: 0, state: "sending".into() };
        let _ = app.emit("transfer-progress", ev.clone());
        if let Err(e) = prepare_parent(&dest_real, &path) {
            res.failed.push(format!("{}: {e}", w.rel));
            continue;
        }
        let part = path.with_file_name(format!("{fname}.{tag}.ct2part"));
        let got = fetch_one(&app, st, &target, &w.remote, &part, &mut ev, &cancel);
        let finish = match got {
            Ok(Got::Ok(n)) => {
                // Only Overwrite replaces an existing name; otherwise a free name is chosen.
                let exists = std::fs::symlink_metadata(&path).is_ok();
                let final_path = if exists && w.mode != "overwrite" { free_name(&path) } else { path.clone() };
                if exists && w.mode == "overwrite" && cfg!(windows) {
                    let _ = std::fs::remove_file(&final_path);
                }
                match std::fs::rename(&part, &final_path) {
                    Ok(()) => {
                        res.bytes += n;
                        DOWNLOADED.lock().unwrap().insert(final_path.clone());
                        res.done.push(final_path.to_string_lossy().into_owned());
                        ev.done = n;
                        ev.total = n;
                        ev.state = "file-done".into();
                        let _ = app.emit("transfer-progress", ev);
                        Ok(())
                    }
                    Err(e) => Err(local_err(&e, &final_path)),
                }
            }
            Ok(Got::Failed(e)) => Err(e),
            Ok(Got::Stopped(e)) => {
                if e == "cancelled" {
                    res.cancelled = true;
                    cancel.store(true, Ordering::Relaxed);
                }
                Err(e)
            }
            Err(e) => Err(e),
        };
        if let Err(e) = finish {
            let _ = std::fs::remove_file(&part);
            if !res.cancelled {
                res.failed.push(format!("{}: {e}", w.rel));
            }
        }
    }
    UPLOAD_JOBS.lock().unwrap().remove(&job);
    Ok(res)
}

#[tauri::command]
pub async fn ct_download_plan(app: tauri::AppHandle, target: String, paths: Vec<String>, dest: String, rename: Option<String>) -> Res<Plan> {
    crate::files::blocking(app, move |st| download_plan(st, &target, &paths, &dest, rename)).await
}

#[tauri::command]
pub async fn ct_download(app: tauri::AppHandle, job: String, target: String, dest: String, items: Vec<Want>) -> Res<DlResult> {
    let handle = app.clone();
    crate::files::blocking(app, move |st| download(handle, st, job, target, dest, items)).await
}

#[tauri::command]
pub fn ct_transfer_cancel(job: String) {
    if let Some(c) = UPLOAD_JOBS.lock().unwrap().get(&job) {
        c.store(true, Ordering::Relaxed);
    }
}

/// Opens a file this run downloaded with the system's app for it. Nothing
/// else can be opened this way: the page cannot ask to run arbitrary files.
#[tauri::command]
pub fn ct_open_download(path: String) -> Res<()> {
    let p = PathBuf::from(&path);
    if !DOWNLOADED.lock().unwrap().contains(&p) {
        return Err("only files downloaded in this session can be opened from here".into());
    }
    if !p.is_file() {
        return Err("the file is no longer there".into());
    }
    system_open(&p)
}

/// Writes text to a file the user picked in a Save dialog ("Save a local
/// copy" of a remote document): temporary file, then rename.
#[tauri::command]
pub fn ct_save_copy(path: String, content: String) -> Res<()> {
    let p = PathBuf::from(&path);
    if !p.is_absolute() || p.is_dir() {
        return Err("choose a file name".into());
    }
    let name = p.file_name().ok_or("choose a file name")?.to_string_lossy().into_owned();
    let tmp = p.with_file_name(format!(".{name}.ct2part"));
    std::fs::write(&tmp, content.as_bytes()).map_err(|e| local_err(&e, &tmp))?;
    std::fs::rename(&tmp, &p).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        local_err(&e, &p)
    })
}

/// Shows a file or folder in the system file manager (never runs it).
#[tauri::command]
pub fn ct_reveal_path(path: String) -> Res<()> {
    let p = std::fs::canonicalize(&path).map_err(|_| "it is no longer there".to_string())?;
    #[allow(unused_variables)]
    let dir = if p.is_dir() { p.clone() } else { p.parent().map(Path::to_path_buf).ok_or("no folder")? };
    #[cfg(target_os = "linux")]
    if !p.is_dir() {
        // Select the file where the file manager supports it.
        let uri = format!("file://{}", p.to_string_lossy().split('/').map(pct).collect::<Vec<_>>().join("/"));
        let mut c = Command::new("dbus-send");
        c.args(["--session", "--print-reply", "--dest=org.freedesktop.FileManager1", "--type=method_call", "/org/freedesktop/FileManager1", "org.freedesktop.FileManager1.ShowItems"])
            .arg(format!("array:string:{uri}"))
            .arg("string:");
        if matches!(crate::run_with_timeout(c, None, 5), Ok((0, _, _))) {
            return Ok(());
        }
    }
    #[cfg(target_os = "windows")]
    {
        // canonicalize gives a \\?\ verbatim path, which Explorer does not accept.
        let shown = p.to_string_lossy();
        let shown = shown.strip_prefix(r"\\?\UNC\").map(|r| format!(r"\\{r}")).unwrap_or_else(|| shown.strip_prefix(r"\\?\").unwrap_or(&shown).to_string());
        let mut c = Command::new("explorer");
        c.arg(format!("/select,{shown}"));
        return c.spawn().map(|_| ()).map_err(err);
    }
    #[cfg(target_os = "macos")]
    {
        return Command::new("open").arg("-R").arg(&p).spawn().map(|_| ()).map_err(err);
    }
    #[allow(unreachable_code)]
    system_open(&dir)
}

#[cfg(target_os = "linux")]
fn pct(s: &str) -> String {
    s.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

fn system_open(p: &Path) -> Res<()> {
    #[cfg(target_os = "android")]
    {
        let _ = p;
        return Err("not available on Android".into());
    }
    #[cfg(target_os = "windows")]
    let mut c = {
        let mut c = Command::new("explorer");
        c.arg(p);
        c
    };
    #[cfg(target_os = "macos")]
    let mut c = {
        let mut c = Command::new("open");
        c.arg(p);
        c
    };
    #[cfg(all(unix, not(target_os = "macos"), not(target_os = "android")))]
    let mut c = {
        let mut c = Command::new("xdg-open");
        c.arg(p);
        c
    };
    #[cfg(not(target_os = "android"))]
    {
        crate::clean_command(&mut c);
        c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().map(|_| ()).map_err(err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rel_paths_cannot_escape() {
        for bad in ["", "..", "../x", "a/../../x", "a//b", "/abs", "a/./b", "a\\..\\b", "x\0y"] {
            assert!(safe_rel(bad).is_err(), "{bad:?} accepted");
        }
        for ok in ["a", ".hidden", "dir/sub/file name.txt", "ünïcødé/файл"] {
            assert!(safe_rel(ok).is_ok(), "{ok:?} refused");
        }
        let d = Path::new("/tmp/dest");
        assert_eq!(local_path(d, "a/b").unwrap(), PathBuf::from("/tmp/dest/a/b"));
    }

    #[test]
    fn walk_records_become_relative_items() {
        let out = b"G\nd\t4096\t/srv/logs\0f\t12\t/srv/logs/a b.txt\0f\t0\t/srv/logs/.empty\0l\t7\t/srv/logs/link\0p\t0\t/srv/logs/fifo\0f\t9\t/etc/x.conf\0";
        let roots = vec!["/srv/logs".to_string(), "/etc/x.conf".to_string()];
        let (items, skipped) = parse_walk(out, &roots, None).unwrap();
        let rels: Vec<_> = items.iter().map(|i| (i.rel.as_str(), i.size, i.dir)).collect();
        assert_eq!(rels, vec![("logs", 0, true), ("logs/a b.txt", 12, false), ("logs/.empty", 0, false), ("x.conf", 9, false)]);
        assert_eq!(skipped.len(), 2);
        // BusyBox: newline records. A root at / has base "/".
        let (items, _) = parse_walk(b"B\nf\t3\t/top.bin\n", &["/top.bin".to_string()], Some("renamed.bin")).unwrap();
        assert_eq!(items[0].rel, "renamed.bin");
        // A record outside every root is ignored.
        let (items, _) = parse_walk(b"B\nf\t3\t/elsewhere/x\n", &["/srv".to_string()], None).unwrap();
        assert!(items.is_empty());
        // "/srv/logsX" is not inside root "/srv/logs".
        let (items, _) = parse_walk(b"B\nf\t3\t/srv/logsX/y\n", &["/srv/logs".to_string()], None).unwrap();
        assert!(items.is_empty());
    }

    #[test]
    fn walk_script_runs_in_sh() {
        let d = std::env::temp_dir().join(format!("ct2-walk-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("sub dir/.hidden")).unwrap();
        std::fs::write(d.join("sub dir/a.txt"), b"hello").unwrap();
        std::fs::write(d.join("sub dir/.hidden/z"), b"").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("/etc", d.join("sub dir/etc-link")).unwrap();
        let root = d.join("sub dir").to_string_lossy().into_owned();
        let out = Command::new("sh").arg("-c").arg(walk_script(&[root.clone()])).output().unwrap();
        let (items, skipped) = parse_walk(&out.stdout, &[root], None).unwrap();
        let mut rels: Vec<_> = items.iter().map(|i| (i.rel.clone(), i.size)).collect();
        rels.sort();
        assert_eq!(rels, vec![("sub dir".into(), 0), ("sub dir/.hidden".into(), 0), ("sub dir/.hidden/z".into(), 0), ("sub dir/a.txt".into(), 5)]);
        assert_eq!(skipped.len(), 1, "{skipped:?}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn send_script_announces_size_then_bytes() {
        let d = std::env::temp_dir().join(format!("ct2-send-{}", std::process::id()));
        std::fs::write(&d, b"abc\ndef").unwrap();
        let out = Command::new("sh").arg("-c").arg(send_script(&d.to_string_lossy())).output().unwrap();
        assert_eq!(out.stdout, b"7\nabc\ndef");
        let out = Command::new("sh").arg("-c").arg(send_script("/nonexistent/ct2")).output().unwrap();
        assert!(!out.status.success());
        let _ = std::fs::remove_file(&d);
    }

    #[test]
    fn free_names_keep_extensions() {
        let d = std::env::temp_dir().join(format!("ct2-free-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("fw.bin"), b"").unwrap();
        assert_eq!(free_name(&d.join("fw.bin")), d.join("fw (1).bin"));
        std::fs::write(d.join(".bashrc"), b"").unwrap();
        assert_eq!(free_name(&d.join(".bashrc")), d.join(".bashrc (1)"));
        let _ = std::fs::remove_dir_all(&d);
    }
}
