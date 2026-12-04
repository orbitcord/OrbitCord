//! High-speed parsers for social HTML OpenGraph metadata, RedGIFs 7.5k tag
//! search indexing, and HLS (.m3u8) playlists.
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use url::Url;

fn decode_html_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(rel_end) = bytes[i + 1..bytes.len().min(i + 16)]
                .iter()
                .position(|&b| b == b';')
            {
                let entity = &input[i + 1..i + 1 + rel_end];
                let decoded = if let Some(rest) = entity.strip_prefix('#') {
                    let cp = if let Some(hex) = rest.strip_prefix('x').or_else(|| rest.strip_prefix('X')) {
                        u32::from_str_radix(hex, 16).ok()
                    } else {
                        rest.parse::<u32>().ok()
                    };
                    cp.and_then(char::from_u32)
                } else {
                    match entity.to_ascii_lowercase().as_str() {
                        "amp" => Some('&'),
                        "lt" => Some('<'),
                        "gt" => Some('>'),
                        "quot" => Some('"'),
                        "apos" => Some('\''),
                        "nbsp" => Some(' '),
                        _ => None,
                    }
                };
                if let Some(ch) = decoded {
                    out.push(ch);
                    i += rel_end + 2;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn find_attr<'a>(tag: &'a str, target: &str) -> Option<&'a str> {
    let bytes = tag.as_bytes();
    let n = bytes.len();
    let mut i = 0;
    // Skip tag name
    while i < n && !bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    while i < n {
        while i < n && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        let name_start = i;
        while i < n && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-' || bytes[i] == b'_' || bytes[i] == b':') {
            i += 1;
        }
        let name = &tag[name_start..i];
        while i < n && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < n && bytes[i] == b'=' {
            i += 1;
            while i < n && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < n && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let quote = bytes[i];
                i += 1;
                let val_start = i;
                while i < n && bytes[i] != quote {
                    i += 1;
                }
                let val = &tag[val_start..i];
                if i < n {
                    i += 1;
                }
                if name.eq_ignore_ascii_case(target) {
                    return Some(val);
                }
            } else {
                let val_start = i;
                while i < n && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                    i += 1;
                }
                let val = &tag[val_start..i];
                if name.eq_ignore_ascii_case(target) {
                    return Some(val);
                }
            }
        } else if i == name_start {
            i += 1;
        }
    }
    None
}

/// Extracts every `<meta>` and `<link>` tag into a map of key -> values in
/// document order, matching `social-posts.cjs`'s `metadata(html)`.
pub fn parse_html_metadata_map(html: &str) -> HashMap<String, Vec<String>> {
    let bytes = html.as_bytes();
    let n = bytes.len();
    let mut values: HashMap<String, Vec<String>> = HashMap::new();
    let mut i = 0;
    while i + 5 < n {
        let Some(rel) = memchr::memchr(b'<', &bytes[i..n - 5]) else {
            break;
        };
        i += rel;
        let b1 = bytes[i + 1] | 0x20;
        if b1 == b'm' || b1 == b'l' {
            let is_meta = b1 == b'm'
                && bytes[i + 2..i + 5].eq_ignore_ascii_case(b"eta")
                && (bytes[i + 5].is_ascii_whitespace() || bytes[i + 5] == b'/' || bytes[i + 5] == b'>');
            let is_link = b1 == b'l'
                && bytes[i + 2..i + 5].eq_ignore_ascii_case(b"ink")
                && (bytes[i + 5].is_ascii_whitespace() || bytes[i + 5] == b'/' || bytes[i + 5] == b'>');
            if is_meta || is_link {
                if let Some(rel_end) = memchr::memchr(b'>', &bytes[i + 5..]) {
                    let j = i + 5 + rel_end;
                    let tag = &html[i..=j];
                    let key_raw = find_attr(tag, "property")
                        .or_else(|| find_attr(tag, "name"))
                        .map(|s| decode_html_entities(s).to_ascii_lowercase())
                        .or_else(|| {
                            if is_link {
                                find_attr(tag, "rel").map(|r| {
                                    format!("link:{}", decode_html_entities(r).to_ascii_lowercase())
                                })
                            } else {
                                None
                            }
                        });
                    let val_raw = find_attr(tag, "content")
                        .or_else(|| find_attr(tag, "href"))
                        .map(decode_html_entities);
                    if let (Some(k), Some(v)) = (key_raw, val_raw) {
                        if !k.is_empty() {
                            values.entry(k).or_default().push(v);
                        }
                    }
                    i = j + 1;
                    continue;
                } else {
                    break;
                }
            }
        }
        i += 1;
    }
    values
}

