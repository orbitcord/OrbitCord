//! Unified Rust HTTP engine for allowlisted remote fetches, browser-dropped
//! image downloads, and parallel social-embed provider racing.
use base64::Engine as _;
use serde_json::{json, Value};
use std::io::Read;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, OnceLock,
};
use std::time::Duration;
use url::Url;

const ALLOWED_REMOTE_HOSTS: &[&str] = &[
    "cdn.discordapp.com",
    "media.discordapp.net",
    "i.scdn.co",
    "media.tenor.com",
    "c.tenor.com",
    "static.klipy.com",
    "tenor.googleapis.com",
    "translate.googleapis.com",
    "lh3.googleusercontent.com",
    "i.ytimg.com",
    "images-ext-1.discordapp.net",
    "images-ext-2.discordapp.net",
];

const HARD_MAX_REMOTE: usize = 64 * 1024 * 1024;
const MAX_DROPPED_IMAGE: usize = 50 * 1024 * 1024;

fn agent_no_redirect() -> ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT
        .get_or_init(|| {
            ureq::AgentBuilder::new()
                .timeout_connect(Duration::from_secs(10))
                .timeout_read(Duration::from_secs(30))
                .redirects(0)
                .build()
        })
        .clone()
}

pub fn full_quality_url(value: &str) -> Option<String> {
    let url = Url::parse(value).ok()?;
    if url.scheme() != "https" || url.host_str() != Some("media.discordapp.net") {
        return None;
    }
    let path = url.path();
    if !path.starts_with("/attachments/") {
        return None;
    }
    let lower = path.to_ascii_lowercase();
    if !(lower.ends_with(".png")
        || lower.ends_with(".jpg")
        || lower.ends_with(".jpeg")
        || lower.ends_with(".webp")
        || lower.ends_with(".gif")
        || lower.ends_with(".avif"))
    {
        return None;
    }
    let mut next = Url::parse(&format!("https://cdn.discordapp.com{path}")).ok()?;
    for (k, v) in url.query_pairs() {
        if matches!(k.as_ref(), "ex" | "is" | "hm") {
            next.query_pairs_mut().append_pair(&k, &v);
        }
    }
    Some(next.into())
}

pub struct RemoteFetchResult {
    pub status: u16,
    pub content_type: String,
    pub content_length: String,
    pub content_range: String,
    pub bytes: Vec<u8>,
}

pub fn fetch_remote(
    value: &str,
    range: Option<(u64, u64)>,
    max_bytes: usize,
) -> Result<RemoteFetchResult, String> {
    let url = Url::parse(value).map_err(|_| "Invalid URL".to_string())?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || !url
            .host_str()
            .map_or(false, |h| ALLOWED_REMOTE_HOSTS.contains(&h))
    {
        return Err("Host not allowed".into());
    }
    let cap = max_bytes.min(HARD_MAX_REMOTE);
    if cap == 0 {
        return Err("Invalid size limit".into());
    }
    let agent = agent_no_redirect();
    let mut req = agent.get(url.as_str());
    if let Some((start, end)) = range {
        if end < start {
            return Err("Invalid range".into());
        }
        req = req.set("Range", &format!("bytes={start}-{end}"));
    }
    let resp = match req.call() {
        Ok(r) => r,
        Err(ureq::Error::Status(_, r)) => r,
        Err(_) => return Err("Request failed".into()),
    };
    let status = resp.status();
    if (300..400).contains(&status) {
        return Err("Request failed".into());
    }
    let content_type = resp.header("content-type").unwrap_or("").to_string();
    let content_length = resp.header("content-length").unwrap_or("").to_string();
    let content_range = resp.header("content-range").unwrap_or("").to_string();
    if status != 206 {
        if let Ok(declared) = content_length.parse::<usize>() {
            if declared > cap {
                return Err("Response too large".into());
            }
        }
    }
    let mut bytes = Vec::new();
    let mut reader = resp.into_reader();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = reader.read(&mut buf).map_err(|_| "Request failed".to_string())?;
        if n == 0 {
            break;
        }
        if bytes.len() + n > cap {
            return Err("Response too large".into());
        }
        bytes.extend_from_slice(&buf[..n]);
    }
    Ok(RemoteFetchResult {
        status,
        content_type,
        content_length,
        content_range,
        bytes,
    })
}

pub fn bytes_to_data_url(content_type: &str, bytes: &[u8]) -> String {
    let mime = content_type
        .split(';')
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("application/octet-stream");
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    format!("data:{mime};base64,{encoded}")
}

fn image_ext_for_mime(mime: &str) -> Option<&'static str> {
    match mime {
        "image/png" => Some("png"),
        "image/apng" => Some("apng"),
        "image/jpeg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        "image/avif" => Some("avif"),
        "image/bmp" => Some("bmp"),
        "image/svg+xml" => Some("svg"),
        "image/x-icon" | "image/vnd.microsoft.icon" => Some("ico"),
        "image/tiff" => Some("tiff"),
        "image/heic" => Some("heic"),
        "image/heif" => Some("heif"),
        _ => None,
    }
}

fn validate_image_url(value: &str) -> Result<Url, String> {
    if value.len() > 16_384 {
        return Err("invalid-url".into());
    }
    let url = Url::parse(value).map_err(|_| "invalid-url".to_string())?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("invalid-url".into());
    }
    Ok(url)
}

