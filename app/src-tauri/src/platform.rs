//! What differs on Android: where "home" is, where the bundled OpenSSH client
//! lives, and the options it needs because the platform has no ~/.ssh.
//!
//! Desktop builds use the system `ssh` and the user's own home; every function
//! here is a no-op there.

use std::path::PathBuf;

#[cfg(target_os = "android")]
static DIRS: std::sync::OnceLock<(PathBuf, PathBuf)> = std::sync::OnceLock::new();

/// Android: remember the app's private data and cache folders (called once at
/// startup) and prepare `~/.ssh` plus `~/bin` links to the bundled tools.
#[allow(unused_variables)]
pub fn init(data: PathBuf, cache: PathBuf) {
    #[cfg(target_os = "android")]
    {
        let _ = std::fs::create_dir_all(data.join(".ssh"));
        let _ = std::fs::create_dir_all(&cache);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(data.join(".ssh"), std::fs::Permissions::from_mode(0o700));
        }
        // `ssh` and `ssh-keygen` for the local shell. Android only runs
        // programs from the APK's native-library folder; links to them do.
        if let Some(lib) = native_lib_dir() {
            let bin = data.join("bin");
            let _ = std::fs::create_dir_all(&bin);
            for (name, file) in [("ssh", "libssh.so"), ("ssh-keygen", "libssh_keygen.so")] {
                let link = bin.join(name);
                let _ = std::fs::remove_file(&link);
                let _ = std::os::unix::fs::symlink(lib.join(file), &link);
            }
        }
        let _ = DIRS.set((data, cache));
    }
}

/// The user's home: the app's data folder on Android.
pub fn home() -> Option<PathBuf> {
    #[cfg(target_os = "android")]
    {
        DIRS.get().map(|d| d.0.clone())
    }
    #[cfg(not(target_os = "android"))]
    {
        std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from)
    }
}

/// Where temporary files and SSH control sockets go. Socket paths are limited
/// to ~108 bytes including OpenSSH's 17-character temporary suffix, so the
/// Android folder name is kept to one letter.
pub fn runtime_dir() -> PathBuf {
    #[cfg(target_os = "android")]
    if let Some(d) = DIRS.get() {
        return d.1.join("c");
    }
    std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).unwrap_or_else(std::env::temp_dir).join("ct2-ssh")
}

/// The shell for local terminals when the profile names none.
pub fn default_shell() -> String {
    if cfg!(windows) {
        "powershell.exe".into()
    } else if cfg!(target_os = "android") {
        "/system/bin/sh".into()
    } else {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into())
    }
}

/// The OpenSSH client: the system one, or the copy bundled in the APK.
pub fn ssh_program() -> PathBuf {
    #[cfg(target_os = "android")]
    if let Some(lib) = native_lib_dir() {
        return lib.join("libssh.so");
    }
    PathBuf::from("ssh")
}

/// Options OpenSSH needs on Android, where it cannot find a home directory
/// in the user database: config, known_hosts and default keys in the app's
/// `~/.ssh`. Host key checking stays as configured (ask on first contact,
/// refuse changed keys).
pub fn ssh_platform_args() -> Vec<String> {
    #[cfg(target_os = "android")]
    if let Some(h) = home() {
        let ssh = h.join(".ssh");
        let config = ssh.join("config");
        let mut a = vec!["-F".to_string(), if config.is_file() { config.display().to_string() } else { "none".into() }];
        a.extend(["-o".into(), format!("UserKnownHostsFile={}", ssh.join("known_hosts").display())]);
        for id in ["id_ed25519", "id_ecdsa", "id_rsa"] {
            let p = ssh.join(id);
            if p.is_file() {
                a.extend(["-o".into(), format!("IdentityFile={}", p.display())]);
            }
        }
        return a;
    }
    vec![]
}

/// Environment for local shells: on Android a usable HOME, TMPDIR and a PATH
/// that includes the bundled ssh tools.
pub fn shell_env() -> Vec<(String, String)> {
    #[cfg(target_os = "android")]
    if let Some((data, cache)) = DIRS.get() {
        let path = std::env::var("PATH").unwrap_or_else(|_| "/system/bin:/system/xbin".into());
        return vec![
            ("HOME".into(), data.display().to_string()),
            ("TMPDIR".into(), cache.display().to_string()),
            ("PATH".into(), format!("{}:{path}", data.join("bin").display())),
        ];
    }
    vec![]
}

/// The APK's extracted native-library folder: where this library was loaded
/// from (read from the process's own memory map).
#[cfg(target_os = "android")]
fn native_lib_dir() -> Option<PathBuf> {
    static DIR: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    DIR.get_or_init(|| {
        let maps = std::fs::read_to_string("/proc/self/maps").ok()?;
        maps.lines()
            .filter_map(|l| l.split_whitespace().nth(5))
            .find(|p| p.ends_with("/libcrossterm2_lib.so"))
            .and_then(|p| PathBuf::from(p).parent().map(PathBuf::from))
    })
    .clone()
}
