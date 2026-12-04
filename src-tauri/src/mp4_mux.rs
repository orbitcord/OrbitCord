//! Fragmented MP4 muxer (joins one video-only and one audio-only fMP4 without
//! re-encoding). Matches `electron/mp4-mux.cjs` byte-for-byte in behavior while
//! streaming `mdat` payloads directly on disk using a reusable 1 MiB buffer.
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

#[derive(Clone, Copy, Debug)]
struct BoxSpan {
    kind: [u8; 4],
    start: usize,
    header: usize,
    end: usize,
}

#[derive(Clone, Copy, Debug)]
struct DiskBoxSpan {
    kind: [u8; 4],
    start: u64,
    #[allow(dead_code)]
    header: u64,
    end: u64,
}

fn read_u32_be(b: &[u8], off: usize) -> Result<u32, String> {
    let s: [u8; 4] = b
        .get(off..off + 4)
        .ok_or("Truncated MP4")?
        .try_into()
        .unwrap();
    Ok(u32::from_be_bytes(s))
}

fn read_u64_be(b: &[u8], off: usize) -> Result<u64, String> {
    let s: [u8; 8] = b
        .get(off..off + 8)
        .ok_or("Truncated MP4")?
        .try_into()
        .unwrap();
    Ok(u64::from_be_bytes(s))
}

fn write_u32_be(b: &mut [u8], off: usize, v: u32) {
    b[off..off + 4].copy_from_slice(&v.to_be_bytes());
}

fn write_u64_be(b: &mut [u8], off: usize, v: u64) {
    b[off..off + 8].copy_from_slice(&v.to_be_bytes());
}

fn boxes(b: &[u8], start: usize, end: usize) -> Result<Vec<BoxSpan>, String> {
    let mut list = Vec::new();
    let mut off = start;
    while off + 8 <= end {
        let raw = read_u32_be(b, off)? as u64;
        let kind: [u8; 4] = b[off + 4..off + 8].try_into().unwrap();
        let (size, header) = if raw == 1 {
            if off + 16 > end {
                return Err("Truncated MP4".into());
            }
            (read_u64_be(b, off + 8)? as usize, 16usize)
        } else if raw == 0 {
            (end - off, 8usize)
        } else {
            (raw as usize, 8usize)
        };
        if size < header || off.checked_add(size).map_or(true, |e| e > end) {
            return Err(format!(
                "Malformed {} box",
                String::from_utf8_lossy(&kind)
            ));
        }
        list.push(BoxSpan {
            kind,
            start: off,
            header,
            end: off + size,
        });
        off += size;
    }
    Ok(list)
}

fn children(b: &[u8], parent: BoxSpan) -> Result<Vec<BoxSpan>, String> {
    boxes(b, parent.start + parent.header, parent.end)
}

fn child(b: &[u8], parent: BoxSpan, kind: &[u8; 4]) -> Result<Option<BoxSpan>, String> {
    Ok(children(b, parent)?.into_iter().find(|c| &c.kind == kind))
}

fn make_box(kind: &[u8; 4], parts: &[&[u8]]) -> Vec<u8> {
    let body_len: usize = parts.iter().map(|p| p.len()).sum();
    let mut out = Vec::with_capacity(8 + body_len);
    out.extend_from_slice(&((body_len + 8) as u32).to_be_bytes());
    out.extend_from_slice(kind);
    for p in parts {
        out.extend_from_slice(p);
    }
    out
}

struct FragmentInfo {
    tfhd_start: usize,
    time: u64,
    span: u64,
}

