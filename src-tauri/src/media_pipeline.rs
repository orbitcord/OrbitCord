//! End-to-end Rust HTTP streaming downloader, parallel DASH video+audio fetch
//! + on-disk fMP4 mux, and bounded byte-range file reader.
use crate::mp4_mux;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::time::Duration;

fn http_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(30))
        .timeout_write(Duration::from_secs(30))
        .redirects(5)
        .build()
}

pub fn download_to_file(
    url: &str,
    dest: &Path,
    limit: u64,
    user_agent: Option<&str>,
) -> Result<u64, String> {
    let agent = http_agent();
    let mut req = agent.get(url);
    if let Some(ua) = user_agent {
        req = req.set("User-Agent", ua);
    }
    let resp = req.call().map_err(|e| format!("HTTP error: {e}"))?;
    if let Some(cl) = resp.header("Content-Length").and_then(|v| v.parse::<u64>().ok()) {
        if cl > limit {
            return Err("too-large".into());
        }
    }
    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut out = opts.open(dest).map_err(|e| e.to_string())?;
    let mut reader = resp.into_reader();
    let mut buf = vec![0u8; 256 * 1024];
    let mut total = 0u64;
    let res = (|| -> Result<u64, String> {
        loop {
            let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            total += n as u64;
            if total > limit {
                return Err("too-large".into());
            }
            out.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        }
        out.flush().map_err(|e| e.to_string())?;
        Ok(total)
    })();
    if res.is_err() {
        drop(out);
        let _ = fs::remove_file(dest);
    }
    res
}

/// Downloads DASH video and optional audio concurrently in Rust threads,
/// muxes them directly on disk into `output_path`, removes intermediate files,
/// and returns the final playable MP4 byte size.
pub fn download_and_mux_mp4(
    video_url: &str,
    audio_url: Option<&str>,
    output_path: &Path,
    limit: u64,
) -> Result<u64, String> {
    let parent = output_path.parent().ok_or("invalid output path")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = tempfile::Builder::new()
        .prefix("lowcord-mux-")
        .tempdir_in(parent)
        .map_err(|e| e.to_string())?;
    let v_path = tmp.path().join("video.mp4");
    let a_path = tmp.path().join("audio.mp4");

    let ua = Some("Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)");
    let (v_res, a_res) = std::thread::scope(|s| {
        let vh = s.spawn(|| download_to_file(video_url, &v_path, limit, ua));
        let ah = audio_url.map(|u| s.spawn(|| download_to_file(u, &a_path, limit, ua)));
        let vr = vh.join().unwrap_or_else(|_| Err("video thread panicked".into()));
        let ar = ah.map(|h| h.join().unwrap_or_else(|_| Err("audio thread panicked".into())));
        (vr, ar)
    });

    let v_size = v_res?;
    if let Some(Ok(a_size)) = a_res {
        if a_size > 0 {
            if let Ok(muxed_size) = mp4_mux::mux_to_file(&v_path, &a_path, output_path) {
                return Ok(muxed_size);
            }
        }
    }
    // Silent fallback when no audio or muxing is unsupported.
    fs::rename(&v_path, output_path)
        .or_else(|_| fs::copy(&v_path, output_path).map(|_| ()))
        .map_err(|e| e.to_string())?;
    Ok(v_size)
}

/// Fast byte-range read for range-serving cached media files without loading
/// the whole file into Node memory.
pub fn read_file_range(path: &Path, start: u64, length: usize) -> Result<Vec<u8>, String> {
    if length > 16 * 1024 * 1024 {
        return Err("range too large".into());
    }
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    let file_len = f.metadata().map_err(|e| e.to_string())?.len();
    if start >= file_len || length == 0 {
        return Ok(Vec::new());
    }
    let want = ((file_len - start) as usize).min(length);
    f.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; want];
    let mut filled = 0;
    while filled < want {
        let n = f.read(&mut buf[filled..]).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    buf.truncate(filled);
    Ok(buf)
}
