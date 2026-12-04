//! Node-API (N-API v8) entry point exposing all 8 OrbitCord Rust subsystems in-process.
use crate::napi_sys::*;
use crate::{
    archive, backend, extensions_engine, gif, http_engine, image, image_ops, iso_scrub,
    media_pipeline, media_server, mp4_mux, os_native, parsers, platform_icons, updater,
    video_pipeline,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::ptr;
use std::sync::{Mutex, OnceLock};

struct GifRegistry {
    next: u64,
    encoders: HashMap<u64, gif::Encoder>,
}

fn gif_registry() -> &'static Mutex<GifRegistry> {
    static REG: OnceLock<Mutex<GifRegistry>> = OnceLock::new();
    REG.get_or_init(|| {
        Mutex::new(GifRegistry {
            next: 0,
            encoders: HashMap::new(),
        })
    })
}

fn backend_registry() -> &'static Mutex<HashMap<String, backend::Backend>> {
    static REG: OnceLock<Mutex<HashMap<String, backend::Backend>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

// ============================================================================
// Step 1: Backend RPC, Image Sanitization, Incremental GIF Encoder
// ============================================================================

unsafe extern "C" fn fn_backend_call(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<3>(env, info);
    if argc < 2 {
        return throw_error(env, "backendCall(dataDir, command, argsJson?) requires 2 args");
    }
    let data_dir = match get_string(env, argv[0]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    let command = match get_string(env, argv[1]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    let args_val: Value = if argc >= 3 {
        match get_opt_string(env, argv[2]) {
            Ok(Some(s)) if !s.is_empty() => match serde_json::from_str(&s) {
                Ok(v) => v,
                Err(_) => return throw_error(env, "invalid JSON args"),
            },
            Ok(_) => Value::Null,
            Err(e) => return throw_error(env, &e),
        }
    } else {
        Value::Null
    };

    let mut map = backend_registry().lock().unwrap();
    let backend = map
        .entry(data_dir.clone())
        .or_insert_with(|| backend::Backend::new(PathBuf::from(data_dir)));
    match backend.execute(&command, args_val) {
        Ok(val) => json_to_napi(env, &val),
        Err(e) => throw_error(env, &e),
    }
}

unsafe extern "C" fn fn_sanitize_image(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<1>(env, info);
    if argc < 1 {
        return throw_error(env, "sanitizeImage(bytes) requires 1 arg");
    }
    let bytes = match get_bytes_vec(env, argv[0]) {
        Ok(b) => b,
        Err(e) => return throw_error(env, &e),
    };
    spawn_async(
        env,
        "lowcord_sanitize_image",
        move || Ok(image::sanitize(&bytes)),
        |env, (meta, out_bytes)| {
            let obj = json_to_napi(env, &meta);
            if meta.get("status").and_then(Value::as_str) == Some("processed") {
                let buf = to_buffer(env, &out_bytes);
                set_prop(env, obj, "bytes", buf);
            }
            obj
        },
    )
}

unsafe extern "C" fn fn_sanitize_image_sync(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<1>(env, info);
    if argc < 1 {
        return throw_error(env, "sanitizeImageSync(bytes) requires 1 arg");
    }
    let bytes = match get_bytes_slice(env, argv[0]) {
        Ok(b) => b,
        Err(e) => return throw_error(env, &e),
    };
    let (meta, out_bytes) = image::sanitize(bytes);
    let obj = json_to_napi(env, &meta);
    if meta.get("status").and_then(Value::as_str) == Some("processed") {
        let buf = to_buffer(env, &out_bytes);
        set_prop(env, obj, "bytes", buf);
    }
    obj
}

unsafe extern "C" fn fn_gif_new(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<3>(env, info);
    if argc < 3 {
        return throw_error(env, "gifNew(width, height, fps) requires 3 args");
    }
    let width = match get_u64(env, argv[0]) {
        Ok(v) => v,
        Err(e) => return throw_error(env, &e),
    };
    let height = match get_u64(env, argv[1]) {
        Ok(v) => v,
        Err(e) => return throw_error(env, &e),
    };
    let fps = match get_f64(env, argv[2]) {
        Ok(v) => v,
        Err(e) => return throw_error(env, &e),
    };
    let mut reg = gif_registry().lock().unwrap();
    if reg.encoders.len() >= 4 {
        return throw_error(env, "GIF busy");
    }
    let args = json!({ "width": width, "height": height, "fps": fps });
    match gif::Encoder::new(&args) {
        Ok(enc) => {
            reg.next += 1;
            let id = reg.next;
            reg.encoders.insert(id, enc);
            to_f64(env, id as f64)
        }
        Err(e) => throw_error(env, &e.to_string()),
    }
}

unsafe extern "C" fn fn_gif_sample(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<2>(env, info);
    if argc < 2 {
        return throw_error(env, "gifSample(handle, rgba) requires 2 args");
    }
    let id = match get_u64(env, argv[0]) {
        Ok(v) => v,
        Err(e) => return throw_error(env, &e),
    };
    let bytes = match get_bytes_slice(env, argv[1]) {
        Ok(b) => b,
        Err(e) => return throw_error(env, &e),
    };
    let mut reg = gif_registry().lock().unwrap();
    let enc = match reg.encoders.get_mut(&id) {
        Some(e) => e,
        None => return throw_error(env, "expired GIF"),
    };
    match enc.sample(bytes) {
        Ok(()) => null(env),
        Err(e) => throw_error(env, &e.to_string()),
    }
}

unsafe extern "C" fn fn_gif_start(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<1>(env, info);
    if argc < 1 {
        return throw_error(env, "gifStart(handle) requires 1 arg");
    }
    let id = match get_u64(env, argv[0]) {
        Ok(v) => v,
        Err(e) => return throw_error(env, &e),
    };
    let mut reg = gif_registry().lock().unwrap();
    let enc = match reg.encoders.get_mut(&id) {
        Some(e) => e,
        None => return throw_error(env, "expired GIF"),
    };
    to_buffer(env, &enc.start())
}

unsafe extern "C" fn fn_gif_frame(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<3>(env, info);
    if argc < 3 {
        return throw_error(env, "gifFrame(handle, rgba, index) requires 3 args");
    }
    let id = match get_u64(env, argv[0]) {
        Ok(v) => v,
        Err(e) => return throw_error(env, &e),
    };
    let bytes = match get_bytes_slice(env, argv[1]) {
        Ok(b) => b,
        Err(e) => return throw_error(env, &e),
    };
    let index = match get_u64(env, argv[2]) {
        Ok(v) => v as usize,
        Err(e) => return throw_error(env, &e),
    };
    let mut reg = gif_registry().lock().unwrap();
    let enc = match reg.encoders.get_mut(&id) {
        Some(e) => e,
        None => return throw_error(env, "expired GIF"),
    };
    match enc.frame(bytes, index) {
        Ok(data) => to_buffer(env, &data),
        Err(e) => throw_error(env, &e.to_string()),
    }
}

unsafe extern "C" fn fn_gif_close(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<1>(env, info);
    if argc < 1 {
        return throw_error(env, "gifClose(handle) requires 1 arg");
    }
    let id = match get_u64(env, argv[0]) {
        Ok(v) => v,
        Err(e) => return throw_error(env, &e),
    };
    gif_registry().lock().unwrap().encoders.remove(&id);
    null(env)
}

// ============================================================================
// Step 2: MP4 Muxer, End-to-End Media Pipeline, HTML/Tag/HLS Parsers
// ============================================================================

unsafe extern "C" fn fn_mp4_mux_buffers(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<2>(env, info);
    if argc < 2 {
        return throw_error(env, "mp4MuxBuffers(video, audio) requires 2 args");
    }
    let v = match get_bytes_slice(env, argv[0]) {
        Ok(b) => b,
        Err(e) => return throw_error(env, &e),
    };
    let a = match get_bytes_slice(env, argv[1]) {
        Ok(b) => b,
        Err(e) => return throw_error(env, &e),
    };
    match mp4_mux::mux_buffers(v, a) {
        Ok(out) => to_buffer(env, &out),
        Err(e) => throw_error(env, &e),
    }
}

unsafe extern "C" fn fn_mp4_mux_to_file(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<3>(env, info);
    if argc < 3 {
        return throw_error(env, "mp4MuxToFile(videoPath, audioPath, outputPath) requires 3 args");
    }
    let vp = match get_string(env, argv[0]) {
        Ok(s) => PathBuf::from(s),
        Err(e) => return throw_error(env, &e),
    };
    let ap = match get_string(env, argv[1]) {
        Ok(s) => PathBuf::from(s),
        Err(e) => return throw_error(env, &e),
    };
    let op = match get_string(env, argv[2]) {
        Ok(s) => PathBuf::from(s),
        Err(e) => return throw_error(env, &e),
    };
    spawn_async(
        env,
        "lowcord_mp4_mux_to_file",
        move || mp4_mux::mux_to_file(&vp, &ap, &op),
        |env, size| {
            let mut obj = ptr::null_mut();
            napi_create_object(env, &mut obj);
            let sv = to_f64(env, size as f64);
            set_prop(env, obj, "size", sv);
            obj
        },
    )
}

unsafe extern "C" fn fn_download_and_mux_mp4(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<4>(env, info);
    if argc < 4 {
        return throw_error(env, "downloadAndMuxMp4(videoUrl, audioUrl, outputPath, limit) requires 4 args");
    }
    let video_url = match get_string(env, argv[0]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    let audio_url = match get_opt_string(env, argv[1]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    let output_path = match get_string(env, argv[2]) {
        Ok(s) => PathBuf::from(s),
        Err(e) => return throw_error(env, &e),
    };
    let limit = match get_u64(env, argv[3]) {
        Ok(v) => v,
        Err(e) => return throw_error(env, &e),
    };
    spawn_async(
        env,
        "lowcord_download_and_mux_mp4",
        move || media_pipeline::download_and_mux_mp4(&video_url, audio_url.as_deref(), &output_path, limit),
        |env, size| {
            let mut obj = ptr::null_mut();
            napi_create_object(env, &mut obj);
            let sv = to_f64(env, size as f64);
            set_prop(env, obj, "size", sv);
            obj
        },
    )
}

unsafe extern "C" fn fn_read_file_range(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<3>(env, info);
    if argc < 3 {
        return throw_error(env, "readFileRange(path, start, length) requires 3 args");
    }
    let path = match get_string(env, argv[0]) {
        Ok(s) => PathBuf::from(s),
        Err(e) => return throw_error(env, &e),
    };
    let start = match get_u64(env, argv[1]) {
        Ok(v) => v,
        Err(e) => return throw_error(env, &e),
    };
    let length = match get_u64(env, argv[2]) {
        Ok(v) => v as usize,
        Err(e) => return throw_error(env, &e),
    };
    spawn_async(
        env,
        "lowcord_read_file_range",
        move || media_pipeline::read_file_range(&path, start, length),
        |env, bytes| to_buffer(env, &bytes),
    )
}

unsafe extern "C" fn fn_parse_html_metadata(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<1>(env, info);
    if argc < 1 {
        return throw_error(env, "parseHtmlMetadata(html) requires 1 arg");
    }
    let html = match get_string(env, argv[0]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    let map = parsers::parse_html_metadata_map(&html);
    let mut obj = ptr::null_mut();
    napi_create_object(env, &mut obj);
    for (k, vals) in map {
        let mut arr = ptr::null_mut();
        napi_create_array_with_length(env, vals.len(), &mut arr);
        for (i, s) in vals.iter().enumerate() {
            let sv = to_string(env, s);
            napi_set_element(env, arr, i as u32, sv);
        }
        set_prop(env, obj, &k, arr);
    }
    obj
}

unsafe extern "C" fn fn_create_tag_index(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<1>(env, info);
    if argc < 1 {
        return throw_error(env, "createTagIndex(entries) requires 1 arg");
    }
    let mut len = 0u32;
    if napi_get_array_length(env, argv[0], &mut len) != NAPI_OK {
        return throw_error(env, "expected array of [name, count]");
    }
    let mut entries = Vec::with_capacity(len as usize);
    for i in 0..len {
        let mut pair = ptr::null_mut();
        if napi_get_element(env, argv[0], i, &mut pair) != NAPI_OK {
            continue;
        }
        let mut nval = ptr::null_mut();
        let mut cval = ptr::null_mut();
        napi_get_element(env, pair, 0, &mut nval);
        napi_get_element(env, pair, 1, &mut cval);
        if let Ok(name) = get_string(env, nval) {
            let count = get_u64(env, cval).ok();
            entries.push((name, count));
        }
    }
    to_f64(env, parsers::create_tag_index(entries) as f64)
}

unsafe extern "C" fn fn_search_tag_index(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<4>(env, info);
    if argc < 4 {
        return throw_error(env, "searchTagIndex(id, query, page, pageSize) requires 4 args");
    }
    let id = match get_u64(env, argv[0]) {
        Ok(v) => v,
        Err(e) => return throw_error(env, &e),
    };
    let query = match get_string(env, argv[1]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    let page = match get_u64(env, argv[2]) {
        Ok(v) => v as usize,
        Err(e) => return throw_error(env, &e),
    };
    let page_size = match get_u64(env, argv[3]) {
        Ok(v) => v as usize,
        Err(e) => return throw_error(env, &e),
    };
    match parsers::search_tag_index_raw(id, &query, page, page_size) {
        Ok(res) => {
            let mut arr = ptr::null_mut();
            napi_create_array_with_length(env, res.tags.len(), &mut arr);
            for (i, (name, count)) in res.tags.iter().enumerate() {
                let mut item = ptr::null_mut();
                napi_create_object(env, &mut item);
                let nv = to_string(env, name);
                set_prop_cstr(env, item, c"id", nv);
                set_prop_cstr(env, item, c"name", nv);
                let cv = match count {
                    Some(c) => to_f64(env, *c as f64),
                    None => null(env),
                };
                set_prop_cstr(env, item, c"videos", cv);
                napi_set_element(env, arr, i as u32, item);
            }
            let mut root = ptr::null_mut();
            napi_create_object(env, &mut root);
            set_prop_cstr(env, root, c"tags", arr);
            let mv = to_bool(env, res.more);
            set_prop_cstr(env, root, c"more", mv);
            let tv = to_u32(env, res.total as u32);
            set_prop_cstr(env, root, c"total", tv);
            root
        }
        Err(e) => throw_error(env, &e),
    }
}

unsafe extern "C" fn fn_drop_tag_index(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<1>(env, info);
    if argc >= 1 {
        if let Ok(id) = get_u64(env, argv[0]) {
            parsers::drop_tag_index(id);
        }
    }
    null(env)
}

unsafe extern "C" fn fn_parse_hls_playlist(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<2>(env, info);
    if argc < 2 {
        return throw_error(env, "parseHlsPlaylist(text, baseUrl) requires 2 args");
    }
    let text = match get_string(env, argv[0]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    let base_url = match get_string(env, argv[1]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    match parsers::parse_hls_playlist(&text, &base_url) {
        Ok(v) => json_to_napi(env, &v),
        Err(e) => throw_error(env, &e),
    }
}

// ============================================================================
// Step 3: Native Image Compression, Batch Thumbnails, GIF Compression, Pixel Ops
// ============================================================================

unsafe extern "C" fn fn_compress_image(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<3>(env, info);
    if argc < 3 {
        return throw_error(env, "compressImage(input, dir, limit) requires 3 args");
    }
    let input = match get_string(env, argv[0]) {
        Ok(s) => PathBuf::from(s),
        Err(e) => return throw_error(env, &e),
    };
    let dir = match get_string(env, argv[1]) {
        Ok(s) => PathBuf::from(s),
        Err(e) => return throw_error(env, &e),
    };
    let limit = match get_u64(env, argv[2]) {
        Ok(v) => v as usize,
        Err(e) => return throw_error(env, &e),
    };
    spawn_async(
        env,
        "lowcord_compress_image",
        move || image_ops::compress_image_to_file(&input, &dir, limit),
        |env, out_path| to_string(env, &out_path),
    )
}

unsafe extern "C" fn fn_compress_gif(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<3>(env, info);
    if argc < 3 {
        return throw_error(env, "compressGif(input, dir, limit) requires 3 args");
    }
    let input = match get_string(env, argv[0]) {
        Ok(s) => PathBuf::from(s),
        Err(e) => return throw_error(env, &e),
    };
    let dir = match get_string(env, argv[1]) {
        Ok(s) => PathBuf::from(s),
        Err(e) => return throw_error(env, &e),
    };
    let limit = match get_u64(env, argv[2]) {
        Ok(v) => v as usize,
        Err(e) => return throw_error(env, &e),
    };
    spawn_async(
        env,
        "lowcord_compress_gif",
        move || image_ops::compress_gif_to_file(&input, &dir, limit),
        |env, out_path| to_string(env, &out_path),
    )
}

unsafe extern "C" fn fn_thumbnail_batch(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<3>(env, info);
    if argc < 3 {
        return throw_error(env, "thumbnailBatch(buffers, maxEdge, quality) requires 3 args");
    }
    let mut len = 0u32;
    if napi_get_array_length(env, argv[0], &mut len) != NAPI_OK {
        return throw_error(env, "expected array of Buffers");
    }
    let mut inputs = Vec::with_capacity(len as usize);
    for i in 0..len {
        let mut el = ptr::null_mut();
        napi_get_element(env, argv[0], i, &mut el);
        match get_bytes_vec(env, el) {
            Ok(b) => inputs.push(b),
            Err(e) => return throw_error(env, &e),
        }
    }
    let max_edge = match get_u32(env, argv[1]) {
        Ok(v) => v,
        Err(e) => return throw_error(env, &e),
    };
    let quality = match get_u32(env, argv[2]) {
        Ok(v) => v as u8,
        Err(e) => return throw_error(env, &e),
    };
    spawn_async(
        env,
        "lowcord_thumbnail_batch",
        move || Ok(image_ops::thumbnail_batch(&inputs, max_edge, quality)),
        |env, results| {
            let mut arr = ptr::null_mut();
            napi_create_array_with_length(env, results.len(), &mut arr);
            for (i, item) in results.into_iter().enumerate() {
                let v = match item {
                    Some(b) => to_buffer(env, &b),
                    None => null(env),
                };
                napi_set_element(env, arr, i as u32, v);
            }
            arr
        },
    )
}

unsafe extern "C" fn fn_stitch_png_vertical(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<1>(env, info);
    if argc < 1 {
        return throw_error(env, "stitchPngVertical(buffers) requires 1 arg");
    }
    let mut len = 0u32;
    if napi_get_array_length(env, argv[0], &mut len) != NAPI_OK {
        return throw_error(env, "expected array of PNG buffers");
    }
    let mut frames = Vec::with_capacity(len as usize);
    for i in 0..len {
        let mut el = ptr::null_mut();
        napi_get_element(env, argv[0], i, &mut el);
        match get_bytes_vec(env, el) {
            Ok(b) => frames.push(b),
            Err(e) => return throw_error(env, &e),
        }
    }
    spawn_async(
        env,
        "lowcord_stitch_png_vertical",
        move || image_ops::stitch_png_vertical(&frames),
        |env, out| to_buffer(env, &out),
    )
}

unsafe extern "C" fn fn_edit_image(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<2>(env, info);
    if argc < 2 {
        return throw_error(env, "editImage(bytes, specJson) requires 2 args");
    }
    let bytes = match get_bytes_vec(env, argv[0]) {
        Ok(b) => b,
        Err(e) => return throw_error(env, &e),
    };
    let spec_str = match get_string(env, argv[1]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    let spec: Value = match serde_json::from_str(&spec_str) {
        Ok(v) => v,
        Err(_) => return throw_error(env, "invalid edit spec JSON"),
    };
    let rotate = spec.get("rotate").and_then(Value::as_u64).unwrap_or(0) as u32;
    let flip_h = spec.get("flipH").and_then(Value::as_bool).unwrap_or(false);
    let flip_v = spec.get("flipV").and_then(Value::as_bool).unwrap_or(false);
    let parse_rect = |v: &Value| -> Option<image_ops::Rect> {
        Some(image_ops::Rect {
            x: v.get("x")?.as_u64()? as u32,
            y: v.get("y")?.as_u64()? as u32,
            width: v.get("width")?.as_u64()? as u32,
            height: v.get("height")?.as_u64()? as u32,
        })
    };
    let crop = spec.get("crop").and_then(parse_rect);
    let boxes: Vec<image_ops::Rect> = spec
        .get("boxes")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(parse_rect).collect())
        .unwrap_or_default();
    spawn_async(
        env,
        "lowcord_edit_image",
        move || image_ops::edit_image(&bytes, rotate, flip_h, flip_v, crop, &boxes),
        |env, out| to_buffer(env, &out),
    )
}

// ============================================================================
// Step 4: Video Compression Orchestrator (HW-accelerated) + Header Sniffing
// ============================================================================

unsafe extern "C" fn fn_compress_video(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<6>(env, info);
    if argc < 3 {
        return throw_error(
            env,
            "compressVideo(input, dir, limit, general?, audioInput?, remux?) requires 3 args",
        );
    }
    let input = match get_string(env, argv[0]) {
        Ok(s) => PathBuf::from(s),
        Err(e) => return throw_error(env, &e),
    };
    let dir = match get_string(env, argv[1]) {
        Ok(s) => PathBuf::from(s),
        Err(e) => return throw_error(env, &e),
    };
    let limit = match get_u64(env, argv[2]) {
        Ok(v) => v,
        Err(e) => return throw_error(env, &e),
    };
    let general = argc >= 4 && get_bool(env, argv[3]).unwrap_or(false);
    let audio_input = if argc >= 5 {
        get_opt_string(env, argv[4]).ok().flatten().map(PathBuf::from)
    } else {
        None
    };
    let remux = argc >= 6 && get_bool(env, argv[5]).unwrap_or(false);
    spawn_async(
        env,
        "lowcord_compress_video",
        move || {
            video_pipeline::compress_video_to_file(
                &input,
                &dir,
                limit,
                general,
                audio_input.as_deref(),
                remux,
            )
        },
        |env, out_path| to_string(env, &out_path),
    )
}

unsafe extern "C" fn fn_sniff_media_header(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<1>(env, info);
    if argc < 1 {
        return throw_error(env, "sniffMediaHeader(bytes) requires 1 arg");
    }
    let bytes = match get_bytes_slice(env, argv[0]) {
        Ok(b) => b,
        Err(e) => return throw_error(env, &e),
    };
    let val = video_pipeline::sniff_media_header(bytes);
    json_to_napi(env, &val)
}

// ============================================================================
// Step 5: MP4 / MOV / HEIF Privacy Metadata Scrubber
// ============================================================================

unsafe extern "C" fn fn_plan_iso_media_scrub(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<1>(env, info);
    if argc < 1 {
        return throw_error(env, "planIsoMediaScrub(bytes) requires 1 arg");
    }
    let bytes = match get_bytes_slice(env, argv[0]) {
        Ok(b) => b,
        Err(e) => return throw_error(env, &e),
    };
    match iso_scrub::plan_scrub(bytes) {
        Ok(None) => null(env),
        Ok(Some(patches)) => {
            let mut arr = ptr::null_mut();
            napi_create_array_with_length(env, patches.len(), &mut arr);
            for (i, p) in patches.into_iter().enumerate() {
                let mut obj = ptr::null_mut();
                napi_create_object(env, &mut obj);
                let ov = to_f64(env, p.offset as f64);
                let lv = to_f64(env, p.length as f64);
                set_prop_cstr(env, obj, c"offset", ov);
                set_prop_cstr(env, obj, c"length", lv);
                if let Some(b) = p.bytes {
                    let bv = to_buffer(env, &b);
                    set_prop_cstr(env, obj, c"bytes", bv);
                }
                napi_set_element(env, arr, i as u32, obj);
            }
            arr
        }
        Err(e) => throw_error(env, e),
    }
}

// ============================================================================
// Step 6: Resumable App Updater & Native SHA-256 Downloader
// ============================================================================

unsafe extern "C" fn fn_download_installer(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<6>(env, info);
    if argc < 4 {
        return throw_error(
            env,
            "downloadInstaller(url, dir, name, size, digest?, idleTimeoutMs?) requires 4 args",
        );
    }
    let url = match get_string(env, argv[0]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    let dir = match get_string(env, argv[1]) {
        Ok(s) => PathBuf::from(s),
        Err(e) => return throw_error(env, &e),
    };
    let name = match get_string(env, argv[2]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    let size = match get_u64(env, argv[3]) {
        Ok(v) => v,
        Err(e) => return throw_error(env, &e),
    };
    let digest = if argc >= 5 {
        get_opt_string(env, argv[4]).ok().flatten()
    } else {
        None
    };
    let idle_ms = if argc >= 6 {
        get_u64(env, argv[5]).unwrap_or(30_000)
    } else {
        30_000
    };
    spawn_async(
        env,
        "lowcord_download_installer",
        move || updater::download_installer(&url, &dir, &name, size, digest.as_deref(), idle_ms),
        |env, path| to_string(env, &path),
    )
}

// ============================================================================
// Step 7: Attachment Inspector & ZIP / ZIP64 Preview Engine
// ============================================================================

unsafe extern "C" fn fn_inspect_path(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<2>(env, info);
    if argc < 2 {
        return throw_error(env, "inspectPath(path, name) requires 2 args");
    }
    let path = match get_string(env, argv[0]) {
        Ok(s) => PathBuf::from(s),
        Err(e) => return throw_error(env, &e),
    };
    let name = match get_string(env, argv[1]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    spawn_async(
        env,
        "lowcord_inspect_path",
        move || archive::inspect_path(&path, &name),
        |env, val| json_to_napi(env, &val),
    )
}

unsafe extern "C" fn fn_inspect_path_sync(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<2>(env, info);
    if argc < 2 {
        return throw_error(env, "inspectPathSync(path, name) requires 2 args");
    }
    let path = match get_string(env, argv[0]) {
        Ok(s) => PathBuf::from(s),
        Err(e) => return throw_error(env, &e),
    };
    let name = match get_string(env, argv[1]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    match archive::inspect_path(&path, &name) {
        Ok(val) => json_to_napi(env, &val),
        Err(e) => throw_error(env, &e),
    }
}

unsafe extern "C" fn fn_zip_find_directory(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<1>(env, info);
    if argc < 1 {
        return throw_error(env, "zipFindDirectory(tail) requires 1 arg");
    }
    let tail = match get_bytes_slice(env, argv[0]) {
        Ok(b) => b,
        Err(e) => return throw_error(env, &e),
    };
    match archive::zip_find_directory(tail) {
        Ok(v) => json_to_napi(env, &v),
        Err(e) => throw_error(env, &e),
    }
}

unsafe extern "C" fn fn_zip_parse_entries(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<2>(env, info);
    if argc < 2 {
        return throw_error(env, "zipParseEntries(bytes, count) requires 2 args");
    }
    let bytes = match get_bytes_slice(env, argv[0]) {
        Ok(b) => b,
        Err(e) => return throw_error(env, &e),
    };
    let count = match get_u64(env, argv[1]) {
        Ok(v) => v as usize,
        Err(e) => return throw_error(env, &e),
    };
    match archive::zip_parse_entries(bytes, count) {
        Ok((entries, truncated)) => {
            let mut arr = ptr::null_mut();
            napi_create_array_with_length(env, entries.len(), &mut arr);
            for (i, e) in entries.iter().enumerate() {
                let mut obj = ptr::null_mut();
                napi_create_object(env, &mut obj);
                let nv = to_string(env, &e.name);
                let sv = to_f64(env, e.size as f64);
                let cv = to_f64(env, e.compressed as f64);
                let mv = to_u32(env, e.method as u32);
                let ov = to_f64(env, e.offset as f64);
                let ev = to_bool(env, e.encrypted);
                let dv = to_bool(env, e.directory);
                set_prop_cstr(env, obj, c"name", nv);
                set_prop_cstr(env, obj, c"size", sv);
                set_prop_cstr(env, obj, c"compressed", cv);
                set_prop_cstr(env, obj, c"method", mv);
                set_prop_cstr(env, obj, c"offset", ov);
                set_prop_cstr(env, obj, c"encrypted", ev);
                set_prop_cstr(env, obj, c"directory", dv);
                napi_set_element(env, arr, i as u32, obj);
            }
            let mut root = ptr::null_mut();
            napi_create_object(env, &mut root);
            set_prop_cstr(env, root, c"entries", arr);
            let tv = to_bool(env, truncated);
            set_prop_cstr(env, root, c"truncated", tv);
            root
        }
        Err(e) => throw_error(env, &e),
    }
}

unsafe extern "C" fn fn_inflate_raw(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<2>(env, info);
    if argc < 1 {
        return throw_error(env, "inflateRaw(bytes, maxBytes?) requires 1 arg");
    }
    let bytes = match get_bytes_slice(env, argv[0]) {
        Ok(b) => b,
        Err(e) => return throw_error(env, &e),
    };
    let max_bytes = if argc >= 2 {
        get_u64(env, argv[1]).unwrap_or(2 * 1024 * 1024) as usize
    } else {
        2 * 1024 * 1024
    };
    match archive::inflate_raw_bounded(bytes, max_bytes) {
        Ok(out) => to_buffer(env, &out),
        Err(e) => throw_error(env, &e),
    }
}

// ============================================================================
// Step 8: Platform Icons (Windows DIB ICO + macOS Native NSWorkspace FFI)
// ============================================================================

unsafe extern "C" fn fn_build_windows_ico_from_bitmaps(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let (argc, argv) = get_args::<2>(env, info);
    if argc < 2 {
        return throw_error(
            env,
            "buildWindowsIcoFromBitmaps(sizes, bitmaps) requires 2 args",
        );
    }
    let mut slen = 0u32;
    let mut blen = 0u32;
    if napi_get_array_length(env, argv[0], &mut slen) != NAPI_OK
        || napi_get_array_length(env, argv[1], &mut blen) != NAPI_OK
        || slen != blen
    {
        return throw_error(env, "sizes and bitmaps arrays must match");
    }
    let mut sizes = Vec::with_capacity(slen as usize);
    let mut slices: Vec<&[u8]> = Vec::with_capacity(blen as usize);
    for i in 0..slen {
        let mut sv = ptr::null_mut();
        let mut bv = ptr::null_mut();
        napi_get_element(env, argv[0], i, &mut sv);
        napi_get_element(env, argv[1], i, &mut bv);
        match (get_u32(env, sv), get_bytes_slice(env, bv)) {
            (Ok(s), Ok(b)) => {
                sizes.push(s);
                slices.push(b);
            }
            (Err(e), _) | (_, Err(e)) => return throw_error(env, &e),
        }
    }
    match platform_icons::build_windows_ico_from_bitmaps(&sizes, &slices) {
        Ok(ico) => to_buffer(env, &ico),
        Err(e) => throw_error(env, &e),
    }
}

unsafe extern "C" fn fn_build_windows_ico(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<1>(env, info);
    if argc < 1 {
        return throw_error(env, "buildWindowsIco(pngBytes) requires 1 arg");
    }
    let png = match get_bytes_slice(env, argv[0]) {
        Ok(b) => b,
        Err(e) => return throw_error(env, &e),
    };
    match platform_icons::build_windows_ico(png) {
        Ok(ico) => to_buffer(env, &ico),
        Err(e) => throw_error(env, &e),
    }
}

unsafe extern "C" fn fn_write_windows_ico_cached(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let (argc, argv) = get_args::<2>(env, info);
    if argc < 2 {
        return throw_error(env, "writeWindowsIcoCached(sourcePng, userData) requires 2 args");
    }
    let src = match get_string(env, argv[0]) {
        Ok(s) => PathBuf::from(s),
        Err(e) => return throw_error(env, &e),
    };
    let ud = match get_string(env, argv[1]) {
        Ok(s) => PathBuf::from(s),
        Err(e) => return throw_error(env, &e),
    };
    match platform_icons::write_windows_ico_cached(&src, &ud) {
        Ok(dst) => to_string(env, &dst),
        Err(e) => throw_error(env, &e),
    }
}

unsafe extern "C" fn fn_set_macos_bundle_icon(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let (argc, argv) = get_args::<2>(env, info);
    if argc < 1 {
        return throw_error(env, "setMacosBundleIcon(bundlePath, iconPath?) requires 1 arg");
    }
    let bundle = match get_string(env, argv[0]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    let icon = if argc >= 2 {
        get_opt_string(env, argv[1]).ok().flatten()
    } else {
        None
    };
    spawn_async(
        env,
        "lowcord_set_macos_bundle_icon",
        move || platform_icons::set_macos_bundle_icon(&bundle, icon.as_deref()),
        |env, ()| null(env),
    )
}

// ============================================================================
// Tier 1 Expansion: HTTP Engine, Media Loopback Server, & Native OS Utilities
// ============================================================================

unsafe extern "C" fn fn_full_quality_url(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<1>(env, info);
    if argc < 1 {
        return null(env);
    }
    let Ok(url) = get_string(env, argv[0]) else {
        return null(env);
    };
    match http_engine::full_quality_url(&url) {
        Some(u) => to_string(env, &u),
        None => null(env),
    }
}

unsafe extern "C" fn fn_fetch_remote(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<5>(env, info);
    if argc < 1 {
        return throw_error(
            env,
            "fetchRemote(url, asMode?, rangeStart?, rangeEnd?, maxBytes?) requires 1 arg",
        );
    }
    let url = match get_string(env, argv[0]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    let as_mode = if argc >= 2 {
        get_opt_string(env, argv[1]).ok().flatten().unwrap_or_else(|| "bytes".into())
    } else {
        "bytes".into()
    };
    let range = if argc >= 4
        && value_type(env, argv[2]) == NAPI_NUMBER
        && value_type(env, argv[3]) == NAPI_NUMBER
    {
        match (get_u64(env, argv[2]), get_u64(env, argv[3])) {
            (Ok(s), Ok(e)) => Some((s, e)),
            _ => return throw_error(env, "Invalid range"),
        }
    } else {
        None
    };
    let max_bytes = if argc >= 5 && value_type(env, argv[4]) == NAPI_NUMBER {
        get_u64(env, argv[4]).unwrap_or(8 * 1024 * 1024) as usize
    } else {
        8 * 1024 * 1024
    };
    spawn_async(
        env,
        "lowcord_fetch_remote",
        move || {
            let r = http_engine::fetch_remote(&url, range, max_bytes)?;
            Ok((r, as_mode))
        },
        |env, (r, mode)| {
            let meta = http_engine::remote_fetch_result_to_meta(&r);
            let obj = json_to_napi(env, &meta);
            let body = match mode.as_str() {
                "text" => to_string(env, &String::from_utf8_lossy(&r.bytes)),
                "dataUrl" => {
                    let s = http_engine::bytes_to_data_url(&r.content_type, &r.bytes);
                    to_string(env, &s)
                }
                _ => to_buffer(env, &r.bytes),
            };
            set_prop_cstr(env, obj, c"body", body);
            obj
        },
    )
}

unsafe extern "C" fn fn_download_dropped_image(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let (argc, argv) = get_args::<1>(env, info);
    if argc < 1 {
        return throw_error(env, "downloadDroppedImage(url) requires 1 arg");
    }
    let url = match get_string(env, argv[0]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    spawn_async(
        env,
        "lowcord_download_dropped_image",
        move || http_engine::download_dropped_image(&url),
        |env, img| {
            let mut obj = ptr::null_mut();
            napi_create_object(env, &mut obj);
            let nv = to_string(env, &img.name);
            let tv = to_string(env, &img.mime);
            let dv = to_buffer(env, &img.bytes);
            set_prop_cstr(env, obj, c"name", nv);
            set_prop_cstr(env, obj, c"type", tv);
            set_prop_cstr(env, obj, c"data", dv);
            obj
        },
    )
}

unsafe extern "C" fn fn_race_social_providers(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let (argc, argv) = get_args::<4>(env, info);
    if argc < 4 {
        return throw_error(
            env,
            "raceSocialProviders(site, path, hosts, timeoutMs) requires 4 args",
        );
    }
    let site = match get_string(env, argv[0]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    let path = match get_string(env, argv[1]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    let mut len = 0u32;
    if napi_get_array_length(env, argv[2], &mut len) != NAPI_OK {
        return throw_error(env, "hosts must be an array");
    }
    let mut hosts = Vec::with_capacity(len as usize);
    for i in 0..len {
        let mut el = ptr::null_mut();
        napi_get_element(env, argv[2], i, &mut el);
        if let Ok(h) = get_string(env, el) {
            hosts.push(h);
        }
    }
    let timeout_ms = get_u64(env, argv[3]).unwrap_or(2000);
    spawn_async(
        env,
        "lowcord_race_social_providers",
        move || Ok(http_engine::race_social_providers(&site, &path, &hosts, timeout_ms)),
        |env, winner| match winner {
            Some(h) => to_string(env, &h),
            None => null(env),
        },
    )
}

unsafe extern "C" fn fn_media_server_register(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let (argc, argv) = get_args::<2>(env, info);
    if argc < 2 {
        return throw_error(env, "mediaServerRegister(path, contentType) requires 2 args");
    }
    let path = match get_string(env, argv[0]) {
        Ok(s) => PathBuf::from(s),
        Err(e) => return throw_error(env, &e),
    };
    let ct = match get_string(env, argv[1]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    match media_server::register_file(path, ct) {
        Ok((token, url)) => {
            let mut obj = ptr::null_mut();
            napi_create_object(env, &mut obj);
            let tv = to_string(env, &token);
            let uv = to_string(env, &url);
            set_prop_cstr(env, obj, c"token", tv);
            set_prop_cstr(env, obj, c"url", uv);
            obj
        }
        Err(e) => throw_error(env, &e),
    }
}

unsafe extern "C" fn fn_media_server_unregister(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let (argc, argv) = get_args::<1>(env, info);
    if argc >= 1 {
        if let Ok(token) = get_string(env, argv[0]) {
            media_server::unregister_file(&token);
        }
    }
    null(env)
}

unsafe extern "C" fn fn_touch_id_available(
    env: napi_env,
    _info: napi_callback_info,
) -> napi_value {
    to_bool(env, os_native::touch_id_available())
}

unsafe extern "C" fn fn_is_newer_version(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let (argc, argv) = get_args::<2>(env, info);
    if argc < 2 {
        return throw_error(env, "isNewerVersion(available, current) requires 2 args");
    }
    let avail = match get_string(env, argv[0]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    let cur = match get_string(env, argv[1]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    match os_native::is_newer_version(&avail, &cur) {
        Ok(b) => to_bool(env, b),
        Err(e) => throw_error(env, &e),
    }
}

unsafe extern "C" fn fn_fetch_latest_release(
    env: napi_env,
    _info: napi_callback_info,
) -> napi_value {
    spawn_async(
        env,
        "lowcord_fetch_latest_release",
        os_native::fetch_latest_release,
        |env, val| json_to_napi(env, &val),
    )
}

unsafe extern "C" fn fn_clean_url(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<1>(env, info);
    if argc < 1 {
        return throw_error(env, "cleanUrl(url) requires 1 arg");
    }
    match get_string(env, argv[0]) {
        Ok(u) => to_string(env, &extensions_engine::clean_url(&u)),
        Err(e) => throw_error(env, &e),
    }
}

unsafe extern "C" fn fn_translate_text(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<2>(env, info);
    if argc < 2 {
        return throw_error(env, "translateText(text, targetLang) requires 2 args");
    }
    let text = match get_string(env, argv[0]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    let lang = match get_string(env, argv[1]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    spawn_async(
        env,
        "lowcord_translate_text",
        move || extensions_engine::translate_text(&text, &lang),
        |env, val| json_to_napi(env, &val),
    )
}

unsafe extern "C" fn fn_assemble_theme_css(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<2>(env, info);
    if argc < 2 {
        return throw_error(env, "assembleThemeCss(themesCss, activeTheme) requires 2 args");
    }
    let css = match get_string(env, argv[0]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    let active = match get_string(env, argv[1]) {
        Ok(s) => s,
        Err(e) => return throw_error(env, &e),
    };
    to_string(env, &extensions_engine::assemble_theme_css(&css, &active))
}

unsafe extern "C" fn fn_set_dock_badge(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<1>(env, info);
    if argc < 1 {
        return null(env);
    }
    let count = get_u32(env, argv[0]).unwrap_or(0);
    let _ = platform_icons::set_dock_badge(count);
    null(env)
}

#[no_mangle]
pub unsafe extern "C" fn napi_register_module_v1(
    env: napi_env,
    exports: napi_value,
) -> napi_value {
    // Step 1
    export_fn(env, exports, "backendCall", fn_backend_call);
    export_fn(env, exports, "sanitizeImage", fn_sanitize_image);
    export_fn(env, exports, "sanitizeImageSync", fn_sanitize_image_sync);
    export_fn(env, exports, "gifNew", fn_gif_new);
    export_fn(env, exports, "gifSample", fn_gif_sample);
    export_fn(env, exports, "gifStart", fn_gif_start);
    export_fn(env, exports, "gifFrame", fn_gif_frame);
    export_fn(env, exports, "gifClose", fn_gif_close);
    // Step 2
    export_fn(env, exports, "mp4MuxBuffers", fn_mp4_mux_buffers);
    export_fn(env, exports, "mp4MuxToFile", fn_mp4_mux_to_file);
    export_fn(env, exports, "downloadAndMuxMp4", fn_download_and_mux_mp4);
    export_fn(env, exports, "readFileRange", fn_read_file_range);
    export_fn(env, exports, "parseHtmlMetadata", fn_parse_html_metadata);
    export_fn(env, exports, "createTagIndex", fn_create_tag_index);
    export_fn(env, exports, "searchTagIndex", fn_search_tag_index);
    export_fn(env, exports, "dropTagIndex", fn_drop_tag_index);
    export_fn(env, exports, "parseHlsPlaylist", fn_parse_hls_playlist);
    // Step 3
    export_fn(env, exports, "compressImage", fn_compress_image);
    export_fn(env, exports, "compressGif", fn_compress_gif);
    export_fn(env, exports, "thumbnailBatch", fn_thumbnail_batch);
    export_fn(env, exports, "stitchPngVertical", fn_stitch_png_vertical);
    export_fn(env, exports, "editImage", fn_edit_image);
    // Step 4
    export_fn(env, exports, "compressVideo", fn_compress_video);
    export_fn(env, exports, "sniffMediaHeader", fn_sniff_media_header);
    // Step 5
    export_fn(env, exports, "planIsoMediaScrub", fn_plan_iso_media_scrub);
    // Step 6
    export_fn(env, exports, "downloadInstaller", fn_download_installer);
    // Step 7
    export_fn(env, exports, "inspectPath", fn_inspect_path);
    export_fn(env, exports, "inspectPathSync", fn_inspect_path_sync);
    export_fn(env, exports, "zipFindDirectory", fn_zip_find_directory);
    export_fn(env, exports, "zipParseEntries", fn_zip_parse_entries);
    export_fn(env, exports, "inflateRaw", fn_inflate_raw);
    // Step 8
    export_fn(env, exports, "buildWindowsIco", fn_build_windows_ico);
    export_fn(
        env,
        exports,
        "buildWindowsIcoFromBitmaps",
        fn_build_windows_ico_from_bitmaps,
    );
    export_fn(env, exports, "writeWindowsIcoCached", fn_write_windows_ico_cached);
    export_fn(env, exports, "setMacosBundleIcon", fn_set_macos_bundle_icon);
    // Tier 1 Expansion
    export_fn(env, exports, "fullQualityUrl", fn_full_quality_url);
    export_fn(env, exports, "fetchRemote", fn_fetch_remote);
    export_fn(env, exports, "downloadDroppedImage", fn_download_dropped_image);
    export_fn(env, exports, "raceSocialProviders", fn_race_social_providers);
    export_fn(env, exports, "mediaServerRegister", fn_media_server_register);
    export_fn(env, exports, "mediaServerUnregister", fn_media_server_unregister);
    export_fn(env, exports, "touchIdAvailable", fn_touch_id_available);
    export_fn(env, exports, "isNewerVersion", fn_is_newer_version);
    export_fn(env, exports, "fetchLatestRelease", fn_fetch_latest_release);
    // Extensions Engine & Dock Badge
    export_fn(env, exports, "cleanUrl", fn_clean_url);
    export_fn(env, exports, "translateText", fn_translate_text);
    export_fn(env, exports, "assembleThemeCss", fn_assemble_theme_css);
    export_fn(env, exports, "setDockBadge", fn_set_dock_badge);
    exports
}
