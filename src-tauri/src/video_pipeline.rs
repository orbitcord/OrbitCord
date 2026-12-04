//! Video compression orchestrator with OS hardware-encoder acceleration
//! (VideoToolbox on macOS, automatic libx264 fallback elsewhere) plus fast
//! media container header sniffing.
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;

fn find_ffmpeg() -> Result<PathBuf, String> {
    static FFMPEG: OnceLock<Option<PathBuf>> = OnceLock::new();
    let found = FFMPEG.get_or_init(|| {
        let mut candidates: Vec<&str> = vec!["ffmpeg"];
        #[cfg(target_os = "macos")]
        {
            candidates.push("/opt/homebrew/bin/ffmpeg");
            candidates.push("/usr/local/bin/ffmpeg");
        }
        for c in candidates {
            if let Ok(st) = Command::new(c)
                .arg("-version")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
            {
                if st.success() {
                    return Some(PathBuf::from(c));
                }
            }
        }
        None
    });
    found.clone().ok_or_else(|| "ffmpeg-missing".to_string())
}

fn parse_duration(stderr: &str) -> Option<f64> {
    let idx = stderr.find("Duration: ")?;
    let rest = &stderr[idx + 10..];
    let token = rest.split([',', ' ', '\r', '\n']).next()?;
    let mut parts = token.split(':');
    let h: f64 = parts.next()?.parse().ok()?;
    let m: f64 = parts.next()?.parse().ok()?;
    let s: f64 = parts.next()?.parse().ok()?;
    let total = h * 3600.0 + m * 60.0 + s;
    if total.is_finite() && total > 0.0 {
        Some(total)
    } else {
        None
    }
}

fn run_ffmpeg(ffmpeg: &Path, args: &[String]) -> Result<(bool, String), String> {
    let mut cmd = Command::new(ffmpeg);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let out = cmd.output().map_err(|_| "encode-failed".to_string())?;
    let diag = String::from_utf8_lossy(&out.stderr);
    let tail = if diag.len() > 65536 {
        diag[diag.len() - 65536..].to_string()
    } else {
        diag.into_owned()
    };
    Ok((out.status.success(), tail))
}

/// Fast native MP4 duration probe reading `mvhd` directly from disk in <0.1 ms,
/// avoiding a separate FFmpeg process spawn on standard MP4/MOV files.
fn probe_mp4_duration(path: &Path) -> Option<f64> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = fs::File::open(path).ok()?;
    let end = f.metadata().ok()?.len();
    let mut off = 0u64;
    let mut head = [0u8; 16];
    let mut saw_ftyp = false;
    while off + 8 <= end {
        let want = (end - off).min(16) as usize;
        f.seek(SeekFrom::Start(off)).ok()?;
        f.read_exact(&mut head[..want]).ok()?;
        let raw = u32::from_be_bytes(head[0..4].try_into().ok()?) as u64;
        let kind = &head[4..8];
        let (size, hdr) = if raw == 1 {
            if want < 16 {
                return None;
            }
            (u64::from_be_bytes(head[8..16].try_into().ok()?), 16u64)
        } else if raw == 0 {
            (end - off, 8u64)
        } else {
            (raw, 8u64)
        };
        if size < hdr || off.checked_add(size)? > end {
            return None;
        }
        if kind == b"ftyp" {
            saw_ftyp = true;
        } else if kind == b"moov" && saw_ftyp {
            let moov_len = (size - hdr) as usize;
            if moov_len > 16 * 1024 * 1024 {
                return None;
            }
            let mut buf = vec![0u8; moov_len];
            f.seek(SeekFrom::Start(off + hdr)).ok()?;
            f.read_exact(&mut buf).ok()?;
            let mut at = 0usize;
            while at + 8 <= buf.len() {
                let bsz = u32::from_be_bytes(buf[at..at + 4].try_into().ok()?) as usize;
                let bk = &buf[at + 4..at + 8];
                if bsz < 8 || at + bsz > buf.len() {
                    break;
                }
                if bk == b"mvhd" && bsz >= 28 {
                    let ver = buf[at + 8];
                    let (ts, dur) = if ver == 1 && bsz >= 40 {
                        let ts = u32::from_be_bytes(buf[at + 28..at + 32].try_into().ok()?) as f64;
                        let dur = u64::from_be_bytes(buf[at + 32..at + 40].try_into().ok()?) as f64;
                        (ts, dur)
                    } else if ver == 0 {
                        let ts = u32::from_be_bytes(buf[at + 20..at + 24].try_into().ok()?) as f64;
                        let dur = u32::from_be_bytes(buf[at + 24..at + 28].try_into().ok()?) as f64;
                        (ts, dur)
                    } else {
                        return None;
                    };
                    if ts > 0.0 && dur > 0.0 {
                        return Some(dur / ts);
                    }
                }
                at += bsz;
            }
            return None;
        }
        off += size;
    }
    None
}

