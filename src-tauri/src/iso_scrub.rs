//! MP4 / MOV / HEIF lossless metadata scrubber. Exact parity with
//! `src-tauri/injection/privacy-media.js`: produces non-overlapping byte
//! patches so offsets stay valid and media payloads are untouched.
use serde_json::{json, Value};
use std::collections::HashSet;

const MAX_METADATA: usize = 64 * 1024 * 1024;
const MAX_RANGES: usize = 200_000;
const MAX_ZEROED: u64 = 256 * 1024 * 1024;
const BAD: &str = "Unsupported media structure";

#[derive(Clone, Copy)]
struct IsoBox {
    kind: [u8; 4],
    at: u64,
    header: u64,
    end: u64,
}

fn u16_be(b: &[u8], at: usize) -> Result<u16, &'static str> {
    Ok(u16::from_be_bytes(
        b.get(at..at + 2).ok_or(BAD)?.try_into().unwrap(),
    ))
}
fn u32_be(b: &[u8], at: usize) -> Result<u32, &'static str> {
    Ok(u32::from_be_bytes(
        b.get(at..at + 4).ok_or(BAD)?.try_into().unwrap(),
    ))
}
fn u64_be(b: &[u8], at: usize) -> Result<u64, &'static str> {
    Ok(u64::from_be_bytes(
        b.get(at..at + 8).ok_or(BAD)?.try_into().unwrap(),
    ))
}

fn box_at(b: &[u8], at: usize, end: usize) -> Result<IsoBox, &'static str> {
    if end.saturating_sub(at) < 8 {
        return Err(BAD);
    }
    let raw = u32_be(b, at)? as u64;
    let kind: [u8; 4] = b[at + 4..at + 8].try_into().unwrap();
    let (size, header) = if raw == 1 {
        if end.saturating_sub(at) < 16 {
            return Err(BAD);
        }
        (u64_be(b, at + 8)?, 16u64)
    } else if raw == 0 {
        ((end - at) as u64, 8u64)
    } else {
        (raw, 8u64)
    };
    if size < header || (at as u64).checked_add(size).map_or(true, |e| e > end as u64) {
        return Err(BAD);
    }
    Ok(IsoBox {
        kind,
        at: at as u64,
        header,
        end: at as u64 + size,
    })
}

fn children(b: &[u8], start: usize, end: usize) -> Result<Vec<IsoBox>, &'static str> {
    let mut list = Vec::new();
    let mut at = start;
    while at < end {
        let bx = box_at(b, at, end)?;
        list.push(bx);
        at = bx.end as usize;
    }
    Ok(list)
}

fn child(b: &[u8], bx: IsoBox, kind: &[u8; 4], skip: usize) -> Result<Option<IsoBox>, &'static str> {
    let start = (bx.at + bx.header) as usize + skip;
    if start > bx.end as usize {
        return Err(BAD);
    }
    Ok(children(b, start, bx.end as usize)?
        .into_iter()
        .find(|c| &c.kind == kind))
}

fn is_start_box(k: &[u8; 4]) -> bool {
    matches!(
        k,
        b"ftyp" | b"styp" | b"moov" | b"mdat" | b"wide" | b"free" | b"skip" | b"meta"
    )
}
fn is_kept_top(k: &[u8; 4]) -> bool {
    matches!(
        k,
        b"ftyp" | b"styp" | b"moov" | b"mdat" | b"moof" | b"mfra" | b"sidx" | b"ssix" | b"prft" | b"wide"
    )
}
fn is_kept_movie(k: &[u8; 4]) -> bool {
    matches!(k, b"mvhd" | b"trak" | b"mvex" | b"iods" | b"ctab")
}
fn is_kept_track(k: &[u8; 4]) -> bool {
    matches!(
        k,
        b"vide" | b"soun" | b"sbtl" | b"subt" | b"clcp" | b"text" | b"tmcd"
    )
}
fn is_dated(k: &[u8; 4]) -> bool {
    matches!(k, b"mvhd" | b"tkhd" | b"mdhd")
}
fn is_hidden(k: &[u8; 4]) -> bool {
    matches!(k, b"udta" | b"meta" | b"uuid")
}

#[derive(Debug, Clone)]
pub struct ScrubPatch {
    pub offset: u64,
    pub length: u64,
    pub bytes: Option<Vec<u8>>,
}

struct Collector {
    edits: Vec<ScrubPatch>,
    zero: Vec<(u64, u64)>,
    media: Vec<(u64, u64)>,
}

