//! Native macOS AppKit main menu bar installed via Objective-C runtime FFI
//! (zero extra crates). Enables standard macOS shortcuts (`Cmd+C/V/X/A/Z`,
//! `Cmd+Q`, `Cmd+H`, `Cmd+M`, `Cmd+W`) inside the CEF Views window.
#[cfg(target_os = "macos")]
pub fn install_main_menu() {
    use std::ffi::{c_char, c_ulong, c_void, CString};

    type Id = *mut c_void;
    type Sel = *mut c_void;
    type Class = *mut c_void;

    #[link(name = "AppKit", kind = "framework")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> Class;
        fn sel_registerName(name: *const c_char) -> Sel;
        fn objc_msgSend();
    }

    unsafe fn sel(name: &str) -> Sel {
        let c = CString::new(name).unwrap();
        sel_registerName(c.as_ptr())
    }
    unsafe fn cls(name: &str) -> Class {
        let c = CString::new(name).unwrap();
        objc_getClass(c.as_ptr())
    }
    unsafe fn msg0(obj: Id, s: Sel) -> Id {
        let f: unsafe extern "C" fn(Id, Sel) -> Id = std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s)
    }
    unsafe fn msg1_id(obj: Id, s: Sel, a1: Id) -> Id {
        let f: unsafe extern "C" fn(Id, Sel, Id) -> Id = std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s, a1)
    }
    unsafe fn msg1_cstr(obj: Id, s: Sel, a1: *const c_char) -> Id {
        let f: unsafe extern "C" fn(Id, Sel, *const c_char) -> Id =
            std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s, a1)
    }
    unsafe fn msg1_ulong(obj: Id, s: Sel, a1: c_ulong) {
        let f: unsafe extern "C" fn(Id, Sel, c_ulong) =
            std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s, a1);
    }
    unsafe fn msg3_item(obj: Id, s: Sel, title: Id, action: Sel, key: Id) -> Id {
        let f: unsafe extern "C" fn(Id, Sel, Id, Sel, Id) -> Id =
            std::mem::transmute(objc_msgSend as *const c_void);
        f(obj, s, title, action, key)
    }
    unsafe fn nsstring(s: &str) -> Id {
        let c = CString::new(s).unwrap();
        msg1_cstr(cls("NSString"), sel("stringWithUTF8String:"), c.as_ptr())
    }
    unsafe fn new_menu(title: &str) -> Id {
        let alloc = msg0(cls("NSMenu"), sel("alloc"));
        msg1_id(alloc, sel("initWithTitle:"), nsstring(title))
    }
    unsafe fn add_item(menu: Id, title: &str, action: Option<&str>, key: &str, shift: bool) {
        let alloc = msg0(cls("NSMenuItem"), sel("alloc"));
        let act = action.map(|a| sel(a)).unwrap_or(std::ptr::null_mut());
        let item = msg3_item(
            alloc,
            sel("initWithTitle:action:keyEquivalent:"),
            nsstring(title),
            act,
            nsstring(key),
        );
        if shift {
            // NSEventModifierFlagCommand (1 << 20) | NSEventModifierFlagShift (1 << 17)
            msg1_ulong(item, sel("setKeyEquivalentModifierMask:"), (1 << 20) | (1 << 17));
        }
        msg1_id(menu, sel("addItem:"), item);
    }
    unsafe fn add_submenu(bar: Id, title: &str, submenu: Id) {
        let alloc = msg0(cls("NSMenuItem"), sel("alloc"));
        let item = msg3_item(
            alloc,
            sel("initWithTitle:action:keyEquivalent:"),
            nsstring(title),
            std::ptr::null_mut(),
            nsstring(""),
        );
        msg1_id(item, sel("setSubmenu:"), submenu);
        msg1_id(bar, sel("addItem:"), item);
    }

    unsafe {
        let app = msg0(cls("NSApplication"), sel("sharedApplication"));
        if app.is_null() {
            return;
        }
        let main_menu = new_menu("MainMenu");

        let app_menu = new_menu("OrbitCord");
        add_item(app_menu, "Hide OrbitCord", Some("hide:"), "h", false);
        add_item(app_menu, "Quit OrbitCord", Some("terminate:"), "q", false);
        add_submenu(main_menu, "OrbitCord", app_menu);

        let edit_menu = new_menu("Edit");
        add_item(edit_menu, "Undo", Some("undo:"), "z", false);
        add_item(edit_menu, "Redo", Some("redo:"), "z", true);
        add_item(edit_menu, "Cut", Some("cut:"), "x", false);
        add_item(edit_menu, "Copy", Some("copy:"), "c", false);
        add_item(edit_menu, "Paste", Some("paste:"), "v", false);
        add_item(edit_menu, "Select All", Some("selectAll:"), "a", false);
        add_submenu(main_menu, "Edit", edit_menu);

        let window_menu = new_menu("Window");
        add_item(window_menu, "Minimize", Some("performMiniaturize:"), "m", false);
        add_item(window_menu, "Close Window", Some("performClose:"), "w", false);
        add_submenu(main_menu, "Window", window_menu);

        msg1_id(app, sel("setMainMenu:"), main_menu);
    }
}

#[cfg(not(target_os = "macos"))]
pub fn install_main_menu() {}