fn fragment_info(b: &[u8], moof: BoxSpan, default_duration: u32) -> Result<FragmentInfo, String> {
    let kids = children(b, moof)?;
    let trafs: Vec<BoxSpan> = kids.into_iter().filter(|c| &c.kind == b"traf").collect();
    if trafs.len() != 1 {
        return Err("Expected one track fragment".into());
    }
    let traf = trafs[0];
    let traf_kids = children(b, traf)?;
    let tfhd = traf_kids
        .iter()
        .copied()
        .find(|c| &c.kind == b"tfhd")
        .ok_or("Missing fragment header")?;
    let tfdt = traf_kids
        .iter()
        .copied()
        .find(|c| &c.kind == b"tfdt")
        .ok_or("Missing fragment header")?;
    let flags = read_u32_be(b, tfhd.start + 8)? & 0x00ff_ffff;
    if flags & 0x1 != 0 {
        return Err("Unsupported base data offset".into());
    }
    let mut field = tfhd.start + 16;
    if flags & 0x2 != 0 {
        field += 4;
    }
    let sample_duration = if flags & 0x8 != 0 {
        read_u32_be(b, field)?
    } else {
        default_duration
    };
    let tfdt_ver = *b.get(tfdt.start + 8).ok_or("Truncated MP4")?;
    let time = if tfdt_ver == 1 {
        read_u64_be(b, tfdt.start + 12)?
    } else {
        read_u32_be(b, tfdt.start + 12)? as u64
    };
    let mut span = 0u64;
    for trun in traf_kids.iter().filter(|c| &c.kind == b"trun") {
        let trun_flags = read_u32_be(b, trun.start + 8)? & 0x00ff_ffff;
        let count = read_u32_be(b, trun.start + 12)? as usize;
        let mut cursor = trun.start
            + 16
            + if trun_flags & 0x1 != 0 { 4 } else { 0 }
            + if trun_flags & 0x4 != 0 { 4 } else { 0 };
        let stride = [0x100u32, 0x200, 0x400, 0x800]
            .iter()
            .filter(|&&bit| trun_flags & bit != 0)
            .count()
            * 4;
        if trun_flags & 0x100 != 0 {
            for _ in 0..count {
                span = span.saturating_add(read_u32_be(b, cursor)? as u64);
                cursor += stride;
            }
        } else {
            span = span.saturating_add(sample_duration as u64 * count as u64);
        }
    }
    Ok(FragmentInfo {
        tfhd_start: tfhd.start,
        time,
        span,
    })
}

fn set_duration(b: &mut [u8], start: usize, is_tkhd: bool, value: f64) {
    let version = b[start + 8];
    let off = start
        + 12
        + if version == 1 { 16 } else { 8 }
        + if is_tkhd {
            if version == 1 {
                8
            } else {
                4
            }
        } else {
            4
        };
    let rounded = value.round().max(0.0);
    if version == 1 {
        write_u64_be(b, off, rounded as u64);
    } else {
        write_u32_be(b, off, rounded.min(u32::MAX as f64) as u32);
    }
}

fn track_copy(
    header_buf: &[u8],
    trak: BoxSpan,
    id: u32,
    duration: u64,
    timescale: u32,
    movie_scale: u32,
) -> Result<Vec<u8>, String> {
    let mut out = header_buf[trak.start..trak.end].to_vec();
    let local = BoxSpan {
        kind: *b"trak",
        start: 0,
        header: trak.header,
        end: out.len(),
    };
    let tkhd = child(&out, local, b"tkhd")?.ok_or("Missing tkhd")?;
    let mdia = child(&out, local, b"mdia")?.ok_or("Missing mdia")?;
    let mdhd = child(&out, mdia, b"mdhd")?.ok_or("Missing mdhd")?;
    let tkhd_id_off = tkhd.start + if out[tkhd.start + 8] == 1 { 28 } else { 20 };
    write_u32_be(&mut out, tkhd_id_off, id);
    set_duration(
        &mut out,
        tkhd.start,
        true,
        (duration as f64 / timescale as f64) * movie_scale as f64,
    );
    set_duration(&mut out, mdhd.start, false, duration as f64);
    Ok(out)
}

struct ParsedHeaders {
    buffer: Vec<u8>,
    ftyp: BoxSpan,
    moov: BoxSpan,
    trak: BoxSpan,
    trex: BoxSpan,
    timescale: u32,
    duration: u64,
}

fn build_movie_parts(video: &ParsedHeaders, audio: &ParsedHeaders) -> Result<(Vec<u8>, Vec<u8>), String> {
    let mvhd_box = child(&video.buffer, video.moov, b"mvhd")?.ok_or("Missing mvhd")?;
    let mut mvhd = video.buffer[mvhd_box.start..mvhd_box.end].to_vec();
    let movie_scale = read_u32_be(&mvhd, if mvhd[8] == 1 { 28 } else { 20 })?;
    let v_sec = video.duration as f64 / video.timescale as f64;
    let a_sec = audio.duration as f64 / audio.timescale as f64;
    let seconds = v_sec.max(a_sec);
    set_duration(&mut mvhd, 0, false, seconds * movie_scale as f64);
    let len = mvhd.len();
    write_u32_be(&mut mvhd, len - 4, 3); // next_track_ID

    let make_trex = |h: &ParsedHeaders, id: u32| {
        let mut c = h.buffer[h.trex.start..h.trex.end].to_vec();
        write_u32_be(&mut c, 12, id);
        c
    };
    let mut mehd_body = [0u8; 8];
    write_u32_be(&mut mehd_body, 4, (seconds * movie_scale as f64).round().max(0.0) as u32);
    let mehd = make_box(b"mehd", &[&mehd_body]);
    let v_trex = make_trex(video, 1);
    let a_trex = make_trex(audio, 2);
    let mvex = make_box(b"mvex", &[&mehd, &v_trex, &a_trex]);
    let v_trak = track_copy(&video.buffer, video.trak, 1, video.duration, video.timescale, movie_scale)?;
    let a_trak = track_copy(&audio.buffer, audio.trak, 2, audio.duration, audio.timescale, movie_scale)?;
    let moov = make_box(b"moov", &[&mvhd, &v_trak, &a_trak, &mvex]);
    let ftyp = video.buffer[video.ftyp.start..video.ftyp.end].to_vec();
    Ok((ftyp, moov))
}

