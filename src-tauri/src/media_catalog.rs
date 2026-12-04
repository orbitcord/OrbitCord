//! Rust Reddit & RedGIFs API client + disk-backed LRU preview cache
//! (replaces `reddit.cjs`, `redgifs.cjs`, `redgifs-cache.cjs`, `media-cache.cjs`
//! in the CEF shell). Streams previews via `lowcord-media://media/<token>`.
use crate::{http_engine, media_server};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const USER_AGENT: &str = "OrbitCord/0.1.46 (Rust native media client)";
const MAX_CACHE_BYTES: u64 = 128 * 1024 * 1024;

struct RedgifsAuth {
    token: String,
    fetched_at: Instant,
}

fn redgifs_auth_cache() -> &'static Mutex<Option<RedgifsAuth>> {
    static AUTH: OnceLock<Mutex<Option<RedgifsAuth>>> = OnceLock::new();
    AUTH.get_or_init(|| Mutex::new(None))
}

fn get_redgifs_token() -> Result<String, String> {
    let mut guard = redgifs_auth_cache().lock().unwrap();
    if let Some(ref a) = *guard {
        if a.fetched_at.elapsed() < Duration::from_secs(30 * 60) {
            return Ok(a.token.clone());
        }
    }
    let resp = ureq::get("https://api.redgifs.com/v2/auth/temporary")
        .set("User-Agent", USER_AGENT)
        .timeout(Duration::from_secs(10))
        .call()
        .map_err(|e| format!("RedGIFs auth failed: {e}"))?;
    let val: Value = serde_json::from_reader(resp.into_reader()).map_err(|e| e.to_string())?;
    let token = val
        .get("token")
        .and_then(Value::as_str)
        .ok_or_else(|| "Missing RedGIFs token".to_string())?
        .to_string();
    *guard = Some(RedgifsAuth {
        token: token.clone(),
        fetched_at: Instant::now(),
    });
    Ok(token)
}

/// Searches RedGIFs v2 API directly from Rust.
pub fn redgifs_search(query: &str, page: u32, count: u32) -> Result<Value, String> {
    let token = get_redgifs_token()?;
    let count = count.clamp(1, 80);
    let page = page.max(1);
    let endpoint = if query.trim().is_empty() {
        format!("https://api.redgifs.com/v2/gifs/trending?page={page}&count={count}")
    } else {
        let q: String = url::form_urlencoded::byte_serialize(query.trim().as_bytes()).collect();
        format!("https://api.redgifs.com/v2/gifs/search?search_text={q}&page={page}&count={count}")
    };
    let resp = ureq::get(&endpoint)
        .set("User-Agent", USER_AGENT)
        .set("Authorization", &format!("Bearer {token}"))
        .timeout(Duration::from_secs(12))
        .call()
        .map_err(|e| format!("RedGIFs search failed: {e}"))?;
    let data: Value = serde_json::from_reader(resp.into_reader()).map_err(|e| e.to_string())?;
    let gifs = data
        .get("gifs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let total_pages = data.get("pages").and_then(Value::as_u64).unwrap_or(1) as u32;
    let items: Vec<Value> = gifs
        .into_iter()
        .filter_map(|g| {
            let id = g.get("id")?.as_str()?;
            let sd = g.pointer("/urls/sd").and_then(Value::as_str);
            let hd = g.pointer("/urls/hd").and_then(Value::as_str);
            let poster = g.pointer("/urls/poster").and_then(Value::as_str);
            Some(json!({
                "id": id,
                "width": g.get("width").and_then(Value::as_u64).unwrap_or(0),
                "height": g.get("height").and_then(Value::as_u64).unwrap_or(0),
                "duration": g.get("duration").and_then(Value::as_f64).unwrap_or(0.0),
                "sd": sd,
                "hd": hd,
                "poster": poster,
            }))
        })
        .collect();
    Ok(json!({
        "items": items,
        "more": page < total_pages,
        "page": page,
    }))
}

fn evict_lru_cache(dir: &Path, budget: u64) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<(PathBuf, u64, std::time::SystemTime)> = rd
        .flatten()
        .filter_map(|e| {
            let meta = e.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
            Some((e.path(), meta.len(), mtime))
        })
        .collect();
    let mut total: u64 = files.iter().map(|f| f.1).sum();
    if total <= budget {
        return;
    }
    files.sort_by_key(|f| f.2);
    for (p, sz, _) in files {
        if total <= budget {
            break;
        }
        if std::fs::remove_file(&p).is_ok() {
            total = total.saturating_sub(sz);
        }
    }
}

