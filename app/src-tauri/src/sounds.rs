//! Sound packs for audio feedback, stored in `<config dir>/sounds/<pack id>/`
//! as `package.json` plus `audios/<file>`. The pack format is the one used by
//! keyboard-sound packages: `{ name, description, definitions: [{ type:
//! "keydown" | "keystroke" | "command", events: { key: [files] } }] }`.
//! The frontend interprets the definitions; here we only import, list, remove
//! and read files, with limits on sizes, counts and names.
//!
//! Import takes a .zip, a folder, or a package.json. Every package.json found
//! (a zip can hold several packs) becomes one pack; its audio files are the
//! ones in its `audios/` folder, or next to it.

use crate::{err, AppState, Res};
use serde::Serialize;
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use tauri::State;

const ZIP_MAX: u64 = 128 * 1024 * 1024;
const AUDIO_MAX: u64 = 8 * 1024 * 1024;
const PACK_MAX: u64 = 96 * 1024 * 1024;
const MANIFEST_MAX: u64 = 64 * 1024;
const FILES_MAX: usize = 400;
const PACKS_MAX: usize = 32;
const AUDIO_EXT: [&str; 5] = ["wav", "ogg", "oga", "mp3", "flac"];

#[derive(Serialize)]
pub struct SoundPack {
    pub id: String,
    /// The pack's package.json, as text (parsed by the frontend).
    pub manifest: String,
    pub files: Vec<String>,
}

fn sounds_dir(config_dir: &Path) -> PathBuf {
    config_dir.join("sounds")
}

/// A pack id or file name: plain characters only, never a path.
fn plain_name(s: &str, max: usize) -> bool {
    !s.is_empty()
        && s.len() <= max
        && !s.starts_with('.')
        && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ' ' | '(' | ')'))
}

fn is_audio(name: &str) -> bool {
    Path::new(name).extension().and_then(|e| e.to_str()).is_some_and(|e| AUDIO_EXT.iter().any(|x| e.eq_ignore_ascii_case(x)))
}

fn pack_id(name: &str) -> String {
    let id: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect::<String>()
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let id: String = id.chars().take(40).collect();
    if id.is_empty() { "pack".into() } else { id }
}

/// Checks a manifest and returns the pack's name.
fn check_manifest(text: &str) -> Res<String> {
    let v: serde_json::Value = serde_json::from_str(text).map_err(|e| format!("package.json is not valid JSON: {e}"))?;
    let name = v.get("name").and_then(|n| n.as_str()).ok_or("package.json has no name")?;
    if !v.get("definitions").is_some_and(|d| d.is_array()) {
        return Err(format!("{name}: package.json has no definitions list"));
    }
    if name.trim().is_empty() || name.chars().count() > 64 {
        return Err("pack name must be 1 to 64 characters".into());
    }
    Ok(name.trim().to_string())
}

/// One pack found in the import source: its manifest and audio files (name → bytes).
struct Found {
    manifest: String,
    files: BTreeMap<String, Vec<u8>>,
}

/// Folder (in zip or on disk) of a manifest at `rel`, and where its audio lives.
fn pack_dirs(rel: &str) -> (String, String) {
    let dir = rel.rsplit_once('/').map(|(d, _)| format!("{d}/")).unwrap_or_default();
    (dir.clone(), format!("{dir}audios/"))
}

fn read_limited(r: &mut impl Read, limit: u64) -> Res<Vec<u8>> {
    let mut buf = Vec::new();
    r.take(limit + 1).read_to_end(&mut buf).map_err(err)?;
    if buf.len() as u64 > limit {
        return Err("a file in the pack is too large".into());
    }
    Ok(buf)
}

