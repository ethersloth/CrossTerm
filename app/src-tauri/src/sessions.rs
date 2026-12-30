//! Terminal sessions: local PTY, SSH (system OpenSSH in a PTY, sharing one
//! authenticated connection with file/telemetry operations via ControlMaster)
//! and serial ports. Optional per-session logging and ZModem (lrzsz) bridging.

use serialport::SerialPort as _;
use crate::profiles::{self, Profile, SshCfg};
use crate::{err, valid_id, AppState, Res};
use base64::Engine;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

type SharedWriter = Arc<Mutex<Box<dyn Write + Send>>>;

pub enum Backing {
    /// `master` is taken once the child has exited (Windows, see `watch_exit`).
    Pty { master: Option<Box<dyn MasterPty + Send>>, child: Box<dyn Child + Send + Sync> },
    /// `stop` ends the reader thread: a quiet serial port only ever times out,
    /// so without it the thread (and its fd, which holds the port lock) lives on.
    Serial { port: NativePort, stop: Arc<AtomicBool> },
    #[cfg(windows)]
    Ssh(crate::winssh::Session),
}

#[cfg(unix)]
type NativePort = serialport::TTYPort;
#[cfg(windows)]
type NativePort = serialport::COMPort;

/// A running ZModem helper (local rz/sz). While active, session output goes to
/// its stdin instead of the terminal.
pub struct Xfer {
    stdin: ChildStdin,
    child: std::process::Child,
    /// Milliseconds since the epoch of the last byte in either direction.
    last: Arc<AtomicU64>,
}

/// A helper that saw no bytes for this long has lost its peer (for example a
/// remote rz that fell back to YMODEM and exited): end it so the terminal
/// gets its output back.
const XFER_IDLE_MS: u64 = 15_000;

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub struct Session {
    pub backing: Backing,
    pub writer: SharedWriter,
    pub profile_id: Option<String>,
    pub ssh: Option<SshCfg>,
    xfer: Arc<Mutex<Option<Xfer>>>,
}

pub fn default_shell() -> String {
    crate::platform::default_shell()
}

/// Control sockets need a short path (sun_path ≈ 108 bytes) private to the user.
pub fn control_dir() -> Res<PathBuf> {
    let dir = crate::platform::runtime_dir();
    std::fs::create_dir_all(&dir).map_err(err)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).map_err(err)?;
    }
    Ok(dir)
}

fn expand_home(p: &str) -> String {
    match (p.strip_prefix("~/"), crate::home_dir()) {
        (Some(rest), Some(h)) => h.join(rest).display().to_string(),
        _ => p.to_string(),
    }
}

/// A profile's key file that is not on this device makes OpenSSH skip it and
/// fail with a bare "Permission denied (publickey)"; say what is wrong instead.
pub fn missing_key(cfg: &SshCfg) -> Res<()> {
    if cfg.identity_file.is_empty() || Path::new(&expand_home(&cfg.identity_file)).is_file() {
        return Ok(());
    }
    let name = Path::new(&cfg.identity_file).file_name().and_then(|n| n.to_str()).unwrap_or(&cfg.identity_file);
    Err(format!("Key {name} is not on this device. Add it under Connections ⇅ → Keys."))
}

/// OpenSSH argv for a profile. `interactive` sessions own the shared master
/// connection; others reuse it and never prompt.
pub fn ssh_args(cfg: &SshCfg, control: &Path, interactive: bool) -> Res<Vec<String>> {
    profiles::valid_host(&cfg.host)?;
    let mut a: Vec<String> = crate::platform::ssh_platform_args();
    // Windows OpenSSH has no connection sharing: a control path makes it fail.
    let ctl = if cfg!(windows) { "ControlPath=none".to_string() } else { format!("ControlPath={}", control.join("%C").display()) };
    a.extend(["-o".into(), ctl]);
    if interactive && cfg!(windows) {
        a.extend(["-o", "ControlMaster=no", "-o", "ServerAliveInterval=15"].map(String::from));
    } else if interactive {
        a.extend(["-o", "ControlMaster=auto", "-o", "ControlPersist=60", "-o", "ServerAliveInterval=15"].map(String::from));
    } else {
        a.extend(["-o", "ControlMaster=no", "-o", "BatchMode=yes", "-T"].map(String::from));
    }
    if cfg.port != 0 && cfg.port != 22 {
        a.extend(["-p".into(), cfg.port.to_string()]);
    }
    if !cfg.user.is_empty() {
        if cfg.user.starts_with('-') {
            return Err("invalid user".into());
        }
        a.extend(["-l".into(), cfg.user.clone()]);
    }
    if !cfg.identity_file.is_empty() {
        a.extend(["-i".into(), expand_home(&cfg.identity_file)]);
    }
    if !cfg.jump_host.is_empty() {
        profiles::valid_host(&cfg.jump_host)?;
        a.extend(["-J".into(), cfg.jump_host.clone()]);
    }
    a.push("--".into());
    a.push(cfg.host.clone());
    Ok(a)
}

