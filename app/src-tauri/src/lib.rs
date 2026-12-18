//! CrossTerm 2 native backend. The webview never gets a raw shell, filesystem or
//! network bridge: it calls these typed commands, which own every PTY, file
//! access and child process. Mirrors app/dev-bridge/plugin.mjs one to one.

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};

const MAX_FILE: u64 = 4 * 1024 * 1024;
const MAX_PROMPT: usize = 200_000;

type Res<T> = Result<T, String>;
fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

struct Pty {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
}

struct AppState {
    root: PathBuf,
    ptys: Mutex<HashMap<String, Pty>>,
    asks: Mutex<HashMap<String, Arc<Mutex<std::process::Child>>>>,
    cpu_prev: Mutex<Option<Vec<(u64, u64)>>>,
}

fn valid_id(id: &str) -> Res<()> {
    if id.is_empty() || id.len() > 64 || !id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err("invalid id".into());
    }
    Ok(())
}

/// Resolve a project-relative path and refuse anything outside the root,
/// including through symlinks.
fn inside(root: &Path, rel: &str) -> Res<PathBuf> {
    let rel_path = Path::new(rel);
    if rel_path.is_absolute()
        || rel_path.components().any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::Prefix(_)))
    {
        return Err("path outside project root".into());
    }
    let joined = root.join(rel);
    let real = if joined.exists() { joined.canonicalize().map_err(err)? } else { joined };
    if real != root && !real.starts_with(root) {
        return Err("path outside project root".into());
    }
    Ok(real)
}

fn mtime_ms(p: &Path) -> Res<f64> {
    let m = std::fs::metadata(p).map_err(err)?.modified().map_err(err)?;
    Ok(m.duration_since(UNIX_EPOCH).map_err(err)?.as_secs_f64() * 1000.0)
}


/// Variables the AppImage runtime injects for CrossTerm's own libraries. User
/// shells and tools must not inherit them (they break git, python, etc.).
const APPIMAGE_VARS: &[&str] = &[
    "APPDIR", "APPIMAGE", "ARGV0", "OWD", "LD_LIBRARY_PATH", "GDK_PIXBUF_MODULE_FILE", "GDK_PIXBUF_MODULEDIR",
    "GIO_MODULE_DIR", "GIO_EXTRA_MODULES", "GSETTINGS_SCHEMA_DIR", "GTK_PATH", "GTK_EXE_PREFIX", "GTK_DATA_PREFIX",
    "GST_PLUGIN_SYSTEM_PATH", "GST_PLUGIN_SYSTEM_PATH_1_0", "PYTHONHOME", "PYTHONPATH", "PERLLIB", "QT_PLUGIN_PATH",
];

/// Returns (vars to remove, vars to set) for child processes.
fn child_env() -> (Vec<&'static str>, Vec<(&'static str, String)>) {
    let Some(appdir) = std::env::var_os("APPDIR").map(PathBuf::from) else { return (vec![], vec![]) };
    let strip = |key: &'static str| {
        std::env::var_os(key).map(|v| {
            let kept: Vec<PathBuf> = std::env::split_paths(&v).filter(|p| !p.starts_with(&appdir)).collect();
            (key, std::env::join_paths(kept).map(|j| j.to_string_lossy().into_owned()).unwrap_or_default())
        })
    };
    (APPIMAGE_VARS.to_vec(), ["PATH", "XDG_DATA_DIRS"].into_iter().filter_map(strip).collect())
}

fn clean_command(cmd: &mut Command) {
    let (remove, set) = child_env();
    remove.iter().for_each(|k| {
        cmd.env_remove(k);
    });
    set.into_iter().for_each(|(k, v)| {
        cmd.env(k, v);
    });
}

fn clean_pty_command(cmd: &mut CommandBuilder) {
    let (remove, set) = child_env();
    remove.iter().for_each(|k| cmd.env_remove(k));
    set.into_iter().for_each(|(k, v)| cmd.env(k, v));
}

// ---------- init / inventory ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InitInfo {
    hostname: String,
    user: String,
    platform: String,
    arch: String,
    project_root: String,
    project_name: String,
}

