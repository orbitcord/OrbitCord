//! OrbitCord Tier 2: Pure Rust + Chromium Embedded Framework (CEF) desktop shell.
//! Runs Discord in codec-enabled Chromium with ZERO Node.js and ZERO Electron,
//! directly calling `lowcord_native` Rust modules in-process.
use cef::{
    args::Args, rc::*, wrap_app, wrap_browser_process_handler, wrap_browser_view_delegate,
    wrap_client, wrap_life_span_handler, wrap_load_handler, wrap_window_delegate, *,
};
use lowcord_native::backend::Backend;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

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

fn load_injection_bundle() -> Option<String> {
    // Load OrbitCord's CSS theme & chat-appearance baseline when running from repo.
    let root = std::env::var("LOWCORD_REPO_ROOT")
        .ok()
        .map(PathBuf::from)
        .or_else(|| std::env::current_dir().ok())?;
    let inj = root.join("src-tauri/injection");
    if !inj.join("themes.css").exists() {
        return None;
    }
    let ui_css = std::fs::read_to_string(inj.join("lowcord-ui.css")).unwrap_or_default();
    let app_css = std::fs::read_to_string(inj.join("chat-appearance.css")).unwrap_or_default();
    let combined = format!("{ui_css}\n{app_css}");
    let json_css = serde_json::to_string(&combined).ok()?;
    Some(format!(
        "(() => {{ if (window.__LOWCORD_CEF_CSS__) return; window.__LOWCORD_CEF_CSS__ = true; const s = document.createElement('style'); s.id = 'lowcord-cef-style'; s.textContent = {json_css}; (document.head || document.documentElement).appendChild(s); }})();"
    ))
}

wrap_life_span_handler! {
    struct OrbitLifeSpanHandler {
        backend: Arc<Mutex<Backend>>,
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
                let url_str = u.to_string();
                if url_str.starts_with("http://") || url_str.starts_with("https://") {
                    if let Ok(mut b) = self.backend.lock() {
                        let _ = b.execute("open_external", json!({ "url": url_str }));
                    }
                }
            }
            // Cancel Chromium popup; opened cleanly in the user's default browser.
            1
        }
    }
}

wrap_load_handler! {
    struct OrbitLoadHandler {
        inject_js: Option<String>,
    }

    impl LoadHandler {
        fn on_load_end(
            &self,
            _browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            _http_status_code: ::std::os::raw::c_int,
        ) {
            if let (Some(js), Some(f)) = (&self.inject_js, frame) {
                if f.is_main() != 0 {
                    let url = CefString::from(&f.url()).to_string();
                    if url.starts_with("https://discord.com/") {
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
    }

    impl Client {
        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(self.life_span.clone())
        }
        fn load_handler(&self) -> Option<LoadHandler> {
            Some(self.load.clone())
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
        backend: Arc<Mutex<Backend>>,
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
                    if let Ok(mut backend) = self.backend.lock() {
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
    }
}

wrap_browser_process_handler! {
    struct OrbitBrowserProcessHandler {
        backend: Arc<Mutex<Backend>>,
        start_url: String,
        inject_js: Option<String>,
    }

    impl BrowserProcessHandler {
        fn on_context_initialized(&self) {
            let initial_bounds = self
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

            let life_span = OrbitLifeSpanHandler::new(self.backend.clone());
            let load = OrbitLoadHandler::new(self.inject_js.clone());
            let mut client = OrbitClient::new(life_span, load);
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
                    OrbitWindowDelegate::new(browser_view, self.backend.clone(), initial_bounds);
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

fn bundle_app() -> Result<(), Box<dyn std::error::Error>> {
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
            semver::Version::new(0, 1, 44),
        );
        let app_path = cef::build_util::mac::build_bundle(&out_dir, "lowcord-cef", info)?;
        println!("Bundled macOS CEF app at: {}", app_path.display());
    }
    #[cfg(target_os = "linux")]
    {
        let app_path = cef::build_util::linux::build_bundle(&out_dir, "lowcord-cef", false)?;
        println!("Bundled Linux CEF app at: {}", app_path.display());
    }
    #[cfg(windows)]
    {
        let app_path = cef::build_util::win::build_bundle(&out_dir, "lowcord-cef", false)?;
        println!("Bundled Windows CEF app at: {}", app_path.display());
    }
    Ok(())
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

    let backend = Arc::new(Mutex::new(Backend::new(data_dir.clone())));
    let start_url =
        std::env::var("LOWCORD_TEST_URL").unwrap_or_else(|_| "https://discord.com/app".into());
    let inject_js = load_injection_bundle();

    let bp = OrbitBrowserProcessHandler::new(backend, start_url, inject_js);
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
