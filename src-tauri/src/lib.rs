//! Phase 8: the desktop shell.
//!
//! Deliberately thin. Everything about proxying, key rotation, cooldown and
//! persistence lives in `orp-core`, which has no Tauri dependency — so the whole
//! proxy remains runnable and testable via `cargo run -p orp-cli` plus `curl`.
//! What is here is the tray, the window, and the IPC surface of CONTRACT.md §3.

mod commands;
mod events;
mod i18n;
mod popover;
mod settings;
mod state;
mod tester_commands;

use std::sync::Arc;

use orp_core::store::Store;
use orp_core::Language;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, WindowEvent};

use i18n::{t, M};
use state::Shared;
use tauri_plugin_autostart::MacosLauncher;

pub fn run() {
    tauri::Builder::default()
        // The LaunchAgent variant keeps the `launchAtLogin` setting honest on
        // macOS: a plain login item would reopen the window, while Keypool
        // starts hidden and stays in the tray (the window is restored by the
        // Reopen handler when the user clicks the Dock or the tray icon).
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None,
        ))
        // Must be first per the plugin's own docs: a second launch has to be
        // able to hand off to the first before anything else initialises.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_main_window(app);
        }))
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_denylist(&[popover::POPOVER_LABEL])
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_log::Builder::default()
                .timezone_strategy(tauri_plugin_log::TimezoneStrategy::UseLocal)
                .build(),
        )
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            let db_path = data_dir.join("orp.sqlite");

            let store = Store::open(&db_path)?;
            // `orp.sqlite` holds plaintext keys, so it must not inherit a
            // permissive umask like `settings.json` already avoids. The WAL
            // side files are created by SQLite with the main file's mode.
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Err(error) =
                    std::fs::set_permissions(&data_dir, std::fs::Permissions::from_mode(0o700))
                {
                    tracing::warn!(error = %error, "could not harden the data directory");
                }
                if let Err(error) =
                    std::fs::set_permissions(&db_path, std::fs::Permissions::from_mode(0o600))
                {
                    tracing::warn!(error = %error, "could not harden the key database");
                }
            }
            let cfg = settings::load(&data_dir);
            // The setting is the source of truth; reconcile the OS login item
            // with it in case it was removed behind our back (or the setting
            // predates the plugin). Best-effort, like the toggle path.
            if cfg.launch_at_login {
                use tauri_plugin_autostart::ManagerExt;
                if let Err(error) = app.autolaunch().enable() {
                    tracing::warn!(error = %error, "could not register the login item");
                }
            }
            let autostart = cfg.autostart_server;

            let shared = Arc::new(Shared::new(
                data_dir,
                store,
                cfg,
                events::EmitKeyObserver::new(app.handle().clone()),
            )?);
            app.manage(shared.clone());
            app.manage(popover::PopoverController::new());

            let initial_lang = shared.settings().language;
            if let Ok(app_menu) = build_app_menu(app.handle(), initial_lang) {
                let _ = app.set_menu(app_menu);
            }
            build_tray(app.handle(), initial_lang)?;
            // The main window starts visible, so Keypool should be present in
            // the Dock. The menu-bar-only preference takes effect on close.
            set_dock_visible(app.handle(), true);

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

            // Non-blocking background refresh of the models.dev catalog if cache
            // is missing or older than 24 hours. Failures stay silent and keep
            // the bundled/cached snapshot active.
            {
                let shared = shared.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(err) = shared.models_catalog.refresh(&shared.probe_http, false).await {
                        tracing::debug!(error = %err, "background models.dev catalog refresh skipped");
                    }
                });
            }

            // Periodic scheduler for per-pool scheduled key health checks.
            commands::spawn_scheduled_pool_probe_loop(app.handle().clone(), shared.clone());

            Ok(())
        })
        .on_menu_event(|app, event| match event.id.as_ref() {
            "app_check_updates" => {
                show_main_window(app);
                let _ = app.emit_to("main", events::EV_UI_CHECK_UPDATES, ());
            }
            "app_settings" => {
                show_main_window(app);
                let payload = events::UiNavigatePayload {
                    screen: Some("settings".into()),
                    provider: None,
                    action: None,
                };
                let _ = app.emit_to("main", events::EV_UI_NAVIGATE, &payload);
            }
            _ => {}
        })
        .on_window_event(|window, event| match window.label() {
            // Closing the main window hides it instead of quitting: this is a
            // proxy, and a client mid-request should not lose its upstream
            // connection because someone tidied their desktop.
            "main" => {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    hide_main_window(window.app_handle());
                }
            }
            popover::POPOVER_LABEL => match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    popover::hide_popover(window.app_handle());
                }
                WindowEvent::Focused(focused) => {
                    popover::on_popover_focus_changed(window.app_handle(), *focused);
                }
                _ => {}
            },
            _ => {}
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
            commands::keys_reveal,
            commands::keys_copy_bulk,
            commands::keys_refresh_credits,
            commands::keys_probe,
            commands::pools_list,
            commands::pools_create,
            commands::pools_update,
            commands::pools_delete,
            commands::pools_promote_from_preset,
            commands::pools_list_models,
            commands::settings_get,
            commands::models_list,
            commands::settings_update,
            commands::logs_list,
            commands::usage_summary,
            commands::window_open_main,
            commands::window_hide_popover,
            commands::app_quit,
            tester_commands::tester_parse_input,
            tester_commands::tester_detect_endpoint,
            tester_commands::tester_probe_models,
            tester_commands::tester_cancel_probe,
            tester_commands::tester_chat_stream,
            tester_commands::tester_peek_clipboard,
            tester_commands::tester_consume_clipboard,
            tester_commands::tester_copy_report,
            tester_commands::tester_presets_list,
            tester_commands::tester_presets_save,
            tester_commands::tester_presets_delete,
            tester_commands::tester_history_list,
            tester_commands::tester_history_delete,
            tester_commands::tester_history_query,
            tester_commands::tester_history_get,
            tester_commands::tester_history_set_pinned,
            tester_commands::tester_history_clear,
            tester_commands::tester_models_catalog_recommend,
            tester_commands::tester_models_catalog_search,
            tester_commands::tester_models_catalog_lookup,
            tester_commands::tester_models_catalog_refresh,
        ])
        .build(tauri::generate_context!())
        .expect("Keypool failed to start")
        .run(|app, event| {
            match event {
                // Finder, Spotlight and Dock reopen an existing macOS process
                // instead of launching a second instance. When every window is
                // hidden, restore the control window ourselves.
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Reopen {
                    has_visible_windows,
                    ..
                } => {
                    let main_visible = app
                        .get_webview_window("main")
                        .and_then(|w| w.is_visible().ok())
                        .unwrap_or(has_visible_windows);
                    if should_restore_main_window(main_visible) {
                        show_main_window(app);
                    }
                }
                // Every exit route has to stop the proxy gracefully, not just
                // the tray's Quit item. Cmd-Q is the way a Mac user actually
                // quits, and without this it kills whatever stream is in
                // flight, which the user has already been billed for.
                tauri::RunEvent::ExitRequested { .. } => {
                    let shared = app.state::<Arc<Shared>>().inner().clone();
                    tester_commands::cancel_all_runs(&shared);
                    tauri::async_runtime::block_on(commands::stop(&shared));
                }
                _ => {}
            }
        });
}