#[tauri::command]
fn ct_init(st: State<AppState>) -> InitInfo {
    InitInfo {
        hostname: hostname(),
        user: std::env::var("USER").or_else(|_| std::env::var("USERNAME")).unwrap_or_default(),
        platform: format!("{} {}", std::env::consts::OS, read_trim("/proc/sys/kernel/osrelease")),
        arch: std::env::consts::ARCH.into(),
        project_root: st.root.display().to_string(),
        project_name: st.root.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default(),
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SshHost {
    alias: String,
    host_name: String,
    user: String,
}

fn ssh_hosts() -> Vec<SshHost> {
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
                    if alias.contains(['*', '?', '!']) {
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

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from)
}

fn serial_ports() -> Vec<String> {
    #[cfg(unix)]
    {
        let mut v: Vec<String> = std::fs::read_dir("/dev")
            .map(|rd| {
                rd.filter_map(|e| e.ok())
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .filter(|n| {
                        (n.starts_with("ttyUSB") || n.starts_with("ttyACM"))
                            && n[6..].chars().all(|c| c.is_ascii_digit())
                    })
                    .map(|n| format!("/dev/{n}"))
                    .collect()
            })
            .unwrap_or_default();
        v.sort();
        v
    }
    #[cfg(not(unix))]
    {
        vec![]
    }
}

fn default_shell() -> String {
    #[cfg(windows)]
    {
        "powershell.exe".into()
    }
    #[cfg(not(windows))]
    {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into())
    }
}

#[derive(Serialize)]
struct Inventory {
    ssh: Vec<SshHost>,
    serial: Vec<String>,
    shell: String,
}

#[tauri::command]
fn ct_connections() -> Inventory {
    Inventory { ssh: ssh_hosts(), serial: serial_ports(), shell: default_shell() }
}

// ---------- files ----------

#[derive(Serialize)]
struct FsEntry {
    name: String,
    path: String,
    dir: bool,
}

#[tauri::command]
fn ct_read_dir(st: State<AppState>, dir: String) -> Res<Vec<FsEntry>> {
    let full = inside(&st.root, if dir.is_empty() { "." } else { &dir })?;
    let mut out: Vec<FsEntry> = std::fs::read_dir(&full)
        .map_err(err)?
        .filter_map(|e| e.ok())
        .filter(|e| !matches!(e.file_name().to_str(), Some(".git" | "node_modules" | "target" | "dist")))
        .map(|e| {
            let p = e.path();
            FsEntry {
                name: e.file_name().to_string_lossy().into_owned(),
                path: p.strip_prefix(&st.root).unwrap_or(&p).to_string_lossy().replace('\\', "/"),
                dir: e.file_type().map(|t| t.is_dir()).unwrap_or(false),
            }
        })
        .collect();
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FileData {
    content: String,
    mtime_ms: f64,
}

#[tauri::command]
fn ct_read_file(st: State<AppState>, file: String) -> Res<FileData> {
    let full = inside(&st.root, &file)?;
    if std::fs::metadata(&full).map_err(err)?.len() > MAX_FILE {
        return Err("file too large for the editor".into());
    }
    let bytes = std::fs::read(&full).map_err(err)?;
    let content = String::from_utf8(bytes).map_err(|_| "file is not UTF-8 text".to_string())?;
    Ok(FileData { content, mtime_ms: mtime_ms(&full)? })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Saved {
    mtime_ms: f64,
}

#[tauri::command]
fn ct_write_file(st: State<AppState>, file: String, content: String, expect_mtime_ms: f64) -> Res<Saved> {
    let full = inside(&st.root, &file)?;
    let meta = std::fs::metadata(&full).map_err(err)?;
    if expect_mtime_ms > 0.0 && (mtime_ms(&full)? - expect_mtime_ms).abs() > 1.0 {
        return Err("file changed on disk since it was opened".into());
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

// ---------- telemetry ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Cpu {
    total: f32,
    cores: Vec<f32>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Mem {
    total: u64,
    available: u64,
    swap_total: u64,
    swap_free: u64,
}
#[derive(Serialize)]
struct Disk {
    total: u64,
    avail: u64,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NetIface {
    name: String,
    rx_bytes: u64,
    tx_bytes: u64,
    state: String,
    addrs: Vec<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SysSnapshot {
    ts: f64,
    hostname: String,
    kernel: String,
    arch: String,
    uptime_sec: u64,
    load: [f64; 3],
    cpu: Option<Cpu>,
    cpu_model: String,
    mem: Mem,
    disk: Disk,
    net: Vec<NetIface>,
    temp_c: Option<f32>,
}

fn oper_state(name: &str) -> String {
    std::fs::read_to_string(format!("/sys/class/net/{name}/operstate"))
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| "unknown".into())
}

fn read_trim(p: &str) -> String {
    std::fs::read_to_string(p).map(|s| s.trim().to_string()).unwrap_or_default()
}

fn hostname() -> String {
    let h = read_trim("/proc/sys/kernel/hostname");
    if h.is_empty() { std::env::var("HOSTNAME").or_else(|_| std::env::var("COMPUTERNAME")).unwrap_or_default() } else { h }
}

/// (idle, total) jiffies for the aggregate line and each core.
fn cpu_times() -> Vec<(u64, u64)> {
    read_trim("/proc/stat")
        .lines()
        .filter(|l| l.starts_with("cpu"))
        .map(|l| {
            let v: Vec<u64> = l.split_whitespace().skip(1).filter_map(|x| x.parse().ok()).collect();
            let idle = v.get(3).copied().unwrap_or(0) + v.get(4).copied().unwrap_or(0);
            (idle, v.iter().sum())
        })
        .collect()
}

fn meminfo() -> Mem {
    let mut m = HashMap::new();
    for l in read_trim("/proc/meminfo").lines() {
        let mut it = l.split_whitespace();
        if let (Some(k), Some(v)) = (it.next(), it.next()) {
            m.insert(k.trim_end_matches(':').to_string(), v.parse::<u64>().unwrap_or(0) * 1024);
        }
    }
    let g = |k: &str| m.get(k).copied().unwrap_or(0);
    Mem { total: g("MemTotal"), available: g("MemAvailable"), swap_total: g("SwapTotal"), swap_free: g("SwapFree") }
}

#[cfg(unix)]
fn disk_root() -> Disk {
    let path = std::ffi::CString::new("/").unwrap();
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(path.as_ptr(), &mut s) } != 0 {
        return Disk { total: 0, avail: 0 };
    }
    let f = s.f_frsize as u64;
    Disk { total: s.f_blocks as u64 * f, avail: s.f_bavail as u64 * f }
}
#[cfg(not(unix))]
fn disk_root() -> Disk {
    Disk { total: 0, avail: 0 }
}

#[cfg(unix)]
fn ipv4_addrs() -> HashMap<String, Vec<String>> {
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut ifap) } != 0 {
        return out;
    }
    let mut cur = ifap;
    while !cur.is_null() {
        let ifa = unsafe { &*cur };
        if !ifa.ifa_addr.is_null() && unsafe { (*ifa.ifa_addr).sa_family } as i32 == libc::AF_INET {
            let name = unsafe { std::ffi::CStr::from_ptr(ifa.ifa_name) }.to_string_lossy().into_owned();
            let sin = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in) };
            let ip = std::net::Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
            let prefix = if ifa.ifa_netmask.is_null() {
                32
            } else {
                let m = unsafe { &*(ifa.ifa_netmask as *const libc::sockaddr_in) };
                u32::from_be(m.sin_addr.s_addr).count_ones()
            };
            out.entry(name).or_default().push(format!("{ip}/{prefix}"));
        }
        cur = ifa.ifa_next;
    }
    unsafe { libc::freeifaddrs(ifap) };
    out
}
#[cfg(not(unix))]
fn ipv4_addrs() -> HashMap<String, Vec<String>> {
    HashMap::new()
}

fn net_ifaces() -> Vec<NetIface> {
    let addrs = ipv4_addrs();
    read_trim("/proc/net/dev")
        .lines()
        .skip(2)
        .filter_map(|l| {
            let (name, rest) = l.split_once(':')?;
            let v: Vec<u64> = rest.split_whitespace().filter_map(|x| x.parse().ok()).collect();
            let name = name.trim().to_string();
            Some(NetIface {
                rx_bytes: *v.first()?,
                tx_bytes: *v.get(8)?,
                state: oper_state(&name),
                addrs: addrs.get(&name).cloned().unwrap_or_default(),
                name,
            })
        })
        .collect()
}

/// CPU temperature: prefer the package sensor (matches `sensors`), then any
/// CPU/SoC zone.
fn temperature() -> Option<f32> {
    let zones: Vec<(String, PathBuf)> = std::fs::read_dir("/sys/class/thermal")
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("thermal_zone")))
        .map(|p| (std::fs::read_to_string(p.join("type")).unwrap_or_default().trim().to_lowercase(), p))
        .collect();
    ["x86_pkg_temp", "cpu", "soc"].iter().find_map(|want| {
        let (_, p) = zones.iter().find(|(k, _)| k.contains(want))?;
        let milli: f32 = std::fs::read_to_string(p.join("temp")).ok()?.trim().parse().ok()?;
        Some(milli / 1000.0)
    })
}

