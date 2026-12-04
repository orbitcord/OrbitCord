fn main() {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "macos" {
        // Resolve Node-API symbols dynamically from the host Node/Electron binary.
        println!("cargo:rustc-cdylib-link-arg=-Wl,-undefined,dynamic_lookup");
        println!("cargo:rerun-if-changed=native/macos_avf.m");

        #[cfg(target_os = "macos")]
        {
            cc::Build::new()
                .file("native/macos_avf.m")
                .flag("-fobjc-arc")
                .compile("lowcord_macos_avf");
        }

        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=LocalAuthentication");
        println!("cargo:rustc-link-lib=framework=AVFoundation");
        println!("cargo:rustc-link-lib=framework=CoreMedia");
        println!("cargo:rustc-link-lib=framework=CoreVideo");
        println!("cargo:rustc-link-lib=objc");
    } else if target_os == "windows" {
        println!("cargo:rerun-if-changed=native/win_mf.cpp");

        #[cfg(target_os = "windows")]
        {
            cc::Build::new()
                .cpp(true)
                .file("native/win_mf.cpp")
                .compile("lowcord_win_mf");
        }

        println!("cargo:rustc-link-lib=mfplat");
        println!("cargo:rustc-link-lib=mfreadwrite");
        println!("cargo:rustc-link-lib=mfuuid");
        println!("cargo:rustc-link-lib=ole32");
    }
}
