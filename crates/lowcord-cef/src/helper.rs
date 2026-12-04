//! macOS CEF subprocess helper (renderer, GPU, utility, plugin processes).
//! Registers `lowcord-ipc` and `lowcord-media` custom schemes on the renderer
//! side so `fetch('lowcord-ipc://...')` bypasses Discord's CSP natively.
use cef::{args::Args, execute_process, rc::*, wrap_app, *};

wrap_app! {
    struct HelperApp {}

    impl App {
        fn on_register_custom_schemes(&self, registrar: Option<&mut SchemeRegistrar>) {
            let Some(reg) = registrar else { return };
            let flags = SchemeOptions::STANDARD.get_raw()
                | SchemeOptions::SECURE.get_raw()
                | SchemeOptions::CORS_ENABLED.get_raw()
                | SchemeOptions::FETCH_ENABLED.get_raw()
                | SchemeOptions::CSP_BYPASSING.get_raw();
            let ipc = CefString::from("lowcord-ipc");
            reg.add_custom_scheme(Some(&ipc), flags as i32);
            let media = CefString::from("lowcord-media");
            reg.add_custom_scheme(Some(&media), flags as i32);
        }
    }
}

fn main() {
    #[cfg(target_os = "macos")]
    let _loader = {
        let exe = std::env::current_exe().expect("current_exe");
        let loader = cef::library_loader::LibraryLoader::new(&exe, true);
        assert!(loader.load(), "failed to load CEF framework from helper");
        loader
    };

    let _ = cef::api_hash(cef::sys::CEF_API_VERSION_LAST, 0);
    let args = Args::new();
    let mut app = HelperApp::new();
    let code = execute_process(Some(args.as_main_args()), Some(&mut app), std::ptr::null_mut());
    std::process::exit(code);
}