struct MemFragment {
    moof: BoxSpan,
    mdat: BoxSpan,
    tfhd_rel: usize,
    time: f64,
    track_id: u32,
}

fn parse_mem_file(b: &[u8]) -> Result<(ParsedHeaders, Vec<MemFragment>), String> {
    let top = boxes(b, 0, b.len())?;
    let ftyp = top.iter().copied().find(|c| &c.kind == b"ftyp").ok_or("Not an MP4 file")?;
    let moov = top.iter().copied().find(|c| &c.kind == b"moov").ok_or("Not an MP4 file")?;
    let traks: Vec<BoxSpan> = children(b, moov)?.into_iter().filter(|c| &c.kind == b"trak").collect();
    if traks.len() != 1 {
        return Err("Expected one track".into());
    }
    let trak = traks[0];
    let mdia = child(b, trak, b"mdia")?.ok_or("Missing media header")?;
    let mdhd = child(b, mdia, b"mdhd")?.ok_or("Missing media header")?;
    let mdhd_ver = *b.get(mdhd.start + 8).ok_or("Truncated MP4")?;
    let timescale = read_u32_be(b, mdhd.start + if mdhd_ver == 1 { 28 } else { 20 })?;
    if timescale == 0 {
        return Err("Invalid MP4 timescale".into());
    }
    let mvex = child(b, moov, b"mvex")?.ok_or("Not a fragmented MP4")?;
    let trex = child(b, mvex, b"trex")?.ok_or("Not a fragmented MP4")?;
    let default_duration = read_u32_be(b, trex.start + 20)?;

    let mut fragments = Vec::new();
    let mut duration = 0u64;
    for i in 0..top.len() {
        let moof = top[i];
        if &moof.kind != b"moof" {
            continue;
        }
        let mdat = top
            .get(i + 1)
            .copied()
            .filter(|c| &c.kind == b"mdat")
            .ok_or("Fragment without media data")?;
        let info = fragment_info(b, moof, default_duration)?;
        duration = duration.max(info.time.saturating_add(info.span));
        fragments.push(MemFragment {
            moof,
            mdat,
            tfhd_rel: info.tfhd_start - moof.start,
            time: info.time as f64 / timescale as f64,
            track_id: 0,
        });
    }
    if fragments.is_empty() {
        return Err("No media fragments".into());
    }
    let mut header_buf = Vec::with_capacity((ftyp.end - ftyp.start) + (moov.end - moov.start));
    header_buf.extend_from_slice(&b[ftyp.start..ftyp.end]);
    let moov_off = header_buf.len();
    header_buf.extend_from_slice(&b[moov.start..moov.end]);
    let head_boxes = boxes(&header_buf, 0, header_buf.len())?;
    let h_ftyp = head_boxes[0];
    let h_moov = BoxSpan {
        kind: *b"moov",
        start: moov_off,
        header: moov.header,
        end: header_buf.len(),
    };
    let h_trak = child(&header_buf, h_moov, b"trak")?.unwrap();
    let h_mvex = child(&header_buf, h_moov, b"mvex")?.unwrap();
    let h_trex = child(&header_buf, h_mvex, b"trex")?.unwrap();
    Ok((
        ParsedHeaders {
            buffer: header_buf,
            ftyp: h_ftyp,
            moov: h_moov,
            trak: h_trak,
            trex: h_trex,
            timescale,
            duration,
        },
        fragments,
    ))
}