/// Local telemetry from /proc, /sys and statvfs (Linux). Readings that are
/// unavailable stay null/zero and the UI labels them; nothing is invented.
#[tauri::command]
fn ct_sys(st: State<AppState>) -> SysSnapshot {
    let now = cpu_times();
    let cpu = {
        let mut prev = st.cpu_prev.lock().unwrap();
        let pct = prev.as_ref().filter(|p| p.len() == now.len()).map(|p| {
            now.iter()
                .zip(p.iter())
                .map(|((idle, total), (pidle, ptotal))| {
                    let dt = total.saturating_sub(*ptotal);
                    if dt == 0 { 0.0 } else { (1.0 - idle.saturating_sub(*pidle) as f32 / dt as f32).clamp(0.0, 1.0) * 100.0 }
                })
                .collect::<Vec<f32>>()
        });
        *prev = Some(now);
        pct.filter(|v| !v.is_empty()).map(|v| Cpu { total: v[0], cores: v[1..].to_vec() })
    };
    let up = read_trim("/proc/uptime");
    let la: Vec<f64> = read_trim("/proc/loadavg").split_whitespace().take(3).filter_map(|x| x.parse().ok()).collect();
    let model = read_trim("/proc/cpuinfo")
        .lines()
        .find(|l| l.starts_with("model name"))
        .and_then(|l| l.split_once(':'))
        .map(|(_, v)| v.trim().to_string())
        .unwrap_or_default();
    SysSnapshot {
        ts: SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs_f64() * 1000.0,
        hostname: hostname(),
        kernel: read_trim("/proc/sys/kernel/osrelease"),
        arch: std::env::consts::ARCH.into(),
        uptime_sec: up.split_whitespace().next().and_then(|x| x.parse::<f64>().ok()).unwrap_or(0.0) as u64,
        load: [la.first().copied().unwrap_or(0.0), la.get(1).copied().unwrap_or(0.0), la.get(2).copied().unwrap_or(0.0)],
        cpu,
        cpu_model: model,
        mem: meminfo(),
        disk: disk_root(),
        net: net_ifaces(),
        temp_c: temperature(),
    }
}

