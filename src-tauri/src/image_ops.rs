//! Native image compression, parallel thumbnailing, animated GIF compression,
//! photo crop/rotate/redact editing, and vertical chat-screenshot stitching.
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType as PngFilter, PngEncoder};
use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView, ImageEncoder, Rgba, RgbaImage};
use rayon::prelude::*;
use std::fs::{self, File};
use std::io::{BufWriter, Cursor, Read, Write};
use std::path::Path;

fn encode_fast_png(img: &RgbaImage) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity((img.width() * img.height()) as usize);
    let enc = PngEncoder::new_with_quality(&mut out, CompressionType::Fast, PngFilter::Sub);
    enc.write_image(img.as_raw(), img.width(), img.height(), image::ExtendedColorType::Rgba8)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

fn encode_default_png(img: &RgbaImage) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity((img.width() * img.height()) as usize);
    let enc = PngEncoder::new_with_quality(&mut out, CompressionType::Default, PngFilter::Adaptive);
    enc.write_image(img.as_raw(), img.width(), img.height(), image::ExtendedColorType::Rgba8)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

/// Compresses a still image to a decodable PNG under `limit` bytes, retaining
/// alpha transparency and shrinking dimensions only as needed.
pub fn compress_image_to_file(input: &Path, directory: &Path, limit: usize) -> Result<String, String> {
    if !(1000..=100_000_000).contains(&limit) {
        return Err("invalid-limit".into());
    }
    let bytes = fs::read(input).map_err(|e| e.to_string())?;
    let decoded = image::load_from_memory(&bytes).map_err(|_| "unsupported-image".to_string())?;
    let rgba = decoded.to_rgba8();
    let (orig_w, orig_h) = rgba.dimensions();
    let output_path = directory.join("compressed.png");

    let mut edge = 4096u32.min(orig_w.max(orig_h));
    for attempt in 0..6 {
        let current = if orig_w > edge || orig_h > edge {
            let scale = (edge as f64) / (orig_w.max(orig_h) as f64);
            let nw = ((orig_w as f64 * scale).round() as u32).max(1);
            let nh = ((orig_h as f64 * scale).round() as u32).max(1);
            image::imageops::resize(&rgba, nw, nh, FilterType::Triangle)
        } else {
            rgba.clone()
        };
        let encoded = if attempt == 0 {
            encode_fast_png(&current)?
        } else {
            let fast = encode_fast_png(&current)?;
            if fast.len() < limit {
                fast
            } else {
                encode_default_png(&current)?
            }
        };
        if !encoded.is_empty() && encoded.len() < limit {
            fs::write(&output_path, &encoded).map_err(|e| e.to_string())?;
            return Ok(output_path.to_string_lossy().into_owned());
        }
        let ratio = ((limit as f64 * 0.82) / encoded.len().max(1) as f64)
            .sqrt()
            .min(0.8);
        let next_edge = ((edge as f64 * ratio).floor() as u32).max(1);
        edge = if next_edge >= edge { edge.saturating_sub(1).max(1) } else { next_edge };
    }
    Err("too-large".into())
}

/// Resizes a batch of images in parallel across all CPU cores to `<= max_edge`
/// JPEG thumbnails at `quality` (1..=100).
pub fn thumbnail_batch(inputs: &[Vec<u8>], max_edge: u32, quality: u8) -> Vec<Option<Vec<u8>>> {
    let q = quality.clamp(10, 95);
    let edge = max_edge.clamp(16, 2048);
    inputs
        .par_iter()
        .map(|raw| {
            let img = image::load_from_memory(raw).ok()?;
            let (w, h) = img.dimensions();
            if w == 0 || h == 0 {
                return None;
            }
            let resized = if w > edge || h > edge {
                let scale = (edge as f64) / (w.max(h) as f64);
                let nw = ((w as f64 * scale).round() as u32).max(1);
                let nh = ((h as f64 * scale).round() as u32).max(1);
                img.resize_exact(nw, nh, FilterType::Triangle)
            } else {
                img
            };
            let rgb = resized.to_rgb8();
            let mut out = Vec::with_capacity(16 * 1024);
            let mut enc = JpegEncoder::new_with_quality(&mut out, q);
            enc.encode_image(&rgb).ok()?;
            Some(out)
        })
        .collect()
}

