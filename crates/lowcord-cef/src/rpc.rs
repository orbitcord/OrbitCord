//! Privileged `lowcord-ipc://` CEF custom scheme handler exposing all
//! `lowcord_native` Rust modules directly to `https://discord.com` with native
//! binary framing and zero Node.js / Electron.
use cef::{rc::*, wrap_resource_handler, wrap_scheme_handler_factory, *};
use lowcord_native::{
    archive, backend::Backend, extensions_engine::{self, ExtensionPrefs}, gif, http_engine, image,
    image_ops, iso_scrub, media_catalog, media_sources_rs, os_native, platform_icons,
    social_engine,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

pub struct SharedState {
    pub data_dir: PathBuf,
    pub backend: Mutex<Backend>,
    pub prefs: Mutex<ExtensionPrefs>,
    pub gifs: Mutex<(u64, HashMap<u64, gif::Encoder>)>,
    wake_pending: AtomicBool,
}

impl SharedState {
    pub fn new(data_dir: PathBuf) -> Arc<Self> {
        let prefs = ExtensionPrefs::load(&data_dir);
        Arc::new(Self {
            backend: Mutex::new(Backend::new(data_dir.clone())),
            data_dir,
            prefs: Mutex::new(prefs),
            gifs: Mutex::new((0, HashMap::new())),
            wake_pending: AtomicBool::new(false),
        })
    }

    pub fn mark_wake_pending(&self) {
        self.wake_pending.store(true, Ordering::Release);
    }

    pub fn take_wake_pending(&self) -> bool {
        self.wake_pending.swap(false, Ordering::AcqRel)
    }
}

struct RpcResponse {
    status: i32,
    content_type: String,
    extra_header: Option<(String, String)>,
    body: Vec<u8>,
}

impl RpcResponse {
    fn ok_json(result: Value) -> Self {
        Self {
            status: 200,
            content_type: "application/json".into(),
            extra_header: None,
            body: serde_json::to_vec(&json!({ "result": result })).unwrap_or_default(),
        }
    }
    fn err(msg: impl Into<String>) -> Self {
        Self {
            status: 400,
            content_type: "application/json".into(),
            extra_header: None,
            body: serde_json::to_vec(&json!({ "error": msg.into() })).unwrap_or_default(),
        }
    }
    fn ok_bytes(body: Vec<u8>, extra: Option<(String, String)>) -> Self {
        Self {
            status: 200,
            content_type: "application/octet-stream".into(),
            extra_header: extra,
            body,
        }
    }
}

fn read_post_bytes(request: &mut Request) -> Vec<u8> {
    let Some(post_data) = request.post_data() else {
        return Vec::new();
    };
    let count = post_data.element_count();
    if count == 0 {
        return Vec::new();
    }
    let mut elements: Vec<Option<PostDataElement>> = vec![None; count];
    post_data.elements(Some(&mut elements));
    let mut out = Vec::new();
    for el in elements.into_iter().flatten() {
        let sz = el.bytes_count();
        if sz > 0 && out.len() + sz <= 64 * 1024 * 1024 {
            let mut chunk = vec![0u8; sz];
            let read = el.bytes(sz, chunk.as_mut_ptr());
            out.extend_from_slice(&chunk[..read]);
        }
    }
    out
}

fn parse_query(url_str: &str) -> HashMap<String, String> {
    url::Url::parse(url_str)
        .map(|u| u.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect())
        .unwrap_or_default()
}

fn dispatch_rpc(state: &SharedState, method: &str, query: &HashMap<String, String>, body: &[u8]) -> RpcResponse {
    let json_body = || -> Value {
        serde_json::from_slice(body).unwrap_or(Value::Null)
    };
    match method {
        "notify" | "openExternal" | "log" => {
            let cmd = match method {
                "openExternal" => "open_external",
                other => other,
            };
            let mut b = state.backend.lock().unwrap();
            match b.execute(cmd, json_body()) {
                Ok(v) => RpcResponse::ok_json(v),
                Err(e) => RpcResponse::err(e),
            }
        }
        "setBadge" => {
            let count = json_body().get("count").and_then(Value::as_u64).unwrap_or(0) as u32;
            let _ = platform_icons::set_dock_badge(count);
            RpcResponse::ok_json(Value::Null)
        }
        "touchIdAvailable" => RpcResponse::ok_json(Value::Bool(os_native::touch_id_available())),
        "cleanUrl" => {
            let url = json_body().get("url").and_then(Value::as_str).unwrap_or("").to_string();
            RpcResponse::ok_json(Value::String(extensions_engine::clean_url(&url)))
        }
        "translateText" => {
            let v = json_body();
            let text = v.get("text").and_then(Value::as_str).unwrap_or("");
            let lang = v.get("targetLang").and_then(Value::as_str).unwrap_or("en");
            match extensions_engine::translate_text(text, lang) {
                Ok(r) => RpcResponse::ok_json(r),
                Err(e) => RpcResponse::err(e),
            }
        }
        "extensionPrefs" | "setEmbedPreferences" => {
            let v = json_body();
            let mut p = state.prefs.lock().unwrap();
            if let Some(b) = v.get("noTracking").and_then(Value::as_bool) { p.no_tracking = b; }
            if let Some(b) = v.get("silentTyping").and_then(Value::as_bool) { p.silent_typing = b; }
            if let Some(b) = v.get("youtubeAdblock").and_then(Value::as_bool) { p.youtube_adblock = b; }
            if let Some(b) = v.get("cleanUrls").and_then(Value::as_bool) { p.clean_urls = b; }
            if let Some(b) = v.get("fullQualityImages").and_then(Value::as_bool) { p.full_quality_images = b; }
            let _ = p.save(&state.data_dir);
            RpcResponse::ok_json(serde_json::to_value(&*p).unwrap_or(Value::Null))
        }
        "sanitizeImage" => {
            let (meta, out) = image::sanitize(body);
            let meta_str = serde_json::to_string(&meta).unwrap_or_else(|_| "{}".into());
            RpcResponse::ok_bytes(out, Some(("X-Lowcord-Meta".into(), meta_str)))
        }
        "mediaProcess" => {
            let op = query.get("op").map(String::as_str).unwrap_or("");
            let mut guard = state.gifs.lock().unwrap();
            match op {
                "gif_new" => {
                    let w: u64 = query.get("width").and_then(|s| s.parse().ok()).unwrap_or(0);
                    let h: u64 = query.get("height").and_then(|s| s.parse().ok()).unwrap_or(0);
                    let fps: f64 = query.get("fps").and_then(|s| s.parse().ok()).unwrap_or(12.0);
                    match gif::Encoder::new(&json!({ "width": w, "height": h, "fps": fps })) {
                        Ok(enc) => {
                            guard.0 += 1;
                            let id = guard.0;
                            guard.1.insert(id, enc);
                            RpcResponse::ok_json(json!(id))
                        }
                        Err(e) => RpcResponse::err(e.to_string()),
                    }
                }
                "gif_sample" => {
                    let id: u64 = query.get("handle").and_then(|s| s.parse().ok()).unwrap_or(0);
                    match guard.1.get_mut(&id) {
                        Some(enc) => match enc.sample(body) {
                            Ok(()) => RpcResponse::ok_json(Value::Null),
                            Err(e) => RpcResponse::err(e.to_string()),
                        },
                        None => RpcResponse::err("expired GIF"),
                    }
                }
                "gif_start" => {
                    let id: u64 = query.get("handle").and_then(|s| s.parse().ok()).unwrap_or(0);
                    match guard.1.get_mut(&id) {
                        Some(enc) => RpcResponse::ok_bytes(enc.start(), None),
                        None => RpcResponse::err("expired GIF"),
                    }
                }
                "gif_frame" => {
                    let id: u64 = query.get("handle").and_then(|s| s.parse().ok()).unwrap_or(0);
                    let idx: usize = query.get("index").and_then(|s| s.parse().ok()).unwrap_or(0);
                    match guard.1.get_mut(&id) {
                        Some(enc) => match enc.frame(body, idx) {
                            Ok(bytes) => RpcResponse::ok_bytes(bytes, None),
                            Err(e) => RpcResponse::err(e.to_string()),
                        },
                        None => RpcResponse::err("expired GIF"),
                    }
                }
                "gif_close" => {
                    let id: u64 = query.get("handle").and_then(|s| s.parse().ok()).unwrap_or(0);
                    guard.1.remove(&id);
                    RpcResponse::ok_json(Value::Null)
                }
                _ => RpcResponse::err("unknown media command"),
            }
        }
        "fetchRemote" => {
            let v = json_body();
            let url = v.get("url").and_then(Value::as_str).unwrap_or("");
            let opts = v.get("options");
            let as_mode = opts.and_then(|o| o.get("as")).and_then(Value::as_str).unwrap_or("bytes");
            let max_bytes = opts.and_then(|o| o.get("maxBytes")).and_then(Value::as_u64).unwrap_or(8 * 1024 * 1024) as usize;
            let range = opts.and_then(|o| o.get("range")).and_then(Value::as_array).and_then(|a| {
                Some((a.first()?.as_u64()?, a.get(1)?.as_u64()?))
            });
            match http_engine::fetch_remote(url, range, max_bytes) {
                Ok(r) => {
                    let mut obj = http_engine::remote_fetch_result_to_meta(&r);
                    let body_val = match as_mode {
                        "text" => Value::String(String::from_utf8_lossy(&r.bytes).into_owned()),
                        "dataUrl" => Value::String(http_engine::bytes_to_data_url(&r.content_type, &r.bytes)),
                        _ => Value::Array(r.bytes.into_iter().map(|b| Value::from(b)).collect()),
                    };
                    obj["body"] = body_val;
                    RpcResponse::ok_json(obj)
                }
                Err(e) => RpcResponse::err(e),
            }
        }
        "downloadDroppedImage" => {
            let v = json_body();
            let url = v.get("url").and_then(Value::as_str).unwrap_or("");
            match http_engine::download_dropped_image(url) {
                Ok(img) => RpcResponse::ok_json(json!({
                    "name": img.name,
                    "type": img.mime,
                    "data": img.bytes,
                })),
                Err(e) => RpcResponse::err(e),
            }
        }
        "planIsoMediaScrub" => match iso_scrub::plan_scrub(body) {
            Ok(patches) => RpcResponse::ok_json(iso_scrub::patches_to_json(patches)),
            Err(e) => RpcResponse::err(e),
        },
        "zipParseEntries" => {
            let count: usize = query.get("count").and_then(|s| s.parse().ok()).unwrap_or(5000);
            match archive::zip_parse_entries(body, count) {
                Ok((entries, truncated)) => {
                    let list: Vec<Value> = entries
                        .into_iter()
                        .map(|e| {
                            json!({
                                "name": e.name,
                                "size": e.size,
                                "compressed": e.compressed,
                                "method": e.method,
                                "offset": e.offset,
                                "encrypted": e.encrypted,
                                "directory": e.directory,
                            })
                        })
                        .collect();
                    RpcResponse::ok_json(json!({ "entries": list, "truncated": truncated }))
                }
                Err(e) => RpcResponse::err(e),
            }
        }
        "zipInflateRaw" => {
            let max: usize = query.get("maxBytes").and_then(|s| s.parse().ok()).unwrap_or(2 * 1024 * 1024);
            match archive::inflate_raw_bounded(body, max) {
                Ok(out) => RpcResponse::ok_bytes(out, None),
                Err(e) => RpcResponse::err(e),
            }
        }
        "editImage" => {
            let spec_str = query.get("spec").map(String::as_str).unwrap_or("{}");
            let spec: Value = serde_json::from_str(spec_str).unwrap_or(Value::Null);
            let rotate_cw = spec
                .get("rotate")
                .or_else(|| spec.get("rotateCw"))
                .and_then(Value::as_u64)
                .unwrap_or(0) as u32;
            let flip_h = spec.get("flipH").and_then(Value::as_bool).unwrap_or(false);
            let flip_v = spec.get("flipV").and_then(Value::as_bool).unwrap_or(false);
            let to_rect = |v: &Value| -> Option<image_ops::Rect> {
                Some(image_ops::Rect {
                    x: v.get("x")?.as_u64()? as u32,
                    y: v.get("y")?.as_u64()? as u32,
                    width: v.get("width")?.as_u64()? as u32,
                    height: v.get("height")?.as_u64()? as u32,
                })
            };
            let crop = spec.get("crop").and_then(to_rect);
            let boxes: Vec<image_ops::Rect> = spec
                .get("boxes")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(to_rect).collect())
                .unwrap_or_default();
            match image_ops::edit_image(body, rotate_cw, flip_h, flip_v, crop, &boxes) {
                Ok(out) => RpcResponse::ok_bytes(out, None),
                Err(e) => RpcResponse::err(e),
            }
        }
        "updateStatus" => RpcResponse::ok_json(json!({
            "status": "idle",
            "currentVersion": "0.1.44",
            "installMode": "dmg",
        })),
        "checkForUpdates" => match os_native::fetch_latest_release() {
            Ok(rel) => {
                let tag = rel.get("tag_name").and_then(Value::as_str).unwrap_or("0.1.44");
                let newer = os_native::is_newer_version(tag, "0.1.44").unwrap_or(false);
                RpcResponse::ok_json(json!({
                    "status": if newer { "available" } else { "up-to-date" },
                    "currentVersion": "0.1.44",
                    "version": tag.trim_start_matches('v'),
                    "installMode": "dmg",
                }))
            }
            Err(e) => RpcResponse::err(e),
        },
        "background" => RpcResponse::ok_json(json!({ "sleep": false, "minutes": 15, "efficiency": true })),
        "traces" => RpcResponse::ok_json(json!({ "clearOnQuit": false, "signOut": false, "cacheBytes": 0 })),
        "privacyPreferences" => RpcResponse::ok_json(json_body()),
        "resolveSocialLink" => {
            let v = json_body();
            let url = v.get("url").and_then(Value::as_str).unwrap_or("");
            let provider = v.get("provider").and_then(Value::as_str);
            match social_engine::resolve_social_link(url, provider) {
                Ok(r) => RpcResponse::ok_json(r),
                Err(e) => RpcResponse::err(e),
            }
        }
        "socialPost" => {
            let v = json_body();
            let url = v.get("url").and_then(Value::as_str).unwrap_or("");
            match social_engine::fetch_social_post(url) {
                Ok(r) => RpcResponse::ok_json(r),
                Err(e) => RpcResponse::err(e),
            }
        }
        "socialVideo" | "socialMedia" => {
            let v = json_body();
            let url = v.get("url").and_then(Value::as_str).unwrap_or("");
            let limit = v.get("limit").and_then(Value::as_u64);
            let compress = v.get("compress").and_then(Value::as_bool).unwrap_or(true);
            let cache_dir = state.data_dir.join("social-cache");
            match social_engine::download_social_media(url, &cache_dir, limit, compress) {
                Ok(r) => RpcResponse::ok_json(r),
                Err(e) => RpcResponse::err(e),
            }
        }
        "redgifsSearch" => {
            let v = json_body();
            let q = v.get("query").and_then(Value::as_str).unwrap_or("");
            let page = v.get("page").and_then(Value::as_u64).unwrap_or(1) as u32;
            let count = v.get("count").and_then(Value::as_u64).unwrap_or(24) as u32;
            match media_catalog::redgifs_search(q, page, count) {
                Ok(r) => RpcResponse::ok_json(r),
                Err(e) => RpcResponse::err(e),
            }
        }
        "redgifsPrepare" => {
            let v = json_body();
            let url = v.get("url").and_then(Value::as_str).unwrap_or("");
            let cache_dir = state.data_dir.join("preview-cache");
            match media_catalog::prepare_cached_media(url, &cache_dir) {
                Ok(r) => RpcResponse::ok_json(r),
                Err(e) => RpcResponse::err(e),
            }
        }
        "redgifsRelease" => {
            let v = json_body();
            if let Some(tok) = v.get("token").and_then(Value::as_str) {
                media_catalog::release_cached_media(tok);
            }
            RpcResponse::ok_json(Value::Null)
        }
        "reddit" => {
            let v = json_body();
            let sub = v.get("subreddit").and_then(Value::as_str).unwrap_or("all");
            let sort = v.get("sort").and_then(Value::as_str).unwrap_or("hot");
            let limit = v.get("limit").and_then(Value::as_u64).unwrap_or(25) as u32;
            let after = v.get("after").and_then(Value::as_str);
            match media_catalog::reddit_listing(sub, sort, limit, after) {
                Ok(r) => RpcResponse::ok_json(r),
                Err(e) => RpcResponse::err(e),
            }
        }
        "mediaSources" => {
            let v = json_body();
            let action = v.get("action").and_then(Value::as_str).unwrap_or("scan");
            match action {
                "register" => {
                    let p = v.get("path").and_then(Value::as_str).unwrap_or("");
                    match media_sources_rs::register_local_media(std::path::Path::new(p)) {
                        Ok(r) => RpcResponse::ok_json(r),
                        Err(e) => RpcResponse::err(e),
                    }
                }
                _ => {
                    let dir = v.get("dir").and_then(Value::as_str).unwrap_or("");
                    let max = v.get("max").and_then(Value::as_u64).unwrap_or(500) as usize;
                    match media_sources_rs::scan_directory(std::path::Path::new(dir), max) {
                        Ok(r) => RpcResponse::ok_json(r),
                        Err(e) => RpcResponse::err(e),
                    }
                }
            }
        }
        _ => RpcResponse::err(format!("Unknown RPC method: {method}")),
    }
}