pub fn parse_html_metadata(html: &str) -> Value {
    let values = parse_html_metadata_map(html);
    let mut obj = Map::with_capacity(values.len());
    for (k, v) in values {
        obj.insert(k, Value::Array(v.into_iter().map(Value::String).collect()));
    }
    Value::Object(obj)
}

// --- RedGIFs Tag Search Index ---

struct TagEntry {
    name: String,
    lower: String,
    count: Option<u64>,
}

struct TagRegistry {
    next: u64,
    indexes: HashMap<u64, Vec<TagEntry>>,
}

fn tag_registry() -> &'static Mutex<TagRegistry> {
    static REG: OnceLock<Mutex<TagRegistry>> = OnceLock::new();
    REG.get_or_init(|| {
        Mutex::new(TagRegistry {
            next: 0,
            indexes: HashMap::new(),
        })
    })
}

pub fn create_tag_index(entries: Vec<(String, Option<u64>)>) -> u64 {
    let mut list: Vec<TagEntry> = entries
        .into_iter()
        .map(|(name, count)| {
            let lower = name.to_ascii_lowercase();
            TagEntry { name, lower, count }
        })
        .collect();
    list.sort_by(|a, b| b.count.unwrap_or(0).cmp(&a.count.unwrap_or(0)));
    let mut reg = tag_registry().lock().unwrap();
    reg.next += 1;
    let id = reg.next;
    reg.indexes.insert(id, list);
    id
}

pub struct TagSearchResult {
    pub tags: Vec<(String, Option<u64>)>,
    pub more: bool,
    pub total: usize,
}

pub fn search_tag_index_raw(
    id: u64,
    query: &str,
    page: usize,
    page_size: usize,
) -> Result<TagSearchResult, String> {
    let reg = tag_registry().lock().unwrap();
    let list = reg.indexes.get(&id).ok_or("expired tag index")?;
    let needle = query.trim().trim_start_matches('#').trim().to_ascii_lowercase();
    let skip = page.saturating_sub(1).saturating_mul(page_size);
    let mut out = Vec::with_capacity(page_size);
    let total: usize;

    if needle.is_empty() {
        total = list.len();
        for item in list.iter().skip(skip).take(page_size) {
            out.push((item.name.clone(), item.count));
        }
    } else {
        let mut prefix_indices = Vec::new();
        let mut sub_indices = Vec::new();
        for (idx, item) in list.iter().enumerate() {
            if item.lower.starts_with(&needle) {
                prefix_indices.push(idx);
            } else if item.lower.contains(&needle) {
                sub_indices.push(idx);
            }
        }
        total = prefix_indices.len() + sub_indices.len();
        for idx in prefix_indices.into_iter().chain(sub_indices).skip(skip).take(page_size) {
            let item = &list[idx];
            out.push((item.name.clone(), item.count));
        }
    }
    Ok(TagSearchResult {
        tags: out,
        more: skip + page_size < total,
        total,
    })
}

pub fn search_tag_index(id: u64, query: &str, page: usize, page_size: usize) -> Result<Value, String> {
    let res = search_tag_index_raw(id, query, page, page_size)?;
    let tags: Vec<Value> = res
        .tags
        .into_iter()
        .map(|(name, count)| json!({ "id": name, "name": name, "videos": count }))
        .collect();
    Ok(json!({
        "tags": tags,
        "more": res.more,
        "total": res.total,
    }))
}

pub fn drop_tag_index(id: u64) {
    tag_registry().lock().unwrap().indexes.remove(&id);
}

// --- HLS (.m3u8) Playlist Parser ---

fn quoted_attr<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("{key}=\"");
    let pos = line.find(&needle)?;
    let rest = &line[pos + needle.len()..];
    let end = rest.find('"')?;
    Some(&rest[..end])
}