/// Vertically stitches a sequence of PNG screen captures into one PNG in Rust,
/// keeping multi-screen chat screenshots off the renderer canvas heap.
pub fn stitch_png_vertical(frames: &[Vec<u8>]) -> Result<Vec<u8>, String> {
    if frames.is_empty() {
        return Err("no frames".into());
    }
    let decoded: Result<Vec<RgbaImage>, String> = frames
        .par_iter()
        .map(|b| {
            image::load_from_memory(b)
                .map(|i| i.to_rgba8())
                .map_err(|e| e.to_string())
        })
        .collect();
    let decoded = decoded?;
    let width = decoded.iter().map(|i| i.width()).max().unwrap_or(0);
    let total_height: u64 = decoded.iter().map(|i| i.height() as u64).sum();
    if width == 0 || total_height == 0 || total_height > 32767 || (width as u64) * total_height > 200_000_000 {
        return Err("stitched image exceeds bounds".into());
    }
    let mut canvas = RgbaImage::from_pixel(width, total_height as u32, Rgba([0, 0, 0, 255]));
    let mut y_off = 0u32;
    let dst_stride = (width as usize) * 4;
    let dst_raw = canvas.as_mut();
    for frame in &decoded {
        let fw = frame.width() as usize;
        let fh = frame.height() as usize;
        let src_stride = fw * 4;
        let src_raw = frame.as_raw();
        for row in 0..fh {
            let dst_start = (y_off as usize + row) * dst_stride;
            let src_start = row * src_stride;
            dst_raw[dst_start..dst_start + src_stride]
                .copy_from_slice(&src_raw[src_start..src_start + src_stride]);
        }
        y_off += frame.height();
    }
    encode_fast_png(&canvas)
}

#[derive(Debug, Clone, Copy)]
pub struct Rect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

/// Applies rotate (0/90/180/270), flips, solid black cover boxes, and crop to
/// an image, returning a freshly encoded PNG (no pixels outside crop or under
/// cover boxes survive).
pub fn edit_image(
    bytes: &[u8],
    rotate_cw: u32,
    flip_h: bool,
    flip_v: bool,
    crop: Option<Rect>,
    boxes: &[Rect],
) -> Result<Vec<u8>, String> {
    let mut img: DynamicImage = image::load_from_memory(bytes).map_err(|e| e.to_string())?;
    img = match rotate_cw % 360 {
        90 => img.rotate90(),
        180 => img.rotate180(),
        270 => img.rotate270(),
        _ => img,
    };
    if flip_h {
        img = img.fliph();
    }
    if flip_v {
        img = img.flipv();
    }
    let mut rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    for b in boxes {
        let x0 = b.x.min(w);
        let y0 = b.y.min(h);
        let x1 = b.x.saturating_add(b.width).min(w);
        let y1 = b.y.saturating_add(b.height).min(h);
        for y in y0..y1 {
            for x in x0..x1 {
                rgba.put_pixel(x, y, Rgba([0, 0, 0, 255]));
            }
        }
    }
    if let Some(c) = crop {
        let x0 = c.x.min(w.saturating_sub(1));
        let y0 = c.y.min(h.saturating_sub(1));
        let cw = c.width.min(w - x0).max(1);
        let ch = c.height.min(h - y0).max(1);
        rgba = image::imageops::crop_imm(&rgba, x0, y0, cw, ch).to_image();
    }
    encode_fast_png(&rgba)
}

// --- Native Animated GIF Compression (replaces multi-pass FFmpeg palettegen/paletteuse) ---

fn parse_gif_loop(prefix: &[u8]) -> Option<u16> {
    for sig in [b"NETSCAPE2.0".as_slice(), b"ANIMEXTS1.0".as_slice()] {
        if let Some(pos) = prefix.windows(sig.len()).position(|w| w == sig) {
            if pos + 15 < prefix.len() && prefix[pos + 11] == 3 && prefix[pos + 12] == 1 {
                return Some(u16::from_le_bytes([prefix[pos + 13], prefix[pos + 14]]));
            }
        }
    }
    None
}

struct DecodedGifFrame {
    rgba: RgbaImage,
    delay: u16,
}