fn from_zip(path: &Path) -> Res<Vec<Found>> {
    let meta = std::fs::metadata(path).map_err(err)?;
    if meta.len() > ZIP_MAX {
        return Err("the zip is larger than 128 MB".into());
    }
    let f = std::fs::File::open(path).map_err(err)?;
    let mut z = zip::ZipArchive::new(f).map_err(|e| format!("not a readable zip: {e}"))?;
    // Entry names, normalised; anything that could leave the folder is skipped.
    let mut names: Vec<(usize, String)> = Vec::new();
    for i in 0..z.len() {
        let e = z.by_index(i).map_err(err)?;
        if e.is_dir() {
            continue;
        }
        if let Some(p) = e.enclosed_name() {
            let s = p.to_string_lossy().replace('\\', "/");
            if !s.starts_with("__MACOSX/") {
                names.push((i, s));
            }
        }
    }
    let manifests: Vec<(usize, String)> = names.iter().filter(|(_, n)| n == "package.json" || n.ends_with("/package.json")).cloned().collect();
    let mut out = Vec::new();
    for (mi, mrel) in manifests.iter().take(PACKS_MAX) {
        let manifest = {
            let mut e = z.by_index(*mi).map_err(err)?;
            String::from_utf8(read_limited(&mut e, MANIFEST_MAX)?).map_err(|_| "package.json is not UTF-8")?
        };
        let (dir, audios) = pack_dirs(mrel);
        let mut files = BTreeMap::new();
        let mut total = 0u64;
        for (i, n) in &names {
            let base = if let Some(b) = n.strip_prefix(&audios) { b } else if let Some(b) = n.strip_prefix(&dir) { b } else { continue };
            if base.contains('/') || !is_audio(base) || !plain_name(base, 96) {
                continue;
            }
            if files.len() >= FILES_MAX {
                return Err(format!("a pack may hold at most {FILES_MAX} sounds"));
            }
            let mut e = z.by_index(*i).map_err(err)?;
            let bytes = read_limited(&mut e, AUDIO_MAX)?;
            total += bytes.len() as u64;
            if total > PACK_MAX {
                return Err("a pack is larger than 96 MB".into());
            }
            files.insert(base.to_string(), bytes);
        }
        out.push(Found { manifest, files });
    }
    Ok(out)
}

fn from_folder(dir: &Path) -> Res<Vec<Found>> {
    let manifest_path = dir.join("package.json");
    let meta = std::fs::metadata(&manifest_path).map_err(|_| "that folder has no package.json")?;
    if meta.len() > MANIFEST_MAX {
        return Err("package.json is larger than 64 KB".into());
    }
    let manifest = std::fs::read_to_string(&manifest_path).map_err(err)?;
    let mut files = BTreeMap::new();
    let mut total = 0u64;
    for d in [dir.join("audios"), dir.to_path_buf()] {
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            // symlink_metadata: links are not followed out of the folder.
            let Ok(m) = std::fs::symlink_metadata(e.path()) else { continue };
            if !m.is_file() || !is_audio(&name) || !plain_name(&name, 96) || files.contains_key(&name) {
                continue;
            }
            if m.len() > AUDIO_MAX {
                return Err(format!("{name} is larger than 8 MB"));
            }
            if files.len() >= FILES_MAX {
                return Err(format!("a pack may hold at most {FILES_MAX} sounds"));
            }
            total += m.len();
            if total > PACK_MAX {
                return Err("the pack is larger than 96 MB".into());
            }
            files.insert(name, std::fs::read(e.path()).map_err(err)?);
        }
    }
    Ok(vec![Found { manifest, files }])
}

fn write_pack(config_dir: &Path, found: &Found) -> Res<String> {
    let name = check_manifest(&found.manifest)?;
    if found.files.is_empty() {
        return Err(format!("{name}: no sound files (.wav, .ogg, .mp3, .flac) next to package.json or in audios/"));
    }
    let root = sounds_dir(config_dir);
    std::fs::create_dir_all(&root).map_err(err)?;
    let id = pack_id(&name);
    let tmp = root.join(format!(".{id}.importing"));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(tmp.join("audios")).map_err(err)?;
    std::fs::write(tmp.join("package.json"), &found.manifest).map_err(err)?;
    for (n, b) in &found.files {
        std::fs::write(tmp.join("audios").join(n), b).map_err(err)?;
    }
    // Re-importing a pack with the same name replaces it.
    let dest = root.join(&id);
    let _ = std::fs::remove_dir_all(&dest);
    std::fs::rename(&tmp, &dest).map_err(err)?;
    Ok(name)
}