pub fn parse_hls_playlist(text: &str, base_url: &str) -> Result<Value, String> {
    if !text.trim_start().starts_with("#EXTM3U") {
        return Err("invalid-playlist".into());
    }
    let base = Url::parse(base_url).map_err(|_| "invalid-url".to_string())?;
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();

    for line in &lines {
        if (line.starts_with("#EXT-X-KEY:") || line.starts_with("#EXT-X-SESSION-KEY:"))
            && !(line.contains("METHOD=NONE,") || line.ends_with("METHOD=NONE"))
        {
            return Err("protected-stream".into());
        }
    }

    let mut audio_groups: HashMap<String, String> = HashMap::new();
    for line in &lines {
        if line.starts_with("#EXT-X-MEDIA:") && line.contains("TYPE=AUDIO") {
            if let (Some(group), Some(uri)) = (quoted_attr(line, "GROUP-ID"), quoted_attr(line, "URI")) {
                if let Ok(resolved) = base.join(uri) {
                    if !audio_groups.contains_key(group) || line.contains("DEFAULT=YES") {
                        audio_groups.insert(group.to_string(), resolved.to_string());
                    }
                }
            }
        }
    }

    let mut variants = Vec::new();
    for i in 0..lines.len() {
        let line = lines[i];
        if line.starts_with("#EXT-X-STREAM-INF:") {
            let mut audio_url: Option<String> = None;
            if line.contains("AUDIO=") {
                let group = quoted_attr(line, "AUDIO").or_else(|| {
                    let pos = line.find("AUDIO=")?;
                    let rest = &line[pos + 6..];
                    Some(rest.split(',').next()?.trim().trim_matches('"'))
                });
                audio_url = group.and_then(|g| audio_groups.get(g)).cloned();
                if audio_url.is_none() {
                    return Err("separate-audio".into());
                }
            }
            let rate = line
                .find("BANDWIDTH=")
                .and_then(|pos| {
                    let rest = &line[pos + 10..];
                    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
                    digits.parse::<u64>().ok()
                })
                .unwrap_or(0);
            if let Some(next) = lines.get(i + 1) {
                if !next.starts_with('#') {
                    let resolved = base.join(next).map_err(|_| "invalid-url".to_string())?;
                    variants.push(json!({
                        "url": resolved.to_string(),
                        "rate": rate,
                        "audioUrl": audio_url,
                    }));
                }
            }
        }
    }
    if !variants.is_empty() {
        return Ok(json!({ "kind": "master", "variants": variants, "segments": [] }));
    }

    if !lines.iter().any(|&l| l == "#EXT-X-ENDLIST")
        || lines.iter().any(|l| {
            l.starts_with("#EXT-X-BYTERANGE")
                || l.starts_with("#EXT-X-DISCONTINUITY")
                || l.starts_with("#EXT-X-GAP")
        })
    {
        return Err("unsupported-stream".into());
    }

    let mut segments = Vec::new();
    for line in &lines {
        if line.starts_with("#EXT-X-MAP:") {
            if line.contains("BYTERANGE") {
                return Err("unsupported-stream".into());
            }
            let uri = quoted_attr(line, "URI").ok_or("unsupported-stream")?;
            let resolved = base.join(uri).map_err(|_| "invalid-url".to_string())?;
            segments.push(Value::String(resolved.to_string()));
        } else if !line.starts_with('#') {
            let resolved = base.join(line).map_err(|_| "invalid-url".to_string())?;
            segments.push(Value::String(resolved.to_string()));
        }
    }
    if segments.is_empty() || segments.len() > 4096 {
        return Err("invalid-playlist".into());
    }
    Ok(json!({ "kind": "media", "variants": [], "segments": segments }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_og_meta_and_entities() {
        let html = r#"<meta property="og:title" content="A &amp; &#x27;B&#x27;"><link rel="canonical" href="https://x.com/1">"#;
        let v = parse_html_metadata(html);
        assert_eq!(v["og:title"][0], "A & 'B'");
        assert_eq!(v["link:canonical"][0], "https://x.com/1");
    }

    #[test]
    fn parses_hls_segments() {
        let m3u8 = "#EXTM3U\n#EXTINF:4,\nseg0.ts\n#EXTINF:4,\nseg1.ts\n#EXT-X-ENDLIST\n";
        let v = parse_hls_playlist(m3u8, "https://cdn.example.com/a/index.m3u8").unwrap();
        assert_eq!(v["kind"], "media");
        assert_eq!(v["segments"][0], "https://cdn.example.com/a/seg0.ts");
        assert_eq!(v["segments"][1], "https://cdn.example.com/a/seg1.ts");
    }
}
