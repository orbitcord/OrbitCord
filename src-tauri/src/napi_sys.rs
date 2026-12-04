//! Minimal, zero-dependency Node-API (N-API v8) C ABI bindings.
//! Works identically across Node 18–24 and Electron 44 (V8 sandbox safe:
//! never uses external buffers). On Windows, resolves host `napi_*` symbols
//! dynamically so cross-compiling with `cargo xwin` needs no `node.lib`.
#![allow(non_camel_case_types, dead_code)]

use serde_json::Value;
use std::ffi::{c_char, c_void, CString};
use std::ptr;

pub type napi_env = *mut c_void;
pub type napi_value = *mut c_void;
pub type napi_callback_info = *mut c_void;
pub type napi_deferred = *mut c_void;
pub type napi_async_work = *mut c_void;
pub type napi_status = i32;
pub type napi_valuetype = i32;
pub type napi_typedarray_type = i32;

pub const NAPI_OK: napi_status = 0;
pub const NAPI_UNDEFINED: napi_valuetype = 0;
pub const NAPI_NULL: napi_valuetype = 1;
pub const NAPI_BOOLEAN: napi_valuetype = 2;
pub const NAPI_NUMBER: napi_valuetype = 3;
pub const NAPI_STRING: napi_valuetype = 4;
pub const NAPI_OBJECT: napi_valuetype = 6;
pub const NAPI_AUTO_LENGTH: usize = usize::MAX;

pub type napi_callback =
    unsafe extern "C" fn(env: napi_env, info: napi_callback_info) -> napi_value;
pub type napi_async_execute_callback = unsafe extern "C" fn(env: napi_env, data: *mut c_void);
pub type napi_async_complete_callback =
    unsafe extern "C" fn(env: napi_env, status: napi_status, data: *mut c_void);