pub fn import(config_dir: &Path, src: &str) -> Res<Vec<String>> {
    let p = PathBuf::from(src);
    if !p.is_absolute() {
        return Err("choose a .zip, a folder or a package.json".into());
    }
    let found = if p.is_dir() {
        from_folder(&p)?
    } else if p.file_name().is_some_and(|n| n == "package.json") {
        from_folder(p.parent().ok_or("no folder")?)?
    } else if p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("zip")) {
        from_zip(&p)?
    } else {
        return Err("choose a .zip, a folder or a package.json".into());
    };
    if found.is_empty() {
        return Err("no package.json found, so this is not a sound pack".into());
    }
    if list(config_dir).len() + found.len() > PACKS_MAX + 8 {
        return Err("too many sound packs; remove some first".into());
    }
    // Check every pack before writing any.
    for f in &found {
        check_manifest(&f.manifest)?;
    }
    found.iter().map(|f| write_pack(config_dir, f)).collect()
}

pub fn list(config_dir: &Path) -> Vec<SoundPack> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(sounds_dir(config_dir)) else { return out };
    for e in rd.flatten() {
        let id = e.file_name().to_string_lossy().to_string();
        if !plain_name(&id, 64) || !e.path().is_dir() {
            continue;
        }
        let Ok(manifest) = std::fs::read_to_string(e.path().join("package.json")) else { continue };
        if manifest.len() as u64 > MANIFEST_MAX || check_manifest(&manifest).is_err() {
            continue;
        }
        let mut files: Vec<String> = std::fs::read_dir(e.path().join("audios"))
            .map(|rd| rd.flatten().map(|f| f.file_name().to_string_lossy().to_string()).filter(|n| is_audio(n) && plain_name(n, 96)).collect())
            .unwrap_or_default();
        files.sort();
        out.push(SoundPack { id, manifest, files });
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

pub fn remove(config_dir: &Path, id: &str) -> Res<()> {
    if !plain_name(id, 64) {
        return Err("bad pack id".into());
    }
    let d = sounds_dir(config_dir).join(id);
    if d.is_dir() {
        std::fs::remove_dir_all(d).map_err(err)?;
    }
    Ok(())
}

pub fn read(config_dir: &Path, id: &str, file: &str) -> Res<Vec<u8>> {
    if !plain_name(id, 64) || !plain_name(file, 96) || !is_audio(file) {
        return Err("bad sound name".into());
    }
    let p = sounds_dir(config_dir).join(id).join("audios").join(file);
    let m = std::fs::symlink_metadata(&p).map_err(|_| format!("{file} is not in the pack"))?;
    if !m.is_file() || m.len() > AUDIO_MAX {
        return Err(format!("{file} is not a usable sound"));
    }
    std::fs::read(p).map_err(err)
}

#[tauri::command]
pub fn ct_sound_packs(st: State<'_, AppState>) -> Vec<SoundPack> {
    list(&st.config_dir)
}

#[tauri::command]
pub fn ct_sound_pack_import(st: State<'_, AppState>, path: String) -> Res<Vec<String>> {
    import(&st.config_dir, &path)
}

#[tauri::command]
pub fn ct_sound_pack_remove(st: State<'_, AppState>, id: String) -> Res<()> {
    remove(&st.config_dir, &id)
}

/// Raw bytes (an ArrayBuffer on the JS side) for decoding with WebAudio.
#[tauri::command]
pub fn ct_sound_read(st: State<'_, AppState>, id: String, file: String) -> Res<tauri::ipc::Response> {
    read(&st.config_dir, &id, &file).map(tauri::ipc::Response::new)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ct-sounds-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    const MANIFEST: &str = r#"{"name":"Test Pack","definitions":[{"type":"keydown","events":{"default":["a.wav"]}}]}"#;

    fn zip_with(path: &Path, entries: &[(&str, &[u8])]) {
        let mut z = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        for (n, b) in entries {
            z.start_file(*n, zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored)).unwrap();
            z.write_all(b).unwrap();
        }
        z.finish().unwrap();
    }

    #[test]
    fn imports_packs_from_zip_and_folder() {
        let d = scratch("import");
        let cfg = d.join("cfg");
        let z = d.join("packs.zip");
        let two = MANIFEST.replace("Test Pack", "Second");
        zip_with(&z, &[
            ("One/package.json", MANIFEST.as_bytes()),
            ("One/audios/a.wav", b"RIFF1"),
            ("One/audios/notes.txt", b"skip"),
            ("Two/package.json", two.as_bytes()),
            ("Two/b.wav", b"RIFF2"),
        ]);
        assert_eq!(import(&cfg, z.to_str().unwrap()).unwrap(), vec!["Test Pack", "Second"]);
        let packs = list(&cfg);
        assert_eq!(packs.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), vec!["second", "test-pack"]);
        assert_eq!(packs[1].files, vec!["a.wav"]);
        assert_eq!(read(&cfg, "test-pack", "a.wav").unwrap(), b"RIFF1");
        assert_eq!(read(&cfg, "second", "b.wav").unwrap(), b"RIFF2");

        let f = d.join("folder");
        std::fs::create_dir_all(f.join("audios")).unwrap();
        std::fs::write(f.join("package.json"), MANIFEST.replace("Test Pack", "Folder Pack")).unwrap();
        std::fs::write(f.join("audios/k.ogg"), b"OggS").unwrap();
        assert_eq!(import(&cfg, f.to_str().unwrap()).unwrap(), vec!["Folder Pack"]);
        remove(&cfg, "folder-pack").unwrap();
        assert_eq!(list(&cfg).len(), 2);
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn refuses_bad_names_paths_and_manifests() {
        let d = scratch("refuse");
        let cfg = d.join("cfg");
        let z = d.join("evil.zip");
        zip_with(&z, &[("p/package.json", MANIFEST.as_bytes()), ("p/../../escape.wav", b"x"), ("p/audios/ok.wav", b"y")]);
        import(&cfg, z.to_str().unwrap()).unwrap();
        assert!(!d.join("escape.wav").exists() && !cfg.join("escape.wav").exists());
        assert_eq!(list(&cfg)[0].files, vec!["ok.wav"]);

        for bad in ["../x.wav", "a/b.wav", ".hidden.wav", "x.exe"] {
            assert!(read(&cfg, "test-pack", bad).is_err(), "{bad}");
        }
        assert!(read(&cfg, "../cfg", "ok.wav").is_err());
        assert!(remove(&cfg, "..").is_err());

        let nm = d.join("nomanifest.zip");
        zip_with(&nm, &[("a.wav", b"x")]);
        assert!(import(&cfg, nm.to_str().unwrap()).is_err());
        let badjson = d.join("badjson.zip");
        zip_with(&badjson, &[("package.json", b"{"), ("a.wav", b"x")]);
        assert!(import(&cfg, badjson.to_str().unwrap()).is_err());
        let nosounds = d.join("nosounds.zip");
        zip_with(&nosounds, &[("package.json", MANIFEST.as_bytes())]);
        assert!(import(&cfg, nosounds.to_str().unwrap()).is_err());
        assert!(import(&cfg, "relative.zip").is_err());
        std::fs::remove_dir_all(&d).unwrap();
    }
}