impl Collector {
    fn new(top: &[IsoBox]) -> Self {
        let media = top
            .iter()
            .filter(|b| &b.kind == b"mdat")
            .map(|b| (b.at + b.header, b.end))
            .collect();
        Self {
            edits: Vec::new(),
            zero: Vec::new(),
            media,
        }
    }
    fn write(&mut self, offset: u64, bytes: Vec<u8>) {
        self.edits.push(ScrubPatch {
            offset,
            length: bytes.len() as u64,
            bytes: Some(bytes),
        });
    }
    fn blank(&mut self, bx: IsoBox, base: u64) {
        self.edits.push(ScrubPatch {
            offset: base + bx.at + 4,
            length: 4,
            bytes: Some(b"free".to_vec()),
        });
        if bx.end > bx.at + bx.header {
            self.zero.push((base + bx.at + bx.header, base + bx.end));
        }
    }
    fn finish(mut self) -> Result<Vec<ScrubPatch>, &'static str> {
        self.zero.sort_unstable_by_key(|&(s, _)| s);
        let mut merged: Vec<(u64, u64)> = Vec::with_capacity(self.zero.len());
        for (start, end) in self.zero {
            if let Some(last) = merged.last_mut() {
                if start <= last.1 {
                    last.1 = last.1.max(end);
                    continue;
                }
            }
            merged.push((start, end));
        }
        let total_zeroed: u64 = merged.iter().map(|(s, e)| e - s).sum();
        if total_zeroed > MAX_ZEROED {
            return Err(BAD);
        }
        let mut patches = self.edits;
        patches.reserve(merged.len());
        for (s, e) in merged {
            patches.push(ScrubPatch {
                offset: s,
                length: e - s,
                bytes: None,
            });
        }
        patches.sort_unstable_by_key(|p| p.offset);
        for w in patches.windows(2) {
            if w[0].offset + w[0].length > w[1].offset {
                return Err(BAD);
            }
        }
        if patches.len() > MAX_RANGES {
            return Err(BAD);
        }
        Ok(patches)
    }
}

fn clean_dates(b: &[u8], bx: IsoBox, base: u64, col: &mut Collector) -> Result<(), &'static str> {
    let at = (bx.at + bx.header) as usize;
    let ver = *b.get(at).ok_or(BAD)?;
    if ver > 1 || (at + 20) as u64 > bx.end {
        return Err(BAD);
    }
    col.write(base + at as u64 + 4, vec![0u8; if ver != 0 { 16 } else { 8 }]);
    Ok(())
}

fn sample_ranges(b: &[u8], table: IsoBox, col: &mut Collector) -> Result<(), &'static str> {
    let kids = children(b, (table.at + table.header) as usize, table.end as usize)?;
    let find = |k: &[u8; 4]| kids.iter().copied().find(|c| &c.kind == k);
    let stsz = find(b"stsz").ok_or(BAD)?;
    let stsc = find(b"stsc").ok_or(BAD)?;
    let stco = find(b"stco");
    let co64 = find(b"co64");
    let chunks = stco.or(co64).ok_or(BAD)?;
    let is_stco = stco.is_some();

    let stsz_p = (stsz.at + stsz.header + 4) as usize;
    let stsc_p = (stsc.at + stsc.header + 4) as usize;
    let chunks_p = (chunks.at + chunks.header + 4) as usize;

    let fixed = u32_be(b, stsz_p)?;
    let samples = u32_be(b, stsz_p + 4)? as usize;
    let entries = u32_be(b, stsc_p)? as usize;
    let count = u32_be(b, chunks_p)? as usize;

    if stsz_p + 8 + if fixed != 0 { 0 } else { samples * 4 } > stsz.end as usize
        || stsc_p + 4 + entries * 12 > stsc.end as usize
        || chunks_p + 4 + count * if is_stco { 4 } else { 8 } > chunks.end as usize
        || count + samples > MAX_RANGES * 8
    {
        return Err(BAD);
    }

    let mut sample = 0usize;
    let mut entry = 0usize;
    for chunk in 1..=count {
        while entry + 1 < entries && (u32_be(b, stsc_p + 4 + (entry + 1) * 12)? as usize) <= chunk {
            entry += 1;
        }
        let per_chunk = if entries > 0 {
            u32_be(b, stsc_p + 4 + entry * 12 + 4)? as usize
        } else {
            0
        };
        let mut length = 0u64;
        if fixed != 0 {
            let take = per_chunk.min(samples - sample);
            length = take as u64 * fixed as u64;
            sample += take;
        } else {
            for _ in 0..per_chunk {
                if sample >= samples {
                    break;
                }
                length += u32_be(b, stsz_p + 8 + sample * 4)? as u64;
                sample += 1;
            }
        }
        let at = chunks_p + 4 + (chunk - 1) * if is_stco { 4 } else { 8 };
        let offset = if is_stco {
            u32_be(b, at)? as u64
        } else {
            u64_be(b, at)?
        };
        if length == 0 {
            continue;
        }
        if !col
            .media
            .iter()
            .any(|&(s, e)| offset >= s && offset.saturating_add(length) <= e)
        {
            return Err(BAD);
        }
        col.zero.push((offset, offset + length));
    }
    if sample != samples {
        return Err(BAD);
    }
    Ok(())
}