/// Windows: the logged-in connection of an open terminal to this target.
#[cfg(windows)]
pub enum Live {
    Yes(Arc<crate::winssh::Conn>),
    /// Only a terminal run by the system ssh, which cannot share its login.
    External,
    No,
}

#[cfg(windows)]
pub fn live(st: &AppState, cfg: &SshCfg) -> Live {
    let sessions = st.sessions.lock().unwrap();
    let mut found = Live::No;
    for s in sessions.values().filter(|s| s.ssh.as_ref() == Some(cfg)) {
        match &s.backing {
            Backing::Ssh(x) => {
                if let Some(c) = x.conn() {
                    return Live::Yes(c);
                }
            }
            _ => found = Live::External,
        }
    }
    found
}

/// Is there a live authenticated master for this target?
#[cfg(not(windows))]
pub fn master_alive(cfg: &SshCfg, control: &Path) -> bool {
    let Ok(mut args) = ssh_args(cfg, control, false) else { return false };
    // `ssh -O check` must come before the destination.
    let host = args.pop().unwrap();
    args.pop();
    let mut cmd = std::process::Command::new(crate::platform::ssh_program());
    cmd.args(&args).args(["-O", "check", "--", &host]);
    matches!(crate::run_with_timeout(cmd, None, 5), Ok((0, _, _)))
}

