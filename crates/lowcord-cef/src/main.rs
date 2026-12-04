//! OrbitCord Tier 2: Pure Rust + Chromium Embedded Framework (CEF) desktop shell.
//! Runs Discord in codec-enabled Chromium with ZERO Node.js and ZERO Electron:
//! - Privileged `lowcord-ipc://` Rust scheme exposing all `lowcord_native` modules
//! - Native Rust network-level extensions (`noTracking`, `silentTyping`, `youtubeAdblock`, `fullQualityImages`)
//! - Native Rust download handler running `archive::inspect_path` on downloaded attachments
//! - Full OrbitCord UI/themes/chat-appearance injection built directly in Rust
//! - Window geometry persistence, external link handoff, Dock badge, and background QoS
mod injection;
mod macos_menu;
mod media_scheme;
mod rpc;

use cef::{
    args::Args, rc::*, wrap_app, wrap_browser_process_handler, wrap_browser_view_delegate,
    wrap_client, wrap_download_handler, wrap_life_span_handler, wrap_load_handler,
    wrap_request_handler, wrap_resource_request_handler, wrap_window_delegate, *,
};
use lowcord_native::{
    archive,
    extensions_engine::{self, RequestDecision},
    os_events, priority,
};
use media_scheme::MediaSchemeHandlerFactory;
use rpc::{IpcSchemeHandlerFactory, SharedState};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

fn default_data_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("LOWCORD_TEST_DATA") {
        return PathBuf::from(custom);
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join("Library/Application Support/OrbitCord-CEF");
        }
    }
    #[cfg(windows)]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return PathBuf::from(appdata).join("OrbitCord-CEF");
        }
    }
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        return PathBuf::from(xdg).join("OrbitCord-CEF");
    }
    std::env::temp_dir().join("OrbitCord-CEF")
}

fn repo_root() -> Option<PathBuf> {
    std::env::var("LOWCORD_REPO_ROOT")
        .ok()
        .map(PathBuf::from)
        .or_else(|| std::env::current_dir().ok())
}

// --- Native Rust Network-Level Extensions (No Tracking, Silent Typing, YT Adblock, Full-Quality Images) ---

wrap_resource_request_handler! {
    struct OrbitResourceRequestHandler {
        state: Arc<SharedState>,
    }

    impl ResourceRequestHandler {
        fn on_before_resource_load(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            request: Option<&mut Request>,
            _callback: Option<&mut Callback>,
        ) -> ReturnValue {
            let Some(req) = request else {
                return ReturnValue::CONTINUE;
            };
            let url = CefString::from(&req.url()).to_string();
            let method = CefString::from(&req.method()).to_string();
            let prefs = self.state.prefs.lock().unwrap().clone();
            match extensions_engine::evaluate_request(&url, &method, &prefs) {
                RequestDecision::Allow => ReturnValue::CONTINUE,
                RequestDecision::Block(_ext) => ReturnValue::CANCEL,
                RequestDecision::Redirect(next_url) => {
                    let u = CefString::from(next_url.as_str());
                    req.set_url(Some(&u));
                    ReturnValue::CONTINUE
                }
            }
        }
    }
}

wrap_request_handler! {
    struct OrbitRequestHandler {
        state: Arc<SharedState>,
    }

    impl RequestHandler {
        fn resource_request_handler(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _request: Option<&mut Request>,
            _is_navigation: ::std::os::raw::c_int,
            _is_download: ::std::os::raw::c_int,
            _request_initiator: Option<&CefString>,
            _disable_default_handling: Option<&mut ::std::os::raw::c_int>,
        ) -> Option<ResourceRequestHandler> {
            Some(OrbitResourceRequestHandler::new(self.state.clone()))
        }
    }
}

// --- Native Download Handler + Rust Attachment Security Inspector ---