#[cfg(not(windows))]
extern "C" {
    pub fn napi_get_cb_info(
        env: napi_env,
        cbinfo: napi_callback_info,
        argc: *mut usize,
        argv: *mut napi_value,
        this_arg: *mut napi_value,
        data: *mut *mut c_void,
    ) -> napi_status;
    pub fn napi_create_function(
        env: napi_env,
        utf8name: *const c_char,
        length: usize,
        cb: napi_callback,
        data: *mut c_void,
        result: *mut napi_value,
    ) -> napi_status;
    pub fn napi_set_named_property(
        env: napi_env,
        object: napi_value,
        utf8name: *const c_char,
        value: napi_value,
    ) -> napi_status;
    pub fn napi_create_object(env: napi_env, result: *mut napi_value) -> napi_status;
    pub fn napi_create_array_with_length(
        env: napi_env,
        length: usize,
        result: *mut napi_value,
    ) -> napi_status;
    pub fn napi_set_element(
        env: napi_env,
        object: napi_value,
        index: u32,
        value: napi_value,
    ) -> napi_status;
    pub fn napi_get_array_length(
        env: napi_env,
        value: napi_value,
        result: *mut u32,
    ) -> napi_status;
    pub fn napi_get_element(
        env: napi_env,
        object: napi_value,
        index: u32,
        result: *mut napi_value,
    ) -> napi_status;
    pub fn napi_get_undefined(env: napi_env, result: *mut napi_value) -> napi_status;
    pub fn napi_get_null(env: napi_env, result: *mut napi_value) -> napi_status;
    pub fn napi_get_boolean(env: napi_env, value: bool, result: *mut napi_value) -> napi_status;
    pub fn napi_get_value_bool(
        env: napi_env,
        value: napi_value,
        result: *mut bool,
    ) -> napi_status;
    pub fn napi_create_double(env: napi_env, value: f64, result: *mut napi_value) -> napi_status;
    pub fn napi_get_value_double(
        env: napi_env,
        value: napi_value,
        result: *mut f64,
    ) -> napi_status;
    pub fn napi_create_int64(env: napi_env, value: i64, result: *mut napi_value) -> napi_status;
    pub fn napi_get_value_int64(
        env: napi_env,
        value: napi_value,
        result: *mut i64,
    ) -> napi_status;
    pub fn napi_create_uint32(env: napi_env, value: u32, result: *mut napi_value) -> napi_status;
    pub fn napi_get_value_uint32(
        env: napi_env,
        value: napi_value,
        result: *mut u32,
    ) -> napi_status;
    pub fn napi_create_string_utf8(
        env: napi_env,
        str_: *const c_char,
        length: usize,
        result: *mut napi_value,
    ) -> napi_status;
    pub fn napi_get_value_string_utf8(
        env: napi_env,
        value: napi_value,
        buf: *mut c_char,
        bufsize: usize,
        result: *mut usize,
    ) -> napi_status;
    pub fn napi_typeof(
        env: napi_env,
        value: napi_value,
        result: *mut napi_valuetype,
    ) -> napi_status;
    pub fn napi_is_buffer(env: napi_env, value: napi_value, result: *mut bool) -> napi_status;
    pub fn napi_get_buffer_info(
        env: napi_env,
        value: napi_value,
        data: *mut *mut c_void,
        length: *mut usize,
    ) -> napi_status;
    pub fn napi_is_typedarray(env: napi_env, value: napi_value, result: *mut bool) -> napi_status;
    pub fn napi_get_typedarray_info(
        env: napi_env,
        typedarray: napi_value,
        type_: *mut napi_typedarray_type,
        length: *mut usize,
        data: *mut *mut c_void,
        arraybuffer: *mut napi_value,
        byte_offset: *mut usize,
    ) -> napi_status;
    pub fn napi_create_buffer_copy(
        env: napi_env,
        length: usize,
        data: *const c_void,
        result_data: *mut *mut c_void,
        result: *mut napi_value,
    ) -> napi_status;
    pub fn napi_throw_error(
        env: napi_env,
        code: *const c_char,
        msg: *const c_char,
    ) -> napi_status;
    pub fn napi_create_error(
        env: napi_env,
        code: napi_value,
        msg: napi_value,
        result: *mut napi_value,
    ) -> napi_status;
    pub fn napi_create_promise(
        env: napi_env,
        deferred: *mut napi_deferred,
        promise: *mut napi_value,
    ) -> napi_status;
    pub fn napi_resolve_deferred(
        env: napi_env,
        deferred: napi_deferred,
        resolution: napi_value,
    ) -> napi_status;
    pub fn napi_reject_deferred(
        env: napi_env,
        deferred: napi_deferred,
        rejection: napi_value,
    ) -> napi_status;
    pub fn napi_create_async_work(
        env: napi_env,
        async_resource: napi_value,
        async_resource_name: napi_value,
        execute: napi_async_execute_callback,
        complete: napi_async_complete_callback,
        data: *mut c_void,
        result: *mut napi_async_work,
    ) -> napi_status;
    pub fn napi_queue_async_work(env: napi_env, work: napi_async_work) -> napi_status;
    pub fn napi_delete_async_work(env: napi_env, work: napi_async_work) -> napi_status;
}

