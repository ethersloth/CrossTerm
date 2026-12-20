//! Secrets (API key, NAS passwords, Spotify refresh token).
//!
//! Desktop: the OS keyring (Secret Service, Keychain, Credential Manager).
//! Android has no such keyring, so secrets go to a mode-0600 file in the
//! app's private data folder, the same sandbox that holds its SSH keys:
//! other apps cannot read it and app backups are turned off in the manifest.

use crate::Res;

const SERVICE: &str = "crossterm2";

#[cfg(not(target_os = "android"))]
pub fn get(name: &str) -> Option<String> {
    keyring::Entry::new(SERVICE, name).ok()?.get_password().ok().filter(|v| !v.is_empty())
}

#[cfg(not(target_os = "android"))]
pub fn set(name: &str, value: &str) -> Res<()> {
    let e = keyring::Entry::new(SERVICE, name).map_err(|e| format!("OS keyring unavailable: {e}"))?;
    e.set_password(value).map_err(|e| format!("OS keyring unavailable: {e}"))
}

#[cfg(not(target_os = "android"))]
pub fn delete(name: &str) {
    if let Ok(e) = keyring::Entry::new(SERVICE, name) {
        let _ = e.delete_credential();
    }
}

#[cfg(target_os = "android")]
mod store {
    use std::collections::BTreeMap;
    use std::path::PathBuf;
    use std::sync::Mutex;

    pub static LOCK: Mutex<()> = Mutex::new(());

    pub fn path() -> Option<PathBuf> {
        crate::home_dir().map(|h| h.join(".secrets.json"))
    }

    pub fn load() -> BTreeMap<String, String> {
        path().and_then(|p| std::fs::read_to_string(p).ok()).and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
    }

    pub fn save(m: &BTreeMap<String, String>) -> Result<(), String> {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let p = path().ok_or("no app data folder")?;
        let tmp = p.with_extension("tmp");
        let data = serde_json::to_vec(m).map_err(|e| e.to_string())?;
        let r = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)
            .and_then(|mut f| f.write_all(&data))
            .and_then(|_| std::fs::rename(&tmp, &p));
        r.map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("could not save the secret: {e}")
        })
    }
}

#[cfg(target_os = "android")]
pub fn get(name: &str) -> Option<String> {
    let _g = store::LOCK.lock().unwrap();
    store::load().get(&format!("{SERVICE}/{name}")).cloned().filter(|v| !v.is_empty())
}

#[cfg(target_os = "android")]
pub fn set(name: &str, value: &str) -> Res<()> {
    let _g = store::LOCK.lock().unwrap();
    let mut m = store::load();
    m.insert(format!("{SERVICE}/{name}"), value.to_string());
    store::save(&m)
}

#[cfg(target_os = "android")]
pub fn delete(name: &str) {
    let _g = store::LOCK.lock().unwrap();
    let mut m = store::load();
    if m.remove(&format!("{SERVICE}/{name}")).is_some() {
        let _ = store::save(&m);
    }
}
