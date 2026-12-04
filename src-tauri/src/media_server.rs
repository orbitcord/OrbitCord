//! Unified Rust local loopback HTTP/1.1 byte-range media server + LRU file registry.
//! Serves cached MP4s, RedGIFs previews, and prepared media directly from disk
//! in Rust threads without streaming through Node/V8 streams.
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

struct MediaEntry {
    path: PathBuf,
    content_type: String,
    size: u64,
}

struct ServerState {
    port: u16,
    secret: String,
    entries: Arc<Mutex<HashMap<String, MediaEntry>>>,
}

fn global_server() -> &'static Mutex<Option<ServerState>> {
    static SERVER: OnceLock<Mutex<Option<ServerState>>> = OnceLock::new();
    SERVER.get_or_init(|| Mutex::new(None))
}

fn random_hex_token() -> String {
    let mut bytes = [0u8; 16];
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id() as u128;
    let seed = now ^ (pid << 64) ^ 0x9e37_79b9_7f4a_7c15;
    let mut x = seed as u64;
    for chunk in bytes.chunks_mut(8) {
        x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        chunk.copy_from_slice(&x.to_le_bytes());
    }
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(32);
    for b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0xf) as usize] as char);
    }
    out
}

fn handle_client(mut stream: TcpStream, secret: &str, entries: &Mutex<HashMap<String, MediaEntry>>) {
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(30)));

    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    let mut req_line = String::new();
    if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
        return;
    }
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");
    if method != "GET" && method != "HEAD" {
        let _ = stream.write_all(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n");
        return;
    }

    let mut range_header: Option<String> = None;
    let mut line = String::new();
    for _ in 0..64 {
        line.clear();
        if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("range") {
                range_header = Some(v.trim().to_string());
            }
        }
    }

    // Expect `/<secret>/<token>`
    let expected_prefix = format!("/{secret}/");
    let Some(token) = target.strip_prefix(&expected_prefix) else {
        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
        return;
    };
    let (path, content_type, size) = {
        let map = entries.lock().unwrap();
        let Some(e) = map.get(token) else {
            let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
            return;
        };
        (e.path.clone(), e.content_type.clone(), e.size)
    };

    let (start, end, status) = if let Some(rh) = range_header {
        if let Some(spec) = rh.strip_prefix("bytes=") {
            if let Some((a, b)) = spec.split_once('-') {
                let s = if a.is_empty() {
                    let suffix: u64 = b.parse().unwrap_or(0);
                    size.saturating_sub(suffix)
                } else {
                    a.parse().unwrap_or(0)
                };
                let e = if b.is_empty() {
                    size.saturating_sub(1)
                } else {
                    b.parse().unwrap_or(size.saturating_sub(1)).min(size.saturating_sub(1))
                };
                if s > e || s >= size {
                    let resp = format!("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{size}\r\nContent-Length: 0\r\n\r\n");
                    let _ = stream.write_all(resp.as_bytes());
                    return;
                }
                (s, e, 206u16)
            } else {
                (0, size.saturating_sub(1), 200u16)
            }
        } else {
            (0, size.saturating_sub(1), 200u16)
        }
    } else {
        (0, size.saturating_sub(1), 200u16)
    };

    let len = if size == 0 { 0 } else { end - start + 1 };
    let status_text = if status == 206 { "206 Partial Content" } else { "200 OK" };
    let mut head = format!(
        "HTTP/1.1 {status_text}\r\nContent-Type: {content_type}\r\nAccept-Ranges: bytes\r\nContent-Length: {len}\r\nCache-Control: private, max-age=3600\r\nConnection: close\r\n"
    );
    if status == 206 {
        head.push_str(&format!("Content-Range: bytes {start}-{end}/{size}\r\n"));
    }
    head.push_str("\r\n");
    if stream.write_all(head.as_bytes()).is_err() {
        return;
    }
    if method == "HEAD" || len == 0 {
        return;
    }
    let Ok(mut file) = File::open(&path) else { return };
    if file.seek(SeekFrom::Start(start)).is_err() {
        return;
    }
    let mut buf = [0u8; 128 * 1024];
    let mut rem = len;
    while rem > 0 {
        let want = (rem as usize).min(buf.len());
        let Ok(n) = file.read(&mut buf[..want]) else { break };
        if n == 0 {
            break;
        }
        if stream.write_all(&buf[..n]).is_err() {
            break;
        }
        rem -= n as u64;
    }
}

/// Starts (or returns the already-running) Rust local loopback range server.
pub fn ensure_started() -> Result<(u16, String), String> {
    let mut guard = global_server().lock().unwrap();
    if let Some(ref s) = *guard {
        return Ok((s.port, s.secret.clone()));
    }
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let secret = random_hex_token();
    let entries: Arc<Mutex<HashMap<String, MediaEntry>>> = Arc::new(Mutex::new(HashMap::new()));
    let secret_bg = secret.clone();
    let entries_bg = entries.clone();
    std::thread::Builder::new()
        .name("lowcord-media-http".into())
        .spawn(move || {
            for conn in listener.incoming().flatten() {
                let sec = secret_bg.clone();
                let ent = entries_bg.clone();
                std::thread::spawn(move || handle_client(conn, &sec, &ent));
            }
        })
        .map_err(|e| e.to_string())?;
    *guard = Some(ServerState {
        port,
        secret: secret.clone(),
        entries,
    });
    Ok((port, secret))
}

/// Registers a local file with the Rust loopback server and returns its opaque URL.
pub fn register_file(path: PathBuf, content_type: String) -> Result<(String, String), String> {
    let size = std::fs::metadata(&path).map_err(|e| e.to_string())?.len();
    let (port, secret) = ensure_started()?;
    let token = random_hex_token();
    let guard = global_server().lock().unwrap();
    if let Some(ref s) = *guard {
        let mut map = s.entries.lock().unwrap();
        if map.len() >= 1024 {
            if let Some(first) = map.keys().next().cloned() {
                map.remove(&first);
            }
        }
        map.insert(
            token.clone(),
            MediaEntry {
                path,
                content_type,
                size,
            },
        );
    }
    let url = format!("http://127.0.0.1:{port}/{secret}/{token}");
    Ok((token, url))
}

pub fn lookup_file(token: &str) -> Option<(PathBuf, String, u64)> {
    let guard = global_server().lock().unwrap();
    let s = guard.as_ref()?;
    let map = s.entries.lock().unwrap();
    let e = map.get(token)?;
    Some((e.path.clone(), e.content_type.clone(), e.size))
}

pub fn unregister_file(token: &str) {
    let guard = global_server().lock().unwrap();
    if let Some(ref s) = *guard {
        s.entries.lock().unwrap().remove(token);
    }
}