/// Builds the native macOS menu bar from Tauri's default menu, inserting
/// "Check for Updates…" and "Settings…" directly under "About Keypool".
fn build_app_menu(app: &tauri::AppHandle, lang: Language) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::default(app)?;
    #[cfg(target_os = "macos")]
    if let Ok(items) = menu.items() {
        if let Some(tauri::menu::MenuItemKind::Submenu(app_submenu)) = items.first() {
            let check_updates = MenuItem::with_id(
                app,
                "app_check_updates",
                t(lang, M::MenuCheckUpdates),
                true,
                None::<&str>,
            )?;
            let settings = MenuItem::with_id(
                app,
                "app_settings",
                t(lang, M::MenuSettings),
                true,
                Some("CmdOrCtrl+,"),
            )?;
            let sep = PredefinedMenuItem::separator(app)?;
            let _ = app_submenu.insert(&check_updates, 1);
            let _ = app_submenu.insert(&settings, 2);
            let _ = app_submenu.insert(&sep, 3);
        }
    }
    Ok(menu)
}

/// Built on demand for right-click tray fallback so it always reflects the
/// latest language without keeping a persistent `NSMenu` on `NSStatusItem`.
fn tray_menu(app: &tauri::AppHandle, lang: Language) -> tauri::Result<Menu<tauri::Wry>> {
    let open = MenuItem::with_id(app, "open", t(lang, M::TrayOpen), true, None::<&str>)?;
    let check_updates = MenuItem::with_id(
        app,
        "check_updates",
        t(lang, M::MenuCheckUpdates),
        true,
        None::<&str>,
    )?;
    let start = MenuItem::with_id(app, "start", t(lang, M::TrayStart), true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop", t(lang, M::TrayStop), true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", t(lang, M::TrayQuit), true, None::<&str>)?;
    let before_proxy_controls = PredefinedMenuItem::separator(app)?;
    let before_quit = PredefinedMenuItem::separator(app)?;
    Menu::with_items(
        app,
        &[
            &open,
            &check_updates,
            &before_proxy_controls,
            &start,
            &stop,
            &before_quit,
            &quit,
        ],
    )
}