wrap_resource_handler! {
    struct IpcResourceHandler {
        state: Arc<SharedState>,
        response: Arc<Mutex<Option<(RpcResponse, usize, String)>>>,
    }

    impl ResourceHandler {
        fn open(
            &self,
            request: Option<&mut Request>,
            handle_request: Option<&mut ::std::os::raw::c_int>,
            _callback: Option<&mut Callback>,
        ) -> ::std::os::raw::c_int {
            if let Some(h) = handle_request {
                *h = 1;
            }
            let Some(req) = request else {
                *self.response.lock().unwrap() = Some((RpcResponse::err("missing request"), 0, "https://discord.com".into()));
                return 1;
            };
            // Origin check: only allow Discord's main origin (or local test fixture) to invoke native RPCs.
            let origin_key = CefString::from("Origin");
            let origin = CefString::from(&req.header_by_name(Some(&origin_key))).to_string();
            if !origin.is_empty() && origin != "https://discord.com" && !origin.starts_with("http://127.0.0.1:") {
                *self.response.lock().unwrap() = Some((RpcResponse {
                    status: 403,
                    content_type: "application/json".into(),
                    extra_header: None,
                    body: b"{\"error\":\"forbidden origin\"}".to_vec(),
                }, 0, "https://discord.com".into()));
                return 1;
            }
            let allow_origin = if origin.is_empty() {
                "https://discord.com".into()
            } else {
                origin
            };
            let url_str = CefString::from(&req.url()).to_string();
            let method = url::Url::parse(&url_str)
                .ok()
                .map(|u| u.path().trim_start_matches('/').to_string())
                .unwrap_or_default();
            let query = parse_query(&url_str);
            let body = read_post_bytes(req);
            let resp = dispatch_rpc(&self.state, &method, &query, &body);
            *self.response.lock().unwrap() = Some((resp, 0, allow_origin));
            1
        }

        fn response_headers(
            &self,
            response: Option<&mut Response>,
            response_length: Option<&mut i64>,
            _redirect_url: Option<&mut CefString>,
        ) {
            let guard = self.response.lock().unwrap();
            let Some((ref resp, _, ref allow_origin)) = *guard else { return };
            if let Some(r) = response {
                r.set_status(resp.status);
                let ct = CefString::from(resp.content_type.as_str());
                r.set_mime_type(Some(&ct));
                let acao_k = CefString::from("Access-Control-Allow-Origin");
                let acao_v = CefString::from(allow_origin.as_str());
                r.set_header_by_name(Some(&acao_k), Some(&acao_v), 1);
                if let Some((ref k, ref v)) = resp.extra_header {
                    let ck = CefString::from(k.as_str());
                    let cv = CefString::from(v.as_str());
                    r.set_header_by_name(Some(&ck), Some(&cv), 1);
                }
            }
            if let Some(len) = response_length {
                *len = resp.body.len() as i64;
            }
        }

        fn read(
            &self,
            data_out: *mut u8,
            bytes_to_read: ::std::os::raw::c_int,
            bytes_read: Option<&mut ::std::os::raw::c_int>,
            _callback: Option<&mut ResourceReadCallback>,
        ) -> ::std::os::raw::c_int {
            let mut guard = self.response.lock().unwrap();
            let Some((ref resp, ref mut offset, _)) = *guard else {
                if let Some(br) = bytes_read { *br = 0; }
                return 0;
            };
            if *offset >= resp.body.len() {
                if let Some(br) = bytes_read { *br = 0; }
                return 0;
            }
            let avail = (resp.body.len() - *offset).min(bytes_to_read.max(0) as usize);
            unsafe {
                std::ptr::copy_nonoverlapping(resp.body.as_ptr().add(*offset), data_out, avail);
            }
            *offset += avail;
            if let Some(br) = bytes_read {
                *br = avail as i32;
            }
            1
        }
    }
}

wrap_scheme_handler_factory! {
    pub struct IpcSchemeHandlerFactory {
        state: Arc<SharedState>,
    }

    impl SchemeHandlerFactory {
        fn create(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _scheme_name: Option<&CefString>,
            _request: Option<&mut Request>,
        ) -> Option<ResourceHandler> {
            Some(IpcResourceHandler::new(
                self.state.clone(),
                Arc::new(Mutex::new(None)),
            ))
        }
    }
}
