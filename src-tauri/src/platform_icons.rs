//! Platform icon & OS utilities:
//! - Windows (and cross-platform): 9-size straight-BGRA DIB `.ico` encoder
//!   matching `electron/windows-icon.cjs` without JS pixel loops.
//! - macOS: direct Objective-C FFI for `NSWorkspace.setIcon:forFile:options:`
//!   (replaces spawning `/usr/bin/osascript -l JavaScript`) and native
//!   `NSUserNotification` delivery (no colliding Objective-C delegate class).
use image::imageops::FilterType;
use rayon::prelude::*;
use ring::digest::{digest as sha256_digest, SHA256};
use std::fs;
use std::path::Path;

const WINDOWS_ICON_SIZES: [u32; 9] = [16, 20, 24, 32, 40, 48, 64, 128, 256];

fn build_dib_frame(src: &image::RgbaImage, size: u32) -> Vec<u8> {
    let resized = if src.width() == size && src.height() == size {
        src.clone()
    } else {
        image::imageops::resize(src, size, size, FilterType::Lanczos3)
    };
    let s = size as usize;
    let mask_stride = ((s + 31) / 32) * 4;
    let xor_bytes = s * s * 4;
    let mut frame = vec![0u8; 40 + xor_bytes + mask_stride * s];
    frame[0..4].copy_from_slice(&40u32.to_le_bytes());
    frame[4..8].copy_from_slice(&(size as i32).to_le_bytes());
    frame[8..12].copy_from_slice(&((size * 2) as i32).to_le_bytes());
    frame[12..14].copy_from_slice(&1u16.to_le_bytes());
    frame[14..16].copy_from_slice(&32u16.to_le_bytes());
    frame[20..24].copy_from_slice(&(xor_bytes as u32).to_le_bytes());

    let raw = resized.as_raw();
    let mask_base = 40 + xor_bytes;
    for y in 0..s {
        let dst_y = s - y - 1;
        for x in 0..s {
            let si = (y * s + x) * 4;
            let di = 40 + (dst_y * s + x) * 4;
            let r = raw[si];
            let g = raw[si + 1];
            let b = raw[si + 2];
            let a = raw[si + 3];
            // ICO stores straight BGRA bottom-up.
            frame[di] = b;
            frame[di + 1] = g;
            frame[di + 2] = r;
            frame[di + 3] = a;
            if a == 0 {
                frame[mask_base + dst_y * mask_stride + (x >> 3)] |= 0x80 >> (x & 7);
            }
        }
    }
    frame
}