#[cfg(windows)]
mod win_napi {
    use super::*;
    use std::sync::OnceLock;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleW(name: *const u16) -> *mut c_void;
        fn GetProcAddress(module: *mut c_void, name: *const c_char) -> *mut c_void;
    }

    fn sym(name: &[u8]) -> *mut c_void {
        unsafe {
            let host = GetModuleHandleW(ptr::null());
            GetProcAddress(host, name.as_ptr() as *const c_char)
        }
    }

    macro_rules! win_fn {
        ($name:ident ( $($arg:ident : $ty:ty),* $(,)? ) -> $ret:ty) => {
            pub unsafe fn $name($($arg: $ty),*) -> $ret {
                static PTR: OnceLock<usize> = OnceLock::new();
                let addr = *PTR.get_or_init(|| sym(concat!(stringify!($name), "\0").as_bytes()) as usize);
                let f: unsafe extern "C" fn($($ty),*) -> $ret = std::mem::transmute(addr);
                f($($arg),*)
            }
        };
    }

    win_fn!(napi_get_cb_info(env: napi_env, cbinfo: napi_callback_info, argc: *mut usize, argv: *mut napi_value, this_arg: *mut napi_value, data: *mut *mut c_void) -> napi_status);
    win_fn!(napi_create_function(env: napi_env, utf8name: *const c_char, length: usize, cb: napi_callback, data: *mut c_void, result: *mut napi_value) -> napi_status);
    win_fn!(napi_set_named_property(env: napi_env, object: napi_value, utf8name: *const c_char, value: napi_value) -> napi_status);
    win_fn!(napi_create_object(env: napi_env, result: *mut napi_value) -> napi_status);
    win_fn!(napi_create_array_with_length(env: napi_env, length: usize, result: *mut napi_value) -> napi_status);
    win_fn!(napi_set_element(env: napi_env, object: napi_value, index: u32, value: napi_value) -> napi_status);
    win_fn!(napi_get_array_length(env: napi_env, value: napi_value, result: *mut u32) -> napi_status);
    win_fn!(napi_get_element(env: napi_env, object: napi_value, index: u32, result: *mut napi_value) -> napi_status);
    win_fn!(napi_get_undefined(env: napi_env, result: *mut napi_value) -> napi_status);
    win_fn!(napi_get_null(env: napi_env, result: *mut napi_value) -> napi_status);
    win_fn!(napi_get_boolean(env: napi_env, value: bool, result: *mut napi_value) -> napi_status);
    win_fn!(napi_get_value_bool(env: napi_env, value: napi_value, result: *mut bool) -> napi_status);
    win_fn!(napi_create_double(env: napi_env, value: f64, result: *mut napi_value) -> napi_status);
    win_fn!(napi_get_value_double(env: napi_env, value: napi_value, result: *mut f64) -> napi_status);
    win_fn!(napi_create_int64(env: napi_env, value: i64, result: *mut napi_value) -> napi_status);
    win_fn!(napi_get_value_int64(env: napi_env, value: napi_value, result: *mut i64) -> napi_status);
    win_fn!(napi_create_uint32(env: napi_env, value: u32, result: *mut napi_value) -> napi_status);
    win_fn!(napi_get_value_uint32(env: napi_env, value: napi_value, result: *mut u32) -> napi_status);
    win_fn!(napi_create_string_utf8(env: napi_env, str_: *const c_char, length: usize, result: *mut napi_value) -> napi_status);
    win_fn!(napi_get_value_string_utf8(env: napi_env, value: napi_value, buf: *mut c_char, bufsize: usize, result: *mut usize) -> napi_status);
    win_fn!(napi_typeof(env: napi_env, value: napi_value, result: *mut napi_valuetype) -> napi_status);
    win_fn!(napi_is_buffer(env: napi_env, value: napi_value, result: *mut bool) -> napi_status);
    win_fn!(napi_get_buffer_info(env: napi_env, value: napi_value, data: *mut *mut c_void, length: *mut usize) -> napi_status);
    win_fn!(napi_is_typedarray(env: napi_env, value: napi_value, result: *mut bool) -> napi_status);
    win_fn!(napi_get_typedarray_info(env: napi_env, typedarray: napi_value, type_: *mut napi_typedarray_type, length: *mut usize, data: *mut *mut c_void, arraybuffer: *mut napi_value, byte_offset: *mut usize) -> napi_status);
    win_fn!(napi_create_buffer_copy(env: napi_env, length: usize, data: *const c_void, result_data: *mut *mut c_void, result: *mut napi_value) -> napi_status);
    win_fn!(napi_throw_error(env: napi_env, code: *const c_char, msg: *const c_char) -> napi_status);
    win_fn!(napi_create_error(env: napi_env, code: napi_value, msg: napi_value, result: *mut napi_value) -> napi_status);
    win_fn!(napi_create_promise(env: napi_env, deferred: *mut napi_deferred, promise: *mut napi_value) -> napi_status);
    win_fn!(napi_resolve_deferred(env: napi_env, deferred: napi_deferred, resolution: napi_value) -> napi_status);
    win_fn!(napi_reject_deferred(env: napi_env, deferred: napi_deferred, rejection: napi_value) -> napi_status);
    win_fn!(napi_create_async_work(env: napi_env, async_resource: napi_value, async_resource_name: napi_value, execute: napi_async_execute_callback, complete: napi_async_complete_callback, data: *mut c_void, result: *mut napi_async_work) -> napi_status);
    win_fn!(napi_queue_async_work(env: napi_env, work: napi_async_work) -> napi_status);
    win_fn!(napi_delete_async_work(env: napi_env, work: napi_async_work) -> napi_status);
}

