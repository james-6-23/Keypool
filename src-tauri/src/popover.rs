//! Native macOS Menu Bar Popover positioning, toggle, and blur-to-dismiss guard.
//!
//! Kept in its own module so coordinate math and debounce behaviour stay pure
//! and unit-testable without booting a real Cocoa event loop.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use tauri::{AppHandle, Manager, Monitor, PhysicalPosition, Rect, WebviewWindow};

pub const POPOVER_LABEL: &str = "popover";
const POPOVER_LOGICAL_WIDTH: f64 = 360.0;
const POPOVER_GAP_BELOW_BAR_LOGICAL: f64 = 6.0;
const POPOVER_EDGE_MARGIN_LOGICAL: f64 = 8.0;
/// When the popover is open and the user clicks the tray icon itself, macOS
/// fires `WindowEvent::Focused(false)` right before `TrayIconEvent::Click`.
/// Ignoring a reopen within this short window prevents the classic bounce.
const BLUR_REOPEN_GUARD_MS: u64 = 220;

pub struct PopoverController {
    started_at: Instant,
    /// Elapsed milliseconds since `started_at` when the popover last hid on blur.
    /// `0` means no recent blur.
    last_blur_ms: AtomicU64,
}

impl PopoverController {
    pub fn new() -> Self {
        Self {
            started_at: Instant::now(),
            last_blur_ms: AtomicU64::new(0),
        }
    }

    fn now_ms(&self) -> u64 {
        // Offset by 1 so `0` cleanly represents "never".
        self.started_at.elapsed().as_millis() as u64 + 1
    }

    pub fn record_blur(&self) {
        self.last_blur_ms.store(self.now_ms(), Ordering::SeqCst);
    }

    pub fn clear_blur(&self) {
        self.last_blur_ms.store(0, Ordering::SeqCst);
    }

    fn recently_blurred(&self) -> bool {
        let last = self.last_blur_ms.load(Ordering::SeqCst);
        should_ignore_click_after_blur(last, self.now_ms(), BLUR_REOPEN_GUARD_MS)
    }
}

fn should_ignore_click_after_blur(last_blur_ms: u64, now_ms: u64, guard_ms: u64) -> bool {
    last_blur_ms != 0 && now_ms.saturating_sub(last_blur_ms) <= guard_ms
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Bounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// Computes the physical top-left origin for the popover centered directly
/// underneath `tray`, clamped horizontally within `monitor` with a small margin.
fn compute_popover_origin(
    tray: Bounds,
    monitor: Bounds,
    popover_width: f64,
    gap_below: f64,
    edge_margin: f64,
) -> (i32, i32) {
    let icon_center_x = tray.x + tray.width / 2.0;
    let ideal_x = icon_center_x - popover_width / 2.0;

    let min_x = monitor.x + edge_margin;
    let max_x = (monitor.x + monitor.width - popover_width - edge_margin).max(min_x);
    let clamped_x = ideal_x.clamp(min_x, max_x);

    let y = tray.y + tray.height + gap_below;
    (clamped_x.round() as i32, y.round() as i32)
}

fn monitor_bounds(monitor: &Monitor) -> Bounds {
    let pos = monitor.position();
    let size = monitor.size();
    Bounds {
        x: pos.x as f64,
        y: pos.y as f64,
        width: size.width as f64,
        height: size.height as f64,
    }
}

fn resolve_monitor_for_tray(
    app: &AppHandle,
    window: &WebviewWindow,
    rect: &Rect,
) -> Option<Monitor> {
    if let Ok(monitors) = app.available_monitors() {
        for monitor in &monitors {
            let scale = monitor.scale_factor();
            let pos = rect.position.to_physical::<f64>(scale);
            let size = rect.size.to_physical::<f64>(scale);
            let cx = pos.x + size.width / 2.0;
            let cy = pos.y + size.height / 2.0;
            let b = monitor_bounds(monitor);
            if cx >= b.x && cx <= b.x + b.width && cy >= b.y && cy <= b.y + b.height {
                return Some(monitor.clone());
            }
        }
    }
    window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten())
}

pub fn hide_popover(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(POPOVER_LABEL) {
        if window.is_visible().unwrap_or(false) {
            if let Err(error) = window.hide() {
                tracing::warn!(error = %error, "could not hide popover window");
            }
        }
    }
}