/// Builds a Windows DIB `.ico` directly from premultiplied BGRA bitmaps
/// (matching Electron's `nativeImage.resize().toBitmap()` output) using Rust
/// parallel unpremultiplication + bottom-up flip + AND-mask bitpacking.
pub fn build_windows_ico_from_bitmaps(sizes: &[u32], bitmaps: &[&[u8]]) -> Result<Vec<u8>, String> {
    if sizes.len() != bitmaps.len() || sizes.is_empty() {
        return Err("Invalid icon bitmap list".into());
    }
    let frames: Result<Vec<Vec<u8>>, String> = sizes
        .iter()
        .zip(bitmaps.iter())
        .map(|(&size, pixels)| {
            let s = size as usize;
            let xor_bytes = s * s * 4;
            if pixels.len() < xor_bytes {
                return Err("Truncated icon bitmap".into());
            }
            let mask_stride = ((s + 31) / 32) * 4;
            let mut frame = vec![0u8; 40 + xor_bytes + mask_stride * s];
            frame[0..4].copy_from_slice(&40u32.to_le_bytes());
            frame[4..8].copy_from_slice(&(size as i32).to_le_bytes());
            frame[8..12].copy_from_slice(&((size * 2) as i32).to_le_bytes());
            frame[12..14].copy_from_slice(&1u16.to_le_bytes());
            frame[14..16].copy_from_slice(&32u16.to_le_bytes());
            frame[20..24].copy_from_slice(&(xor_bytes as u32).to_le_bytes());
            let mask_base = 40 + xor_bytes;
            for y in 0..s {
                let dst_y = s - y - 1;
                let src_row = y * s * 4;
                let dst_row = 40 + dst_y * s * 4;
                let mask_row = mask_base + dst_y * mask_stride;
                for x in 0..s {
                    let si = src_row + x * 4;
                    let di = dst_row + x * 4;
                    let a = pixels[si + 3];
                    if a == 255 {
                        frame[di] = pixels[si];
                        frame[di + 1] = pixels[si + 1];
                        frame[di + 2] = pixels[si + 2];
                        frame[di + 3] = 255;
                    } else if a == 0 {
                        frame[mask_row + (x >> 3)] |= 0x80 >> (x & 7);
                    } else {
                        let af = a as u32;
                        let half = af / 2;
                        frame[di] = (((pixels[si] as u32) * 255 + half) / af).min(255) as u8;
                        frame[di + 1] = (((pixels[si + 1] as u32) * 255 + half) / af).min(255) as u8;
                        frame[di + 2] = (((pixels[si + 2] as u32) * 255 + half) / af).min(255) as u8;
                        frame[di + 3] = a;
                    }
                }
            }
            Ok(frame)
        })
        .collect();
    let frames = frames?;
    let header_len = 6 + sizes.len() * 16;
    let total_len: usize = header_len + frames.iter().map(|f| f.len()).sum::<usize>();
    let mut out = vec![0u8; total_len];
    out[2..4].copy_from_slice(&1u16.to_le_bytes());
    out[4..6].copy_from_slice(&(sizes.len() as u16).to_le_bytes());
    let mut offset = header_len;
    for (idx, (&size, frame)) in sizes.iter().zip(frames.iter()).enumerate() {
        let entry = 6 + idx * 16;
        let dim = if size == 256 { 0u8 } else { size as u8 };
        out[entry] = dim;
        out[entry + 1] = dim;
        out[entry + 4..entry + 6].copy_from_slice(&1u16.to_le_bytes());
        out[entry + 6..entry + 8].copy_from_slice(&32u16.to_le_bytes());
        out[entry + 8..entry + 12].copy_from_slice(&(frame.len() as u32).to_le_bytes());
        out[entry + 12..entry + 16].copy_from_slice(&(offset as u32).to_le_bytes());
        out[offset..offset + frame.len()].copy_from_slice(frame);
        offset += frame.len();
    }
    Ok(out)
}

/// Builds a 9-size Windows DIB `.ico` buffer from a PNG source image.
/// Downscales once to 256×256 first so we never resample a 1024px+ source 9 times.
pub fn build_windows_ico(png_bytes: &[u8]) -> Result<Vec<u8>, String> {
    let decoded = image::load_from_memory(png_bytes)
        .map_err(|_| "Could not load app icon".to_string())?
        .to_rgba8();
    let base_256 = if decoded.width() > 256 || decoded.height() > 256 {
        image::imageops::resize(&decoded, 256, 256, FilterType::Triangle)
    } else {
        decoded
    };
    let frames: Vec<Vec<u8>> = WINDOWS_ICON_SIZES
        .par_iter()
        .map(|&size| build_dib_frame(&base_256, size))
        .collect();

    let header_len = 6 + WINDOWS_ICON_SIZES.len() * 16;
    let total_len: usize = header_len + frames.iter().map(|f| f.len()).sum::<usize>();
    let mut out = vec![0u8; total_len];
    out[2..4].copy_from_slice(&1u16.to_le_bytes()); // ICO
    out[4..6].copy_from_slice(&(WINDOWS_ICON_SIZES.len() as u16).to_le_bytes());

    let mut offset = header_len;
    for (idx, (&size, frame)) in WINDOWS_ICON_SIZES.iter().zip(frames.iter()).enumerate() {
        let entry = 6 + idx * 16;
        let dim = if size == 256 { 0u8 } else { size as u8 };
        out[entry] = dim;
        out[entry + 1] = dim;
        out[entry + 4..entry + 6].copy_from_slice(&1u16.to_le_bytes());
        out[entry + 6..entry + 8].copy_from_slice(&32u16.to_le_bytes());
        out[entry + 8..entry + 12].copy_from_slice(&(frame.len() as u32).to_le_bytes());
        out[entry + 12..entry + 16].copy_from_slice(&(offset as u32).to_le_bytes());
        out[offset..offset + frame.len()].copy_from_slice(frame);
        offset += frame.len();
    }
    Ok(out)
}