fn clean_movie(b: &[u8], base: u64, col: &mut Collector, fragmented: bool) -> Result<(), &'static str> {
    let movie = box_at(b, 0, b.len())?;
    for bx in children(b, movie.header as usize, movie.end as usize)? {
        if &bx.kind == b"cmov" {
            return Err(BAD);
        }
        if &bx.kind == b"mvhd" {
            clean_dates(b, bx, base, col)?;
        }
        if &bx.kind != b"trak" {
            if !is_kept_movie(&bx.kind) {
                col.blank(bx, base);
            }
            continue;
        }
        let mdia = child(b, bx, b"mdia", 0)?.ok_or(BAD)?;
        let hdlr = child(b, mdia, b"hdlr", 0)?.ok_or(BAD)?;
        if hdlr.at + hdlr.header + 12 > hdlr.end {
            return Err(BAD);
        }
        let h_off = (hdlr.at + hdlr.header + 8) as usize;
        let handler: [u8; 4] = b[h_off..h_off + 4].try_into().unwrap();
        if !is_kept_track(&handler) {
            if fragmented {
                return Err(BAD);
            }
            let minf = child(b, mdia, b"minf", 0)?.ok_or(BAD)?;
            let stbl = child(b, minf, b"stbl", 0)?.ok_or(BAD)?;
            sample_ranges(b, stbl, col)?;
            col.blank(bx, base);
            continue;
        }
        for item in children(b, (bx.at + bx.header) as usize, bx.end as usize)? {
            if &item.kind == b"tkhd" {
                clean_dates(b, item, base, col)?;
            }
            if is_hidden(&item.kind) {
                col.blank(item, base);
            }
        }
        for item in children(b, (mdia.at + mdia.header) as usize, mdia.end as usize)? {
            if is_dated(&item.kind) {
                clean_dates(b, item, base, col)?;
            }
            if is_hidden(&item.kind) {
                col.blank(item, base);
            }
        }
    }
    Ok(())
}

fn clean_items(b: &[u8], base: u64, col: &mut Collector) -> Result<(), &'static str> {
    let meta = box_at(b, 0, b.len())?;
    let parts = children(b, meta.header as usize + 4, meta.end as usize)?;
    let find = |k: &[u8; 4]| parts.iter().copied().find(|c| &c.kind == k);
    let iinf = find(b"iinf").ok_or(BAD)?;
    let iloc = find(b"iloc").ok_or(BAD)?;
    let idat = find(b"idat");

    let mut hidden_items = HashSet::new();
    let info_ver = *b.get((iinf.at + iinf.header) as usize).ok_or(BAD)?;
    let iinf_start = (iinf.at + iinf.header) as usize + if info_ver != 0 { 8 } else { 6 };
    for bx in children(b, iinf_start, iinf.end as usize)? {
        let at = (bx.at + bx.header) as usize;
        let ver = *b.get(at).ok_or(BAD)?;
        if &bx.kind != b"infe" || !(2..=3).contains(&ver) {
            return Err(BAD);
        }
        let id = if ver == 2 {
            u16_be(b, at + 4)? as u32
        } else {
            u32_be(b, at + 4)?
        };
        let t_off = at + if ver == 2 { 8 } else { 10 };
        let item_type = b.get(t_off..t_off + 4).ok_or(BAD)?;
        if matches!(item_type, b"Exif" | b"mime" | b"uri ") {
            hidden_items.insert(id);
        }
    }

    let read_num = |at: usize, width: usize| -> Result<u64, &'static str> {
        match width {
            0 => Ok(0),
            2 => Ok(u16_be(b, at)? as u64),
            4 => Ok(u32_be(b, at)? as u64),
            8 => u64_be(b, at),
            _ => Err(BAD),
        }
    };

    let start = (iloc.at + iloc.header) as usize;
    let ver = *b.get(start).ok_or(BAD)?;
    if ver > 2 {
        return Err(BAD);
    }
    let b4 = *b.get(start + 4).ok_or(BAD)?;
    let b5 = *b.get(start + 5).ok_or(BAD)?;
    let offset_size = (b4 >> 4) as usize;
    let length_size = (b4 & 15) as usize;
    let base_size = (b5 >> 4) as usize;
    let index_size = if ver != 0 { (b5 & 15) as usize } else { 0 };
    let mut at = start + 6;
    let items = if ver < 2 {
        let v = u16_be(b, at)? as usize;
        at += 2;
        v
    } else {
        let v = u32_be(b, at)? as usize;
        at += 4;
        v
    };
    for _ in 0..items {
        let id = if ver < 2 {
            let v = u16_be(b, at)? as u32;
            at += 2;
            v
        } else {
            let v = u32_be(b, at)?;
            at += 4;
            v
        };
        let method = if ver != 0 {
            let m = u16_be(b, at)? & 15;
            at += 2;
            m
        } else {
            0
        };
        at += 2;
        let origin = read_num(at, base_size)?;
        at += base_size;
        let extents = u16_be(b, at)? as usize;
        at += 2;
        for _ in 0..extents {
            at += index_size;
            let offset = origin + read_num(at, offset_size)?;
            at += offset_size;
            let length = read_num(at, length_size)?;
            at += length_size;
            if !hidden_items.contains(&id) || length == 0 {
                continue;
            }
            if method == 1 {
                let idat = idat.ok_or(BAD)?;
                let from = base + idat.at + idat.header + offset;
                if from + length > base + idat.end {
                    return Err(BAD);
                }
                col.zero.push((from, from + length));
            } else if method == 0
                && col
                    .media
                    .iter()
                    .any(|&(s, e)| offset >= s && offset + length <= e)
            {
                col.zero.push((offset, offset + length));
            } else if method == 0
                && offset >= base + meta.header
                && offset + length <= base + meta.end
            {
                col.zero.push((offset, offset + length));
            } else {
                return Err(BAD);
            }
        }
    }
    if at as u64 > iloc.end {
        return Err(BAD);
    }
    Ok(())
}