pub fn on_popover_focus_changed(app: &AppHandle, focused: bool) {
    if focused {
        return;
    }
    if let Some(controller) = app.try_state::<PopoverController>() {
        controller.record_blur();
    }
    hide_popover(app);
}

pub fn toggle_popover(app: &AppHandle, tray_rect: Rect) {
    let Some(window) = app.get_webview_window(POPOVER_LABEL) else {
        tracing::warn!("popover window not found; falling back to main window");
        crate::show_main_window(app);
        return;
    };

    if window.is_visible().unwrap_or(false) {
        if let Some(controller) = app.try_state::<PopoverController>() {
            controller.clear_blur();
        }
        hide_popover(app);
        return;
    }

    if let Some(controller) = app.try_state::<PopoverController>() {
        if controller.recently_blurred() {
            controller.clear_blur();
            return;
        }
        controller.clear_blur();
    }

    if let Some(monitor) = resolve_monitor_for_tray(app, &window, &tray_rect) {
        let scale = monitor.scale_factor();
        let tray_pos = tray_rect.position.to_physical::<f64>(scale);
        let tray_size = tray_rect.size.to_physical::<f64>(scale);
        let tray_bounds = Bounds {
            x: tray_pos.x,
            y: tray_pos.y,
            width: tray_size.width,
            height: tray_size.height,
        };
        let popover_width = window
            .outer_size()
            .map(|s| s.width as f64)
            .unwrap_or(POPOVER_LOGICAL_WIDTH * scale);
        let (x, y) = compute_popover_origin(
            tray_bounds,
            monitor_bounds(&monitor),
            popover_width,
            POPOVER_GAP_BELOW_BAR_LOGICAL * scale,
            POPOVER_EDGE_MARGIN_LOGICAL * scale,
        );
        if let Err(error) = window.set_position(PhysicalPosition::new(x, y)) {
            tracing::warn!(error = %error, "could not position popover window");
        }
    }

    if let Err(error) = window.show() {
        tracing::warn!(error = %error, "could not show popover window");
    }
    if let Err(error) = window.set_focus() {
        tracing::warn!(error = %error, "could not focus popover window");
    }
}

#[cfg(test)]
mod tests {
    use super::{compute_popover_origin, should_ignore_click_after_blur, Bounds};

    #[test]
    fn centers_popover_under_tray_icon_on_standard_display() {
        let monitor = Bounds {
            x: 0.0,
            y: 0.0,
            width: 1440.0,
            height: 900.0,
        };
        let tray = Bounds {
            x: 1100.0,
            y: 0.0,
            width: 28.0,
            height: 24.0,
        };
        let (x, y) = compute_popover_origin(tray, monitor, 360.0, 6.0, 8.0);
        // icon center = 1114; 1114 - 180 = 934
        assert_eq!(x, 934);
        assert_eq!(y, 30);
    }

    #[test]
    fn clamps_popover_when_tray_icon_is_near_right_edge() {
        let monitor = Bounds {
            x: 0.0,
            y: 0.0,
            width: 2880.0,
            height: 1800.0,
        };
        // Retina 2x: popover_width = 704, margin = 16 -> max_x = 2880 - 704 - 16 = 2160
        let tray = Bounds {
            x: 2780.0,
            y: 0.0,
            width: 56.0,
            height: 48.0,
        };
        let (x, y) = compute_popover_origin(tray, monitor, 704.0, 12.0, 16.0);
        assert_eq!(x, 2160);
        assert_eq!(y, 60);
    }

    #[test]
    fn respects_secondary_monitor_negative_x_offset() {
        let monitor = Bounds {
            x: -1920.0,
            y: 0.0,
            width: 1920.0,
            height: 1080.0,
        };
        let tray = Bounds {
            x: -1900.0,
            y: 0.0,
            width: 24.0,
            height: 24.0,
        };
        let (x, y) = compute_popover_origin(tray, monitor, 352.0, 6.0, 8.0);
        // Clamped to left edge: -1920 + 8 = -1912
        assert_eq!(x, -1912);
        assert_eq!(y, 30);
    }

    #[test]
    fn blur_guard_suppresses_immediate_reopen_but_allows_later_clicks() {
        assert!(!should_ignore_click_after_blur(0, 500, 220));
        assert!(should_ignore_click_after_blur(1000, 1080, 220));
        assert!(should_ignore_click_after_blur(1000, 1220, 220));
        assert!(!should_ignore_click_after_blur(1000, 1221, 220));
    }
}
