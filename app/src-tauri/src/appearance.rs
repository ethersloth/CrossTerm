//! Storage for custom themes (`<config dir>/themes.json`) and reading or
//! writing a single theme file chosen in a file dialog (import/export).
//! Contents are validated by the frontend (allow-listed colour keys only);
//! here we enforce the file type, size and JSON shape.

use crate::{err, AppState, Res};
use std::path::{Path, PathBuf};
use tauri::State;

const STORE_MAX: usize = 4 * 1024 * 1024;
const FILE_MAX: u64 = 256 * 1024;

fn store_path(config_dir: &Path) -> PathBuf {
    config_dir.join("themes.json")
}

fn write_atomic(path: &Path, text: &str) -> Res<()> {
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text).map_err(err)?;
    std::fs::rename(&tmp, path).map_err(err)
}

/// JSON object whose "format" is `format`.
fn check_shape(text: &str, format: &str) -> Res<()> {
    let v: serde_json::Value = serde_json::from_str(text).map_err(|e| format!("not valid JSON: {e}"))?;
    if v.get("format").and_then(|f| f.as_str()) != Some(format) {
        return Err(format!("not a {format} file"));
    }
    Ok(())
}

fn json_path(path: &str) -> Res<PathBuf> {
    let p = PathBuf::from(path);
    let ext_ok = p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("json"));
    if !p.is_absolute() || !ext_ok {
        return Err("choose a .json file".into());
    }
    Ok(p)
}

pub fn load_store(config_dir: &Path) -> String {
    std::fs::read_to_string(store_path(config_dir)).unwrap_or_default()
}

pub fn save_store(config_dir: &Path, json: &str) -> Res<()> {
    if json.len() > STORE_MAX {
        return Err("custom themes are larger than 4 MB".into());
    }
    check_shape(json, "crossterm-themes")?;
    std::fs::create_dir_all(config_dir).map_err(err)?;
    write_atomic(&store_path(config_dir), json)
}

pub fn read_theme_file(path: &str) -> Res<String> {
    let p = json_path(path)?;
    let meta = std::fs::metadata(&p).map_err(err)?;
    if !meta.is_file() {
        return Err("not a file".into());
    }
    if meta.len() > FILE_MAX {
        return Err("theme file is larger than 256 KB".into());
    }
    std::fs::read_to_string(&p).map_err(|_| "theme file is not UTF-8 text".into())
}

pub fn write_theme_file(path: &str, json: &str) -> Res<()> {
    let p = json_path(path)?;
    if json.len() as u64 > FILE_MAX {
        return Err("theme is larger than 256 KB".into());
    }
    check_shape(json, "crossterm-theme")?;
    if p.is_dir() {
        return Err("that is a folder".into());
    }
    write_atomic(&p, json)
}

#[tauri::command]
pub fn ct_custom_themes_load(st: State<'_, AppState>) -> String {
    load_store(&st.config_dir)
}

#[tauri::command]
pub fn ct_custom_themes_save(st: State<'_, AppState>, json: String) -> Res<()> {
    save_store(&st.config_dir, &json)
}

#[tauri::command]
pub fn ct_theme_file_read(path: String) -> Res<String> {
    read_theme_file(&path)
}

#[tauri::command]
pub fn ct_theme_file_write(path: String, json: String) -> Res<()> {
    write_theme_file(&path, &json)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ct-appearance-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn store_round_trip_and_shape() {
        let d = scratch("store");
        assert_eq!(load_store(&d), "");
        let good = r#"{"format":"crossterm-themes","version":1,"themes":[]}"#;
        save_store(&d, good).unwrap();
        assert_eq!(load_store(&d), good);
        assert!(save_store(&d, "{").is_err());
        assert!(save_store(&d, r#"{"format":"other"}"#).is_err());
        assert!(save_store(&d, &" ".repeat(STORE_MAX + 1)).is_err());
        assert_eq!(load_store(&d), good, "a refused save leaves the file alone");
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn theme_files_must_be_small_json() {
        let d = scratch("file");
        let f = d.join("t.json");
        let theme = r#"{"format":"crossterm-theme","version":1,"theme":{}}"#;
        write_theme_file(f.to_str().unwrap(), theme).unwrap();
        assert_eq!(read_theme_file(f.to_str().unwrap()).unwrap(), theme);
        assert!(write_theme_file(d.join("t.txt").to_str().unwrap(), theme).is_err(), "extension");
        assert!(write_theme_file("relative.json", theme).is_err(), "relative path");
        assert!(write_theme_file(f.to_str().unwrap(), r#"{"format":"crossterm-themes"}"#).is_err(), "store format is not a theme");
        let big = d.join("big.json");
        std::fs::write(&big, vec![b' '; FILE_MAX as usize + 1]).unwrap();
        assert!(read_theme_file(big.to_str().unwrap()).is_err(), "size");
        std::fs::create_dir(d.join("dir.json")).unwrap();
        assert!(read_theme_file(d.join("dir.json").to_str().unwrap()).is_err(), "folder");
        std::fs::remove_dir_all(&d).unwrap();
    }
}