/// Plans metadata scrub patches for an ISO BMFF buffer (MP4/MOV/HEIF).
/// Returns `Ok(None)` when the bytes are not an ISO media file at all.
pub fn plan_scrub(bytes: &[u8]) -> Result<Option<Vec<ScrubPatch>>, &'static str> {
    if bytes.is_empty() {
        return Ok(None);
    }
    if bytes.len() < 8 || !is_start_box(bytes[4..8].try_into().unwrap()) {
        return Ok(None);
    }
    let top = children(bytes, 0, bytes.len())?;
    if top.is_empty() {
        return Ok(None);
    }
    let movies: Vec<IsoBox> = top.iter().copied().filter(|b| &b.kind == b"moov").collect();
    let metas: Vec<IsoBox> = top.iter().copied().filter(|b| &b.kind == b"meta").collect();
    if movies.len() > 1 || metas.len() > 1 || (movies.is_empty() && metas.is_empty()) {
        return Err(BAD);
    }
    if !movies.is_empty() && !metas.is_empty() && &top[0].kind == b"ftyp" {
        if let Some(brand) = bytes.get(8..12) {
            if matches!(
                &brand[..3],
                b"hei" | b"hev" | b"mif" | b"msf" | b"avi"
            ) {
                return Err(BAD);
            }
        }
    }
    let mut col = Collector::new(&top);
    let fragmented = top.iter().any(|b| &b.kind == b"moof");
    for bx in &top {
        if &bx.kind == b"free" || &bx.kind == b"skip" {
            if bx.end > bx.at + bx.header {
                col.zero.push((bx.at + bx.header, bx.end));
            }
        } else if !is_kept_top(&bx.kind) && (!movies.is_empty() || bx.at != metas[0].at) {
            col.blank(*bx, 0);
        }
    }
    if let Some(m) = movies.first() {
        if (m.end - m.at) as usize > MAX_METADATA {
            return Err(BAD);
        }
        clean_movie(
            &bytes[m.at as usize..m.end as usize],
            m.at,
            &mut col,
            fragmented,
        )?;
    } else if let Some(m) = metas.first() {
        if (m.end - m.at) as usize > MAX_METADATA {
            return Err(BAD);
        }
        clean_items(&bytes[m.at as usize..m.end as usize], m.at, &mut col)?;
    }
    Ok(Some(col.finish()?))
}

pub fn patches_to_json(patches: Option<Vec<ScrubPatch>>) -> Value {
    match patches {
        None => Value::Null,
        Some(list) => Value::Array(
            list.into_iter()
                .map(|p| match p.bytes {
                    Some(b) => json!({ "offset": p.offset, "length": p.length, "bytes": b }),
                    None => json!({ "offset": p.offset, "length": p.length }),
                })
                .collect(),
        ),
    }
}
