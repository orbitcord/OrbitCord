//! Rust social link resolver & media downloader (replaces `social-resolver.cjs`
//! and `social-posts.cjs` in the CEF shell). Streams downloaded media directly
//! to disk + `media_server` (`lowcord-media://`) so large videos never enter V8.
use crate::{http_engine, media_server, parsers, video_pipeline};
use serde_json::{json, Value};
use std::path::Path;
use url::Url;

const USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

fn detect_provider(host: &str) -> &'static str {
    let h = host.to_ascii_lowercase();
    if h.contains("twitter.com") || h.contains("x.com") || h.contains("fxtwitter") || h.contains("vxtwitter") {
        "x"
    } else if h.contains("tiktok.com") {
        "tiktok"
    } else if h.contains("instagram.com") {
        "instagram"
    } else if h.contains("youtube.com") || h.contains("youtu.be") {
        "youtube"
    } else if h.contains("reddit.com") || h.contains("redd.it") {
        "reddit"
    } else {
        "web"
    }
}

/// Resolves redirects and extracts canonical URL + OpenGraph metadata in Rust.
pub fn resolve_social_link(raw_url: &str, provider_hint: Option<&str>) -> Result<Value, String> {
    let parsed = Url::parse(raw_url).map_err(|_| "Invalid URL".to_string())?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("Unsupported URL scheme".into());
    }
    let host = parsed.host_str().unwrap_or("");
    let provider = provider_hint
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| detect_provider(host));

    let resp = ureq::get(raw_url)
        .set("User-Agent", USER_AGENT)
        .set("Accept", "text/html,application/xhtml+xml,*/*;q=0.8")
        .timeout(std::time::Duration::from_secs(12))
        .call()
        .map_err(|e| format!("Resolve failed: {e}"))?;

    let final_url = resp.get_url().to_string();
    let mut buf = Vec::new();
    use std::io::Read;
    let _ = resp.into_reader().take(256 * 1024).read_to_end(&mut buf);
    let html = String::from_utf8_lossy(&buf);
    let meta = parsers::parse_html_metadata_map(&html);
    let first = |k: &str| meta.get(k).and_then(|v| v.first()).cloned();

    Ok(json!({
        "provider": provider,
        "url": final_url,
        "title": first("og:title").or_else(|| first("twitter:title")),
        "description": first("og:description").or_else(|| first("twitter:description")).or_else(|| first("description")),
        "image": first("og:image").or_else(|| first("twitter:image")),
        "video": first("og:video").or_else(|| first("og:video:secure_url")),
        "siteName": first("og:site_name"),
    }))
}

/// Fetches structured post metadata & media URLs for X/Twitter, TikTok, Instagram, or OpenGraph pages.
pub fn fetch_social_post(raw_url: &str) -> Result<Value, String> {
    let parsed = Url::parse(raw_url).map_err(|_| "Invalid URL".to_string())?;
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let provider = detect_provider(&host);

    if provider == "x" {
        // Use FxTwitter JSON API (fast, no headless browser, zero auth)
        let api_url = format!(
            "https://api.fxtwitter.com{}",
            parsed.path().trim_end_matches('/')
        );
        if let Ok(resp) = ureq::get(&api_url)
            .set("User-Agent", USER_AGENT)
            .timeout(std::time::Duration::from_secs(10))
            .call()
        {
            if let Ok(data) = serde_json::from_reader::<_, Value>(resp.into_reader()) {
                if let Some(tweet) = data.get("tweet") {
                    let mut media = Vec::new();
                    if let Some(videos) = tweet.pointer("/media/videos").and_then(Value::as_array) {
                        for v in videos {
                            if let Some(u) = v.get("url").and_then(Value::as_str) {
                                media.push(json!({
                                    "kind": "video",
                                    "url": u,
                                    "width": v.get("width").and_then(Value::as_u64),
                                    "height": v.get("height").and_then(Value::as_u64),
                                }));
                            }
                        }
                    }
                    if let Some(photos) = tweet.pointer("/media/photos").and_then(Value::as_array) {
                        for p in photos {
                            if let Some(u) = p.get("url").and_then(Value::as_str) {
                                media.push(json!({
                                    "kind": "image",
                                    "url": u,
                                    "width": p.get("width").and_then(Value::as_u64),
                                    "height": p.get("height").and_then(Value::as_u64),
                                }));
                            }
                        }
                    }
                    return Ok(json!({
                        "provider": "x",
                        "url": raw_url,
                        "author": tweet.pointer("/author/screen_name").and_then(Value::as_str),
                        "title": tweet.pointer("/author/name").and_then(Value::as_str),
                        "text": tweet.get("text").and_then(Value::as_str),
                        "media": media,
                    }));
                }
            }
        }
    }

    // Fallback: OpenGraph metadata extraction
    let resolved = resolve_social_link(raw_url, Some(provider))?;
    let mut media = Vec::new();
    if let Some(v) = resolved.get("video").and_then(Value::as_str) {
        media.push(json!({ "kind": "video", "url": v }));
    }
    if let Some(i) = resolved.get("image").and_then(Value::as_str) {
        media.push(json!({ "kind": "image", "url": i }));
    }
    Ok(json!({
        "provider": provider,
        "url": resolved.get("url").and_then(Value::as_str).unwrap_or(raw_url),
        "title": resolved.get("title"),
        "text": resolved.get("description"),
        "media": media,
    }))
}

/// Downloads social media directly to disk in Rust (zero V8 buffering),
/// optionally compresses video under `limit_bytes`, and registers it with
/// `media_server` for streaming via `lowcord-media://media/<token>`.
pub fn download_social_media(
    media_url: &str,
    cache_dir: &Path,
    limit_bytes: Option<u64>,
    compress: bool,
) -> Result<Value, String> {
    let max_bytes = limit_bytes.unwrap_or(50 * 1024 * 1024).min(100 * 1024 * 1024) as usize;
    let fetched = http_engine::fetch_remote(media_url, None, max_bytes)?;
    std::fs::create_dir_all(cache_dir).map_err(|e| e.to_string())?;

    let is_video = fetched.content_type.starts_with("video/");
    let ext = if is_video {
        "mp4"
    } else if fetched.content_type.contains("png") {
        "png"
    } else if fetched.content_type.contains("webp") {
        "webp"
    } else {
        "jpg"
    };
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let raw_path = cache_dir.join(format!("social-{ts}.{ext}"));
    std::fs::write(&raw_path, &fetched.bytes).map_err(|e| e.to_string())?;

    let final_path = if is_video && compress {
        let budget = limit_bytes.unwrap_or(10 * 1024 * 1024);
        if (fetched.bytes.len() as u64) > budget {
            let out_path = cache_dir.join(format!("social-{ts}-compressed.mp4"));
            if video_pipeline::compress_video(&raw_path, &out_path, budget).is_ok() {
                let _ = std::fs::remove_file(&raw_path);
                out_path
            } else {
                raw_path
            }
        } else {
            raw_path
        }
    } else {
        raw_path
    };

    let size = std::fs::metadata(&final_path).map(|m| m.len()).unwrap_or(0);
    let (token, _http_url) =
        media_server::register_file(final_path.clone(), fetched.content_type.clone())?;

    Ok(json!({
        "token": token,
        "mediaUrl": format!("lowcord-media://media/{token}"),
        "path": final_path.to_string_lossy(),
        "contentType": fetched.content_type,
        "size": size,
    }))
}