#[cfg(windows)]
pub use win_napi::*;

// --- Ergonomic safe wrappers ---

pub unsafe fn get_args<const N: usize>(
    env: napi_env,
    info: napi_callback_info,
) -> (usize, [napi_value; N]) {
    let mut argc = N;
    let mut argv = [ptr::null_mut(); N];
    napi_get_cb_info(
        env,
        info,
        &mut argc,
        argv.as_mut_ptr(),
        ptr::null_mut(),
        ptr::null_mut(),
    );
    (argc, argv)
}

pub unsafe fn export_fn(env: napi_env, exports: napi_value, name: &str, cb: napi_callback) {
    let cname = CString::new(name).unwrap();
    let mut f = ptr::null_mut();
    napi_create_function(env, cname.as_ptr(), name.len(), cb, ptr::null_mut(), &mut f);
    napi_set_named_property(env, exports, cname.as_ptr(), f);
}

pub unsafe fn undefined(env: napi_env) -> napi_value {
    let mut v = ptr::null_mut();
    napi_get_undefined(env, &mut v);
    v
}

pub unsafe fn null(env: napi_env) -> napi_value {
    let mut v = ptr::null_mut();
    napi_get_null(env, &mut v);
    v
}

pub unsafe fn throw_error(env: napi_env, msg: &str) -> napi_value {
    let cmsg = CString::new(msg.replace('\0', " ")).unwrap_or_else(|_| CString::new("error").unwrap());
    napi_throw_error(env, ptr::null(), cmsg.as_ptr());
    ptr::null_mut()
}

pub unsafe fn make_error(env: napi_env, msg: &str) -> napi_value {
    let s = to_string(env, msg);
    let mut err = ptr::null_mut();
    napi_create_error(env, ptr::null_mut(), s, &mut err);
    err
}

pub unsafe fn value_type(env: napi_env, val: napi_value) -> napi_valuetype {
    let mut t = NAPI_UNDEFINED;
    if !val.is_null() {
        napi_typeof(env, val, &mut t);
    }
    t
}

pub unsafe fn get_string(env: napi_env, val: napi_value) -> Result<String, String> {
    if val.is_null() || value_type(env, val) != NAPI_STRING {
        return Err("expected string".into());
    }
    let mut len = 0usize;
    if napi_get_value_string_utf8(env, val, ptr::null_mut(), 0, &mut len) != NAPI_OK {
        return Err("failed to read string length".into());
    }
    let mut buf = vec![0u8; len + 1];
    let mut written = 0usize;
    if napi_get_value_string_utf8(
        env,
        val,
        buf.as_mut_ptr() as *mut c_char,
        buf.len(),
        &mut written,
    ) != NAPI_OK
    {
        return Err("failed to read string".into());
    }
    buf.truncate(written);
    String::from_utf8(buf).map_err(|_| "invalid utf-8".into())
}

pub unsafe fn get_opt_string(env: napi_env, val: napi_value) -> Result<Option<String>, String> {
    if val.is_null() {
        return Ok(None);
    }
    let t = value_type(env, val);
    if t == NAPI_UNDEFINED || t == NAPI_NULL {
        return Ok(None);
    }
    get_string(env, val).map(Some)
}

pub unsafe fn get_f64(env: napi_env, val: napi_value) -> Result<f64, String> {
    if val.is_null() || value_type(env, val) != NAPI_NUMBER {
        return Err("expected number".into());
    }
    let mut out = 0.0;
    if napi_get_value_double(env, val, &mut out) != NAPI_OK {
        return Err("invalid number".into());
    }
    Ok(out)
}

