//! In-process attachment security inspector & ZIP/ZIP64 directory + deflate
//! engine. Exact parity with `electron/privacy-files.cjs` and
//! `src-tauri/injection/zip-preview.js`, running zero-IPC via N-API.
use flate2::read::DeflateDecoder;
use serde_json::{json, Value};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

const MAX_DIRECTORY: usize = 8 * 1024 * 1024;
const MAX_PREVIEW_ENTRIES: usize = 5000;
const MAX_PREVIEW_FILE: usize = 2 * 1024 * 1024;

const CP437: [char; 128] = [
    'Ç','ü','é','â','ä','à','å','ç','ê','ë','è','ï','î','ì','Ä','Å',
    'É','æ','Æ','ô','ö','ò','û','ù','ÿ','Ö','Ü','¢','£','¥','₧','ƒ',
    'á','í','ó','ú','ñ','Ñ','ª','º','¿','⌐','¬','½','¼','¡','«','»',
    '░','▒','▓','│','┤','╡','╢','╖','╕','╣','║','╗','╝','╜','╛','┐',
    '└','┴','┬','├','─','┼','╞','╟','╚','╔','╩','╦','╠','═','╬','╧',
    '╨','╤','╥','╙','╘','╒','╓','╫','╪','┘','┌','█','▄','▌','▐','▀',
    'α','ß','Γ','π','Σ','σ','µ','τ','Φ','Θ','Ω','δ','∞','φ','ε','∩',
    '≡','±','≥','≤','⌠','⌡','÷','≈','°','∙','·','√','ⁿ','²','■','\u{00a0}',
];

const DANGEROUS_EXTS: &[&str] = &[
    "exe", "com", "scr", "msi", "msp", "msix", "bat", "cmd", "ps1", "psm1", "vbs", "vbe",
    "js", "jse", "wsf", "wsh", "hta", "lnk", "url", "reg", "jar", "app", "command", "sh",
    "desktop", "dmg", "pkg", "deb", "rpm", "appimage", "pif", "cpl", "scf", "sct", "chm",
    "xll", "docm", "xlsm", "pptm", "workflow", "action",
];
const SCRIPTED_EXTS: &[&str] = &["htm", "html", "xhtml", "mht", "mhtml", "py", "pyw"];
const ARCHIVE_EXTS: &[&str] = &[
    "zip", "zipx", "7z", "rar", "tar", "gz", "bz2", "xz", "iso", "img", "vhd", "vhdx",
];
const DOUBLE_DOC_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "pdf", "txt", "mp4", "doc", "docx",
];

fn ext_eq_any(name: &str, list: &[&str]) -> bool {
    let Some((_, ext)) = name.rsplit_once('.') else {
        return false;
    };
    list.iter().any(|e| ext.eq_ignore_ascii_case(e))
}

fn has_double_extension(name: &str) -> bool {
    if !ext_eq_any(name, DANGEROUS_EXTS) {
        return false;
    }
    let Some((prefix, _)) = name.rsplit_once('.') else {
        return false;
    };
    let trimmed = prefix.trim_end();
    ext_eq_any(trimmed, DOUBLE_DOC_EXTS)
}

fn has_bidi(name: &str) -> bool {
    name.chars()
        .any(|c| matches!(c as u32, 0x202a..=0x202e | 0x2066..=0x2069))
}

fn is_text(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return false;
    }
    if bytes
        .iter()
        .any(|&b| b < 9 || (b > 13 && b < 32) || b == 127)
    {
        return false;
    }
    for trim in 0..4usize.min(bytes.len()) {
        if std::str::from_utf8(&bytes[..bytes.len() - trim]).is_ok() {
            return true;
        }
    }
    false
}