fn sanitize_image_filename(url: &Url, mime: &str, ext: &str) -> String {
    let raw = url
        .path_segments()
        .and_then(|s| s.last())
        .unwrap_or("image");
    let mut name: String = raw
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect();
    while name.starts_with('.') {
        name.remove(0);
    }
    if name.len() > 180 {
        name.truncate(180);
    }
    if name.is_empty() {
        name = "image".into();
    }
    let lower = name.to_ascii_lowercase();
    let matches_ext = lower.ends_with(&format!(".{ext}"))
        || (mime == "image/jpeg" && (lower.ends_with(".jpg") || lower.ends_with(".jpeg")));
    if !matches_ext {
        if let Some((stem, old_ext)) = name.rsplit_once('.') {
            if !old_ext.is_empty()
                && old_ext.len() <= 5
                && old_ext.bytes().all(|b| b.is_ascii_alphanumeric())
            {
                name = format!("{stem}.{ext}");
            } else {
                name.push('.');
                name.push_str(ext);
            }
        } else {
            name.push('.');
            name.push_str(ext);
        }
    }
    name
}

pub struct DroppedImage {
    pub name: String,
    pub mime: String,
    pub bytes: Vec<u8>,
}

/// Downloads a browser-dragged image URL safely in Rust without sharing Discord
/// cookies, validating each redirect, Content-Type, and 50 MiB hard cap.
pub fn download_dropped_image(value: &str) -> Result<DroppedImage, String> {
    let mut url = validate_image_url(value)?;
    let agent = agent_no_redirect();
    let mut redirects = 0usize;
    let resp = loop {
        let r = match agent.get(url.as_str()).set("Accept", "image/*").call() {
            Ok(resp) => resp,
            Err(ureq::Error::Status(_, resp)) => resp,
            Err(_) => return Err("download-failed".into()),
        };
        if matches!(r.status(), 301 | 302 | 303 | 307 | 308) {
            if redirects >= 5 {
                return Err("download-failed".into());
            }
            let loc = r.header("location").ok_or("download-failed")?;
            let next = url.join(loc).map_err(|_| "invalid-url".to_string())?;
            url = validate_image_url(next.as_str())?;
            redirects += 1;
            continue;
        }
        break r;
    };
    if !(200..300).contains(&resp.status()) {
        return Err("download-failed".into());
    }
    let mime = resp
        .header("content-type")
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let ext = image_ext_for_mime(&mime).ok_or("not-image")?;
    if let Some(cl) = resp.header("content-length").and_then(|s| s.parse::<usize>().ok()) {
        if cl > MAX_DROPPED_IMAGE {
            return Err("too-large".into());
        }
    }
    let mut bytes = Vec::new();
    let mut reader = resp.into_reader();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = reader.read(&mut buf).map_err(|_| "download-failed".to_string())?;
        if n == 0 {
            break;
        }
        if bytes.len() + n > MAX_DROPPED_IMAGE {
            return Err("too-large".into());
        }
        bytes.extend_from_slice(&buf[..n]);
    }
    if bytes.is_empty() {
        return Err("not-image".into());
    }
    let name = sanitize_image_filename(&url, &mime, ext);
    Ok(DroppedImage { name, mime, bytes })
}

fn has_og_media_tag(html: &str) -> bool {
    let meta = crate::parsers::parse_html_metadata_map(html);
    for key in [
        "og:video",
        "og:video:url",
        "og:video:secure_url",
        "og:image",
        "og:image:url",
        "og:image:secure_url",
    ] {
        if let Some(vals) = meta.get(key) {
            if vals.iter().any(|v| v.starts_with("https://")) {
                return true;
            }
        }
    }
    false
}

/// Races multiple social embed provider hosts in parallel Rust threads,
/// returning the first host that serves an OpenGraph media tag within
/// `timeout_ms` (bounding HTML reads to 256 KiB).
pub fn race_social_providers(
    site: &str,
    path: &str,
    hosts: &[String],
    timeout_ms: u64,
) -> Option<String> {
    if hosts.is_empty() {
        return None;
    }
    let found = Arc::new(AtomicBool::new(false));
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    let timeout = Duration::from_millis(timeout_ms.clamp(200, 10_000));

    for host in hosts {
        let host = host.clone();
        let path = path.to_string();
        let site = site.to_string();
        let tx = tx.clone();
        let found = found.clone();
        std::thread::spawn(move || {
            let agent = ureq::AgentBuilder::new()
                .timeout_connect(timeout)
                .timeout_read(timeout)
                .redirects(if site == "instagram" { 3 } else { 0 })
                .build();
            let url = format!("https://{host}{path}");
            let Ok(resp) = agent
                .get(&url)
                .set("User-Agent", "Discordbot/2.0")
                .set("Accept", "text/html")
                .call()
            else {
                return;
            };
            if found.load(Ordering::Relaxed) {
                return;
            }
            let ct = resp.header("content-type").unwrap_or("").to_ascii_lowercase();
            if site == "instagram" && (ct.starts_with("image/") || ct.starts_with("video/")) {
                if !found.swap(true, Ordering::SeqCst) {
                    let _ = tx.send(host);
                }
                return;
            }
            if !ct.contains("text/html") {
                return;
            }
            let mut reader = resp.into_reader();
            let mut buf = [0u8; 16 * 1024];
            let mut html = Vec::with_capacity(64 * 1024);
            while html.len() < 256 * 1024 && !found.load(Ordering::Relaxed) {
                let Ok(n) = reader.read(&mut buf) else { break };
                if n == 0 {
                    break;
                }
                html.extend_from_slice(&buf[..n]);
                if has_og_media_tag(&String::from_utf8_lossy(&html)) {
                    if !found.swap(true, Ordering::SeqCst) {
                        let _ = tx.send(host);
                    }
                    return;
                }
            }
        });
    }
    drop(tx);
    rx.recv_timeout(timeout).ok()
}

pub fn remote_fetch_result_to_meta(r: &RemoteFetchResult) -> Value {
    json!({
        "status": r.status,
        "headers": {
            "content-type": r.content_type,
            "content-length": r.content_length,
            "content-range": r.content_range,
        }
    })
}