/// Re-labels the native macOS application menu after `settings_update` changes
/// the language. The right-click tray menu is built on demand so it needs no
/// persistent `NSMenu` attached to `NSStatusItem`.
pub fn relabel_tray(app: &tauri::AppHandle, lang: Language) {
    if let Ok(app_menu) = build_app_menu(app, lang) {
        let _ = app.set_menu(app_menu);
    }
}

/// Sets the macOS Dock visibility without touching the tray icon.
///
/// The tray is deliberately built independently above: hiding the Dock must
/// never strand the user without a way to re-open the hidden window or quit
/// the proxy. On platforms without a Dock this remains a harmless persisted
/// preference, so the cross-platform settings contract stays one shape.
pub fn set_dock_visible(app: &tauri::AppHandle, visible: bool) {
    #[cfg(target_os = "macos")]
    if let Err(error) = app.set_dock_visibility(visible) {
        tracing::warn!(error = %error, visible, "could not update Dock visibility");
    }

    #[cfg(not(target_os = "macos"))]
    let _ = (app, visible);
}

/// The Dock is hidden only for an actually hidden window when the operator
/// explicitly enabled menu-bar-only mode.
fn dock_should_be_visible(window_is_visible: bool, hide_dock_icon: bool) -> bool {
    window_is_visible || !hide_dock_icon
}

/// Makes the Dock reflect the current window state and persisted preference.
/// A visible main window is a normal foreground app; only a hidden one becomes
/// menu-bar-only when the corresponding setting is enabled.
pub fn sync_dock_visibility(app: &tauri::AppHandle) {
    let window_is_hidden = app
        .get_webview_window("main")
        .and_then(|window| window.is_visible().ok())
        .is_some_and(|visible| !visible);
    let hide_dock_icon = app.state::<Arc<Shared>>().inner().settings().hide_dock_icon;
    set_dock_visible(
        app,
        dock_should_be_visible(!window_is_hidden, hide_dock_icon),
    );
}

/// Primary left-click press immediately toggles the menu bar popover,
/// matching native macOS status-bar items (Wi-Fi, Control Center, Raycast).
fn is_primary_tray_click(button: MouseButton, button_state: MouseButtonState) -> bool {
    button == MouseButton::Left && button_state == MouseButtonState::Down
}

/// Secondary right-click press opens the native fallback management menu on demand.
fn is_secondary_tray_click(button: MouseButton, button_state: MouseButtonState) -> bool {
    button == MouseButton::Right && button_state == MouseButtonState::Down
}

/// macOS only asks us to restore a window when its normal activation found no
/// visible Keypool windows. A visible window already receives system focus.
fn should_restore_main_window(has_visible_windows: bool) -> bool {
    !has_visible_windows
}

/// Loads the transparent, single-colour menu-bar mark rather than reusing the
/// full App icon. A macOS template icon uses alpha as its drawing mask, so the
/// rounded App-icon background would otherwise become a white square.
fn menu_bar_icon() -> tauri::Result<Image<'static>> {
    Image::from_bytes(include_bytes!("../icons/tray-keypool@2x.png"))
}

fn build_tray(app: &tauri::AppHandle, _lang: Language) -> tauri::Result<()> {
    // Keep `app.trayIcon` absent from tauri.conf.json. Tauri instantiates a
    // configured tray before setup, while this builder owns the interaction
    // callbacks; declaring both would leave an inert duplicate in the menu bar.
    //
    // Do NOT attach `.menu(&menu)` persistently to the status item: on macOS
    // (especially macOS 26 Tahoe's status bar), a non-nil `NSStatusItem.menu`
    // hijacks left clicks at the AppKit level and shows the NSMenu instead of
    // our custom popover. We instead attach and pop the native menu transiently
    // on right-click, then clear it back to `None` immediately after dismissal.
    let icon = menu_bar_icon()?;

    TrayIconBuilder::with_id("main")
        .icon(icon)
        .icon_as_template(true)
        .tooltip("Keypool")
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button,
                button_state,
                rect,
                ..
            } = event
            {
                if is_primary_tray_click(button, button_state) {
                    popover::toggle_popover(tray.app_handle(), rect);
                } else if is_secondary_tray_click(button, button_state) {
                    let app = tray.app_handle().clone();
                    popover::hide_popover(&app);
                    // Dispatch off the main thread so `set_menu` / `with_inner_tray_icon`
                    // (which each hop onto the main thread synchronously) never deadlock.
                    tauri::async_runtime::spawn(async move {
                        let lang = app.state::<Arc<Shared>>().inner().settings().language;
                        if let (Some(tray), Ok(menu)) =
                            (app.tray_by_id("main"), tray_menu(&app, lang))
                        {
                            let _ = tray.set_menu(Some(menu));
                            let _ = tray.with_inner_tray_icon(|inner| inner.show_menu());
                            let _ = tray.set_menu(None::<Menu<tauri::Wry>>);
                        }
                    });
                }
            }
        })
        .on_menu_event(|app, event| {
            let app = app.clone();
            match event.id.as_ref() {
                "open" => show_main_window(&app),
                "check_updates" => {
                    show_main_window(&app);
                    let _ = app.emit_to("main", events::EV_UI_CHECK_UPDATES, ());
                }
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
                    // Route through Tauri's standard exit lifecycle so
                    // `RunEvent::ExitRequested` stops the proxy gracefully and
                    // `tauri-plugin-window-state` persists window bounds.
                    app.exit(0);
                }
                _ => {}
            }
        })
        .build(app)?;
    Ok(())
}