wrap_download_handler! {
    struct OrbitDownloadHandler {}

    impl DownloadHandler {
        fn can_download(
            &self,
            _browser: Option<&mut Browser>,
            _url: Option<&CefString>,
            _request_method: Option<&CefString>,
        ) -> ::std::os::raw::c_int {
            1
        }

        fn on_before_download(
            &self,
            _browser: Option<&mut Browser>,
            _download_item: Option<&mut DownloadItem>,
            suggested_name: Option<&CefString>,
            callback: Option<&mut BeforeDownloadCallback>,
        ) -> ::std::os::raw::c_int {
            if let Some(cb) = callback {
                let empty = CefString::from("");
                cb.cont(suggested_name.or(Some(&empty)), 1);
            }
            1
        }

        fn on_download_updated(
            &self,
            browser: Option<&mut Browser>,
            download_item: Option<&mut DownloadItem>,
            _callback: Option<&mut DownloadItemCallback>,
        ) {
            let Some(item) = download_item else { return };
            if item.is_complete() == 0 {
                return;
            }
            let full_path = CefString::from(&item.full_path()).to_string();
            let suggested = CefString::from(&item.suggested_file_name()).to_string();
            if full_path.is_empty() {
                return;
            }
            if let Ok(report) = archive::inspect_path(std::path::Path::new(&full_path), &suggested) {
                if let Some(b) = browser {
                    if let Some(frame) = b.main_frame() {
                        let payload = json!({
                            "name": suggested,
                            "path": full_path,
                            "result": report,
                        });
                        if let Ok(serialized) = serde_json::to_string(&payload) {
                            let js = format!(
                                "window.__lowcordEmitAttachmentInspection && window.__lowcordEmitAttachmentInspection({serialized});"
                            );
                            let code = CefString::from(js.as_str());
                            let empty = CefString::from("");
                            frame.execute_java_script(Some(&code), Some(&empty), 0);
                        }
                    }
                }
            }
        }
    }
}

// --- LifeSpan & Load Handlers ---

wrap_life_span_handler! {
    struct OrbitLifeSpanHandler {
        state: Arc<SharedState>,
    }

    impl LifeSpanHandler {
        fn on_before_popup(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _popup_id: ::std::os::raw::c_int,
            target_url: Option<&CefString>,
            _target_frame_name: Option<&CefString>,
            _target_disposition: WindowOpenDisposition,
            _user_gesture: ::std::os::raw::c_int,
            _popup_features: Option<&PopupFeatures>,
            _window_info: Option<&mut WindowInfo>,
            _client: Option<&mut Option<Client>>,
            _settings: Option<&mut BrowserSettings>,
            _extra_info: Option<&mut Option<DictionaryValue>>,
            _no_javascript_access: Option<&mut ::std::os::raw::c_int>,
        ) -> ::std::os::raw::c_int {
            if let Some(u) = target_url {
                let raw = u.to_string();
                if raw.starts_with("http://") || raw.starts_with("https://") {
                    let prefs = self.state.prefs.lock().unwrap().clone();
                    let final_url = if prefs.clean_urls {
                        extensions_engine::clean_url(&raw)
                    } else {
                        raw
                    };
                    if let Ok(mut b) = self.state.backend.lock() {
                        let _ = b.execute("open_external", json!({ "url": final_url }));
                    }
                }
            }
            1
        }
    }
}

wrap_load_handler! {
    struct OrbitLoadHandler {
        inject_js: Option<String>,
    }

    impl LoadHandler {
        fn on_load_start(
            &self,
            _browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            _transition_type: TransitionType,
        ) {
            // Inject at document start (before Discord's bundle removes
            // window.localStorage and populates webpackChunkdiscord_app).
            if let (Some(js), Some(f)) = (&self.inject_js, frame) {
                if f.is_main() != 0 {
                    let url = CefString::from(&f.url()).to_string();
                    if url.starts_with("https://discord.com/") || url.starts_with("http://127.0.0.1:") {
                        let code = CefString::from(js.as_str());
                        let empty = CefString::from("");
                        f.execute_java_script(Some(&code), Some(&empty), 0);
                    }
                }
            }
        }

        fn on_load_end(
            &self,
            _browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            _http_status_code: ::std::os::raw::c_int,
        ) {
            if let (Some(js), Some(f)) = (&self.inject_js, frame) {
                if f.is_main() != 0 {
                    let url = CefString::from(&f.url()).to_string();
                    if url.starts_with("https://discord.com/") || url.starts_with("http://127.0.0.1:") {
                        let code = CefString::from(js.as_str());
                        let empty = CefString::from("");
                        f.execute_java_script(Some(&code), Some(&empty), 0);
                    }
                }
            }
        }
    }
}

