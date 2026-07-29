// Hide the console window on Windows release builds. Harmless on macOS, kept so
// the file does not need editing if this ever ships cross-platform.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    or_proxy_app_lib::run()
}