/// Prewarm args: a background master that never prompts and never takes a
/// terminal. Same ControlPath as the sessions, so they attach to it.
#[cfg_attr(not(unix), allow(dead_code))]
fn prewarm_args(cfg: &SshCfg, control: &Path) -> Res<Vec<String>> {
    let mut a = ssh_args(cfg, control, false)?;
    let host = a.pop().unwrap();
    a.pop(); // "--"
    for o in ["ControlMaster=no", "BatchMode=yes"] {
        if let Some(i) = a.iter().position(|x| x == o) {
            a.remove(i);
            a.remove(i - 1);
        }
    }
    a.retain(|x| x != "-T");
    a.extend(
        ["-o", "ControlMaster=yes", "-o", "ControlPersist=60", "-o", "ServerAliveInterval=15", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-N", "-f", "--"]
            .map(String::from),
    );
    a.push(host);
    Ok(a)
}

/// Start a connection's shared master outside any terminal, before its first
/// session. A master started by a session's own `ssh` keeps its ProxyCommand
/// or ProxyJump helper in that terminal's process group: closing the tab (or
/// typing `exit`) hangs the helper up and drops every other session and
/// transfer on the connection. Started here, in its own process session, the
/// master outlives whichever tab opened it.
///
/// Never prompts. A host that needs a password, a key passphrase or a host-key
/// answer fails here, and the first terminal becomes the master as before.
/// Returns whether a master is running afterwards.
#[tauri::command]
pub async fn ct_ssh_prewarm(app: AppHandle, kind: String, target: String) -> Res<bool> {
    crate::files::blocking(app, move |st| {
        let cfg = match kind.as_str() {
            "profile" => {
                let p = profiles::find(st, &target)?;
                if p.kind != "ssh" {
                    return Ok(false);
                }
                p.ssh
            }
            "alias" => ssh_for(st, &format!("alias:{target}"))?.0,
            _ => return Ok(false),
        };
        missing_key(&cfg)?;
        prewarm(&cfg, &st.control_dir)
    })
    .await
}

#[cfg(unix)]
fn prewarm(cfg: &SshCfg, control: &Path) -> Res<bool> {
    use std::os::unix::process::CommandExt;
    // One attempt at a time: two masters racing for one socket would leave
    // the loser running as a plain, never-ending -N connection.
    static LOCK: Mutex<()> = Mutex::new(());
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if master_alive(cfg, control) {
        return Ok(true);
    }
    let mut cmd = std::process::Command::new(crate::platform::ssh_program());
    cmd.args(prewarm_args(cfg, control)?);
    crate::clean_command(&mut cmd);
    // -f keeps the master's stdio: none of it may be a pipe we wait on.
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    // SAFETY: setsid is async-signal-safe and touches no Rust state.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = cmd.spawn().map_err(err)?;
    // ssh -f exits once authenticated; the master carries on in the background.
    let end = std::time::Instant::now() + Duration::from_secs(25);
    loop {
        if let Some(st) = child.try_wait().map_err(err)? {
            return Ok(st.success() && master_alive(cfg, control));
        }
        if std::time::Instant::now() > end {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(false);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(not(unix))]
fn prewarm(_cfg: &SshCfg, _control: &Path) -> Res<bool> {
    Ok(false)
}

pub fn ssh_for(st: &AppState, target: &str) -> Res<(SshCfg, String)> {
    if let Some(alias) = target.strip_prefix("alias:") {
        if !profiles::ssh_config_hosts().iter().any(|h| h.alias == alias) {
            return Err("unknown ssh host alias".into());
        }
        return Ok((SshCfg { host: alias.into(), ..Default::default() }, alias.into()));
    }
    let p = profiles::find(st, target)?;
    if p.kind != "ssh" {
        return Err("not an SSH profile".into());
    }
    Ok((p.ssh.clone(), p.name.clone()))
}

fn safe_name(s: &str) -> String {
    s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect()
}

fn open_log(st: &AppState, label: &str) -> Option<Arc<Mutex<File>>> {
    let dir = crate::settings::log_dir(st);
    std::fs::create_dir_all(&dir).ok()?;
    let name = format!("{}-{}.log", safe_name(label), chrono::Local::now().format("%Y%m%d-%H%M%S"));
    let mut opts = std::fs::OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(dir.join(name)).ok().map(|f| Arc::new(Mutex::new(f)))
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct XferEvent {
    state: String,
    detail: String,
}

fn emit_xfer(app: &AppHandle, sid: &str, state: &str, detail: impl Into<String>) {
    let _ = app.emit(&format!("xfer-{sid}"), XferEvent { state: state.into(), detail: detail.into() });
}

/// Debug aid: with CT2_XFER_TRACE=<dir>, both directions of a transfer are
/// appended to <dir>/to-helper.bin and <dir>/to-remote.bin.
fn trace(name: &str, bytes: &[u8]) {
    if let Some(dir) = std::env::var_os("CT2_XFER_TRACE") {
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(Path::new(&dir).join(name)) {
            let _ = f.write_all(bytes);
        }
    }
}

/// ZModem header from the remote: `**\x18B00` = ZRQINIT (remote `sz`, we
/// receive), `**\x18B01` = ZRINIT (remote `rz`, it waits for us to send).
fn find_zmodem(buf: &[u8]) -> Option<(usize, u8)> {
    buf.windows(6).position(|w| &w[..5] == b"**\x18B0" && (w[5] == b'0' || w[5] == b'1')).map(|i| (i, buf[i + 5]))
}

#[allow(clippy::too_many_arguments)]
fn start_helper(
    app: &AppHandle,
    sid: &str,
    program: &str,
    args: &[String],
    cwd: &Path,
    writer: SharedWriter,
    xfer: Arc<Mutex<Option<Xfer>>>,
    label: String,
) -> Res<()> {
    // Windows has no lrzsz: the app itself is the helper (see zmodem.rs).
    #[cfg(windows)]
    let mut cmd = {
        let mut c = std::process::Command::new(std::env::current_exe().map_err(err)?);
        c.args(["--ct-zmodem", program]);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = std::process::Command::new(program);
    crate::clean_command(&mut cmd);
    let mut child = cmd
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| if cfg!(windows) { format!("{program}: {e}") } else { format!("{program}: {e} (install lrzsz)") })?;
    let stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let last = Arc::new(AtomicU64::new(now_ms()));
    *xfer.lock().unwrap() = Some(Xfer { stdin, child, last: last.clone() });
    // Helper → remote.
    let out_last = last.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        while let Ok(n) = stdout.read(&mut buf) {
            if n == 0 {
                break;
            }
            out_last.store(now_ms(), Ordering::Relaxed);
            trace("to-remote.bin", &buf[..n]);
            let mut w = writer.lock().unwrap();
            if w.write_all(&buf[..n]).is_err() {
                break;
            }
            let _ = w.flush();
        }
    });
    let log = Arc::new(Mutex::new(String::new()));
    let log_w = log.clone();
    std::thread::spawn(move || {
        let mut s = String::new();
        let _ = stderr.read_to_string(&mut s);
        *log_w.lock().unwrap() = s;
    });
    // Completion watcher: exit status, or the idle watchdog.
    let app = app.clone();
    let sid = sid.to_string();
    std::thread::spawn(move || {
        let mut idle = false;
        let code = loop {
            {
                let mut g = xfer.lock().unwrap();
                let Some(x) = g.as_mut() else { break -1 };
                match x.child.try_wait() {
                    Ok(Some(st)) => {
                        *g = None;
                        break st.code().unwrap_or(-1);
                    }
                    Err(_) => {
                        *g = None;
                        break -1;
                    }
                    Ok(None) if now_ms().saturating_sub(x.last.load(Ordering::Relaxed)) > XFER_IDLE_MS => {
                        let _ = x.child.kill();
                        let _ = x.child.wait();
                        *g = None;
                        idle = true;
                        break -1;
                    }
                    Ok(None) => {}
                }
            }
            std::thread::sleep(Duration::from_millis(100));
        };
        std::thread::sleep(Duration::from_millis(100));
        let log = log.lock().unwrap().clone();
        let tail: String = log.lines().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
        let (state, note) = match (code, idle) {
            (0, _) => ("done", String::new()),
            (_, true) => ("done", "the remote side went quiet; check the result".to_string()),
            _ => ("failed", tail),
        };
        emit_xfer(&app, &sid, state, format!("{label}\n{note}"));
    });
    Ok(())
}

/// A Windows pseudoconsole stays open after its program exits, so the reader
/// would wait forever. Close it then; the reader drains the last output, sees
/// the end and reports the exit code.
#[cfg(windows)]
fn watch_exit(app: AppHandle, sid: String) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(200));
        let master = {
            let st = app.state::<AppState>();
            let mut sessions = st.sessions.lock().unwrap();
            match sessions.get_mut(&sid).map(|s| &mut s.backing) {
                Some(Backing::Pty { master, child }) => match child.try_wait() {
                    Ok(None) => continue,
                    _ => master.take(),
                },
                _ => return,
            }
        };
        // Outside the lock: closing waits until the reader has drained it.
        drop(master);
        return;
    });
}

