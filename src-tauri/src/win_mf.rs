//! Safe Rust wrapper around the Windows Media Foundation hardware H.264/AAC
//! compressor (`native/win_mf.cpp`).
use std::ffi::{c_char, c_int, CString};
use std::path::Path;

extern "C" {
    fn lowcord_win_mf_compress_mp4(
        input_utf8: *const c_char,
        output_utf8: *const c_char,
        target_video_bps: c_int,
        target_audio_bps: c_int,
    ) -> c_int;
}

pub fn compress_mp4(
    input: &Path,
    output: &Path,
    target_video_bps: i32,
    target_audio_bps: i32,
) -> bool {
    let Ok(in_c) = CString::new(input.to_string_lossy().as_bytes()) else {
        return false;
    };
    let Ok(out_c) = CString::new(output.to_string_lossy().as_bytes()) else {
        return false;
    };
    unsafe {
        lowcord_win_mf_compress_mp4(
            in_c.as_ptr(),
            out_c.as_ptr(),
            target_video_bps,
            target_audio_bps,
        ) == 0
    }
}
