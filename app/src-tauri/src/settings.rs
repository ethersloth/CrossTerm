//! Persistent backend settings (project folder, AI completion, transfer and
//! log folders). UI-only preferences such as theme stay in the webview.

use crate::{err, AppState, Res};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State};

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Completion {
    /// off | openai | claude | codex
    pub provider: String,
    /// OpenAI-compatible base URL (OpenAI, Ollama, LM Studio...).
    pub base_url: String,
    pub model: String,
    /// Ask automatically after a pause in typing (API providers only).
    pub auto: bool,
}

impl Default for Completion {
    fn default() -> Self {
        Completion { provider: "off".into(), base_url: "https://api.openai.com/v1".into(), model: String::new(), auto: true }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub project_root: Option<String>,
    pub completion: Completion,
    /// Chat via the OpenAI-compatible endpoint uses the completion base URL/key.
    pub chat_model: String,
    pub download_dir: Option<String>,
    pub log_dir: Option<String>,
    pub music_dir: Option<String>,
    /// SSH target (profile id or alias:NAME) whose Codex/Claude Code/Copilot
    /// the assistant uses instead of this device's. None: this device.
    pub ai_host: Option<String>,
}

fn path(config_dir: &Path) -> PathBuf {
    config_dir.join("settings.json")
}

pub fn load(config_dir: &Path) -> Settings {
    std::fs::read_to_string(path(config_dir)).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

pub fn save(config_dir: &Path, s: &Settings) -> Res<()> {
    let tmp = path(config_dir).with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(s).map_err(err)?).map_err(err)?;
    std::fs::rename(&tmp, path(config_dir)).map_err(err)
}

pub fn download_dir(st: &AppState) -> PathBuf {
    st.settings
        .lock()
        .unwrap()
        .download_dir
        .clone()
        .map(PathBuf::from)
        .or_else(|| crate::home_dir().map(|h| h.join("Downloads")))
        .unwrap_or_else(|| st.data_dir.join("downloads"))
}

pub fn log_dir(st: &AppState) -> PathBuf {
    st.settings.lock().unwrap().log_dir.clone().map(PathBuf::from).unwrap_or_else(|| st.data_dir.join("logs"))
}

#[tauri::command]
pub fn ct_settings_get(st: State<AppState>) -> Settings {
    st.settings.lock().unwrap().clone()
}

#[tauri::command]
pub fn ct_settings_set(app: AppHandle, st: State<AppState>, settings: Settings) -> Res<Settings> {
    let c = &settings.completion;
    if !["off", "openai", "claude", "codex", "copilot"].contains(&c.provider.as_str()) {
        return Err("unknown completion provider".into());
    }
    if c.provider == "openai" {
        crate::ai::check_endpoint(&c.base_url)?;
    }
    if let Some(h) = settings.ai_host.as_ref().filter(|h| !h.is_empty()) {
        crate::sessions::ssh_for(&st, h)?;
    }
    for d in [&settings.download_dir, &settings.log_dir, &settings.music_dir].into_iter().flatten() {
        if !Path::new(d).is_absolute() {
            return Err(format!("{d} is not an absolute folder path"));
        }
    }
    if let Some(m) = settings.music_dir.as_ref() {
        if Path::new(m).is_dir() {
            app.asset_protocol_scope().allow_directory(m, true).map_err(err)?;
        }
    }
    save(&st.config_dir, &settings)?;
    *st.settings.lock().unwrap() = settings.clone();
    Ok(settings)
}

#[tauri::command]
pub fn ct_set_project_root(st: State<AppState>, dir: String) -> Res<String> {
    let p = crate::canonical(std::path::Path::new(&dir)).map_err(err)?;
    if !p.is_dir() {
        return Err("not a folder".into());
    }
    *st.root.write().unwrap() = p.clone();
    let mut s = st.settings.lock().unwrap();
    s.project_root = Some(p.display().to_string());
    save(&st.config_dir, &s)?;
    Ok(p.display().to_string())
}