pub unsafe fn get_u64(env: napi_env, val: napi_value) -> Result<u64, String> {
    let n = get_f64(env, val)?;
    if !n.is_finite() || n < 0.0 || n > (1u64 << 53) as f64 {
        return Err("expected non-negative integer".into());
    }
    Ok(n as u64)
}

pub unsafe fn get_u32(env: napi_env, val: napi_value) -> Result<u32, String> {
    let n = get_u64(env, val)?;
    u32::try_from(n).map_err(|_| "integer out of range".into())
}

pub unsafe fn get_bool(env: napi_env, val: napi_value) -> Result<bool, String> {
    if val.is_null() || value_type(env, val) != NAPI_BOOLEAN {
        return Err("expected boolean".into());
    }
    let mut out = false;
    if napi_get_value_bool(env, val, &mut out) != NAPI_OK {
        return Err("invalid boolean".into());
    }
    Ok(out)
}

/// Zero-copy read-only byte slice from a Node `Buffer`, `Uint8Array`, or `Uint8ClampedArray`.
pub unsafe fn get_bytes_slice<'a>(env: napi_env, val: napi_value) -> Result<&'a [u8], String> {
    if val.is_null() {
        return Err("expected Uint8Array or Buffer".into());
    }
    let mut is_buf = false;
    if napi_is_buffer(env, val, &mut is_buf) == NAPI_OK && is_buf {
        let mut data = ptr::null_mut();
        let mut len = 0usize;
        if napi_get_buffer_info(env, val, &mut data, &mut len) != NAPI_OK {
            return Err("failed to read buffer".into());
        }
        if len == 0 {
            return Ok(&[]);
        }
        return Ok(std::slice::from_raw_parts(data as *const u8, len));
    }
    let mut is_ta = false;
    if napi_is_typedarray(env, val, &mut is_ta) == NAPI_OK && is_ta {
        let mut ta_type = 0;
        let mut len = 0usize;
        let mut data = ptr::null_mut();
        let mut ab = ptr::null_mut();
        let mut offset = 0usize;
        if napi_get_typedarray_info(
            env,
            val,
            &mut ta_type,
            &mut len,
            &mut data,
            &mut ab,
            &mut offset,
        ) != NAPI_OK
        {
            return Err("failed to read typedarray".into());
        }
        // 1 = uint8_array, 2 = uint8_clamped_array
        if ta_type != 1 && ta_type != 2 {
            return Err("expected Uint8Array or Uint8ClampedArray".into());
        }
        if len == 0 {
            return Ok(&[]);
        }
        return Ok(std::slice::from_raw_parts(data as *const u8, len));
    }
    Err("expected Buffer, Uint8Array, or Uint8ClampedArray".into())
}

pub unsafe fn get_bytes_vec(env: napi_env, val: napi_value) -> Result<Vec<u8>, String> {
    Ok(get_bytes_slice(env, val)?.to_vec())
}

pub unsafe fn to_string(env: napi_env, s: &str) -> napi_value {
    let mut out = ptr::null_mut();
    napi_create_string_utf8(env, s.as_ptr() as *const c_char, s.len(), &mut out);
    out
}

pub unsafe fn to_bool(env: napi_env, b: bool) -> napi_value {
    let mut out = ptr::null_mut();
    napi_get_boolean(env, b, &mut out);
    out
}

pub unsafe fn to_f64(env: napi_env, n: f64) -> napi_value {
    let mut out = ptr::null_mut();
    napi_create_double(env, n, &mut out);
    out
}

pub unsafe fn to_u32(env: napi_env, n: u32) -> napi_value {
    let mut out = ptr::null_mut();
    napi_create_uint32(env, n, &mut out);
    out
}

pub unsafe fn to_buffer(env: napi_env, bytes: &[u8]) -> napi_value {
    let mut out = ptr::null_mut();
    let mut dummy = ptr::null_mut();
    let ptr_in = if bytes.is_empty() {
        ptr::null()
    } else {
        bytes.as_ptr() as *const c_void
    };
    napi_create_buffer_copy(env, bytes.len(), ptr_in, &mut dummy, &mut out);
    out
}

