//! Native OS utilities: GitHub release checks & 4-part version comparison,
//! native macOS Touch ID (LocalAuthentication FFI), atomic settings I/O, and
//! Unix/Windows network interface change fingerprinting.
use serde_json::Value;
use std::fs;
use std::path::Path;
use std::time::Duration;

const REPO_URL: &str = "https://github.com/orbitcord/OrbitCord";

/// Parses `v?A.B.C([.-]D)?` into 4 numeric parts, matching `updates.cjs`.
pub fn version_parts(version: &str) -> Result<[u64; 4], String> {
    let s = version.strip_prefix('v').unwrap_or(version);
    let mut parts = [0u64; 4];
    let (main, rev) = match s.split_once('-') {
        Some((m, r)) => (m, Some(r)),
        None => (s, None),
    };
    let nums: Vec<&str> = main.split('.').collect();
    if nums.len() < 3 || nums.len() > 4 || (nums.len() == 4 && rev.is_some()) {
        return Err(format!("Unsupported app version: {version}"));
    }
    for (i, n) in nums.iter().enumerate() {
        if n.is_empty() || !n.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!("Unsupported app version: {version}"));
        }
        parts[i] = n
            .parse::<u64>()
            .map_err(|_| format!("Unsupported app version: {version}"))?;
    }
    if let Some(r) = rev {
        if r.is_empty() || !r.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!("Unsupported app version: {version}"));
        }
        parts[3] = r
            .parse::<u64>()
            .map_err(|_| format!("Unsupported app version: {version}"))?;
    }
    Ok(parts)
}

pub fn is_newer_version(available: &str, current: &str) -> Result<bool, String> {
    Ok(version_parts(available)? > version_parts(current)?)
}

pub fn fetch_latest_release() -> Result<Value, String> {
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(15))
        .build();
    let resp = agent
        .get("https://api.github.com/repos/orbitcord/OrbitCord/releases/latest")
        .set("Accept", "application/vnd.github+json")
        .set("User-Agent", "OrbitCord")
        .call()
        .map_err(|e| format!("GitHub update check failed ({e}). Try again later."))?;
    let release: Value = serde_json::from_reader(resp.into_reader())
        .map_err(|_| "GitHub returned an invalid stable release.".to_string())?;
    let tag = release
        .get("tag_name")
        .and_then(Value::as_str)
        .ok_or("GitHub returned an invalid stable release.")?;
    version_parts(tag)?;
    let draft = release.get("draft").and_then(Value::as_bool).unwrap_or(false);
    let prerelease = release
        .get("prerelease")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let html_url = release.get("html_url").and_then(Value::as_str).unwrap_or("");
    if draft || prerelease || html_url != format!("{REPO_URL}/releases/tag/{tag}") {
        return Err("GitHub returned an invalid stable release.".into());
    }
    Ok(release)
}

pub fn write_file_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })
}

/// Checks whether biometric authentication (Touch ID on macOS) is available.
pub fn touch_id_available() -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::{c_char, c_void};
        extern "C" {
            fn objc_getClass(name: *const c_char) -> *mut c_void;
            fn sel_registerName(name: *const c_char) -> *mut c_void;
            fn objc_msgSend();
            fn objc_autoreleasePoolPush() -> *mut c_void;
            fn objc_autoreleasePoolPop(pool: *mut c_void);
        }
        unsafe {
            let pool = objc_autoreleasePoolPush();
            let cls = objc_getClass(c"LAContext".as_ptr());
            if cls.is_null() {
                objc_autoreleasePoolPop(pool);
                return false;
            }
            let msg0: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
                std::mem::transmute(objc_msgSend as *const ());
            let alloc = msg0(cls, sel_registerName(c"alloc".as_ptr()));
            let ctx = msg0(alloc, sel_registerName(c"init".as_ptr()));
            if ctx.is_null() {
                objc_autoreleasePoolPop(pool);
                return false;
            }
            let _ = msg0(ctx, sel_registerName(c"autorelease".as_ptr()));
            // LAPolicyDeviceOwnerAuthenticationWithBiometrics = 1
            let can_eval: unsafe extern "C" fn(*mut c_void, *mut c_void, isize, *mut *mut c_void) -> bool =
                std::mem::transmute(objc_msgSend as *const ());
            let mut err: *mut c_void = std::ptr::null_mut();
            let ok = can_eval(
                ctx,
                sel_registerName(c"canEvaluatePolicy:error:".as_ptr()),
                1,
                &mut err,
            );
            objc_autoreleasePoolPop(pool);
            ok
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_legacy_four_part_versions() {
        assert_eq!(version_parts("0.1.5-1").unwrap(), [0, 1, 5, 1]);
        assert_eq!(version_parts("v0.1.5.1").unwrap(), [0, 1, 5, 1]);
        assert!(is_newer_version("0.1.6", "0.1.5-1").unwrap());
        assert!(!is_newer_version("0.1.5.1", "0.1.5-1").unwrap());
    }
}
