//! Phase 8: the desktop shell.
//!
//! Deliberately thin. Everything about proxying, key rotation, cooldown and
//! persistence lives in `orp-core`, which has no Tauri dependency — so the whole
//! proxy remains runnable and testable via `cargo run -p orp-cli` plus `curl`.
//! What is here is the tray, the window, and the IPC surface of CONTRACT.md §3.

mod commands;
mod events;
mod i18n;
mod settings;
mod state;

use std::sync::Arc;

use orp_core::store::Store;
use orp_core::Language;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{Manager, WindowEvent};

use i18n::{t, M};
use state::Shared;

pub fn run() {
    tauri::Builder::default()
        // Must be first per the plugin's own docs: a second launch has to be
        // able to hand off to the first before anything else initialises.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_log::Builder::default().build())
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;

            let store = Store::open(data_dir.join("orp.sqlite"))?;
            let cfg = settings::load(&data_dir);
            let autostart = cfg.autostart_server;

            let shared = Arc::new(Shared::new(data_dir, store, cfg));
            app.manage(shared.clone());

            build_tray(app.handle(), shared.settings().language)?;

            if autostart {
                let handle = app.handle().clone();
                let shared = shared.clone();
                // Spawned rather than awaited: a bind failure must not stop the
                // window from opening, because the window is where the user
                // reads *why* it failed. The error lands in
                // `ServerStatus.lastError`.
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = commands::start(&handle, shared).await {
                        tracing::error!("autostart failed: {e}");
                    }
                });
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window hides it instead of quitting: this is a proxy,
            // and a client mid-request should not lose its upstream connection
            // because someone tidied their desktop. Quit is on the tray menu.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::server_status,
            commands::server_start,
            commands::server_stop,
            commands::keys_list,
            commands::keys_add_bulk,
            commands::keys_delete,
            commands::keys_set_enabled,
            commands::keys_set_label,
            commands::keys_copy,
            commands::keys_probe,
            commands::settings_get,
            commands::models_list,
            commands::settings_update,
            commands::logs_list,
            commands::usage_summary,
        ])
        .build(tauri::generate_context!())
        .expect("Keypool failed to start")
        .run(|app, event| {
            // Every exit route has to stop the proxy gracefully, not just the
            // tray's Quit item. Cmd-Q is the way a Mac user actually quits, and
            // without this it kills the process outright — cutting whatever
            // stream is in flight, which the user has already been billed for.
            if let tauri::RunEvent::ExitRequested { .. } = event {
                let shared = app.state::<Arc<Shared>>().inner().clone();
                tauri::async_runtime::block_on(commands::stop(&shared));
            }
        });
}

/// Built separately so a language change can swap it without rebuilding the
/// tray icon itself — otherwise switching to Chinese leaves an English menu bar
/// until the next launch, which is a half-applied setting and reads like a bug.
fn tray_menu(app: &tauri::AppHandle, lang: Language) -> tauri::Result<Menu<tauri::Wry>> {
    let open = MenuItem::with_id(app, "open", t(lang, M::TrayOpen), true, None::<&str>)?;
    let start = MenuItem::with_id(app, "start", t(lang, M::TrayStart), true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop", t(lang, M::TrayStop), true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", t(lang, M::TrayQuit), true, None::<&str>)?;
    Menu::with_items(app, &[&open, &start, &stop, &quit])
}

/// Re-labels the existing tray after `settings_update` changes the language.
pub fn relabel_tray(app: &tauri::AppHandle, lang: Language) {
    if let (Some(tray), Ok(menu)) = (app.tray_by_id("main"), tray_menu(app, lang)) {
        let _ = tray.set_menu(Some(menu));
    }
}

fn build_tray(app: &tauri::AppHandle, lang: Language) -> tauri::Result<()> {
    let menu = tray_menu(app, lang)?;

    TrayIconBuilder::with_id("main")
        .icon(app.default_window_icon().unwrap().clone())
        .icon_as_template(true)
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| {
            let app = app.clone();
            match event.id.as_ref() {
                "open" => show_main_window(&app),
                "start" => {
                    let shared = app.state::<Arc<Shared>>().inner().clone();
                    let handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = commands::start(&handle, shared).await;
                    });
                }
                "stop" => {
                    let shared = app.state::<Arc<Shared>>().inner().clone();
                    tauri::async_runtime::spawn(async move {
                        commands::stop(&shared).await;
                    });
                }
                "quit" => {
                    // Stop the proxy before exiting so in-flight requests finish
                    // rather than being cut mid-stream — the user already paid
                    // for those tokens.
                    let shared = app.state::<Arc<Shared>>().inner().clone();
                    tauri::async_runtime::spawn(async move {
                        commands::stop(&shared).await;
                        std::process::exit(0);
                    });
                }
                _ => {}
            }
        })
        .build(app)?;
    Ok(())
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}
