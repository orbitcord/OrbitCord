//! Native `lowcord-media://` CEF custom scheme handler with streaming HTTP
//! `Range` (`206 Partial Content`) support. Serves registered cached media files
//! directly from disk via `lowcord_native::media_server::lookup_file` with zero
//! loopback TCP overhead and constant memory footprint.
use cef::{rc::*, wrap_resource_handler, wrap_scheme_handler_factory, *};
use lowcord_native::media_server;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::sync::{Arc, Mutex};

struct MediaStreamState {
    status: i32,
    content_type: String,
    total_size: u64,
    start: u64,
    end: u64,
    remaining: u64,
    file: Option<File>,
    error_body: Vec<u8>,
    error_offset: usize,
    origin: String,
}

impl MediaStreamState {
    fn error(status: i32, msg: &str, origin: String) -> Self {
        Self {
            status,
            content_type: "text/plain".into(),
            total_size: 0,
            start: 0,
            end: 0,
            remaining: 0,
            file: None,
            error_body: msg.as_bytes().to_vec(),
            error_offset: 0,
            origin,
        }
    }
}

fn parse_range(header: &str, size: u64) -> Option<Result<(u64, u64), ()>> {
    let spec = header.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (a, b) = first.split_once('-')?;
    if size == 0 {
        return Some(Err(()));
    }
    let start = if a.is_empty() {
        let suffix: u64 = b.parse().ok()?;
        size.saturating_sub(suffix)
    } else {
        a.parse().ok()?
    };
    let end = if b.is_empty() {
        size - 1
    } else {
        b.parse::<u64>().ok()?.min(size - 1)
    };
    if start > end || start >= size {
        return Some(Err(()));
    }
    Some(Ok((start, end)))
}

