//! Resumable streaming installer downloader with hardware-accelerated SHA-256 verification.
use ring::digest::{Context, SHA256};
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Read, Write};
use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;

fn shared_agent(idle_timeout_ms: u64) -> ureq::Agent {
    if idle_timeout_ms == 30_000 {
        static DEFAULT_AGENT: OnceLock<ureq::Agent> = OnceLock::new();
        return DEFAULT_AGENT
            .get_or_init(|| {
                ureq::AgentBuilder::new()
                    .timeout_connect(Duration::from_secs(30))
                    .timeout_read(Duration::from_secs(30))
                    .redirects(5)
                    .build()
            })
            .clone();
    }
    let timeout = Duration::from_millis(idle_timeout_ms.max(1000));
    ureq::AgentBuilder::new()
        .timeout_connect(timeout)
        .timeout_read(timeout)
        .redirects(5)
        .build()
}

fn is_valid_sha256(digest: &str) -> bool {
    let Some(hex) = digest.strip_prefix("sha256:") else {
        return false;
    };
    hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0xf) as usize] as char);
    }
    s
}

/// Streams `url` into `directory/name` (via `.download` temporary), resuming
/// with HTTP Range if a valid `expected_digest` (`sha256:...`) is provided,
/// verifying exact size and SHA-256 digest natively, and atomically renaming.
pub fn download_installer(
    url: &str,
    directory: &Path,
    name: &str,
    expected_size: u64,
    expected_digest: Option<&str>,
    idle_timeout_ms: u64,
) -> Result<String, String> {
    fs::create_dir_all(directory).map_err(|e| e.to_string())?;
    let final_path = directory.join(name);
    let temp_path = directory.join(format!("{name}.download"));

    let digest_ok = expected_digest.map(is_valid_sha256).unwrap_or(false);
    if !digest_ok {
        let _ = fs::remove_file(&temp_path);
    }

    let mut size = fs::metadata(&temp_path).map(|m| m.len()).unwrap_or(0);
    if size > expected_size {
        let _ = fs::remove_file(&temp_path);
        size = 0;
    }

    let mut hasher = Context::new(&SHA256);
    let mut buf = vec![0u8; 512 * 1024];
    if size > 0 {
        let mut existing = File::open(&temp_path).map_err(|e| e.to_string())?;
        loop {
            let n = existing.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
    }

    if size != expected_size {
        let agent = shared_agent(idle_timeout_ms);
        let mut req = agent.get(url).set("Accept", "application/octet-stream");
        if size > 0 {
            req = req.set("Range", &format!("bytes={size}-"));
        }
        let resp = req
            .call()
            .map_err(|e| format!("Installer download failed: {e}"))?;
        let status = resp.status();
        let append = if status == 206 {
            let cr = resp.header("Content-Range").unwrap_or("");
            let valid = cr
                .strip_prefix("bytes ")
                .and_then(|rest| {
                    let (range, total) = rest.split_once('/')?;
                    let (start, end) = range.split_once('-')?;
                    let s: u64 = start.parse().ok()?;
                    let e: u64 = end.parse().ok()?;
                    let t: u64 = total.parse().ok()?;
                    Some(s == size && t == expected_size && e >= size && e < expected_size)
                })
                .unwrap_or(false);
            if !valid {
                let _ = fs::remove_file(&temp_path);
                return Err("Installer download returned an invalid byte range. Try again.".into());
            }
            true
        } else if (200..300).contains(&status) {
            size = 0;
            hasher = Context::new(&SHA256);
            false
        } else {
            return Err(format!("Installer download failed (HTTP {status})."));
        };

        let mut opts = OpenOptions::new();
        opts.write(true).create(true);
        if append {
            opts.append(true);
        } else {
            opts.truncate(true);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let file = opts.open(&temp_path).map_err(|e| e.to_string())?;
        let mut out = BufWriter::with_capacity(1024 * 1024, file);
        let mut reader = resp.into_reader();
        loop {
            let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            size += n as u64;
            if size > expected_size {
                drop(out);
                let _ = fs::remove_file(&temp_path);
                return Err("Installer size does not match the release.".into());
            }
            hasher.update(&buf[..n]);
            out.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        }
        out.flush().map_err(|e| e.to_string())?;
    }

    if size != expected_size {
        return Err("Installer download is incomplete. Try again.".into());
    }
    if let Some(expected) = expected_digest {
        if !expected.is_empty() {
            let actual = format!("sha256:{}", hex_lower(hasher.finish().as_ref()));
            if actual != expected {
                let _ = fs::remove_file(&temp_path);
                return Err("Installer checksum does not match the release.".into());
            }
        }
    }
    fs::rename(&temp_path, &final_path).map_err(|e| e.to_string())?;
    Ok(final_path.to_string_lossy().into_owned())
}