#[cfg(target_os = "macos")]
extern "C" {
    fn lowcord_macos_compress_mp4(
        input_path: *const std::ffi::c_char,
        output_path: *const std::ffi::c_char,
        limit_bytes: u64,
        duration_sec: f64,
        err_buf: *mut std::ffi::c_char,
        err_buf_len: usize,
    ) -> std::ffi::c_int;
}

#[cfg(target_os = "macos")]
fn try_macos_hardware_compress(
    input: &Path,
    output: &Path,
    limit: u64,
    duration_sec: f64,
) -> Option<String> {
    use std::ffi::CString;
    let c_in = CString::new(input.to_string_lossy().as_bytes()).ok()?;
    let c_out = CString::new(output.to_string_lossy().as_bytes()).ok()?;
    let mut err_buf = [0i8; 128];
    let rc = unsafe {
        lowcord_macos_compress_mp4(
            c_in.as_ptr(),
            c_out.as_ptr(),
            limit,
            duration_sec,
            err_buf.as_mut_ptr(),
            err_buf.len(),
        )
    };
    if rc == 0 {
        let sz = fs::metadata(output).ok()?.len();
        if sz > 12 && sz < limit {
            return Some(output.to_string_lossy().into_owned());
        }
    }
    let _ = fs::remove_file(output);
    None
}

#[cfg(windows)]
fn try_windows_hardware_compress(
    input: &Path,
    output: &Path,
    limit: u64,
    seconds: f64,
) -> Option<String> {
    let target_bytes = (limit as f64) * 0.88;
    let total_bps = ((target_bytes * 8.0) / seconds.max(0.5)) as i64;
    let audio_bps = if total_bps > 450_000 { 96_000 } else { 64_000 };
    let video_bps = (total_bps - audio_bps).clamp(120_000, 12_000_000) as i32;
    let _ = fs::remove_file(output);
    if crate::win_mf::compress_mp4(input, output, video_bps, audio_bps as i32) {
        let sz = fs::metadata(output).map(|m| m.len()).unwrap_or(0);
        if sz > 12 && sz < limit {
            return Some(output.to_string_lossy().into_owned());
        }
    }
    let _ = fs::remove_file(output);
    None
}

/// Convenience wrapper used by Rust callers (`social_engine`) to compress
/// an input video directly to a specific output path under `limit` bytes.
pub fn compress_video(input: &Path, output: &Path, limit: u64) -> Result<String, String> {
    let dir = output
        .parent()
        .ok_or_else(|| "invalid-output-dir".to_string())?;
    let produced = compress_video_to_file(input, dir, limit, true, None, false)?;
    if Path::new(&produced) != output {
        let _ = fs::rename(&produced, output);
    }
    Ok(output.to_string_lossy().into_owned())
}