pub unsafe fn set_prop(env: napi_env, obj: napi_value, key: &str, val: napi_value) {
    let ck = CString::new(key).unwrap();
    napi_set_named_property(env, obj, ck.as_ptr(), val);
}

#[inline]
pub unsafe fn set_prop_cstr(
    env: napi_env,
    obj: napi_value,
    key: &std::ffi::CStr,
    val: napi_value,
) {
    napi_set_named_property(env, obj, key.as_ptr(), val);
}

pub unsafe fn json_to_napi(env: napi_env, value: &Value) -> napi_value {
    match value {
        Value::Null => null(env),
        Value::Bool(b) => to_bool(env, *b),
        Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                if u <= u32::MAX as u64 {
                    return to_u32(env, u as u32);
                }
                return to_f64(env, u as f64);
            }
            if let Some(i) = n.as_i64() {
                let mut out = ptr::null_mut();
                napi_create_int64(env, i, &mut out);
                return out;
            }
            to_f64(env, n.as_f64().unwrap_or(0.0))
        }
        Value::String(s) => to_string(env, s),
        Value::Array(arr) => {
            let mut out = ptr::null_mut();
            napi_create_array_with_length(env, arr.len(), &mut out);
            for (i, item) in arr.iter().enumerate() {
                let v = json_to_napi(env, item);
                napi_set_element(env, out, i as u32, v);
            }
            out
        }
        Value::Object(map) => {
            let mut out = ptr::null_mut();
            napi_create_object(env, &mut out);
            for (k, v) in map {
                let nv = json_to_napi(env, v);
                set_prop(env, out, k, nv);
            }
            out
        }
    }
}

/// Runs a closure on libuv's worker threadpool and resolves/rejects a JS Promise.
pub unsafe fn spawn_async<T, F, C>(env: napi_env, name: &str, work: F, convert: C) -> napi_value
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
    C: FnOnce(napi_env, T) -> napi_value + 'static,
{
    struct Job<T, F, C> {
        deferred: napi_deferred,
        async_work: napi_async_work,
        work: Option<F>,
        convert: Option<C>,
        result: Option<Result<T, String>>,
    }

    unsafe extern "C" fn execute<T, F, C>(_env: napi_env, data: *mut c_void)
    where
        T: Send + 'static,
        F: FnOnce() -> Result<T, String> + Send + 'static,
    {
        let job = &mut *(data as *mut Job<T, F, C>);
        if let Some(f) = job.work.take() {
            job.result = Some(f());
        }
    }

    unsafe extern "C" fn complete<T, F, C>(env: napi_env, status: napi_status, data: *mut c_void)
    where
        C: FnOnce(napi_env, T) -> napi_value + 'static,
    {
        let mut job = Box::from_raw(data as *mut Job<T, F, C>);
        if status != NAPI_OK {
            let err = make_error(env, "async work cancelled");
            napi_reject_deferred(env, job.deferred, err);
        } else {
            match job.result.take().unwrap_or_else(|| Err("missing result".into())) {
                Ok(val) => {
                    let js = (job.convert.take().unwrap())(env, val);
                    napi_resolve_deferred(env, job.deferred, js);
                }
                Err(msg) => {
                    let err = make_error(env, &msg);
                    napi_reject_deferred(env, job.deferred, err);
                }
            }
        }
        napi_delete_async_work(env, job.async_work);
    }

    let mut deferred = ptr::null_mut();
    let mut promise = ptr::null_mut();
    napi_create_promise(env, &mut deferred, &mut promise);

    let job = Box::new(Job {
        deferred,
        async_work: ptr::null_mut(),
        work: Some(work),
        convert: Some(convert),
        result: None,
    });
    let raw: *mut Job<T, F, C> = Box::into_raw(job);
    let label = to_string(env, name);
    let mut async_work = ptr::null_mut();
    napi_create_async_work(
        env,
        ptr::null_mut(),
        label,
        execute::<T, F, C>,
        complete::<T, F, C>,
        raw as *mut c_void,
        &mut async_work,
    );
    (*raw).async_work = async_work;
    napi_queue_async_work(env, async_work);
    promise
}