#[derive(Serialize)]
struct GitInfo {
    branch: String,
    changed: usize,
}

#[tauri::command]
fn ct_git(st: State<AppState>) -> Option<GitInfo> {
    let run = |args: &[&str]| {
        let mut c = Command::new("git");
        clean_command(&mut c);
        c.arg("-C")
            .arg(&st.root)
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

// ---------- AI providers ----------

fn version_of(cmd: &str) -> Option<String> {
    let mut c = Command::new(cmd);
    clean_command(&mut c);
    let out = c.arg("--version").stdin(Stdio::null()).output().ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout).lines().next().map(|s| s.trim().to_string())
}

#[derive(Serialize)]
struct Provider {
    id: &'static str,
    name: &'static str,
    detail: Option<String>,
    available: bool,
}

#[tauri::command]
async fn ct_ai_providers() -> Vec<Provider> {
    let (codex, claude, copilot) = (version_of("codex"), version_of("claude"), version_of("copilot"));
    vec![
        Provider { id: "codex", name: "ChatGPT Codex", available: codex.is_some(), detail: codex },
        Provider { id: "claude", name: "Claude Code", available: claude.is_some(), detail: claude },
        Provider { id: "copilot", name: "GitHub Copilot", available: copilot.is_some(), detail: copilot },
        Provider {
            id: "openai",
            name: "OpenAI API",
            available: false,
            detail: std::env::var("OPENAI_API_KEY").ok().map(|_| "key in environment".into()),
        },
    ]
}

#[derive(Serialize, Clone)]
struct AiDone {
    code: Option<i32>,
    error: Option<String>,
}

/// Runs the user's own installed CLI in a read-only mode. The prompt goes over
/// stdin, never through a shell or argv.
#[tauri::command]
fn ct_ai_ask(app: AppHandle, st: State<AppState>, rid: String, provider: String, prompt: String) -> Res<()> {
    valid_id(&rid)?;
    if prompt.trim().is_empty() || prompt.len() > MAX_PROMPT {
        return Err("empty or oversized prompt".into());
    }
    let mut cmd = match provider.as_str() {
        "claude" => {
            let mut c = Command::new("claude");
            c.args(["-p", "--output-format", "text", "--no-session-persistence", "--tools", "Read,Grep,Glob"]);
            c
        }
        "codex" => {
            let mut c = Command::new("codex");
            c.args(["exec", "--sandbox", "read-only", "--ephemeral", "--skip-git-repo-check", "--color", "never", "-C"])
                .arg(&st.root)
                .arg("-");
            c
        }
        other => return Err(format!("{other} is not connected yet")),
    };
    clean_command(&mut cmd);
    let mut child = cmd
        .current_dir(&st.root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(err)?;
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let child = Arc::new(Mutex::new(child));
    st.asks.lock().unwrap().insert(rid.clone(), child.clone());

    std::thread::spawn(move || {
        let _ = stdin.write_all(prompt.as_bytes());
    });
    let err_buf = Arc::new(Mutex::new(String::new()));
    let eb = err_buf.clone();
    std::thread::spawn(move || {
        let mut s = String::new();
        let _ = stderr.read_to_string(&mut s);
        *eb.lock().unwrap() = s;
    });
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        let mut pending: Vec<u8> = vec![];
        let ev = format!("ai-data-{rid}");
        while let Ok(n) = stdout.read(&mut buf) {
            if n == 0 {
                break;
            }
            pending.extend_from_slice(&buf[..n]);
            let text = take_utf8(&mut pending);
            if !text.is_empty() {
                let _ = app.emit(&ev, text);
            }
        }
        let status = child.lock().unwrap().wait().ok();
        let code = status.and_then(|s| s.code());
        let error = if code == Some(0) {
            None
        } else {
            let e = err_buf.lock().unwrap();
            Some(e.trim().lines().rev().take(3).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n"))
        };
        app.state::<AppState>().asks.lock().unwrap().remove(&rid);
        let _ = app.emit(&format!("ai-done-{rid}"), AiDone { code, error });
    });
    Ok(())
}

#[tauri::command]
fn ct_ai_cancel(st: State<AppState>, rid: String) {
    if let Some(c) = st.asks.lock().unwrap().get(&rid) {
        let _ = c.lock().unwrap().kill();
    }
}

/// Split off the longest valid UTF-8 prefix, keeping a trailing partial
/// sequence for the next read.
fn take_utf8(pending: &mut Vec<u8>) -> String {
    let valid = match std::str::from_utf8(pending) {
        Ok(_) => pending.len(),
        Err(e) if e.error_len().is_none() => e.valid_up_to(),
        Err(_) => {
            let s = String::from_utf8_lossy(pending).into_owned();
            pending.clear();
            return s;
        }
    };
    let rest = pending.split_off(valid);
    let s = String::from_utf8(std::mem::replace(pending, rest)).unwrap_or_default();
    s
}

// ---------- PTY sessions ----------

#[tauri::command]
fn ct_pty_spawn(
    app: AppHandle,
    st: State<AppState>,
    sid: String,
    kind: String,
    target: String,
    cols: u16,
    rows: u16,
) -> Res<()> {
    valid_id(&sid)?;
    let mut cmd = match kind.as_str() {
        "local" => {
            let mut c = CommandBuilder::new(default_shell());
            c.cwd(&st.root);
            c
        }
        "ssh" => {
            if !ssh_hosts().iter().any(|h| h.alias == target) {
                return Err("unknown ssh host alias".into());
            }
            let mut c = CommandBuilder::new("ssh");
            c.args(["--", &target]);
            if let Some(h) = home_dir() {
                c.cwd(h);
            }
            c
        }
        "serial" => return Err("serial sessions arrive in the next milestone".into()),
        _ => return Err("unknown session kind".into()),
    };
    clean_pty_command(&mut cmd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");

    let pair = native_pty_system()
        .openpty(PtySize { rows: rows.max(2), cols: cols.max(2), pixel_width: 0, pixel_height: 0 })
        .map_err(err)?;
    let child = pair.slave.spawn_command(cmd).map_err(err)?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(err)?;
    let writer = pair.master.take_writer().map_err(err)?;
    st.ptys.lock().unwrap().insert(sid.clone(), Pty { master: pair.master, writer, child });

    std::thread::spawn(move || {
        let mut buf = [0u8; 16384];
        let mut pending: Vec<u8> = vec![];
        let ev = format!("pty-data-{sid}");
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    let text = take_utf8(&mut pending);
                    if !text.is_empty() {
                        let _ = app.emit(&ev, text);
                    }
                }
            }
        }
        let code = {
            let st = app.state::<AppState>();
            let mut ptys = st.ptys.lock().unwrap();
            let code = ptys
                .get_mut(&sid)
                .and_then(|p| p.child.wait().ok())
                .map(|s| s.exit_code() as i64)
                .unwrap_or(-1);
            ptys.remove(&sid);
            code
        };
        let _ = app.emit(&format!("pty-exit-{sid}"), code);
    });
    Ok(())
}

