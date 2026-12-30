//! CrossTerm 2 native backend. The webview never gets a raw shell, filesystem or
//! network bridge: it calls typed `ct_*` commands. This module owns shared
//! state and helpers; features live in the submodules.

mod platform;
mod ai;
mod appearance;
mod copilot;
mod files;
mod download;
mod media;
mod profiles;
mod secrets;
mod sessions;
// Tests also run on Linux, against the real OpenSSH and lrzsz.
#[cfg(any(windows, test))]
#[cfg_attr(not(windows), allow(dead_code))]
mod zmodem;
#[cfg(any(windows, test))]
#[cfg_attr(not(windows), allow(dead_code))]
mod winssh;
mod settings;
mod diag;
mod vpn;
mod keyboard;
mod smb;
mod smb_native;
mod sounds;
mod spotify;
mod telemetry;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, RwLock};
use tauri::Manager;

pub type Res<T> = Result<T, String>;

pub fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

pub struct AppState {
    pub root: RwLock<PathBuf>,
    pub config_dir: PathBuf,
    pub data_dir: PathBuf,
    /// Short private directory for OpenSSH control sockets (path length limits).
    pub control_dir: PathBuf,
    pub sessions: Mutex<HashMap<String, sessions::Session>>,
    pub asks: Mutex<HashMap<String, ai::Ask>>,
    pub cpu_prev: Mutex<HashMap<String, Vec<(u64, u64)>>>,
    pub settings: Mutex<settings::Settings>,
    pub profiles_lock: Mutex<()>,
}

impl AppState {
    pub fn root(&self) -> PathBuf {
        self.root.read().unwrap().clone()
    }
}

/// `canonicalize`, without the `\\?\` prefix Windows adds: shells and many
/// tools do not accept such a path as their working folder.
pub fn canonical(p: &Path) -> std::io::Result<PathBuf> {
    let c = p.canonicalize()?;
    #[cfg(windows)]
    {
        let s = c.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return Ok(PathBuf::from(format!(r"\\{rest}")));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return Ok(PathBuf::from(rest));
        }
    }
    Ok(c)
}

pub fn valid_id(id: &str) -> Res<()> {
    if id.is_empty() || id.len() > 64 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("invalid id".into());
    }
    Ok(())
}

/// Resolve a project-relative path and refuse anything outside the root,
/// including through `..` and symlinks.
pub fn inside(root: &Path, rel: &str) -> Res<PathBuf> {
    let rel_path = Path::new(rel);
    if rel_path.is_absolute()
        || rel_path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::Prefix(_)))
    {
        return Err("path outside project root".into());
    }
    let joined = root.join(rel);
    let real = if joined.exists() { canonical(&joined).map_err(err)? } else { joined };
    if real != root && !real.starts_with(root) {
        return Err("path outside project root".into());
    }
    Ok(real)
}

pub fn home_dir() -> Option<PathBuf> {
    platform::home()
}

/// Split off the longest valid UTF-8 prefix, keeping a trailing partial
/// sequence for the next read.
pub fn take_utf8(pending: &mut Vec<u8>) -> String {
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
    String::from_utf8(std::mem::replace(pending, rest)).unwrap_or_default()
}

/// POSIX shell single-quote for remote command strings.
pub fn sq(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Variables the AppImage runtime injects for CrossTerm's own libraries. User
/// shells and tools must not inherit them (they break git, python, etc.).
const APPIMAGE_VARS: &[&str] = &[
    "APPDIR", "APPIMAGE", "ARGV0", "OWD", "LD_LIBRARY_PATH", "GDK_PIXBUF_MODULE_FILE", "GDK_PIXBUF_MODULEDIR",
    "GIO_MODULE_DIR", "GIO_EXTRA_MODULES", "GSETTINGS_SCHEMA_DIR", "GTK_PATH", "GTK_EXE_PREFIX", "GTK_DATA_PREFIX",
    "GST_PLUGIN_SYSTEM_PATH", "GST_PLUGIN_SYSTEM_PATH_1_0", "PYTHONHOME", "PYTHONPATH", "PERLLIB", "QT_PLUGIN_PATH",
];

/// (vars to remove, vars to set) for child processes.
pub fn child_env() -> (Vec<&'static str>, Vec<(&'static str, String)>) {
    let Some(appdir) = std::env::var_os("APPDIR").map(PathBuf::from) else { return (vec![], vec![]) };
    let strip = |key: &'static str| {
        std::env::var_os(key).map(|v| {
            let kept: Vec<PathBuf> = std::env::split_paths(&v).filter(|p| !p.starts_with(&appdir)).collect();
            (key, std::env::join_paths(kept).map(|j| j.to_string_lossy().into_owned()).unwrap_or_default())
        })
    };
    (APPIMAGE_VARS.to_vec(), ["PATH", "XDG_DATA_DIRS"].into_iter().filter_map(strip).collect())
}