/// Downloads a media preview URL into the Rust disk LRU cache and registers it
/// with `media_server` for zero-copy streaming over `lowcord-media://`.
pub fn prepare_cached_media(url: &str, cache_dir: &Path) -> Result<Value, String> {
    std::fs::create_dir_all(cache_dir).map_err(|e| e.to_string())?;
    let fetched = http_engine::fetch_remote(url, None, 25 * 1024 * 1024)?;
    let ext = if fetched.content_type.contains("mp4") {
        "mp4"
    } else if fetched.content_type.contains("webm") {
        "webm"
    } else if fetched.content_type.contains("png") {
        "png"
    } else {
        "bin"
    };
    let digest = ring::digest::digest(&ring::digest::SHA256, url.as_bytes());
    let key: String = digest.as_ref()[..8].iter().map(|b| format!("{b:02x}")).collect();
    let path = cache_dir.join(format!("preview-{key}.{ext}"));
    std::fs::write(&path, &fetched.bytes).map_err(|e| e.to_string())?;
    evict_lru_cache(cache_dir, MAX_CACHE_BYTES);

    let size = fetched.bytes.len() as u64;
    let (token, _http_url) = media_server::register_file(path, fetched.content_type.clone())?;
    Ok(json!({
        "token": token,
        "mediaUrl": format!("lowcord-media://media/{token}"),
        "contentType": fetched.content_type,
        "size": size,
    }))
}

pub fn release_cached_media(token: &str) {
    media_server::unregister_file(token);
}

/// Fetches a Reddit listing JSON directly from Rust and extracts normalized media items.
pub fn reddit_listing(subreddit: &str, sort: &str, limit: u32, after: Option<&str>) -> Result<Value, String> {
    let clean_sub: String = subreddit
        .trim()
        .trim_start_matches("r/")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    let sub = if clean_sub.is_empty() { "all" } else { clean_sub.as_str() };
    let sort_clean = match sort {
        "new" | "top" | "rising" | "hot" => sort,
        _ => "hot",
    };
    let lim = limit.clamp(1, 50);
    let mut url = format!("https://www.reddit.com/r/{sub}/{sort_clean}.json?raw_json=1&limit={lim}");
    if let Some(a) = after.filter(|s| !s.is_empty()) {
        url.push_str("&after=");
        url.push_str(a);
    }
    let resp = ureq::get(&url)
        .set("User-Agent", USER_AGENT)
        .timeout(Duration::from_secs(12))
        .call()
        .map_err(|e| format!("Reddit fetch failed: {e}"))?;
    let data: Value = serde_json::from_reader(resp.into_reader()).map_err(|e| e.to_string())?;
    let children = data
        .pointer("/data/children")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let next_after = data.pointer("/data/after").and_then(Value::as_str).map(String::from);
    let items: Vec<Value> = children
        .into_iter()
        .filter_map(|c| {
            let d = c.get("data")?;
            let id = d.get("id")?.as_str()?;
            let title = d.get("title").and_then(Value::as_str).unwrap_or("");
            let url = d.get("url_overridden_by_dest").or_else(|| d.get("url")).and_then(Value::as_str)?;
            let video = d.pointer("/secure_media/reddit_video/fallback_url").and_then(Value::as_str);
            let thumb = d.get("thumbnail").and_then(Value::as_str);
            Some(json!({
                "id": id,
                "title": title,
                "author": d.get("author").and_then(Value::as_str),
                "subreddit": d.get("subreddit").and_then(Value::as_str),
                "url": url,
                "video": video,
                "thumbnail": thumb,
                "over18": d.get("over_18").and_then(Value::as_bool).unwrap_or(false),
            }))
        })
        .collect();
    Ok(json!({
        "items": items,
        "after": next_after,
    }))
}