/// Builds and caches `dib-v1-<sha256[..16]>.ico` in `user_data/app-icons/`.
pub fn write_windows_ico_cached(source_png: &Path, user_data: &Path) -> Result<String, String> {
    let png = fs::read(source_png).map_err(|e| e.to_string())?;
    let hash = sha256_digest(&SHA256, &png);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut digest = String::with_capacity(16);
    for &b in &hash.as_ref()[..8] {
        digest.push(HEX[(b >> 4) as usize] as char);
        digest.push(HEX[(b & 0xf) as usize] as char);
    }
    let dir = user_data.join("app-icons");
    let dst = dir.join(format!("dib-v1-{digest}.ico"));
    if dst.exists() {
        return Ok(dst.to_string_lossy().into_owned());
    }
    let ico = build_windows_ico(&png)?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    fs::write(&dst, &ico).map_err(|e| e.to_string())?;
    Ok(dst.to_string_lossy().into_owned())
}

// --- macOS Native AppKit FFI (replaces osascript spawn & colliding notify delegate) ---

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::{c_char, c_void, CString};

    type Id = *mut c_void;
    type Sel = *mut c_void;
    type Cls = *mut c_void;

    extern "C" {
        fn objc_getClass(name: *const c_char) -> Cls;
        fn sel_registerName(name: *const c_char) -> Sel;
        fn objc_msgSend();
        fn objc_autoreleasePoolPush() -> *mut c_void;
        fn objc_autoreleasePoolPop(pool: *mut c_void);
    }

    unsafe fn cls(name: &[u8]) -> Cls {
        objc_getClass(name.as_ptr() as *const c_char)
    }
    unsafe fn sel(name: &[u8]) -> Sel {
        sel_registerName(name.as_ptr() as *const c_char)
    }

    unsafe fn msg0(obj: Id, s: Sel) -> Id {
        let f: unsafe extern "C" fn(Id, Sel) -> Id = std::mem::transmute(objc_msgSend as *const ());
        f(obj, s)
    }
    unsafe fn msg1_ptr(obj: Id, s: Sel, a1: Id) -> Id {
        let f: unsafe extern "C" fn(Id, Sel, Id) -> Id =
            std::mem::transmute(objc_msgSend as *const ());
        f(obj, s, a1)
    }
    unsafe fn msg1_cstr(obj: Id, s: Sel, a1: *const c_char) -> Id {
        let f: unsafe extern "C" fn(Id, Sel, *const c_char) -> Id =
            std::mem::transmute(objc_msgSend as *const ());
        f(obj, s, a1)
    }
    unsafe fn msg1_void(obj: Id, s: Sel, a1: Id) {
        let f: unsafe extern "C" fn(Id, Sel, Id) = std::mem::transmute(objc_msgSend as *const ());
        f(obj, s, a1)
    }
    unsafe fn msg3_bool(obj: Id, s: Sel, a1: Id, a2: Id, a3: usize) -> bool {
        let f: unsafe extern "C" fn(Id, Sel, Id, Id, usize) -> bool =
            std::mem::transmute(objc_msgSend as *const ());
        f(obj, s, a1, a2, a3)
    }

    unsafe fn nsstring(s: &str) -> Result<Id, String> {
        let cs = CString::new(s).map_err(|_| "invalid string")?;
        let ns_cls = cls(b"NSString\0");
        let obj = msg1_cstr(ns_cls, sel(b"stringWithUTF8String:\0"), cs.as_ptr());
        if obj.is_null() {
            return Err("NSString allocation failed".into());
        }
        Ok(obj)
    }

    pub fn set_bundle_icon(bundle: &str, icon_path: Option<&str>) -> Result<(), String> {
        unsafe {
            let pool = objc_autoreleasePoolPush();
            let result = (|| -> Result<(), String> {
                let ws_cls = cls(b"NSWorkspace\0");
                let ws = msg0(ws_cls, sel(b"sharedWorkspace\0"));
                if ws.is_null() {
                    return Err("NSWorkspace unavailable".into());
                }
                let bundle_ns = nsstring(bundle)?;
                let image: Id = match icon_path {
                    Some(path) if !path.is_empty() => {
                        let path_ns = nsstring(path)?;
                        let img_cls = cls(b"NSImage\0");
                        let alloc = msg0(img_cls, sel(b"alloc\0"));
                        let init = msg1_ptr(alloc, sel(b"initWithContentsOfFile:\0"), path_ns);
                        if init.is_null() {
                            return Err("Could not load icon image".into());
                        }
                        msg0(init, sel(b"autorelease\0"))
                    }
                    _ => std::ptr::null_mut(),
                };
                let ok = msg3_bool(
                    ws,
                    sel(b"setIcon:forFile:options:\0"),
                    image,
                    bundle_ns,
                    0,
                );
                if !ok {
                    return Err("Could not set the app icon".into());
                }
                msg1_void(ws, sel(b"noteFileSystemChanged:\0"), bundle_ns);
                Ok(())
            })();
            objc_autoreleasePoolPop(pool);
            result
        }
    }

    pub fn set_dock_badge(label: &str) -> Result<(), String> {
        unsafe {
            let pool = objc_autoreleasePoolPush();
            let result = (|| -> Result<(), String> {
                let app_cls = cls(b"NSApplication\0");
                let app = msg0(app_cls, sel(b"sharedApplication\0"));
                if app.is_null() {
                    return Ok(());
                }
                let tile = msg0(app, sel(b"dockTile\0"));
                if tile.is_null() {
                    return Ok(());
                }
                let ns_label = nsstring(label)?;
                msg1_void(tile, sel(b"setBadgeLabel:\0"), ns_label);
                Ok(())
            })();
            objc_autoreleasePoolPop(pool);
            result
        }
    }

    pub fn deliver_notification(title: &str, body: &str) -> Result<(), String> {
        unsafe {
            let pool = objc_autoreleasePoolPush();
            let result = (|| -> Result<(), String> {
                let center_cls = cls(b"NSUserNotificationCenter\0");
                let notif_cls = cls(b"NSUserNotification\0");
                if center_cls.is_null() || notif_cls.is_null() {
                    return Ok(());
                }
                let center = msg0(center_cls, sel(b"defaultUserNotificationCenter\0"));
                if center.is_null() {
                    return Ok(());
                }
                let notif = msg0(msg0(notif_cls, sel(b"alloc\0")), sel(b"init\0"));
                if notif.is_null() {
                    return Ok(());
                }
                let notif = msg0(notif, sel(b"autorelease\0"));
                let ns_title = nsstring(title)?;
                let ns_body = nsstring(body)?;
                msg1_void(notif, sel(b"setTitle:\0"), ns_title);
                msg1_void(notif, sel(b"setInformativeText:\0"), ns_body);
                msg1_void(center, sel(b"deliverNotification:\0"), notif);
                Ok(())
            })();
            objc_autoreleasePoolPop(pool);
            result
        }
    }
}

pub fn set_macos_bundle_icon(bundle: &str, icon_path: Option<&str>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        macos::set_bundle_icon(bundle, icon_path)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (bundle, icon_path);
        Err("macOS bundle icons are only supported on macOS".into())
    }
}

pub fn set_dock_badge(count: u32) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let label = if count == 0 {
            String::new()
        } else if count > 99 {
            "99+".to_string()
        } else {
            count.to_string()
        };
        macos::set_dock_badge(&label)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = count;
        Ok(())
    }
}

#[cfg(target_os = "macos")]
pub fn deliver_macos_notification(title: &str, body: &str) -> Result<(), String> {
    macos::deliver_notification(title, body)
}