wrap_client! {
    struct OrbitClient {
        life_span: LifeSpanHandler,
        load: LoadHandler,
        request: RequestHandler,
        download: DownloadHandler,
    }

    impl Client {
        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(self.life_span.clone())
        }
        fn load_handler(&self) -> Option<LoadHandler> {
            Some(self.load.clone())
        }
        fn request_handler(&self) -> Option<RequestHandler> {
            Some(self.request.clone())
        }
        fn download_handler(&self) -> Option<DownloadHandler> {
            Some(self.download.clone())
        }
    }
}

wrap_browser_view_delegate! {
    struct OrbitBrowserViewDelegate {}
    impl ViewDelegate {}
    impl BrowserViewDelegate {}
}

wrap_window_delegate! {
    struct OrbitWindowDelegate {
        browser_view: BrowserView,
        state: Arc<SharedState>,
        initial_bounds: (i32, i32, i32, i32, bool),
    }

    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            Size {
                width: self.initial_bounds.2,
                height: self.initial_bounds.3,
            }
        }
    }

    impl PanelDelegate {}

    impl WindowDelegate {
        fn on_window_created(&self, window: Option<&mut Window>) {
            let Some(window) = window else { return };
            let mut view = View::from(&self.browser_view);
            window.add_child_view(Some(&mut view));
            let title = CefString::from("OrbitCord (Rust + CEF)");
            window.set_title(Some(&title));
            window.show();
            if self.initial_bounds.4 {
                window.maximize();
            }
        }

        fn on_window_closing(&self, window: Option<&mut Window>) {
            if let Some(w) = window {
                let b = w.bounds();
                let maximized = w.is_maximized() != 0;
                if b.width >= 520 && b.height >= 400 {
                    if let Ok(mut backend) = self.state.backend.lock() {
                        let _ = backend.execute(
                            "save_window_state",
                            json!({
                                "x": b.x,
                                "y": b.y,
                                "width": b.width as u32,
                                "height": b.height as u32,
                                "maximized": maximized,
                            }),
                        );
                    }
                }
            }
        }

        fn on_window_destroyed(&self, _window: Option<&mut Window>) {
            quit_message_loop();
        }

        fn on_window_activation_changed(
            &self,
            window: Option<&mut Window>,
            active: ::std::os::raw::c_int,
        ) {
            let is_active = active != 0;
            let minimized = window.as_ref().map(|w| w.is_minimized() != 0).unwrap_or(false);
            let _ = priority::set_background(std::process::id(), !is_active);
            if let Some(browser) = self.browser_view.browser() {
                if let Some(host) = browser.host() {
                    host.was_hidden(if minimized { 1 } else { 0 });
                }
                if is_active && self.state.take_wake_pending() {
                    if let Some(frame) = browser.main_frame() {
                        let js = CefString::from("window.dispatchEvent(new Event('online'));window.Lowcord?.onWake?.();");
                        let empty = CefString::from("");
                        frame.execute_java_script(Some(&js), Some(&empty), 0);
                    }
                }
            }
        }

        fn on_window_bounds_changed(&self, window: Option<&mut Window>, _new_bounds: Option<&Rect>) {
            let minimized = window.as_ref().map(|w| w.is_minimized() != 0).unwrap_or(false);
            if let Some(browser) = self.browser_view.browser() {
                if let Some(host) = browser.host() {
                    host.was_hidden(if minimized { 1 } else { 0 });
                }
            }
        }
    }
}