fn decode_gif_frames(bytes: &[u8]) -> Result<(u16, u16, Option<u16>, Vec<DecodedGifFrame>), String> {
    if bytes.len() < 13 || (!bytes.starts_with(b"GIF87a") && !bytes.starts_with(b"GIF89a")) {
        return Err("invalid-input".into());
    }
    let loop_count = parse_gif_loop(&bytes[..bytes.len().min(65536)]);
    let mut opts = gif::DecodeOptions::new();
    opts.set_color_output(gif::ColorOutput::RGBA);
    let mut decoder = opts
        .read_info(Cursor::new(bytes))
        .map_err(|_| "invalid-input".to_string())?;
    let w = decoder.width();
    let h = decoder.height();
    if w == 0 || h == 0 {
        return Err("invalid-input".into());
    }
    let mut canvas = RgbaImage::from_pixel(w as u32, h as u32, Rgba([0, 0, 0, 0]));
    let mut frames = Vec::new();
    while let Some(frame) = decoder
        .read_next_frame()
        .map_err(|_| "encode-failed".to_string())?
    {
        let backup = if frame.dispose == gif::DisposalMethod::Previous {
            Some(canvas.clone())
        } else {
            None
        };
        let fw = frame.width as u32;
        let fh = frame.height as u32;
        let fl = frame.left as u32;
        let ft = frame.top as u32;
        let buf = &frame.buffer;
        for y in 0..fh {
            let dy = ft + y;
            if dy >= h as u32 {
                continue;
            }
            for x in 0..fw {
                let dx = fl + x;
                if dx >= w as u32 {
                    continue;
                }
                let si = ((y * fw + x) as usize) * 4;
                if si + 3 < buf.len() {
                    let a = buf[si + 3];
                    if a >= 128 {
                        canvas.put_pixel(dx, dy, Rgba([buf[si], buf[si + 1], buf[si + 2], 255]));
                    }
                }
            }
        }
        frames.push(DecodedGifFrame {
            rgba: canvas.clone(),
            delay: frame.delay.max(2),
        });
        match frame.dispose {
            gif::DisposalMethod::Background => {
                for y in 0..fh {
                    let dy = ft + y;
                    if dy >= h as u32 {
                        continue;
                    }
                    for x in 0..fw {
                        let dx = fl + x;
                        if dx < w as u32 {
                            canvas.put_pixel(dx, dy, Rgba([0, 0, 0, 0]));
                        }
                    }
                }
            }
            gif::DisposalMethod::Previous => {
                if let Some(prev) = backup {
                    canvas = prev;
                }
            }
            _ => {}
        }
        if frames.len() > 1200 {
            return Err("gif-too-large".into());
        }
    }
    if frames.is_empty() {
        return Err("invalid-input".into());
    }
    Ok((w, h, loop_count, frames))
}