/// A desktop launcher does not give the app the PATH the user's shell has
/// (~/.local/bin, a user-installed Node, …), so CLIs installed there are not
/// found and a system npm is used instead. Ask the login shell for its PATH
/// once at startup and put its entries first. Falls back to common user bin
/// directories when the shell does not answer within a few seconds.
#[cfg(unix)]
fn adopt_login_path() {
    let current = std::env::var_os("PATH").unwrap_or_default();
    let mut dirs: Vec<PathBuf> = vec![];
    if let Some(shell) = std::env::var_os("SHELL").filter(|s| !s.is_empty()) {
        let mut c = Command::new(shell);
        c.args(["-l", "-i", "-c", "printf '\\n__CT_PATH__%s__CT_END__\\n' \"$PATH\""]);
        if let Ok((0, out, _)) = run_with_timeout(c, None, 5) {
            let text = String::from_utf8_lossy(&out);
            if let Some(p) = text.split("__CT_PATH__").nth(1).and_then(|r| r.split("__CT_END__").next()) {
                dirs.extend(std::env::split_paths(p));
            }
        }
    }
    if let Some(h) = home_dir() {
        for d in [".local/bin", ".npm-global/bin", ".cargo/bin"] {
            dirs.push(h.join(d));
        }
    }
    for d in std::env::split_paths(&current) {
        dirs.push(d);
    }
    let mut seen = std::collections::HashSet::new();
    let merged: Vec<PathBuf> = dirs.into_iter().filter(|d| d.is_absolute() && d.is_dir() && seen.insert(d.clone())).collect();
    if let Ok(joined) = std::env::join_paths(merged) {
        std::env::set_var("PATH", joined);
    }
}

pub fn clean_command(cmd: &mut Command) {
    // A GUI program's console children would each open a console window.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let (remove, set) = child_env();
    for k in remove {
        cmd.env_remove(k);
    }
    for (k, v) in set {
        cmd.env(k, v);
    }
}

/// Run a command with a deadline; returns (status code, stdout, stderr).
pub fn run_with_timeout(mut cmd: Command, stdin: Option<Vec<u8>>, secs: u64) -> Res<(i32, Vec<u8>, String)> {
    use std::io::{Read, Write};
    use std::process::Stdio;
    clean_command(&mut cmd);
    let mut child = cmd
        .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(err)?;
    if let Some(data) = stdin {
        let mut si = child.stdin.take().unwrap();
        std::thread::spawn(move || {
            let _ = si.write_all(&data);
        });
    }
    let mut so = child.stdout.take().unwrap();
    let mut se = child.stderr.take().unwrap();
    let out_t = std::thread::spawn(move || {
        let mut v = vec![];
        let _ = so.read_to_end(&mut v);
        v
    });
    let err_t = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = se.read_to_string(&mut s);
        s
    });
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs);
    let status = loop {
        if let Some(st) = child.try_wait().map_err(err)? {
            break st;
        }
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("timed out after {secs}s"));
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    };
    Ok((status.code().unwrap_or(-1), out_t.join().unwrap_or_default(), err_t.join().unwrap_or_default()))
}