/// Compresses a local video file to fit under `limit` bytes. Probes MP4
/// duration directly in Rust (zero probe spawn), tries native macOS
/// AVFoundation/VideoToolbox hardware encoding first (zero FFmpeg needed!),
/// and falls back to multi-threaded `libx264` for other containers/platforms.
pub fn compress_video_to_file(
    input: &Path,
    directory: &Path,
    limit: u64,
    general: bool,
    audio_input: Option<&Path>,
    remux: bool,
) -> Result<String, String> {
    if !(1000..=100_000_000).contains(&limit) {
        return Err("invalid-limit".into());
    }
    let output = directory.join("compressed.mp4");
    let mp4_duration = if audio_input.is_none() && !remux {
        probe_mp4_duration(input)
    } else {
        None
    };

    // Native Apple Silicon AVFoundation/VideoToolbox path:
    // Always used when ffmpeg isn't installed (zero external dependency on macOS),
    // and used for longer/larger clips (>=30s or >=25 MiB) where hardware encoding
    // saves substantial CPU/heat over libx264.
    #[cfg(target_os = "macos")]
    if let Some(secs) = mp4_duration {
        let in_size = fs::metadata(input).map(|m| m.len()).unwrap_or(0);
        let prefer_hw = find_ffmpeg().is_err() || secs >= 30.0 || in_size >= 25 * 1024 * 1024;
        if prefer_hw && secs >= 1.0 && secs <= (if general { 21_600.0 } else { 600.0 }) && limit >= 300_000 {
            if let Some(hw_out) = try_macos_hardware_compress(input, &output, limit, secs) {
                return Ok(hw_out);
            }
        }
    }

    // Native Windows Media Foundation hardware H.264/AAC path:
    // Used when ffmpeg isn't installed or for longer/larger clips (>=30s or >=25 MiB).
    #[cfg(windows)]
    if let Some(secs) = mp4_duration {
        let in_size = fs::metadata(input).map(|m| m.len()).unwrap_or(0);
        let prefer_hw = find_ffmpeg().is_err() || secs >= 30.0 || in_size >= 25 * 1024 * 1024;
        if prefer_hw && secs >= 1.0 && secs <= (if general { 21_600.0 } else { 600.0 }) && limit >= 300_000 {
            if let Some(hw_out) = try_windows_hardware_compress(input, &output, limit, secs) {
                return Ok(hw_out);
            }
        }
    }

    let ffmpeg = find_ffmpeg()?;
    let demux: Vec<String> = if general {
        vec![
            "-format_whitelist".into(),
            "mov,matroska,webm,avi,mpeg,mpegts,asf,flv,ogg,gif,apng,webp_pipe".into(),
        ]
    } else {
        vec!["-f".into(), "mp4".into()]
    };
    let mut inputs = Vec::new();
    inputs.extend(demux.iter().cloned());
    inputs.push("-i".into());
    inputs.push(input.to_string_lossy().into_owned());
    if let Some(a) = audio_input {
        inputs.extend(demux.iter().cloned());
        inputs.push("-i".into());
        inputs.push(a.to_string_lossy().into_owned());
    }
    let maps: Vec<String> = vec![
        "-map".into(),
        "0:v:0".into(),
        "-map".into(),
        if audio_input.is_some() {
            "1:a:0?".into()
        } else {
            "0:a:0?".into()
        },
        "-sn".into(),
        "-dn".into(),
        "-map_metadata".into(),
        "-1".into(),
    ];

    let seconds = if !remux {
        if let Some(s) = mp4_duration.or_else(|| probe_mp4_duration(input)) {
            s
        } else {
            let mut probe_args: Vec<String> = vec![
                "-hide_banner".into(),
                "-nostdin".into(),
                "-protocol_whitelist".into(),
                "file".into(),
            ];
            probe_args.extend(inputs.iter().cloned());
            let (_, diag) = run_ffmpeg(&ffmpeg, &probe_args)?;
            parse_duration(&diag).ok_or("unsupported-duration")?
        }
    } else {
        let mut probe_args: Vec<String> = vec![
            "-hide_banner".into(),
            "-nostdin".into(),
            "-protocol_whitelist".into(),
            "file".into(),
        ];
        probe_args.extend(inputs.iter().cloned());
        let (_, diag) = run_ffmpeg(&ffmpeg, &probe_args)?;
        let s = parse_duration(&diag).ok_or("unsupported-duration")?;
        let diag_lower = diag.to_ascii_lowercase();
        let has_h264 = diag_lower.contains("video: h264");
        let has_audio = diag_lower.contains("audio:");
        let has_aac = diag_lower.contains("audio: aac");
        if general && has_h264 && (!has_audio || has_aac) {
            let in_bytes = fs::metadata(input).map(|m| m.len()).unwrap_or(0)
                + audio_input
                    .and_then(|a| fs::metadata(a).ok().map(|m| m.len()))
                    .unwrap_or(0);
            if in_bytes > 0 && (in_bytes as f64) < (limit as f64) * 0.92 {
                let mut copy_args: Vec<String> = vec![
                    "-hide_banner".into(),
                    "-loglevel".into(),
                    "error".into(),
                    "-nostdin".into(),
                    "-y".into(),
                    "-protocol_whitelist".into(),
                    "file".into(),
                ];
                copy_args.extend(inputs.iter().cloned());
                copy_args.extend(maps.iter().cloned());
                copy_args.extend([
                    "-c:v".into(),
                    "copy".into(),
                    "-c:a".into(),
                    "copy".into(),
                    "-movflags".into(),
                    "+faststart".into(),
                    output.to_string_lossy().into_owned(),
                ]);
                if let Ok((true, _)) = run_ffmpeg(&ffmpeg, &copy_args) {
                    let sz = fs::metadata(&output).map(|m| m.len()).unwrap_or(0);
                    if sz > 0 && sz < limit {
                        return Ok(output.to_string_lossy().into_owned());
                    }
                }
            }
        }
        s
    };
    let max_sec = if general { 21_600.0 } else { 600.0 };
    if seconds <= 0.0 || seconds > max_sec {
        return Err("unsupported-duration".into());
    }

    let budget = (limit as f64) * 0.91;
    let mut bitrate = ((budget * 8.0 / seconds) - 64_000.0).floor() as i64;
    let mut best: Option<(PathBuf, u64)> = None;

    for attempt in 0..3 {
        if bitrate < 32_000 {
            break;
        }
        let pass = directory.join(format!("pass-{attempt}.mp4"));
        let mut args: Vec<String> = vec![
            "-hide_banner".into(),
            "-loglevel".into(),
            "error".into(),
            "-nostdin".into(),
            "-y".into(),
            "-protocol_whitelist".into(),
            "file".into(),
            "-threads".into(),
            "4".into(),
        ];
        args.extend(inputs.iter().cloned());
        args.extend(maps.iter().cloned());
        args.extend([
            "-vf".into(),
            "scale=w='min(720,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,fps=30,setsar=1".into(),
            "-c:v".into(),
            "libx264".into(),
            "-preset".into(),
            "superfast".into(),
            "-pix_fmt".into(),
            "yuv420p".into(),
            "-threads".into(),
            "4".into(),
            "-filter_threads".into(),
            "2".into(),
            "-b:v".into(),
            bitrate.to_string(),
            "-maxrate".into(),
            ((bitrate as f64 * 1.5) as i64).to_string(),
            "-bufsize".into(),
            (bitrate * 3).to_string(),
            "-c:a".into(),
            "aac".into(),
            "-b:a".into(),
            "64000".into(),
            "-movflags".into(),
            "+faststart".into(),
            pass.to_string_lossy().into_owned(),
        ]);
        let (ok, _) = run_ffmpeg(&ffmpeg, &args)?;
        if !ok {
            if best.is_some() {
                break;
            }
            return Err("encode-failed".into());
        }
        let sz = fs::metadata(&pass).map(|m| m.len()).unwrap_or(0);
        if sz > 0 && sz < limit {
            if let Some((ref bp, bsz)) = best {
                if bsz >= sz {
                    let _ = fs::remove_file(&pass);
                    break;
                }
                let _ = fs::remove_file(bp);
            }
            best = Some((pass, sz));
            if (sz as f64) >= (limit as f64) * 0.85 {
                break;
            }
            bitrate = (bitrate as f64 * (budget / sz as f64).min(2.0)).floor() as i64;
            continue;
        }
        let _ = fs::remove_file(&pass);
        if best.is_some() {
            break;
        }
        bitrate = (bitrate as f64 * ((budget / sz.max(1) as f64) * 0.97).min(0.9)).floor() as i64;
    }

    if let Some((bp, _)) = best {
        fs::rename(&bp, &output).map_err(|e| e.to_string())?;
        return Ok(output.to_string_lossy().into_owned());
    }
    Err("too-large".into())
}