pub fn show_main_window(app: &tauri::AppHandle) {
    popover::hide_popover(app);
    // A visible, interactive window should behave like a normal macOS app and
    // have a Dock icon. The menu-bar-only preference takes effect again once
    // the user closes this window.
    if let Some(w) = app.get_webview_window("main") {
        if let Err(error) = w.show() {
            tracing::warn!(error = %error, "could not show main window");
        }
        if let Err(error) = w.unminimize() {
            tracing::warn!(error = %error, "could not unminimize main window");
        }
        if let Err(error) = w.set_focus() {
            tracing::warn!(error = %error, "could not focus main window");
        }
    }
    set_dock_visible(app, true);
}

fn hide_main_window(app: &tauri::AppHandle) {
    let hide_dock_icon = app.state::<Arc<Shared>>().inner().settings().hide_dock_icon;
    if let Some(window) = app.get_webview_window("main") {
        if let Err(error) = window.hide() {
            tracing::warn!(error = %error, "could not hide main window");
        }
    }

    // Do not query `window.is_visible()` after `hide()`: macOS can still
    // report the previous state while processing the close event. The event is
    // already authoritative, so compute the desired Dock state directly.
    set_dock_visible(app, dock_should_be_visible(false, hide_dock_icon));
}

#[cfg(test)]
mod tests {
    use super::{
        dock_should_be_visible, is_primary_tray_click, is_secondary_tray_click, menu_bar_icon,
        should_restore_main_window,
    };
    use tauri::tray::{MouseButton, MouseButtonState};

    #[test]
    fn tauri_config_does_not_auto_create_a_second_tray_icon() {
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
            .expect("tauri.conf.json must remain valid JSON");

        assert!(config["app"].get("trayIcon").is_none());
    }

    #[test]
    fn menu_bar_icon_is_a_transparent_logo_mask() {
        let icon = menu_bar_icon().expect("the bundled menu-bar icon must decode");

        assert_eq!((icon.width(), icon.height()), (64, 64));
        assert_eq!(icon.rgba()[3], 0, "the icon corner must stay transparent");
        assert!(
            icon.rgba()
                .as_chunks::<4>()
                .0
                .iter()
                .filter(|pixel| pixel[3] > 0)
                .count()
                > 300,
            "the menu-bar logo should have a substantial visible mark"
        );
    }

    #[test]
    fn menu_bar_only_hides_the_dock_only_after_the_window_is_closed() {
        assert!(dock_should_be_visible(true, true));
        assert!(!dock_should_be_visible(false, true));
        assert!(dock_should_be_visible(false, false));
    }

    #[test]
    fn only_a_primary_tray_press_toggles_the_popover() {
        assert!(is_primary_tray_click(
            MouseButton::Left,
            MouseButtonState::Down,
        ));
        assert!(!is_primary_tray_click(
            MouseButton::Left,
            MouseButtonState::Up,
        ));
        assert!(!is_primary_tray_click(
            MouseButton::Right,
            MouseButtonState::Down,
        ));
        assert!(is_secondary_tray_click(
            MouseButton::Right,
            MouseButtonState::Down,
        ));
        assert!(!is_secondary_tray_click(
            MouseButton::Left,
            MouseButtonState::Down,
        ));
    }

    #[test]
    fn a_macos_reopen_restores_only_when_every_window_is_hidden() {
        assert!(should_restore_main_window(false));
        assert!(!should_restore_main_window(true));
    }
}
