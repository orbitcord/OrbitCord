//! Fast Rust local media directory scanner & `lowcord-media://` file registrar
//! (replaces `media-sources.cjs`, `media-source-files.cjs`, `media-source-scan.cjs`).
use crate::media_server;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

fn mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "mp4" | "m4v" => Some("video/mp4"),
        "mov" => Some("video/quicktime"),
        "webm" => Some("video/webm"),
        "mkv" => Some("video/x-matroska"),
        _ => None,
    }
}

fn walk_media(dir: &Path, depth: usize, max_files: usize, out: &mut Vec<(PathBuf, u64, u64, &'static str)>) {
    if depth == 0 || out.len() >= max_files {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for entry in rd.flatten() {
        if out.len() >= max_files {
            break;
        }
        let path = entry.path();
        let name = entry.file_name();
        if name.to_string_lossy().starts_with('.') {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            walk_media(&path, depth - 1, max_files, out);
        } else if meta.is_file() {
            let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
            if let Some(mime) = mime_for_ext(ext) {
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                out.push((path, meta.len(), mtime, mime));
            }
        }
    }
}

/// Scans a local folder for media files in Rust, sorted newest-first.
pub fn scan_directory(dir: &Path, max_files: usize) -> Result<Value, String> {
    if !dir.is_dir() {
        return Err("Directory does not exist".into());
    }
    let cap = max_files.clamp(1, 2000);
    let mut found = Vec::new();
    walk_media(dir, 4, cap, &mut found);
    found.sort_by(|a, b| b.2.cmp(&a.2));
    let items: Vec<Value> = found
        .into_iter()
        .map(|(p, size, mtime, mime)| {
            let name = p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            json!({
                "name": name,
                "path": p.to_string_lossy(),
                "size": size,
                "mtime": mtime,
                "mime": mime,
            })
        })
        .collect();
    Ok(json!({ "items": items }))
}

/// Registers a local media file with `media_server` and returns its `lowcord-media://` URL.
pub fn register_local_media(path: &Path) -> Result<Value, String> {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    let mime = mime_for_ext(ext).ok_or_else(|| "Unsupported media file".to_string())?;
    let size = std::fs::metadata(path).map_err(|e| e.to_string())?.len();
    let (token, _http_url) = media_server::register_file(path.to_path_buf(), mime.to_string())?;
    Ok(json!({
        "token": token,
        "mediaUrl": format!("lowcord-media://media/{token}"),
        "mime": mime,
        "size": size,
    }))
}