/// Reader loop shared by PTY and serial sessions.
#[allow(clippy::too_many_arguments)]
fn pump(
    app: AppHandle,
    sid: String,
    mut reader: Box<dyn Read + Send>,
    log: Option<Arc<Mutex<File>>>,
    binary: bool,
    zmodem: bool,
    writer: SharedWriter,
    xfer: Arc<Mutex<Option<Xfer>>>,
    stop: Option<Arc<AtomicBool>>,
) {
    std::thread::spawn(move || {
        let mut buf = [0u8; 16384];
        let mut pending: Vec<u8> = vec![];
        let data_ev = format!("pty-data-{sid}");
        let raw_ev = format!("serial-data-{sid}");
        loop {
            let n = match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) if e.kind() == std::io::ErrorKind::TimedOut || e.kind() == std::io::ErrorKind::Interrupted => {
                    if stop.as_ref().is_some_and(|f| f.load(Ordering::Relaxed)) {
                        break;
                    }
                    continue;
                }
                Err(_) => break,
            };
            let mut chunk = &buf[..n];
            // Active transfer: bytes belong to the helper, not the screen.
            {
                let mut g = xfer.lock().unwrap();
                if let Some(x) = g.as_mut() {
                    x.last.store(now_ms(), Ordering::Relaxed);
                    trace("to-helper.bin", chunk);
                    let _ = x.stdin.write_all(chunk);
                    continue;
                }
            }
            if let Some(l) = &log {
                let _ = l.lock().unwrap().write_all(chunk);
            }
            if zmodem {
                if let Some((pos, kind)) = find_zmodem(chunk) {
                    let (before, from_header) = chunk.split_at(pos);
                    if !before.is_empty() {
                        pending.extend_from_slice(before);
                        let _ = app.emit(&data_ev, crate::take_utf8(&mut pending));
                    }
                    if kind == b'0' {
                        // Remote sz: receive into the download folder.
                        let st = app.state::<AppState>();
                        let dir = crate::settings::download_dir(&st);
                        let _ = std::fs::create_dir_all(&dir);
                        emit_xfer(&app, &sid, "receiving", dir.display().to_string());
                        match start_helper(&app, &sid, "rz", &["-b".into(), "-E".into()], &dir, writer.clone(), xfer.clone(), dir.display().to_string()) {
                            Ok(()) => {
                                if let Some(x) = xfer.lock().unwrap().as_mut() {
                                    let _ = x.stdin.write_all(from_header);
                                }
                            }
                            Err(e) => emit_xfer(&app, &sid, "failed", e),
                        }
                        continue;
                    } else {
                        emit_xfer(&app, &sid, "upload-request", "");
                        chunk = from_header;
                    }
                }
            }
            if binary {
                let _ = app.emit(&raw_ev, base64::engine::general_purpose::STANDARD.encode(chunk));
            } else {
                pending.extend_from_slice(chunk);
                let text = crate::take_utf8(&mut pending);
                if !text.is_empty() {
                    let _ = app.emit(&data_ev, text);
                }
            }
        }
        let code = {
            let st = app.state::<AppState>();
            let mut sessions = st.sessions.lock().unwrap();
            let code = match sessions.get_mut(&sid).map(|s| &mut s.backing) {
                Some(Backing::Pty { child, .. }) => child.wait().map(|s| s.exit_code() as i64).unwrap_or(-1),
                #[cfg(windows)]
                Some(Backing::Ssh(s)) => s.exit_code(),
                _ => -1,
            };
            sessions.remove(&sid);
            code
        };
        let _ = app.emit(&format!("pty-exit-{sid}"), code);
    });
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenReq {
    sid: String,
    /// local | profile | alias
    kind: String,
    target: String,
    cols: u16,
    rows: u16,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    label: String,
    binary: bool,
    logging: Option<String>,
}