fn detect_format(b: &[u8]) -> Option<&'static str> {
    if b.len() >= 2 && b[0] == 255 && b[1] == 216 {
        return Some("jpeg");
    }
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("png");
    }
    if b.len() >= 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        return Some("webp");
    }
    if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        return Some("gif");
    }
    if b.starts_with(b"MZ") || b.starts_with(b"\x7fELF") {
        return Some("executable");
    }
    if b.len() >= 4
        && matches!(
            &b[0..4],
            [0xfe, 0xed, 0xfa, 0xce]
                | [0xfe, 0xed, 0xfa, 0xcf]
                | [0xce, 0xfa, 0xed, 0xfe]
                | [0xcf, 0xfa, 0xed, 0xfe]
                | [0xca, 0xfe, 0xba, 0xbe]
        )
    {
        return Some("executable");
    }
    if b.starts_with(b"PK\x03\x04") || b.starts_with(b"PK\x05\x06") {
        return Some("zip");
    }
    if b.starts_with(b"%PDF-") {
        return Some("pdf");
    }
    if b.len() >= 8 && &b[4..8] == b"ftyp" {
        return Some("mp4");
    }
    if b.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        return Some("webm");
    }
    if b.starts_with(b"OggS") {
        return Some("ogg");
    }
    if b.starts_with(b"ID3") || (b.len() >= 2 && b[0] == 255 && (b[1] & 0xe0) == 0xe0) {
        return Some("mp3");
    }
    if b.len() >= 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WAVE" {
        return Some("wav");
    }
    if is_text(b) {
        Some("text")
    } else {
        None
    }
}

fn u16_le(b: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([b[at], b[at + 1]])
}
fn u32_le(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}
fn u64_le(b: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(b[at..at + 8].try_into().unwrap())
}

fn read_exact_at(file: &mut File, start: u64, count: usize, total: u64) -> Result<Vec<u8>, &'static str> {
    if count > MAX_DIRECTORY || start.saturating_add(count as u64) > total {
        return Err("Invalid file range");
    }
    file.seek(SeekFrom::Start(start)).map_err(|_| "Seek failed")?;
    let mut buf = vec![0u8; count];
    file.read_exact(&mut buf).map_err(|_| "Incomplete file")?;
    Ok(buf)
}