/// Fast container magic sniffer for attachment ingestion & media sources.
pub fn sniff_media_header(b: &[u8]) -> Value {
    if b.len() >= 12 && &b[4..8] == b"ftyp" {
        let brand = std::str::from_utf8(&b[8..12]).unwrap_or("");
        if matches!(brand, "avif" | "avis") {
            return json!({ "type": "image/avif", "ext": "avif" });
        }
        if matches!(brand, "heic" | "heix" | "hevc" | "mif1" | "msf1" | "M4A ") {
            return Value::Null;
        }
        return json!({ "type": "video/mp4", "ext": "mp4", "convert": brand == "qt  " });
    }
    if b.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        return json!({ "type": "video/webm", "ext": "webm", "convert": true });
    }
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        let animated = b.windows(4).any(|w| w == b"acTL");
        return if animated {
            json!({ "type": "image/png", "ext": "png", "animated": true })
        } else {
            json!({ "type": "image/png", "ext": "png" })
        };
    }
    if b.starts_with(&[0xff, 0xd8, 0xff]) {
        return json!({ "type": "image/jpeg", "ext": "jpg" });
    }
    if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        return json!({ "type": "image/gif", "ext": "gif", "animated": true });
    }
    if b.len() >= 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        let animated = b.windows(4).any(|w| w == b"ANIM");
        return json!({ "type": "image/webp", "ext": "webp", "animated": animated });
    }
    Value::Null
}