pub fn mux_buffers(video_buf: &[u8], audio_buf: &[u8]) -> Result<Vec<u8>, String> {
    let (vh, mut vf) = parse_mem_file(video_buf)?;
    let (ah, mut af) = parse_mem_file(audio_buf)?;
    let (ftyp, moov) = build_movie_parts(&vh, &ah)?;
    for f in &mut vf {
        f.track_id = 1;
    }
    for f in &mut af {
        f.track_id = 2;
    }
    vf.extend(af);
    vf.sort_by(|a, b| {
        a.time
            .partial_cmp(&b.time)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.track_id.cmp(&b.track_id))
    });

    let est = ftyp.len() + moov.len() + video_buf.len() + audio_buf.len();
    let mut out = Vec::with_capacity(est);
    out.extend_from_slice(&ftyp);
    out.extend_from_slice(&moov);
    for (seq, frag) in vf.into_iter().enumerate() {
        let src = if frag.track_id == 1 { video_buf } else { audio_buf };
        let mut moof = src[frag.moof.start..frag.moof.end].to_vec();
        let local = BoxSpan {
            kind: *b"moof",
            start: 0,
            header: 8,
            end: moof.len(),
        };
        if let Some(mfhd) = child(&moof, local, b"mfhd")? {
            write_u32_be(&mut moof, mfhd.start + 12, (seq + 1) as u32);
        }
        write_u32_be(&mut moof, frag.tfhd_rel + 12, frag.track_id);
        out.extend_from_slice(&moof);
        out.extend_from_slice(&src[frag.mdat.start..frag.mdat.end]);
    }
    Ok(out)
}

fn read_at_exact(file: &mut File, pos: u64, len: usize) -> Result<Vec<u8>, String> {
    file.seek(SeekFrom::Start(pos)).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; len];
    file.read_exact(&mut buf).map_err(|_| "Truncated MP4".to_string())?;
    Ok(buf)
}

fn disk_boxes(file: &mut File) -> Result<Vec<DiskBoxSpan>, String> {
    let end = file.metadata().map_err(|e| e.to_string())?.len();
    let mut list = Vec::new();
    let mut offset = 0u64;
    let mut head = [0u8; 16];
    while offset + 8 <= end {
        let want = (end - offset).min(16) as usize;
        file.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
        file.read_exact(&mut head[..want])
            .map_err(|_| "Truncated MP4".to_string())?;
        let raw = u32::from_be_bytes(head[0..4].try_into().unwrap()) as u64;
        let kind: [u8; 4] = head[4..8].try_into().unwrap();
        let (size, header) = if raw == 1 {
            if want < 16 {
                return Err("Truncated MP4".into());
            }
            (u64::from_be_bytes(head[8..16].try_into().unwrap()), 16u64)
        } else if raw == 0 {
            (end - offset, 8u64)
        } else {
            (raw, 8u64)
        };
        if size < header || offset.checked_add(size).map_or(true, |e| e > end) {
            return Err(format!(
                "Malformed {} box",
                String::from_utf8_lossy(&kind)
            ));
        }
        list.push(DiskBoxSpan {
            kind,
            start: offset,
            header,
            end: offset + size,
        });
        offset += size;
    }
    Ok(list)
}

fn read_metadata_box(file: &mut File, item: DiskBoxSpan) -> Result<Vec<u8>, String> {
    let len = item.end - item.start;
    if len > 16 * 1024 * 1024 {
        return Err("Oversized MP4 metadata".into());
    }
    read_at_exact(file, item.start, len as usize)
}

struct DiskFragment {
    moof: DiskBoxSpan,
    mdat: DiskBoxSpan,
    tfhd_rel: usize,
    time: f64,
    track_id: u32,
}