/// Fast median-cut palette + delta-rect GIF encoder supporting transparency and
/// exact loop count (`None` = no NETSCAPE2.0 block, `Some(0)` = infinite, `Some(n)` = finite).
fn encode_gif_from_frames(
    frames: &[(RgbaImage, u16)],
    w: u16,
    h: u16,
    max_colors: usize,
    loop_count: Option<u16>,
) -> Result<Vec<u8>, String> {
    let transparent_idx = 255usize;
    let color_limit = max_colors.clamp(16, 255);

    // Build 15-bit RGB histogram across sampled frames
    let mut hist = vec![0u64; 32768];
    let step = (frames.len() / 24).max(1);
    for (img, _) in frames.iter().step_by(step) {
        for px in img.as_raw().chunks_exact(4) {
            if px[3] >= 128 {
                let key = ((px[0] as usize >> 3) << 10)
                    | ((px[1] as usize >> 3) << 5)
                    | (px[2] as usize >> 3);
                hist[key] += 1;
            }
        }
    }

    // Median-cut quantization
    struct CBox {
        list: Vec<usize>,
        count: u64,
        axis: usize,
        score: u64,
    }
    let ch = |k: usize, a: usize| (k >> (10 - a * 5)) & 31;
    let make_box = |list: Vec<usize>, hist: &[u64]| -> CBox {
        let mut lo = [31usize; 3];
        let mut hi = [0usize; 3];
        let mut count = 0u64;
        for &k in &list {
            count += hist[k];
            for a in 0..3 {
                let v = ch(k, a);
                lo[a] = lo[a].min(v);
                hi[a] = hi[a].max(v);
            }
        }
        let r = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
        let axis = if r[1] >= r[0] && r[1] >= r[2] {
            1
        } else if r[2] >= r[0] {
            2
        } else {
            0
        };
        CBox {
            list,
            count,
            axis,
            score: r[axis] as u64 * count,
        }
    };
    let used: Vec<usize> = (0..32768).filter(|&k| hist[k] > 0).collect();
    let mut boxes: Vec<CBox> = if used.is_empty() {
        vec![]
    } else {
        vec![make_box(used, &hist)]
    };
    while boxes.len() < color_limit {
        let best = boxes
            .iter()
            .enumerate()
            .filter(|(_, b)| b.list.len() > 1)
            .max_by_key(|(_, b)| b.score)
            .map(|(i, _)| i);
        let Some(idx) = best else { break };
        let mut b = boxes.remove(idx);
        let axis = b.axis;
        b.list.sort_unstable_by_key(|&k| ch(k, axis));
        let mut seen = 0u64;
        let mut cut = 1usize;
        while cut + 1 < b.list.len() {
            seen += hist[b.list[cut - 1]];
            if seen * 2 >= b.count {
                break;
            }
            cut += 1;
        }
        let right = b.list.split_off(cut);
        boxes.push(make_box(b.list, &hist));
        boxes.push(make_box(right, &hist));
    }

    let mut palette = vec![0u8; 768];
    let pal_len = boxes.len().max(1);
    for (i, b) in boxes.iter().enumerate() {
        let mut sum = [0u64; 3];
        for &k in &b.list {
            for a in 0..3 {
                sum[a] += (ch(k, a) as u64 * 8 + 4) * hist[k];
            }
        }
        for a in 0..3 {
            palette[i * 3 + a] = ((sum[a] + b.count / 2) / b.count.max(1)) as u8;
        }
    }

    let mut lut = vec![-1i16; 32768];
    let map_color = |key: usize, lut: &mut [i16]| -> u8 {
        if lut[key] >= 0 {
            return lut[key] as u8;
        }
        let r = (key >> 10) as i32 * 8 + 4;
        let g = ((key >> 5) & 31) as i32 * 8 + 4;
        let b = (key & 31) as i32 * 8 + 4;
        let mut best_d = i32::MAX;
        let mut best_i = 0usize;
        for i in 0..pal_len {
            let dr = r - palette[i * 3] as i32;
            let dg = g - palette[i * 3 + 1] as i32;
            let db = b - palette[i * 3 + 2] as i32;
            let d = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
            if d < best_d {
                best_d = d;
                best_i = i;
            }
        }
        lut[key] = best_i as i16;
        best_i as u8
    };

    let mut out = Vec::with_capacity(64 * 1024);
    {
        let mut enc = gif::Encoder::new(&mut out, w, h, &palette)
            .map_err(|e| e.to_string())?;
        if let Some(repeat) = loop_count {
            let rep = if repeat == 0 {
                gif::Repeat::Infinite
            } else {
                gif::Repeat::Finite(repeat)
            };
            enc.set_repeat(rep).map_err(|e| e.to_string())?;
        }

        let mut prev_idx: Option<Vec<u8>> = None;
        let mut prev_had_trans = false;
        for (img, delay) in frames {
            let mut cur = vec![transparent_idx as u8; (w as usize) * (h as usize)];
            let mut has_trans = false;
            for (i, px) in img.as_raw().chunks_exact(4).enumerate() {
                if px[3] < 128 {
                    cur[i] = transparent_idx as u8;
                    has_trans = true;
                } else {
                    let key = ((px[0] as usize >> 3) << 10)
                        | ((px[1] as usize >> 3) << 5)
                        | (px[2] as usize >> 3);
                    cur[i] = map_color(key, &mut lut);
                }
            }

            // If transparency appeared where pixels previously existed, dispose to background.
            let can_delta = prev_idx.is_some() && !has_trans && !prev_had_trans;
            let (left, top, fw, fh, buffer, dispose) = if can_delta {
                let prev = prev_idx.as_ref().unwrap();
                let (mut min_x, mut min_y, mut max_x, mut max_y) = (w as usize, h as usize, 0usize, 0usize);
                for y in 0..h as usize {
                    let row = y * w as usize;
                    for x in 0..w as usize {
                        if cur[row + x] != prev[row + x] {
                            min_x = min_x.min(x);
                            min_y = min_y.min(y);
                            max_x = max_x.max(x);
                            max_y = max_y.max(y);
                        }
                    }
                }
                if max_x < min_x {
                    (0u16, 0u16, 1u16, 1u16, vec![transparent_idx as u8], gif::DisposalMethod::Keep)
                } else {
                    let fw = max_x - min_x + 1;
                    let fh = max_y - min_y + 1;
                    let mut sub = vec![transparent_idx as u8; fw * fh];
                    for y in 0..fh {
                        let srow = (min_y + y) * w as usize;
                        for x in 0..fw {
                            let v = cur[srow + min_x + x];
                            if v != prev[srow + min_x + x] {
                                sub[y * fw + x] = v;
                            }
                        }
                    }
                    (min_x as u16, min_y as u16, fw as u16, fh as u16, sub, gif::DisposalMethod::Keep)
                }
            } else {
                let disp = if has_trans {
                    gif::DisposalMethod::Background
                } else {
                    gif::DisposalMethod::Keep
                };
                (0u16, 0u16, w, h, cur.clone(), disp)
            };

            let mut frame = gif::Frame {
                delay: *delay,
                dispose,
                transparent: Some(transparent_idx as u8),
                needs_user_input: false,
                top,
                left,
                width: fw,
                height: fh,
                interlaced: false,
                palette: None,
                buffer: std::borrow::Cow::Owned(buffer),
            };
            frame.make_lzw_pre_encoded();
            enc.write_lzw_pre_encoded_frame(&frame)
                .map_err(|e| e.to_string())?;
            prev_idx = Some(cur);
            prev_had_trans = has_trans;
        }
    }
    Ok(out)
}