#[tauri::command]
pub fn ct_session_open(app: AppHandle, st: State<AppState>, req: OpenReq) -> Res<Opened> {
    valid_id(&req.sid)?;
    let profile: Option<Profile> = match req.kind.as_str() {
        "profile" => Some(profiles::find(&st, &req.target)?),
        "local" | "alias" | "setup" => None,
        _ => return Err("unknown session kind".into()),
    };
    let setup = if req.kind == "setup" { Some(crate::ai::setup_command(&req.target)?) } else { None };
    let label = profile.as_ref().map(|p| p.name.clone()).unwrap_or_else(|| match req.kind.as_str() {
        "alias" => req.target.clone(),
        "setup" => setup.as_ref().map(|s| s.2.clone()).unwrap_or_default(),
        _ => "Local".into(),
    });
    let log = profile.as_ref().filter(|p| p.log_enabled).and_then(|_| open_log(&st, &label));
    let log_path = log.as_ref().map(|_| crate::settings::log_dir(&st).display().to_string());

    // Serial is not a PTY.
    if let Some(p) = profile.as_ref().filter(|p| p.kind == "serial") {
        let s = &p.serial;
        let port = serialport::new(&s.port, s.baud)
            .data_bits(match s.data_bits {
                5 => serialport::DataBits::Five,
                6 => serialport::DataBits::Six,
                7 => serialport::DataBits::Seven,
                _ => serialport::DataBits::Eight,
            })
            .parity(match s.parity.as_str() {
                "even" => serialport::Parity::Even,
                "odd" => serialport::Parity::Odd,
                _ => serialport::Parity::None,
            })
            .stop_bits(if s.stop_bits == 2 { serialport::StopBits::Two } else { serialport::StopBits::One })
            .flow_control(match s.flow.as_str() {
                "rtscts" => serialport::FlowControl::Hardware,
                "xonxoff" => serialport::FlowControl::Software,
                _ => serialport::FlowControl::None,
            })
            .timeout(Duration::from_millis(200))
            .open_native()
            .map_err(|e| format!("{}: {e}", s.port))?;
        let reader = port.try_clone().map_err(err)?;
        let stop = Arc::new(AtomicBool::new(false));
        let writer: SharedWriter = Arc::new(Mutex::new(Box::new(port.try_clone().map_err(err)?)));
        let xfer = Arc::new(Mutex::new(None));
        st.sessions.lock().unwrap().insert(
            req.sid.clone(),
            Session { backing: Backing::Serial { port, stop: stop.clone() }, writer: writer.clone(), profile_id: Some(p.id.clone()), ssh: None, xfer: xfer.clone() },
        );
        pump(app, req.sid, Box::new(reader), log, true, false, writer, xfer, Some(stop));
        return Ok(Opened { label, binary: true, logging: log_path });
    }

    let root = st.root();
    let (mut cmd, ssh) = match (req.kind.as_str(), profile.as_ref()) {
        ("local", _) => {
            let mut c = CommandBuilder::new(default_shell());
            c.cwd(&root);
            (c, None)
        }
        // AI account setup: a fixed install or sign-in command, run visibly.
        ("setup", _) => {
            let (program, args, _) = setup.clone().ok_or("unknown setup action")?;
            let mut c = CommandBuilder::new(program);
            c.args(args);
            if let Some(h) = crate::home_dir() {
                c.cwd(h);
            }
            (c, None)
        }
        ("profile", Some(p)) if p.kind == "local" => {
            let shell = if p.local.shell.trim().is_empty() { default_shell() } else { p.local.shell.trim().to_string() };
            let mut c = CommandBuilder::new(shell);
            let cwd = if p.local.cwd.is_empty() { root.clone() } else { PathBuf::from(expand_home(&p.local.cwd)) };
            c.cwd(if cwd.is_dir() { cwd } else { root.clone() });
            (c, None)
        }
        _ => {
            let (cfg, _) = match &profile {
                Some(p) => (p.ssh.clone(), p.name.clone()),
                None => ssh_for(&st, &format!("alias:{}", req.target))?,
            };
            missing_key(&cfg)?;
            let mut c = CommandBuilder::new(crate::platform::ssh_program());
            c.args(ssh_args(&cfg, &st.control_dir, true)?);
            if let Some(h) = crate::home_dir() {
                c.cwd(h);
            }
            (c, Some(cfg))
        }
    };
    #[cfg(windows)]
    if let Some(cfg) = &ssh {
        if let Some(plan) = crate::winssh::plan(&ssh_args(cfg, &st.control_dir, true)?)? {
            let (s, reader, writer) = crate::winssh::open(plan, req.cols.max(2), req.rows.max(2));
            let writer: SharedWriter = Arc::new(Mutex::new(writer));
            let xfer = Arc::new(Mutex::new(None));
            st.sessions.lock().unwrap().insert(
                req.sid.clone(),
                Session { backing: Backing::Ssh(s), writer: writer.clone(), profile_id: profile.map(|p| p.id), ssh, xfer: xfer.clone() },
            );
            pump(app, req.sid, reader, log, false, true, writer, xfer, None);
            return Ok(Opened { label, binary: false, logging: log_path });
        }
    }
    let (remove, set) = crate::child_env();
    remove.iter().for_each(|k| cmd.env_remove(k));
    set.into_iter().for_each(|(k, v)| cmd.env(k, v));
    crate::platform::shell_env().into_iter().for_each(|(k, v)| cmd.env(k, v));
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");

    let pair = native_pty_system()
        .openpty(PtySize { rows: req.rows.max(2), cols: req.cols.max(2), pixel_width: 0, pixel_height: 0 })
        .map_err(err)?;
    let child = pair.slave.spawn_command(cmd).map_err(err)?;
    drop(pair.slave);
    let reader = pair.master.try_clone_reader().map_err(err)?;
    let writer: SharedWriter = Arc::new(Mutex::new(pair.master.take_writer().map_err(err)?));
    let xfer = Arc::new(Mutex::new(None));
    st.sessions.lock().unwrap().insert(
        req.sid.clone(),
        Session {
            backing: Backing::Pty { master: Some(pair.master), child },
            writer: writer.clone(),
            profile_id: profile.map(|p| p.id),
            ssh,
            xfer: xfer.clone(),
        },
    );
    #[cfg(windows)]
    watch_exit(app.clone(), req.sid.clone());
    pump(app, req.sid, reader, log, false, cfg!(unix), writer, xfer, None);
    Ok(Opened { label, binary: false, logging: log_path })
}

