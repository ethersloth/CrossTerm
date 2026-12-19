//! Media: control desktop players (Spotify, browsers, VLC... anything speaking
//! MPRIS on Linux) and list local music for the built-in player. Playback of
//! local files happens in the webview through the scoped asset protocol.

use crate::{err, AppState, Res};
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::{AppHandle, Manager, State};

const MPRIS_PREFIX: &str = "org.mpris.MediaPlayer2.";

fn busctl(args: &[&str]) -> Option<Value> {
    let mut c = Command::new("busctl");
    c.args(["--user", "--json=short"]).args(args);
    let (code, out, _) = crate::run_with_timeout(c, None, 3).ok()?;
    if code != 0 {
        return None;
    }
    serde_json::from_slice(&out).ok()
}

fn prop(bus: &str, iface: &str, name: &str) -> Option<Value> {
    busctl(&["get-property", bus, "/org/mpris/MediaPlayer2", iface, name]).and_then(|v| v.get("data").cloned())
}

fn valid_bus(bus: &str) -> Res<()> {
    let rest = bus.strip_prefix(MPRIS_PREFIX).ok_or("not an MPRIS player")?;
    if rest.is_empty() || !rest.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-') {
        return Err("invalid player name".into());
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Player {
    bus: String,
    name: String,
    status: String,
    title: String,
    artist: String,
    album: String,
    art_url: String,
    length_us: i64,
    position_us: i64,
}

#[tauri::command]
pub async fn ct_media_players() -> Vec<Player> {
    tauri::async_runtime::spawn_blocking(|| {
        let names = busctl(&["call", "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "ListNames"]);
        let list: Vec<String> = names
            .and_then(|v| v.pointer("/data/0").cloned())
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default();
        list.into_iter()
            .filter(|n| n.starts_with(MPRIS_PREFIX) && valid_bus(n).is_ok())
            .map(|bus| {
                let p = "org.mpris.MediaPlayer2.Player";
                let meta = prop(&bus, p, "Metadata").unwrap_or(Value::Null);
                let m = |k: &str| meta.pointer(&format!("/{}/data", k.replace('/', "~1"))).cloned().unwrap_or(Value::Null);
                let s = |v: Value| v.as_str().unwrap_or("").to_string();
                let artist = match m("xesam:artist") {
                    Value::Array(a) => a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(", "),
                    v => s(v),
                };
                Player {
                    name: prop(&bus, "org.mpris.MediaPlayer2", "Identity").map(s).unwrap_or_else(|| bus[MPRIS_PREFIX.len()..].to_string()),
                    status: prop(&bus, p, "PlaybackStatus").map(s).unwrap_or_default(),
                    title: s(m("xesam:title")),
                    artist,
                    album: s(m("xesam:album")),
                    art_url: s(m("mpris:artUrl")),
                    length_us: m("mpris:length").as_i64().unwrap_or(0),
                    position_us: prop(&bus, p, "Position").and_then(|v| v.as_i64()).unwrap_or(0),
                    bus,
                }
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
pub async fn ct_media_control(bus: String, action: String) -> Res<()> {
    valid_bus(&bus)?;
    if !["PlayPause", "Play", "Pause", "Next", "Previous", "Stop"].contains(&action.as_str()) {
        return Err("unknown action".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut c = Command::new("busctl");
        c.args(["--user", "call", &bus, "/org/mpris/MediaPlayer2", "org.mpris.MediaPlayer2.Player", &action]);
        match crate::run_with_timeout(c, None, 3)? {
            (0, _, _) => Ok(()),
            (_, _, e) => Err(e.trim().to_string()),
        }
    })
    .await
    .map_err(err)?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    path: String,
    name: String,
    folder: String,
}

impl Track {
    pub fn new(path: String, name: String, folder: String) -> Track {
        Track { path, name, folder }
    }
    /// Folder, then name, ignoring case.
    pub fn sort_key(&self) -> (String, String) {
        (self.folder.to_lowercase(), self.name.to_lowercase())
    }
}

const AUDIO: &[&str] = &["mp3", "flac", "ogg", "oga", "opus", "m4a", "aac", "wav"];

fn walk(dir: &Path, base: &Path, out: &mut Vec<Track>, depth: usize) {
    if depth > 6 || out.len() >= 5000 {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let p = e.path();
        let ft = match e.file_type() {
            Ok(t) => t,
            Err(_) => continue,
        };
        if ft.is_dir() && !e.file_name().to_string_lossy().starts_with('.') {
            walk(&p, base, out, depth + 1);
        } else if ft.is_file()
            && p.extension().and_then(|x| x.to_str()).is_some_and(|x| AUDIO.contains(&x.to_lowercase().as_str()))
        {
            out.push(Track {
                name: p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default(),
                folder: p.parent().and_then(|f| f.strip_prefix(base).ok()).map(|f| f.display().to_string()).unwrap_or_default(),
                path: p.display().to_string(),
            });
        }
    }
}

/// List audio files under a folder the user chose, and allow the webview to
/// play files from (only) that folder.
#[tauri::command]
pub async fn ct_media_scan(app: AppHandle, st: State<'_, AppState>, dir: Option<String>) -> Res<Vec<Track>> {
    let dir: PathBuf = match dir {
        Some(d) => PathBuf::from(d),
        None => st
            .settings
            .lock()
            .unwrap()
            .music_dir
            .clone()
            .map(PathBuf::from)
            .or_else(|| crate::home_dir().map(|h| h.join("Music")))
            .ok_or("no music folder")?,
    };
    if !dir.is_dir() {
        return Err(format!("{} is not a folder", dir.display()));
    }
    app.asset_protocol_scope().allow_directory(&dir, true).map_err(err)?;
    {
        let mut s = st.settings.lock().unwrap();
        if s.music_dir.as_deref() != Some(&dir.display().to_string()) {
            s.music_dir = Some(dir.display().to_string());
            let _ = crate::settings::save(&st.config_dir, &s);
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = vec![];
        walk(&dir, &dir, &mut out, 0);
        out
    })
    .await
    .map_err(err)
}