pub fn inspect_path(path: &Path, raw_name: &str) -> Result<Value, String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let size = file.metadata().map_err(|e| e.to_string())?.len();
    let name: String = raw_name.chars().take(512).collect();
    let mut reasons: Vec<&'static str> = Vec::new();
    let mut entries: Vec<String> = Vec::new();
    let mut add = |msg: &'static str| {
        if !reasons.contains(&msg) {
            reasons.push(msg);
        }
    };
    if size < 1 {
        return Ok(json!({
            "status": "uninspectable",
            "reasons": ["Empty or invalid file."],
            "entries": []
        }));
    }
    if ext_eq_any(&name, DANGEROUS_EXTS) {
        add("This file type can run code or install software.");
    } else if ext_eq_any(&name, SCRIPTED_EXTS) {
        add("This file can run scripts when opened.");
    }
    if has_bidi(&name) {
        add("The filename contains direction-changing characters that can disguise its extension.");
    }
    if has_double_extension(&name) {
        add("A double extension makes this file look like a document or media file.");
    }

    let mut complete = true;
    let mut kind: Option<&'static str> = None;

    let res: Result<(), &'static str> = (|| {
        let header = read_exact_at(&mut file, 0, (size as usize).min(512), size)?;
        kind = detect_format(&header);
        if kind == Some("executable") {
            add("The file contains an executable signature.");
        }
        if let Some((_, ext)) = name.rsplit_once('.') {
            let expected = match ext.to_ascii_lowercase().as_str() {
                "png" | "apng" => Some("png"),
                "jpg" | "jpeg" => Some("jpeg"),
                "gif" => Some("gif"),
                "webp" => Some("webp"),
                "pdf" => Some("pdf"),
                "zip" => Some("zip"),
                _ => None,
            };
            if expected.is_some() && expected != kind {
                add("The file content does not match its filename extension.");
            }
        }
        if kind == Some("zip") {
            let tail_size = (size as usize).min(65_557);
            let tail = read_exact_at(&mut file, size - tail_size as u64, tail_size, size)?;
            let mut eocd = None;
            if tail.len() >= 22 {
                for i in (0..=tail.len() - 22).rev() {
                    if u32_le(&tail, i) == 0x0605_4b50 && i + 22 + u16_le(&tail, i + 20) as usize == tail.len() {
                        eocd = Some(i);
                        break;
                    }
                }
            }
            let eocd = eocd.ok_or("Missing archive directory")?;
            let count = u16_le(&tail, eocd + 10) as usize;
            let length = u32_le(&tail, eocd + 12) as usize;
            let offset = u32_le(&tail, eocd + 16) as u64;
            if u16_le(&tail, eocd + 4) != 0
                || u16_le(&tail, eocd + 6) != 0
                || u16_le(&tail, eocd + 8) as usize != count
                || count == 65535
                || count > 10_000
                || length > MAX_DIRECTORY
                || offset + length as u64 > size - tail_size as u64 + eocd as u64
            {
                return Err("Unsupported archive directory");
            }
            let dir = read_exact_at(&mut file, offset, length, size)?;
            let mut at = 0usize;
            for _ in 0..count {
                if at + 46 > dir.len() || u32_le(&dir, at) != 0x0201_4b50 {
                    return Err("Invalid archive entry");
                }
                let flags = u16_le(&dir, at + 8);
                let compression = u16_le(&dir, at + 10);
                let compressed = u32_le(&dir, at + 20) as u64;
                let expanded = u32_le(&dir, at + 24) as u64;
                let names = u16_le(&dir, at + 28) as usize;
                let extra = u16_le(&dir, at + 30) as usize;
                let comment = u16_le(&dir, at + 32) as usize;
                let next = at + 46 + names + extra + comment;
                if next > dir.len() || compressed == 0xffff_ffff || expanded == 0xffff_ffff {
                    return Err("Unsupported archive entry");
                }
                let raw_entry = &dir[at + 46..at + 46 + names];
                let entry_str: std::borrow::Cow<'_, str> = if flags & 0x800 != 0 {
                    String::from_utf8_lossy(raw_entry)
                } else if raw_entry.is_ascii() {
                    std::borrow::Cow::Borrowed(std::str::from_utf8(raw_entry).unwrap())
                } else {
                    std::borrow::Cow::Owned(raw_entry.iter().map(|&b| b as char).collect())
                };
                let is_dangerous_entry = ext_eq_any(&entry_str, DANGEROUS_EXTS)
                    || entry_str.split(['/', '\\']).any(|part| {
                        part.len() > 4 && part[part.len() - 4..].eq_ignore_ascii_case(".app")
                    })
                    || entry_str
                        .rsplit(['/', '\\'])
                        .next()
                        .map_or(false, |base| base.eq_ignore_ascii_case("vbaProject.bin"));
                if is_dangerous_entry {
                    add("The archive contains files that can run code.");
                    if entries.len() < 50 {
                        entries.push(entry_str.chars().take(300).collect());
                    }
                }
                let has_escape = entry_str.starts_with('/')
                    || entry_str.starts_with('\\')
                    || (entry_str.len() >= 2
                        && entry_str.as_bytes()[0].is_ascii_alphabetic()
                        && entry_str.as_bytes()[1] == b':')
                    || entry_str.split(['/', '\\']).any(|part| part == "..");
                if has_escape {
                    add("The archive contains paths that could escape its extraction folder.");
                }
                if flags & 1 != 0 || compression == 99 {
                    complete = false;
                    add("Encrypted archive contents cannot be inspected.");
                }
                if ext_eq_any(&entry_str, ARCHIVE_EXTS) {
                    complete = false;
                    add("Nested archives were not opened.");
                }
                if expanded > (1u64 << 30) || expanded > compressed.max(1) * 1000 {
                    add("The archive includes unusually large expanded content.");
                }
                at = next;
            }
            if at != dir.len() {
                return Err("Incomplete archive directory");
            }
        } else if ext_eq_any(&name, ARCHIVE_EXTS) {
            complete = false;
            add("This archive format is not supported for content inspection.");
        } else if kind.is_none() {
            complete = false;
            add("This file format could not be identified.");
        }
        Ok(())
    })();

    if res.is_err() {
        complete = false;
        add("Unable to inspect all file contents.");
    }

    let is_warning = reasons.iter().any(|r| {
        r.contains("run code")
            || r.contains("run scripts")
            || r.contains("executable")
            || r.contains("double extension")
            || r.contains("direction-changing")
            || r.contains("does not match")
            || r.contains("escape")
            || r.contains("unusually large")
    });
    let status = if is_warning {
        "warning"
    } else if complete {
        "checked"
    } else {
        "uninspectable"
    };
    Ok(json!({
        "status": status,
        "reasons": reasons,
        "entries": entries,
        "kind": kind,
        "complete": complete,
        "note": "Local format and ZIP directory checks only. Not an antivirus scan."
    }))
}

// --- ZIP / ZIP64 Preview Engine ---

