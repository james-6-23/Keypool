//! Phase 8: the desktop shell.
//!
//! Deliberately thin. Everything about proxying, key rotation, cooldown and
//! persistence lives in `orp-core`, which has no Tauri dependency — so the whole
//! proxy remains runnable and testable via `cargo run -p orp-cli` plus `curl`.
//! What is here is the tray, the window, and the IPC surface of CONTRACT.md §3.

mod commands;
mod events;
mod settings;
mod state;

use std::sync::Arc;

use orp_core::store::Store;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{Manager, WindowEvent};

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

            build_tray(app.handle())?;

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
            commands::keys_probe,
            commands::settings_get,
            commands::settings_update,
            commands::logs_list,
            commands::usage_summary,
        ])
        .build(tauri::generate_context!())
        .expect("or-proxy failed to start")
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

fn build_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open or-proxy", true, None::<&str>)?;
    let start = MenuItem::with_id(app, "start", "Start proxy", true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop", "Stop proxy", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &start, &stop, &quit])?;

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