#[tauri::command]
fn ct_pty_write(st: State<AppState>, sid: String, data: String) -> Res<()> {
    let mut ptys = st.ptys.lock().unwrap();
    let p = ptys.get_mut(&sid).ok_or("no such session")?;
    p.writer.write_all(data.as_bytes()).map_err(err)?;
    p.writer.flush().map_err(err)
}

#[tauri::command]
fn ct_pty_resize(st: State<AppState>, sid: String, cols: u16, rows: u16) -> Res<()> {
    let ptys = st.ptys.lock().unwrap();
    let p = ptys.get(&sid).ok_or("no such session")?;
    p.master
        .resize(PtySize { rows: rows.max(2), cols: cols.max(2), pixel_width: 0, pixel_height: 0 })
        .map_err(err)
}

/// Called when the UI (re)loads: sessions belong to a page lifetime, so any
/// left over from before a reload are ended rather than orphaned.
#[tauri::command]
fn ct_reset(st: State<AppState>) {
    for (_, mut p) in st.ptys.lock().unwrap().drain() {
        let _ = p.child.kill();
    }
    for (_, c) in st.asks.lock().unwrap().drain() {
        let _ = c.lock().unwrap().kill();
    }
}

#[tauri::command]
fn ct_pty_kill(st: State<AppState>, sid: String) {
    if let Some(p) = st.ptys.lock().unwrap().get_mut(&sid) {
        let _ = p.child.kill();
    }
}