fn parse_disk_file(file: &mut File, track_id: u32) -> Result<(ParsedHeaders, Vec<DiskFragment>), String> {
    let top = disk_boxes(file)?;
    let ftyp = top.iter().copied().find(|c| &c.kind == b"ftyp").ok_or("Not an MP4 file")?;
    let moov = top.iter().copied().find(|c| &c.kind == b"moov").ok_or("Not an MP4 file")?;
    let mut header_buf = read_metadata_box(file, ftyp)?;
    header_buf.extend_from_slice(&read_metadata_box(file, moov)?);
    let head = boxes(&header_buf, 0, header_buf.len())?;
    let h_ftyp = head.iter().copied().find(|c| &c.kind == b"ftyp").ok_or("Not an MP4 file")?;
    let h_moov = head.iter().copied().find(|c| &c.kind == b"moov").ok_or("Not an MP4 file")?;
    let traks: Vec<BoxSpan> = children(&header_buf, h_moov)?
        .into_iter()
        .filter(|c| &c.kind == b"trak")
        .collect();
    if traks.len() != 1 {
        return Err("Expected one track".into());
    }
    let h_trak = traks[0];
    let mdia = child(&header_buf, h_trak, b"mdia")?.ok_or("Not a fragmented MP4")?;
    let mdhd = child(&header_buf, mdia, b"mdhd")?.ok_or("Not a fragmented MP4")?;
    let mvex = child(&header_buf, h_moov, b"mvex")?.ok_or("Not a fragmented MP4")?;
    let h_trex = child(&header_buf, mvex, b"trex")?.ok_or("Not a fragmented MP4")?;
    let timescale = read_u32_be(
        &header_buf,
        mdhd.start + if header_buf[mdhd.start + 8] == 1 { 28 } else { 20 },
    )?;
    if timescale == 0 {
        return Err("Invalid MP4 timescale".into());
    }
    let default_duration = read_u32_be(&header_buf, h_trex.start + 20)?;

    let mut fragments = Vec::new();
    let mut duration = 0u64;
    for i in 0..top.len() {
        let moof = top[i];
        if &moof.kind != b"moof" {
            continue;
        }
        let mdat = top
            .get(i + 1)
            .copied()
            .filter(|c| &c.kind == b"mdat")
            .ok_or("Fragment without media data")?;
        let data = read_metadata_box(file, moof)?;
        let local = boxes(&data, 0, data.len())?[0];
        let info = fragment_info(&data, local, default_duration)?;
        duration = duration.max(info.time.saturating_add(info.span));
        fragments.push(DiskFragment {
            moof,
            mdat,
            tfhd_rel: info.tfhd_start,
            time: info.time as f64 / timescale as f64,
            track_id,
        });
    }
    if fragments.is_empty() {
        return Err("No media fragments".into());
    }
    Ok((
        ParsedHeaders {
            buffer: header_buf,
            ftyp: h_ftyp,
            moov: h_moov,
            trak: h_trak,
            trex: h_trex,
            timescale,
            duration,
        },
        fragments,
    ))
}

pub fn mux_to_file(video_path: &Path, audio_path: &Path, output_path: &Path) -> Result<u64, String> {
    let mut vf_handle = File::open(video_path).map_err(|e| e.to_string())?;
    let mut af_handle = File::open(audio_path).map_err(|e| e.to_string())?;
    let (vh, mut vf) = parse_disk_file(&mut vf_handle, 1)?;
    let (ah, af) = parse_disk_file(&mut af_handle, 2)?;
    let (ftyp, moov) = build_movie_parts(&vh, &ah)?;
    vf.extend(af);
    vf.sort_by(|a, b| {
        a.time
            .partial_cmp(&b.time)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.track_id.cmp(&b.track_id))
    });

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut out = opts.open(output_path).map_err(|e| e.to_string())?;

    let write_all_res = (|| -> Result<u64, String> {
        let mut total = 0u64;
        out.write_all(&ftyp).map_err(|e| e.to_string())?;
        total += ftyp.len() as u64;
        out.write_all(&moov).map_err(|e| e.to_string())?;
        total += moov.len() as u64;

        let mut copy_buf = vec![0u8; 1024 * 1024];
        for (seq, frag) in vf.into_iter().enumerate() {
            let src = if frag.track_id == 1 {
                &mut vf_handle
            } else {
                &mut af_handle
            };
            let mut moof = read_metadata_box(src, frag.moof)?;
            let local = boxes(&moof, 0, moof.len())?[0];
            if let Some(mfhd) = child(&moof, local, b"mfhd")? {
                write_u32_be(&mut moof, mfhd.start + 12, (seq + 1) as u32);
            }
            write_u32_be(&mut moof, frag.tfhd_rel + 12, frag.track_id);
            out.write_all(&moof).map_err(|e| e.to_string())?;
            total += moof.len() as u64;

            src.seek(SeekFrom::Start(frag.mdat.start))
                .map_err(|e| e.to_string())?;
            let mut rem = frag.mdat.end - frag.mdat.start;
            while rem > 0 {
                let want = (rem as usize).min(copy_buf.len());
                let n = src.read(&mut copy_buf[..want]).map_err(|e| e.to_string())?;
                if n == 0 {
                    return Err("Truncated media data".into());
                }
                out.write_all(&copy_buf[..n]).map_err(|e| e.to_string())?;
                rem -= n as u64;
                total += n as u64;
            }
        }
        out.flush().map_err(|e| e.to_string())?;
        Ok(total)
    })();

    if write_all_res.is_err() {
        drop(out);
        let _ = fs::remove_file(output_path);
    }
    write_all_res
}