#[tauri::command]
pub fn ct_session_write(st: State<AppState>, sid: String, data: String) -> Res<()> {
    let w = st.sessions.lock().unwrap().get(&sid).map(|s| s.writer.clone()).ok_or("no such session")?;
    let mut w = w.lock().unwrap();
    w.write_all(data.as_bytes()).map_err(err)?;
    w.flush().map_err(err)
}

/// Raw bytes (serial hex send, binary payloads), base64 encoded.
#[tauri::command]
pub fn ct_session_write_bytes(st: State<AppState>, sid: String, b64: String) -> Res<()> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64.as_bytes()).map_err(err)?;
    let w = st.sessions.lock().unwrap().get(&sid).map(|s| s.writer.clone()).ok_or("no such session")?;
    let mut w = w.lock().unwrap();
    w.write_all(&bytes).map_err(err)?;
    w.flush().map_err(err)
}

#[tauri::command]
pub fn ct_session_resize(st: State<AppState>, sid: String, cols: u16, rows: u16) -> Res<()> {
    let sessions = st.sessions.lock().unwrap();
    match sessions.get(&sid).map(|s| &s.backing) {
        Some(Backing::Pty { master: None, .. }) => Ok(()),
        Some(Backing::Pty { master: Some(master), .. }) => master
            .resize(PtySize { rows: rows.max(2), cols: cols.max(2), pixel_width: 0, pixel_height: 0 })
            .map_err(err),
        Some(Backing::Serial { .. }) => Ok(()),
        #[cfg(windows)]
        Some(Backing::Ssh(s)) => {
            s.resize(cols.max(2), rows.max(2));
            Ok(())
        }
        None => Err("no such session".into()),
    }
}