fn project_root() -> PathBuf {
    let candidate = std::env::var_os("CROSSTERM_PROJECT")
        .map(PathBuf::from)
        .or_else(|| {
            // Development: the repository this app lives in.
            cfg!(debug_assertions).then(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.."))
        })
        // Release: the folder it was launched from. AppImages chdir into their
        // mount point and record the original directory in $OWD.
        .or_else(|| std::env::var_os("OWD").map(PathBuf::from))
        .or_else(|| {
            std::env::current_dir()
                .ok()
                .filter(|d| d.parent().is_some() && std::env::var_os("APPDIR").is_none_or(|a| !d.starts_with(a)))
        })
        .or_else(home_dir)
        .unwrap_or_else(|| PathBuf::from("."));
    candidate.canonicalize().unwrap_or(candidate)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState {
            root: project_root(),
            ptys: Mutex::new(HashMap::new()),
            asks: Mutex::new(HashMap::new()),
            cpu_prev: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![
            ct_init,
            ct_connections,
            ct_read_dir,
            ct_read_file,
            ct_write_file,
            ct_sys,
            ct_git,
            ct_ai_providers,
            ct_ai_ask,
            ct_ai_cancel,
            ct_pty_spawn,
            ct_pty_write,
            ct_pty_resize,
            ct_pty_kill,
            ct_reset,
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let st = window.state::<AppState>();
                for p in st.ptys.lock().unwrap().values_mut() {
                    let _ = p.child.kill();
                }
                for c in st.asks.lock().unwrap().values() {
                    let _ = c.lock().unwrap().kill();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running CrossTerm");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_split_keeps_partial_sequence() {
        let mut p = "é".as_bytes()[..1].to_vec();
        assert_eq!(take_utf8(&mut p), "");
        p.extend_from_slice(&"é".as_bytes()[1..]);
        assert_eq!(take_utf8(&mut p), "é");
        assert!(p.is_empty());
    }

    #[test]
    fn paths_outside_root_are_refused() {
        let root = std::env::temp_dir().canonicalize().unwrap();
        assert!(inside(&root, "../etc/passwd").is_err());
        assert!(inside(&root, ".").is_ok());
    }

    #[test]
    fn ids_are_alphanumeric() {
        assert!(valid_id("s1abc2").is_ok());
        assert!(valid_id("../x").is_err());
        assert!(valid_id("").is_err());
    }
}