fn initial_root(saved: Option<PathBuf>) -> PathBuf {
    let candidate = std::env::var_os("CROSSTERM_PROJECT")
        .map(PathBuf::from)
        .or_else(|| (cfg!(debug_assertions) && !cfg!(target_os = "android")).then(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")))
        // AppImages chdir into their mount point and record the launch dir in $OWD.
        .or_else(|| std::env::var_os("OWD").map(PathBuf::from))
        .or_else(|| {
            std::env::current_dir().ok().filter(|d| {
                d.parent().is_some()
                    && std::env::var_os("APPDIR").is_none_or(|a| !d.starts_with(a))
                    && home_dir().is_none_or(|h| d != &h)
            })
        })
        .or(saved.filter(|p| p.is_dir()))
        .or_else(home_dir)
        .unwrap_or_else(|| PathBuf::from("."));
    canonical(&candidate).unwrap_or(candidate)
}

/// The running app, for code without a handle (opening links on Android).
pub static APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    if let Some(code) = zmodem::helper_main() {
        std::process::exit(code);
    }
    // Before any other thread starts: set_var is not thread-safe.
    #[cfg(unix)]
    adopt_login_path();
    #[cfg(windows)]
    platform::adopt_tool_path();
    let builder = tauri::Builder::default().plugin(tauri_plugin_dialog::init()).plugin(vpn::plugin()).plugin(keyboard::plugin());
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri_plugin_opener::init());
    builder
        .setup(|app| {
            let _ = APP.set(app.handle().clone());
            let config_dir = app.path().app_config_dir()?;
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&config_dir)?;
            std::fs::create_dir_all(&data_dir)?;
            platform::init(data_dir.clone(), app.path().app_cache_dir()?);
            let control_dir = sessions::control_dir()?;
            let settings = settings::load(&config_dir);
            let root = initial_root(settings.project_root.clone().map(PathBuf::from));
            if let Some(dir) = settings.music_dir.as_ref() {
                let _ = app.asset_protocol_scope().allow_directory(dir, true);
            }
            smb::allow_cache(app.handle(), &data_dir);
            app.manage(AppState {
                root: RwLock::new(root),
                config_dir,
                data_dir,
                control_dir,
                sessions: Mutex::new(HashMap::new()),
                asks: Mutex::new(HashMap::new()),
                cpu_prev: Mutex::new(HashMap::new()),
                settings: Mutex::new(settings),
                profiles_lock: Mutex::new(()),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            files::ct_init,
            appearance::ct_custom_themes_load,
            appearance::ct_custom_themes_save,
            appearance::ct_theme_file_read,
            appearance::ct_theme_file_write,
            sounds::ct_sound_packs,
            sounds::ct_sound_pack_import,
            sounds::ct_sound_pack_remove,
            sounds::ct_sound_read,
            spotify::ct_spotify_status,
            spotify::ct_spotify_set_client,
            spotify::ct_spotify_login,
            spotify::ct_spotify_login_cancel,
            spotify::ct_spotify_logout,
            spotify::ct_spotify_open_dashboard,
            spotify::ct_spotify_open_app,
            diag::ct_diag_start,
            diag::ct_diag_stop,
            vpn::ct_vpn_list,
            vpn::ct_vpn_import,
            vpn::ct_vpn_delete,
            vpn::ct_vpn_connect,
            vpn::ct_vpn_disconnect,
            vpn::ct_vpn_status,
            keyboard::ct_hardware_keyboard,
            spotify::ct_spotify_call,
            smb::ct_smb_status,
            smb::ct_smb_shares,
            smb::ct_smb_save,
            smb::ct_smb_use,
            smb::ct_smb_forget,
            smb::ct_smb_scan,
            smb::ct_smb_fetch,
            files::ct_read_dir,
            files::ct_read_file,
            files::ct_write_file,
            files::ct_git,
            files::ct_remote_list,
            files::ct_remote_read,
            files::ct_remote_write,
            files::ct_remote_stat,
            files::ct_remote_op,
            files::ct_remote_upload,
            files::ct_upload_cancel,
            files::ct_local_list,
            download::ct_download_plan,
            download::ct_download,
            download::ct_transfer_cancel,
            download::ct_open_download,
            download::ct_reveal_path,
            download::ct_save_copy,
            settings::ct_settings_get,
            settings::ct_settings_set,
            settings::ct_set_project_root,
            profiles::ct_connections,
            profiles::ct_profiles_list,
            profiles::ct_profile_save,
            profiles::ct_profile_delete,
            profiles::ct_legacy_import,
            profiles::ct_profiles_export,
            profiles::ct_profiles_import,
            profiles::ct_keys_missing,
            profiles::ct_keys_add,
            sessions::ct_session_open,
            sessions::ct_ssh_prewarm,
            sessions::ct_session_write,
            sessions::ct_session_write_bytes,
            sessions::ct_session_resize,
            sessions::ct_session_close,
            sessions::ct_session_cwd,
            sessions::ct_serial_signal,
            sessions::ct_zmodem_send,
            sessions::ct_zmodem_cancel,
            sessions::ct_reset,
            telemetry::ct_sys,
            telemetry::ct_remote_sys,
            ai::ct_ai_providers,
            ai::ct_ai_ask,
            ai::ct_ai_cancel,
            ai::ct_ai_complete,
            ai::ct_ai_set_key,
            ai::ct_ai_accounts,
            copilot::ct_copilot_status,
            copilot::ct_copilot_sign_in,
            copilot::ct_copilot_finish_sign_in,
            copilot::ct_copilot_sign_out,
            copilot::ct_copilot_complete,
            copilot::ct_copilot_accepted,
            copilot::ct_copilot_closed,
            ai::ct_ai_models,
            ai::ct_ai_test,
            media::ct_media_players,
            media::ct_media_control,
            media::ct_media_scan,
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                sessions::close_all(&window.state::<AppState>());
                copilot::shutdown();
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
        let root = canonical(&std::env::temp_dir()).unwrap();
        assert!(inside(&root, "../etc/passwd").is_err());
        assert!(inside(&root, "/etc/passwd").is_err());
        assert!(inside(&root, "a/../../x").is_err());
        assert!(inside(&root, ".").is_ok());
    }

    #[test]
    fn ids_are_restricted() {
        assert!(valid_id("s1abc2").is_ok());
        assert!(valid_id("0b9f1c9e-2d1a-4b1e-9d3f-111111111111").is_ok());
        assert!(valid_id("../x").is_err());
        assert!(valid_id("").is_err());
    }

    #[test]
    fn shell_quote_escapes_single_quotes() {
        assert_eq!(sq("a'b"), "'a'\\''b'");
        assert_eq!(sq("$(rm -rf /)"), "'$(rm -rf /)'");
    }
}