fn kill_session(s: &mut Session) {
    if let Some(mut x) = s.xfer.lock().unwrap().take() {
        let _ = x.child.kill();
    }
    match &mut s.backing {
        Backing::Pty { child, .. } => {
            let _ = child.kill();
        }
        // The port is opened exclusive (TIOCEXCL). Clear that before the fds
        // close: a virtual port held open by another program keeps the flag,
        // and the next open would fail with "busy".
        Backing::Serial { port, stop } => {
            stop.store(true, Ordering::Relaxed);
            #[cfg(unix)]
            let _ = port.set_exclusive(false);
            #[cfg(windows)]
            let _ = port;
        }
        // Dropping the session ends the connection.
        #[cfg(windows)]
        Backing::Ssh(_) => {}
    }
}

/// Working directory of a local shell, read from the system (Linux /proc).
/// None for SSH and serial sessions: there the local process is `ssh`, and the
/// remote folder is only known when the remote shell reports it.
#[tauri::command]
pub fn ct_session_cwd(st: State<AppState>, sid: String) -> Option<String> {
    let map = st.sessions.lock().unwrap();
    let s = map.get(&sid)?;
    if s.ssh.is_some() {
        return None;
    }
    match &s.backing {
        Backing::Pty { child, .. } => {
            let pid = child.process_id()?;
            std::fs::read_link(format!("/proc/{pid}/cwd")).ok().map(|p| p.display().to_string())
        }
        _ => None,
    }
}

#[tauri::command]
pub fn ct_session_close(st: State<AppState>, sid: String) {
    // Serial sessions have no child to reap; dropping the port ends the reader.
    if let Some(mut s) = st.sessions.lock().unwrap().remove(&sid) {
        kill_session(&mut s);
    }
}

#[tauri::command]
pub fn ct_serial_signal(st: State<AppState>, sid: String, signal: String, on: bool) -> Res<()> {
    let mut sessions = st.sessions.lock().unwrap();
    let Some(Backing::Serial { port, .. }) = sessions.get_mut(&sid).map(|s| &mut s.backing) else {
        return Err("not a serial session".into());
    };
    // Virtual ports (pty, some USB bridges) have no modem lines: say so plainly.
    let lines = |e: serialport::Error| {
        if e.to_string().contains("Not a typewriter") || e.to_string().contains("Inappropriate ioctl") {
            "This port has no modem control lines (DTR/RTS); it is probably a virtual port.".to_string()
        } else {
            e.to_string()
        }
    };
    match signal.as_str() {
        "dtr" => port.write_data_terminal_ready(on).map_err(lines),
        "rts" => port.write_request_to_send(on).map_err(lines),
        "break" => {
            port.set_break().map_err(lines)?;
            std::thread::sleep(Duration::from_millis(250));
            port.clear_break().map_err(lines)
        }
        _ => Err("unknown signal".into()),
    }
}

