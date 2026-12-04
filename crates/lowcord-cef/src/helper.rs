//! macOS CEF subprocess helper (renderer, GPU, utility, plugin processes).
//! - Registers `lowcord-ipc` and `lowcord-media` custom schemes on the renderer
//!   side so `fetch('lowcord-ipc://...')` bypasses Discord's CSP natively.
//! - Implements `RenderProcessHandler::on_context_created` for true
//!   document-start injection of `window.__LOWCORD_NATIVE__`, `boot.js`,
//!   `localStorage` preservation, `webpackChunkdiscord_app` hooks, themes,
//!   settings, and all extensions BEFORE Discord's JS bundle executes.
mod injection;

use cef::{args::Args, execute_process, rc::*, wrap_app, wrap_render_process_handler, *};
use std::path::PathBuf;
use std::sync::OnceLock;

static INJECT_BUNDLE: OnceLock<Option<String>> = OnceLock::new();

fn resolve_repo_root() -> Option<PathBuf> {
    for arg in std::env::args() {
        if let Some(val) = arg.strip_prefix("--lowcord-repo-root=") {
            if !val.is_empty() {
                return Some(PathBuf::from(val));
            }
        }
    }
    std::env::var("LOWCORD_REPO_ROOT")
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::current_dir().ok())
}

fn get_bundle() -> Option<&'static str> {
    INJECT_BUNDLE
        .get_or_init(|| resolve_repo_root().and_then(|r| injection::build_bundle(&r)))
        .as_deref()
}

wrap_render_process_handler! {
    struct HelperRenderProcessHandler {}

    impl RenderProcessHandler {
        fn on_context_created(
            &self,
            _browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            _context: Option<&mut V8Context>,
        ) {
            let Some(f) = frame else { return };
            if f.is_main() == 0 {
                return;
            }
            let url = CefString::from(&f.url()).to_string();
            if !(url.starts_with("https://discord.com/") || url.starts_with("http://127.0.0.1:")) {
                return;
            }
            if let Some(js) = get_bundle() {
                let code = CefString::from(js);
                let src = CefString::from("lowcord://document-start.js");
                f.execute_java_script(Some(&code), Some(&src), 0);
            }
        }
    }
}

wrap_app! {
    struct HelperApp {
        render_handler: RenderProcessHandler,
    }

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

        fn render_process_handler(&self) -> Option<RenderProcessHandler> {
            Some(self.render_handler.clone())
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
    let render_handler = HelperRenderProcessHandler::new();
    let mut app = HelperApp::new(render_handler);
    let code = execute_process(Some(args.as_main_args()), Some(&mut app), std::ptr::null_mut());
    std::process::exit(code);
}