wrap_browser_process_handler! {
    struct OrbitBrowserProcessHandler {
        state: Arc<SharedState>,
        start_url: String,
        inject_js: Option<String>,
        repo_root: Option<PathBuf>,
    }

    impl BrowserProcessHandler {
        fn on_before_child_process_launch(&self, command_line: Option<&mut CommandLine>) {
            if let (Some(cl), Some(root)) = (command_line, &self.repo_root) {
                let k = CefString::from("lowcord-repo-root");
                let v = CefString::from(root.to_string_lossy().as_ref());
                cl.append_switch_with_value(Some(&k), Some(&v));
            }
        }

        fn on_context_initialized(&self) {
            macos_menu::install_main_menu();

            let scheme = CefString::from("lowcord-ipc");
            let domain = CefString::from("rpc");
            let mut factory = IpcSchemeHandlerFactory::new(self.state.clone());
            register_scheme_handler_factory(Some(&scheme), Some(&domain), Some(&mut factory));

            let media_scheme = CefString::from("lowcord-media");
            let media_domain = CefString::from("media");
            let mut media_factory = MediaSchemeHandlerFactory::new();
            register_scheme_handler_factory(
                Some(&media_scheme),
                Some(&media_domain),
                Some(&mut media_factory),
            );

            let initial_bounds = self
                .state
                .backend
                .lock()
                .ok()
                .and_then(|mut b| b.execute("get_window_state", Value::Null).ok())
                .and_then(|v| {
                    let obj = v.as_object()?;
                    Some((
                        obj.get("x")?.as_i64()? as i32,
                        obj.get("y")?.as_i64()? as i32,
                        obj.get("width")?.as_i64()? as i32,
                        obj.get("height")?.as_i64()? as i32,
                        obj.get("maximized")?.as_bool().unwrap_or(false),
                    ))
                })
                .unwrap_or((100, 100, 1280, 800, false));

            let life_span = OrbitLifeSpanHandler::new(self.state.clone());
            let load = OrbitLoadHandler::new(self.inject_js.clone());
            let request = OrbitRequestHandler::new(self.state.clone());
            let download = OrbitDownloadHandler::new();
            let mut client = OrbitClient::new(life_span, load, request, download);
            let url = CefString::from(self.start_url.as_str());
            let settings = BrowserSettings::default();
            let mut bv_delegate = OrbitBrowserViewDelegate::new();

            if let Some(browser_view) = browser_view_create(
                Some(&mut client),
                Some(&url),
                Some(&settings),
                None,
                None,
                Some(&mut bv_delegate),
            ) {
                let mut win_delegate =
                    OrbitWindowDelegate::new(browser_view, self.state.clone(), initial_bounds);
                let _ = window_create_top_level(Some(&mut win_delegate));
            }
        }
    }
}

wrap_app! {
    struct OrbitApp {
        browser_process: BrowserProcessHandler,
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

        fn browser_process_handler(&self) -> Option<BrowserProcessHandler> {
            Some(self.browser_process.clone())
        }

        fn on_before_command_line_processing(
            &self,
            _process_type: Option<&CefString>,
            command_line: Option<&mut CommandLine>,
        ) {
            if let Some(cl) = command_line {
                let k = CefString::from("use-mock-keychain");
                cl.append_switch(Some(&k));
            }
        }
    }
}

#[cfg(feature = "bundle")]
fn prune_cef_locales(app_path: &std::path::Path) {
    // Prune unused Chromium .lproj locale folders (keep en.lproj / en_GB.lproj / Base.lproj)
    // and unused .pak locale files to shrink the app bundle by ~40-60 MB.
    let res_dir = app_path.join("Contents/Frameworks/Chromium Embedded Framework.framework/Resources");
    let mut removed = 0usize;
    if let Ok(entries) = std::fs::read_dir(&res_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(".lproj")
                && name != "en.lproj"
                && name != "en_GB.lproj"
                && name != "Base.lproj"
            {
                if std::fs::remove_dir_all(entry.path()).is_ok() {
                    removed += 1;
                }
            }
        }
    }
    let locales_dir = app_path.join("locales");
    if let Ok(entries) = std::fs::read_dir(&locales_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(".pak") && name != "en-US.pak" && name != "en-GB.pak" {
                if std::fs::remove_file(entry.path()).is_ok() {
                    removed += 1;
                }
            }
        }
    }
    if removed > 0 {
        println!("[lowcord-cef] Pruned {removed} unused Chromium locale packs");
    }
}