/// Answer a remote `rz` with local files (chosen by the user in a dialog).
#[tauri::command]
pub fn ct_zmodem_send(app: AppHandle, st: State<AppState>, sid: String, files: Vec<String>) -> Res<()> {
    if files.is_empty() || files.len() > 100 {
        return Err("choose between 1 and 100 files".into());
    }
    for f in &files {
        if !Path::new(f).is_file() {
            return Err(format!("{f} is not a file"));
        }
    }
    let (writer, xfer) = {
        let sessions = st.sessions.lock().unwrap();
        let s = sessions.get(&sid).ok_or("no such session")?;
        (s.writer.clone(), s.xfer.clone())
    };
    if xfer.lock().unwrap().is_some() {
        return Err("a transfer is already running".into());
    }
    emit_xfer(&app, &sid, "sending", files.join("\n"));
    let label = match files.as_slice() {
        [one] => format!("sent {}", Path::new(one).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()),
        many => format!("sent {} files", many.len()),
    };
    let mut args = vec!["-b".to_string(), "--".to_string()];
    args.extend(files);
    start_helper(&app, &sid, "sz", &args, &std::env::temp_dir(), writer, xfer, label)
}

/// Decline or abort: stop the helper and send the ZModem cancel sequence.
#[tauri::command]
pub fn ct_zmodem_cancel(st: State<AppState>, sid: String) -> Res<()> {
    let (writer, xfer) = {
        let sessions = st.sessions.lock().unwrap();
        let s = sessions.get(&sid).ok_or("no such session")?;
        (s.writer.clone(), s.xfer.clone())
    };
    // No helper: the remote rz is waiting for an upload we decline. A helper
    // that recently moved bytes: the remote is mid-transfer. Either way the
    // remote needs the cancel sequence. A helper that went quiet means the
    // remote is probably back at its shell: don't type CANs into it.
    let remote_in_protocol = match xfer.lock().unwrap().take() {
        Some(mut x) => {
            let _ = x.child.kill();
            now_ms().saturating_sub(x.last.load(Ordering::Relaxed)) < 3_000
        }
        None => true,
    };
    if remote_in_protocol {
        let mut w = writer.lock().unwrap();
        w.write_all(&[0x18; 8]).map_err(err)?;
        w.write_all(&[0x08; 8]).map_err(err)?;
        w.flush().map_err(err)?;
    }
    Ok(())
}

pub fn close_all(st: &AppState) {
    for (_, mut s) in st.sessions.lock().unwrap().drain() {
        kill_session(&mut s);
    }
    for (_, c) in st.asks.lock().unwrap().drain() {
        c.stop();
    }
}

/// Sessions belong to a page lifetime: a UI reload ends leftovers.
#[tauri::command]
pub fn ct_reset(st: State<AppState>) {
    close_all(&st);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zmodem_headers_are_detected() {
        assert_eq!(find_zmodem(b"abc**\x18B00000000000000\r"), Some((3, b'0')));
        assert_eq!(find_zmodem(b"**\x18B0100000023be50"), Some((0, b'1')));
        assert_eq!(find_zmodem(b"plain text"), None);
    }

    #[test]
    fn ssh_args_put_host_after_double_dash() {
        let cfg = SshCfg { host: "dev.lan".into(), port: 2222, user: "root".into(), ..Default::default() };
        let w = prewarm_args(&cfg, Path::new("/run/x")).unwrap();
        assert!(w.windows(2).any(|p| p == ["-o", "ControlMaster=yes"]));
        assert!(!w.iter().any(|x| x == "ControlMaster=no" || x == "-T"));
        assert_eq!(&w[w.len() - 4..w.len() - 1], ["-N", "-f", "--"]);
        let a = ssh_args(&cfg, Path::new("/run/x"), false).unwrap();
        assert_eq!(&a[a.len() - 2..], &["--".to_string(), "dev.lan".to_string()]);
        assert!(a.windows(2).any(|w| w[0] == "-p" && w[1] == "2222"));
        assert!(a.contains(&"BatchMode=yes".to_string()));
        let bad = SshCfg { host: "-oProxyCommand=x".into(), ..Default::default() };
        assert!(ssh_args(&bad, Path::new("/run/x"), true).is_err());
        let mut gone = cfg.clone();
        gone.identity_file = "/nonexistent/ct-test/.ssh/work_key".into();
        assert!(missing_key(&gone).unwrap_err().contains("work_key"));
        gone.identity_file.clear();
        assert!(missing_key(&gone).is_ok());
    }
}