pub fn decode_zip_name(bytes: &[u8], utf8: bool) -> String {
    if utf8 {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    if bytes.is_ascii() {
        return std::str::from_utf8(bytes).unwrap().to_owned();
    }
    let mut out = String::with_capacity(bytes.len());
    for &b in bytes {
        if b < 128 {
            out.push(b as char);
        } else {
            out.push(CP437[(b - 128) as usize]);
        }
    }
    out
}

pub fn zip_find_directory(tail: &[u8]) -> Result<Value, String> {
    if tail.len() < 22 {
        return Err("Not a zip file".into());
    }
    for at in (0..=tail.len() - 22).rev() {
        if u32_le(tail, at) != 0x0605_4b50 || at + 22 + u16_le(tail, at + 20) as usize > tail.len() {
            continue;
        }
        let count = u16_le(tail, at + 10) as u64;
        let size = u32_le(tail, at + 12) as u64;
        let offset = u32_le(tail, at + 16) as u64;
        let zip64 = if count == 0xffff || size == 0xffff_ffff || offset == 0xffff_ffff {
            if at < 20 || u32_le(tail, at - 20) != 0x0706_4b50 {
                return Err("Unsupported zip".into());
            }
            Some(u64_le(tail, at - 12))
        } else {
            None
        };
        return Ok(json!({ "count": count, "size": size, "offset": offset, "zip64": zip64 }));
    }
    Err("Not a zip file".into())
}

pub struct ZipPreviewEntry {
    pub name: String,
    pub size: u64,
    pub compressed: u64,
    pub method: u16,
    pub offset: u64,
    pub encrypted: bool,
    pub directory: bool,
}

pub fn zip_parse_entries(bytes: &[u8], count: usize) -> Result<(Vec<ZipPreviewEntry>, bool), String> {
    let mut entries = Vec::with_capacity(count.min(MAX_PREVIEW_ENTRIES));
    let mut truncated = false;
    let mut at = 0usize;
    while entries.len() < count && at + 46 <= bytes.len() {
        if u32_le(bytes, at) != 0x0201_4b50 {
            return Err("Corrupt zip".into());
        }
        if entries.len() >= MAX_PREVIEW_ENTRIES {
            truncated = true;
            break;
        }
        let flags = u16_le(bytes, at + 8);
        let method = u16_le(bytes, at + 10);
        let mut compressed = u32_le(bytes, at + 20) as u64;
        let mut size = u32_le(bytes, at + 24) as u64;
        let mut offset = u32_le(bytes, at + 42) as u64;
        let name_len = u16_le(bytes, at + 28) as usize;
        let extra_len = u16_le(bytes, at + 30) as usize;
        let comment_len = u16_le(bytes, at + 32) as usize;
        let name_end = at + 46 + name_len;
        let extra_end = name_end + extra_len;
        if extra_end + comment_len > bytes.len() {
            return Err("Corrupt zip".into());
        }
        let mut extra = name_end;
        while extra + 4 <= extra_end {
            let id = u16_le(bytes, extra);
            let len = u16_le(bytes, extra + 2) as usize;
            if id == 1 {
                let mut cursor = extra + 4;
                if size == 0xffff_ffff && cursor + 8 <= extra_end {
                    size = u64_le(bytes, cursor);
                    cursor += 8;
                }
                if compressed == 0xffff_ffff && cursor + 8 <= extra_end {
                    compressed = u64_le(bytes, cursor);
                    cursor += 8;
                }
                if offset == 0xffff_ffff && cursor + 8 <= extra_end {
                    offset = u64_le(bytes, cursor);
                }
            }
            extra += 4 + len;
        }
        let name = decode_zip_name(&bytes[at + 46..name_end], flags & 0x800 != 0);
        let directory = name.ends_with('/');
        entries.push(ZipPreviewEntry {
            name,
            size,
            compressed,
            method,
            offset,
            encrypted: flags & 1 != 0,
            directory,
        });
        at = extra_end + comment_len;
    }
    Ok((entries, truncated))
}

pub fn inflate_raw_bounded(data: &[u8], max_bytes: usize) -> Result<Vec<u8>, String> {
    let limit = max_bytes.min(MAX_PREVIEW_FILE);
    let mut decoder = DeflateDecoder::new(data);
    let mut out = Vec::new();
    let mut buf = [0u8; 32 * 1024];
    loop {
        let n = decoder.read(&mut buf).map_err(|_| "Corrupt zip".to_string())?;
        if n == 0 {
            break;
        }
        if out.len() + n > limit {
            return Err("Too large".into());
        }
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
}
