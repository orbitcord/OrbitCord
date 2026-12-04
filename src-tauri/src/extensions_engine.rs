//! Native Rust extensions engine shared by both the Tier 2 CEF shell and the
//! Electron N-API addon:
//! - Network-level request filtering (`noTracking`, `silentTyping`, `youtubeAdblock`)
//! - Native URL rewriting (`fullQualityImages`: media.discordapp.net -> cdn.discordapp.com)
//! - Tracking parameter stripping (`cleanUrls`)
//! - Native Google Translate HTTP client (`translate`)
//! - Active theme CSS extraction (`assembleThemeCss`)
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use std::time::Duration;
use url::Url;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionPrefs {
    #[serde(default = "default_true")]
    pub no_tracking: bool,
    #[serde(default = "default_true")]
    pub silent_typing: bool,
    #[serde(default = "default_true")]
    pub youtube_adblock: bool,
    #[serde(default = "default_true")]
    pub clean_urls: bool,
    #[serde(default)]
    pub full_quality_images: bool,
}

fn default_true() -> bool {
    true
}

impl Default for ExtensionPrefs {
    fn default() -> Self {
        Self {
            no_tracking: true,
            silent_typing: true,
            youtube_adblock: true,
            clean_urls: true,
            full_quality_images: false,
        }
    }
}

impl ExtensionPrefs {
    pub fn load(data_dir: &Path) -> Self {
        let path = data_dir.join("extensions-prefs.json");
        fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, data_dir: &Path) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(self).map_err(|e| e.to_string())?;
        crate::os_native::write_file_atomic(&data_dir.join("extensions-prefs.json"), &bytes)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RequestDecision {
    Allow,
    Block(&'static str),
    Redirect(String),
}

/// Evaluates an outbound Chromium network request against native Rust extensions.
/// Runs directly inside `CefResourceRequestHandler::on_before_resource_load`
/// (and optionally Electron `session.webRequest.onBeforeRequest`).
pub fn evaluate_request(url_str: &str, method: &str, prefs: &ExtensionPrefs) -> RequestDecision {
    let Ok(url) = Url::parse(url_str) else {
        return RequestDecision::Allow;
    };
    let Some(host) = url.host_str() else {
        return RequestDecision::Allow;
    };
    let path = url.path();

    // 1. No Tracking: block Discord telemetry/science & Sentry natively
    if prefs.no_tracking {
        if matches!(host, "discord.com" | "discordapp.com" | "canary.discord.com" | "ptb.discord.com")
            && (path.contains("/api/v") && (path.ends_with("/science") || path.ends_with("/metrics"))
                || path.starts_with("/api/science"))
        {
            return RequestDecision::Block("noTracking");
        }
        if host == "sentry.io"
            || host.ends_with(".sentry.io")
            || host == "sentry.discord.com"
            || host == "o64374.ingest.sentry.io"
        {
            return RequestDecision::Block("noTracking");
        }
    }

    // 2. Silent Typing: drop POST /channels/*/typing natively
    if prefs.silent_typing
        && method.eq_ignore_ascii_case("POST")
        && matches!(host, "discord.com" | "discordapp.com" | "canary.discord.com" | "ptb.discord.com")
        && path.contains("/channels/")
        && path.ends_with("/typing")
    {
        return RequestDecision::Block("silentTyping");
    }

    // 3. YouTube Adblock: block ad/telemetry endpoints at the network layer
    if prefs.youtube_adblock {
        if host.ends_with("doubleclick.net")
            || host.ends_with("googlesyndication.com")
            || host.ends_with("googleadservices.com")
            || (host.ends_with("youtube.com")
                && (path.starts_with("/pagead/")
                    || path.starts_with("/ptracking")
                    || path.starts_with("/api/stats/ads")
                    || path.starts_with("/youtubei/v1/log_event")))
        {
            return RequestDecision::Block("youtubeAdblock");
        }
    }

    // 4. Full-Quality Images: rewrite media.discordapp.net/attachments/... -> cdn.discordapp.com
    if prefs.full_quality_images && host == "media.discordapp.net" {
        if let Some(rewritten) = crate::http_engine::full_quality_url(url_str) {
            return RequestDecision::Redirect(rewritten);
        }
    }

    RequestDecision::Allow
}

const TRACKING_PARAMS: &[&str] = &[
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_term",
    "utm_content",
    "utm_id",
    "utm_cid",
    "utm_reader",
    "utm_name",
    "utm_social",
    "utm_social-type",
    "fbclid",
    "gclid",
    "dclid",
    "msclkid",
    "mc_cid",
    "mc_eid",
    "igshid",
    "igsh",
    "si",
    "ref_src",
    "ref_url",
    "s",
    "pp",
    "feature",
    "spm",
    "mkt_tok",
    "_hsenc",
    "_hsmi",
    "yclid",
    "oly_anon_id",
    "oly_enc_id",
    "vero_id",
    "wickedid",
    "twclid",
    "tt_medium",
    "tt_content",
    "share_id",
];

/// Strips common tracking query parameters from an HTTP(S) URL while preserving
/// functional parameters (like `?v=`, `?t=`, `?img_index=`, `?ex=`, `?hm=`).
pub fn clean_url(input: &str) -> String {
    let Ok(mut url) = Url::parse(input) else {
        return input.to_string();
    };
    if !matches!(url.scheme(), "http" | "https") || url.query().is_none() {
        return input.to_string();
    }
    let host = url.host_str().unwrap_or("");
    let is_discord_cdn = matches!(
        host,
        "cdn.discordapp.com" | "media.discordapp.net" | "images-ext-1.discordapp.net" | "images-ext-2.discordapp.net"
    );
    if is_discord_cdn {
        return input.to_string();
    }
    let kept: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(k, _)| {
            let kl = k.to_ascii_lowercase();
            if kl.starts_with("utm_") {
                return false;
            }
            // Keep `s` on search engines where it's the search query
            if kl == "s" && !matches!(host, "x.com" | "twitter.com" | "www.x.com" | "www.twitter.com") {
                return true;
            }
            !TRACKING_PARAMS.contains(&kl.as_str())
        })
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    if kept.is_empty() {
        url.set_query(None);
    } else {
        let mut qp = url.query_pairs_mut();
        qp.clear();
        for (k, v) in kept {
            qp.append_pair(&k, &v);
        }
    }
    url.into()
}

/// Native Google Translate client (replaces renderer fetch in `translate.js`).
pub fn translate_text(text: &str, target_lang: &str) -> Result<Value, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.len() > 8000 {
        return Err("Invalid text length".into());
    }
    let tl = if target_lang.is_empty()
        || target_lang.len() > 16
        || !target_lang
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        "en"
    } else {
        target_lang
    };
    let mut url = Url::parse("https://translate.googleapis.com/translate_a/single").unwrap();
    url.query_pairs_mut()
        .append_pair("client", "gtx")
        .append_pair("sl", "auto")
        .append_pair("tl", tl)
        .append_pair("dt", "t")
        .append_pair("q", trimmed);
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(8))
        .timeout_read(Duration::from_secs(10))
        .build();
    let resp = agent
        .get(url.as_str())
        .call()
        .map_err(|e| format!("Translate request failed: {e}"))?;
    let parsed: Value = serde_json::from_reader(resp.into_reader())
        .map_err(|_| "Invalid translate response".to_string())?;
    let mut translated = String::new();
    if let Some(arr) = parsed.get(0).and_then(Value::as_array) {
        for seg in arr {
            if let Some(piece) = seg.get(0).and_then(Value::as_str) {
                translated.push_str(piece);
            }
        }
    }
    let detected = parsed
        .get(2)
        .and_then(Value::as_str)
        .unwrap_or("auto")
        .to_string();
    Ok(json!({
        "translated": translated,
        "detectedLang": detected,
        "targetLang": tl,
    }))
}