wrap_resource_handler! {
    struct MediaResourceHandler {
        state: Arc<Mutex<Option<MediaStreamState>>>,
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
                *self.state.lock().unwrap() = Some(MediaStreamState::error(400, "missing request", "https://discord.com".into()));
                return 1;
            };

            let origin_key = CefString::from("Origin");
            let origin_raw = CefString::from(&req.header_by_name(Some(&origin_key))).to_string();
            let allow_origin = if origin_raw == "https://discord.com" || origin_raw.starts_with("http://127.0.0.1:") {
                origin_raw
            } else {
                "https://discord.com".into()
            };

            let url_str = CefString::from(&req.url()).to_string();
            let token = url::Url::parse(&url_str)
                .ok()
                .map(|u| u.path().trim_start_matches('/').to_string())
                .unwrap_or_default();

            let Some((path, content_type, size)) = media_server::lookup_file(&token) else {
                *self.state.lock().unwrap() = Some(MediaStreamState::error(404, "not found", allow_origin));
                return 1;
            };

            let range_key = CefString::from("Range");
            let range_hdr = CefString::from(&req.header_by_name(Some(&range_key))).to_string();

            let (start, end, status) = if !range_hdr.is_empty() {
                match parse_range(&range_hdr, size) {
                    Some(Ok((s, e))) => (s, e, 206),
                    Some(Err(())) => {
                        *self.state.lock().unwrap() = Some(MediaStreamState {
                            status: 416,
                            content_type: "text/plain".into(),
                            total_size: size,
                            start: 0,
                            end: 0,
                            remaining: 0,
                            file: None,
                            error_body: Vec::new(),
                            error_offset: 0,
                            origin: allow_origin,
                        });
                        return 1;
                    }
                    None => (0, size.saturating_sub(1), 200),
                }
            } else {
                (0, size.saturating_sub(1), 200)
            };

            let Ok(mut file) = File::open(&path) else {
                *self.state.lock().unwrap() = Some(MediaStreamState::error(404, "file unreadable", allow_origin));
                return 1;
            };
            if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
                *self.state.lock().unwrap() = Some(MediaStreamState::error(500, "seek failed", allow_origin));
                return 1;
            }

            let len = if size == 0 { 0 } else { end - start + 1 };
            *self.state.lock().unwrap() = Some(MediaStreamState {
                status,
                content_type,
                total_size: size,
                start,
                end,
                remaining: len,
                file: Some(file),
                error_body: Vec::new(),
                error_offset: 0,
                origin: allow_origin,
            });
            1
        }

        fn response_headers(
            &self,
            response: Option<&mut Response>,
            response_length: Option<&mut i64>,
            _redirect_url: Option<&mut CefString>,
        ) {
            let guard = self.state.lock().unwrap();
            let Some(ref st) = *guard else { return };
            if let Some(r) = response {
                r.set_status(st.status);
                let ct = CefString::from(st.content_type.as_str());
                r.set_mime_type(Some(&ct));
                let ar_k = CefString::from("Accept-Ranges");
                let ar_v = CefString::from("bytes");
                r.set_header_by_name(Some(&ar_k), Some(&ar_v), 1);
                let acao_k = CefString::from("Access-Control-Allow-Origin");
                let acao_v = CefString::from(st.origin.as_str());
                r.set_header_by_name(Some(&acao_k), Some(&acao_v), 1);
                if st.status == 206 {
                    let cr_k = CefString::from("Content-Range");
                    let cr_v = CefString::from(format!("bytes {}-{}/{}", st.start, st.end, st.total_size).as_str());
                    r.set_header_by_name(Some(&cr_k), Some(&cr_v), 1);
                } else if st.status == 416 {
                    let cr_k = CefString::from("Content-Range");
                    let cr_v = CefString::from(format!("bytes */{}", st.total_size).as_str());
                    r.set_header_by_name(Some(&cr_k), Some(&cr_v), 1);
                }
            }
            if let Some(len) = response_length {
                *len = if st.file.is_some() {
                    st.remaining as i64
                } else {
                    st.error_body.len() as i64
                };
            }
        }

        fn read(
            &self,
            data_out: *mut u8,
            bytes_to_read: ::std::os::raw::c_int,
            bytes_read: Option<&mut ::std::os::raw::c_int>,
            _callback: Option<&mut ResourceReadCallback>,
        ) -> ::std::os::raw::c_int {
            let mut guard = self.state.lock().unwrap();
            let Some(ref mut st) = *guard else {
                if let Some(br) = bytes_read { *br = 0; }
                return 0;
            };
            let cap = bytes_to_read.max(0) as usize;
            if let Some(ref mut file) = st.file {
                if st.remaining == 0 || cap == 0 {
                    if let Some(br) = bytes_read { *br = 0; }
                    return 0;
                }
                let want = (st.remaining as usize).min(cap);
                let slice = unsafe { std::slice::from_raw_parts_mut(data_out, want) };
                match file.read(slice) {
                    Ok(0) | Err(_) => {
                        st.remaining = 0;
                        if let Some(br) = bytes_read { *br = 0; }
                        0
                    }
                    Ok(n) => {
                        st.remaining = st.remaining.saturating_sub(n as u64);
                        if let Some(br) = bytes_read { *br = n as i32; }
                        1
                    }
                }
            } else {
                if st.error_offset >= st.error_body.len() || cap == 0 {
                    if let Some(br) = bytes_read { *br = 0; }
                    return 0;
                }
                let avail = (st.error_body.len() - st.error_offset).min(cap);
                unsafe {
                    std::ptr::copy_nonoverlapping(st.error_body.as_ptr().add(st.error_offset), data_out, avail);
                }
                st.error_offset += avail;
                if let Some(br) = bytes_read { *br = avail as i32; }
                1
            }
        }
    }
}

wrap_scheme_handler_factory! {
    pub struct MediaSchemeHandlerFactory {}

    impl SchemeHandlerFactory {
        fn create(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _scheme_name: Option<&CefString>,
            _request: Option<&mut Request>,
        ) -> Option<ResourceHandler> {
            Some(MediaResourceHandler::new(Arc::new(Mutex::new(None))))
        }
    }
}
