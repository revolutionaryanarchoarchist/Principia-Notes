// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "linux")]
fn configure_linux_webkit_env() {
    use std::path::Path;

    // Mitigate WebKitGTK DMA-BUF / EGL crashes on Linux (Wayland, NVIDIA, AppImage)
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }

    // Help WebKitWebProcess locate gst-plugin-scanner across Debian/Ubuntu/Fedora/Arch layouts
    let scanner_valid = std::env::var_os("GST_PLUGIN_SCANNER")
        .map(|p| Path::new(&p).is_file())
        .unwrap_or(false);
    if !scanner_valid {
        const SCANNER_CANDIDATES: &[&str] = &[
            "/usr/lib/x86_64-linux-gnu/gstreamer1.0/gstreamer-1.0/gst-plugin-scanner",
            "/usr/lib/aarch64-linux-gnu/gstreamer1.0/gstreamer-1.0/gst-plugin-scanner",
            "/usr/libexec/gstreamer-1.0/gst-plugin-scanner",
            "/usr/lib/gstreamer-1.0/gst-plugin-scanner",
            "/usr/lib64/gstreamer-1.0/gst-plugin-scanner",
        ];
        if let Some(found) = SCANNER_CANDIDATES.iter().find(|p| Path::new(p).is_file()) {
            std::env::set_var("GST_PLUGIN_SCANNER", found);
        }
    }

    // When running in an AppImage without bundled GStreamer plugins, expose host plugin directories
    if std::env::var_os("APPDIR").is_some()
        && std::env::var_os("GST_PLUGIN_SYSTEM_PATH_1_0").is_none()
    {
        const PLUGIN_DIRS: &[&str] = &[
            "/usr/lib/x86_64-linux-gnu/gstreamer-1.0",
            "/usr/lib/aarch64-linux-gnu/gstreamer-1.0",
            "/usr/lib64/gstreamer-1.0",
            "/usr/lib/gstreamer-1.0",
        ];
        let existing: Vec<&str> = PLUGIN_DIRS
            .iter()
            .copied()
            .filter(|p| Path::new(p).is_dir())
            .collect();
        if !existing.is_empty() {
            std::env::set_var("GST_PLUGIN_SYSTEM_PATH_1_0", existing.join(":"));
        }
    }
}

fn main() {
    #[cfg(target_os = "linux")]
    configure_linux_webkit_env();

    principia_notes_lib::run();
}