/// Extracts base CSS + only the active `/* @theme <id> */` section from `themes.css`,
/// matching `themes.js` so inactive themes never enter Blink's style cascade.
pub fn assemble_theme_css(themes_css: &str, active_theme: &str) -> String {
    if active_theme.is_empty() || active_theme == "discord" {
        return String::new();
    }
    let mut base = String::new();
    let mut active_block = String::new();
    let mut current: Option<String> = None;

    for line in themes_css.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("/*") {
            if let Some(inner) = rest.strip_suffix("*/") {
                let inner = inner.trim();
                if let Some(id) = inner.strip_prefix("@theme ") {
                    current = Some(id.trim().to_string());
                    continue;
                }
            }
        }
        match &current {
            None => {
                base.push_str(line);
                base.push('\n');
            }
            Some(id) if id == active_theme => {
                active_block.push_str(line);
                active_block.push('\n');
            }
            _ => {}
        }
    }
    if active_block.is_empty() {
        base
    } else {
        format!("{base}\n{active_block}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_tracking_typing_and_youtube_ads() {
        let prefs = ExtensionPrefs {
            full_quality_images: true,
            ..Default::default()
        };
        assert_eq!(
            evaluate_request("https://discord.com/api/v9/science", "POST", &prefs),
            RequestDecision::Block("noTracking")
        );
        assert_eq!(
            evaluate_request("https://discord.com/api/v9/channels/123/typing", "POST", &prefs),
            RequestDecision::Block("silentTyping")
        );
        assert_eq!(
            evaluate_request("https://googleads.g.doubleclick.net/pagead/ads", "GET", &prefs),
            RequestDecision::Block("youtubeAdblock")
        );
        assert_eq!(
            evaluate_request(
                "https://media.discordapp.net/attachments/1/2/pic.png?ex=a&is=b&hm=c&width=400",
                "GET",
                &prefs
            ),
            RequestDecision::Redirect(
                "https://cdn.discordapp.com/attachments/1/2/pic.png?ex=a&is=b&hm=c".into()
            )
        );
        assert_eq!(
            evaluate_request("https://discord.com/api/v9/channels/123/messages", "GET", &prefs),
            RequestDecision::Allow
        );
    }

    #[test]
    fn cleans_tracking_params_and_preserves_functional_ones() {
        assert_eq!(
            clean_url("https://www.youtube.com/watch?v=dQw4w9WgXcQ&si=abc123&utm_source=share&t=42"),
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42"
        );
        assert_eq!(
            clean_url("https://x.com/user/status/12345?s=20&t=xyz&utm_medium=web"),
            "https://x.com/user/status/12345?t=xyz"
        );
    }

    #[test]
    fn extracts_only_active_theme_css() {
        let css = ":root { --a: 1; }\n/* @theme phosphor */\n:root { --bg: #000; }\n/* @theme warm */\n:root { --bg: #fff; }\n";
        let out = assemble_theme_css(css, "phosphor");
        assert!(out.contains("--a: 1"));
        assert!(out.contains("--bg: #000"));
        assert!(!out.contains("--bg: #fff"));
        assert_eq!(assemble_theme_css(css, "discord"), "");
    }
}