/// Native GIF compression preserving transparency and exact loop settings,
/// shrinking palette size, dimensions, and frame rate only as needed to fit `< limit`.
pub fn compress_gif_to_file(input: &Path, directory: &Path, limit: usize) -> Result<String, String> {
    if !(1000..=100_000_000).contains(&limit) {
        return Err("invalid-limit".into());
    }
    let bytes = fs::read(input).map_err(|e| e.to_string())?;
    let (orig_w, orig_h, loop_count, decoded) = decode_gif_frames(&bytes)?;
    let output_path = directory.join("compressed.gif");

    let mut edge = 960u32.min((orig_w as u32).max(orig_h as u32));
    for attempt in 0..5 {
        let colors = match attempt {
            0 => 255,
            1 => 128,
            _ => 64,
        };
        let frame_stride = if attempt >= 3 && decoded.len() > 8 { 2 } else { 1 };
        let scale = if attempt == 0 && (orig_w as u32) <= edge && (orig_h as u32) <= edge {
            1.0
        } else {
            (edge as f64 / (orig_w as u32).max(orig_h as u32) as f64).min(1.0)
        };
        let tw = (((orig_w as f64) * scale).round() as u16).max(1);
        let th = (((orig_h as f64) * scale).round() as u16).max(1);

        let prepared: Vec<(RgbaImage, u16)> = decoded
            .par_iter()
            .enumerate()
            .filter(|(i, _)| i % frame_stride == 0)
            .map(|(_, f)| {
                let img = if tw != orig_w || th != orig_h {
                    image::imageops::resize(&f.rgba, tw as u32, th as u32, FilterType::Triangle)
                } else {
                    f.rgba.clone()
                };
                let delay = f.delay.saturating_mul(frame_stride as u16);
                (img, delay)
            })
            .collect();

        let encoded = encode_gif_from_frames(&prepared, tw, th, colors, loop_count)?;
        if encoded.len() >= 12 && encoded.len() < limit {
            let mut f = BufWriter::new(File::create(&output_path).map_err(|e| e.to_string())?);
            f.write_all(&encoded).map_err(|e| e.to_string())?;
            f.flush().map_err(|e| e.to_string())?;
            return Ok(output_path.to_string_lossy().into_owned());
        }
        let ratio = ((limit as f64 * 0.85) / encoded.len().max(1) as f64)
            .sqrt()
            .min(0.8);
        edge = ((edge as f64 * ratio).floor() as u32).max(128u32.min(edge));
    }
    Err("gif-too-large".into())
}

#[allow(dead_code)]
fn _keep_read_import<R: Read>(_r: R) {}