#[cfg(feature = "bundle")]
fn bundle_app() -> Result<(), Box<dyn std::error::Error>> {
    let release = std::env::args().any(|a| a == "--release")
        || std::env::var("LOWCORD_CEF_RELEASE").map(|v| v == "1").unwrap_or(false);
    let out_dir = PathBuf::from(
        std::env::var("LOWCORD_CEF_OUT").unwrap_or_else(|_| "target/cef-bundle".into()),
    );
    std::fs::create_dir_all(&out_dir)?;
    #[cfg(target_os = "macos")]
    {
        let info = cef::build_util::mac::BundleInfo::new(
            "OrbitCord",
            "dev.lowcord.cef",
            "OrbitCord",
            "en",
            semver::Version::new(0, 1, 46),
        );
        let app_path = cef::build_util::mac::build_bundle(&out_dir, "lowcord-cef", info)?;
        if release {
            println!("[lowcord-cef] Building stripped --release runtime binaries (no build-util)...");
            let status = std::process::Command::new("cargo")
                .args(["build", "--release", "--bins"])
                .status()?;
            if !status.success() {
                return Err("cargo build --release --bins failed".into());
            }
            let rel_main = PathBuf::from("target/release/lowcord-cef");
            let rel_helper = PathBuf::from("target/release/lowcord-cef-helper");
            if rel_main.exists() {
                let _ = std::fs::copy(&rel_main, app_path.join("Contents/MacOS/lowcord-cef"));
            }
            if rel_helper.exists() {
                let fw = app_path.join("Contents/Frameworks");
                if let Ok(entries) = std::fs::read_dir(&fw) {
                    for entry in entries.flatten() {
                        let name = entry.file_name().to_string_lossy().into_owned();
                        if name.starts_with("lowcord-cef Helper") && name.ends_with(".app") {
                            let macos_dir = entry.path().join("Contents/MacOS");
                            if let Ok(bins) = std::fs::read_dir(&macos_dir) {
                                for b in bins.flatten() {
                                    let _ = std::fs::copy(&rel_helper, b.path());
                                }
                            }
                        }
                    }
                }
            }
        }
        prune_cef_locales(&app_path);
        println!("Bundled macOS CEF app at: {}", app_path.display());
    }
    #[cfg(target_os = "linux")]
    {
        let app_path = cef::build_util::linux::build_bundle(&out_dir, "lowcord-cef", release)?;
        prune_cef_locales(&app_path);
        println!("Bundled Linux CEF app at: {}", app_path.display());
    }
    #[cfg(windows)]
    {
        let app_path = cef::build_util::win::build_bundle(&out_dir, "lowcord-cef", release)?;
        prune_cef_locales(&app_path);
        println!("Bundled Windows CEF app at: {}", app_path.display());
    }
    Ok(())
}

#[cfg(not(feature = "bundle"))]
fn bundle_app() -> Result<(), Box<dyn std::error::Error>> {
    Err("Rebuild with `--features bundle` to run --bundle".into())
}

fn main() {
    if std::env::args().any(|a| a == "--bundle") {
        if let Err(e) = bundle_app() {
            eprintln!("[lowcord-cef] Bundle failed: {e}");
            std::process::exit(1);
        }
        return;
    }

    #[cfg(target_os = "macos")]
    let _loader = {
        let exe = std::env::current_exe().expect("current_exe");
        let loader = cef::library_loader::LibraryLoader::new(&exe, false);
        assert!(
            loader.load(),
            "Run via the bundled OrbitCord .app (pnpm dev:cef) so CEF framework loads cleanly"
        );
        loader
    };

    let _ = api_hash(cef::sys::CEF_API_VERSION_LAST, 0);
    let args = Args::new();

    let data_dir = default_data_dir();
    let _ = std::fs::create_dir_all(&data_dir);
    let _ = lowcord_native::media_server::ensure_started();

    let state = SharedState::new(data_dir.clone());
    let wake_state = state.clone();
    let _os_watcher = os_events::spawn_watcher(move |_ev| {
        wake_state.mark_wake_pending();
    });
    let start_url =
        std::env::var("LOWCORD_TEST_URL").unwrap_or_else(|_| "https://discord.com/app".into());
    let root = repo_root();
    let inject_js = root.as_ref().and_then(|r| injection::build_bundle(r));

    let bp = OrbitBrowserProcessHandler::new(state, start_url, inject_js, root);
    let mut app = OrbitApp::new(bp);

    let code = execute_process(Some(args.as_main_args()), Some(&mut app), std::ptr::null_mut());
    if code >= 0 {
        std::process::exit(code);
    }

    let mut settings = Settings::default();
    let cache_dir = data_dir.join("cef-cache");
    let _ = std::fs::create_dir_all(&cache_dir);
    settings.root_cache_path = CefString::from(cache_dir.to_string_lossy().as_ref());
    settings.remote_debugging_port = 9223;
    settings.no_sandbox = 1;

    assert_eq!(
        initialize(
            Some(args.as_main_args()),
            Some(&settings),
            Some(&mut app),
            std::ptr::null_mut()
        ),
        1,
        "CEF initialization failed"
    );

    run_message_loop();
    shutdown();
}
