//! The observers that turn `orp-core` callbacks into CONTRACT.md §3.3 events.
//!
//! `orp-core` knows nothing about Tauri; it takes `Arc<dyn RequestObserver>`
//! and `Arc<dyn KeyObserver>`. These are the implementations the GUI installs.
//! The CLI installs tracing ones instead, which is why the whole proxy is still
//! debuggable without building the app.

use std::sync::Arc;

use orp_core::proxy::{KeyObserver, RequestObserver};
use orp_core::store::{SqliteObserver, Store};
use orp_core::types::{ApiKey, RequestLog, RequestStarted};
use tauri::{AppHandle, Emitter};

pub const EV_SERVER_STATUS: &str = "server:status";
pub const EV_KEY_UPDATED: &str = "key:updated";
pub const EV_REQUEST_STARTED: &str = "request:started";
pub const EV_REQUEST_DONE: &str = "request:done";
pub const EV_SETTINGS_UPDATED: &str = "settings:updated";

/// Persists first, then emits.
///
/// The order matters: if the emit fails the row is still on disk and shows up on
/// the next `logs_list`, whereas emitting first and then failing to persist
/// would put a row on screen that vanishes on refresh. A dropped event is a
/// cosmetic problem; a phantom row is a trust problem.
pub struct EmitObserver {
    inner: SqliteObserver,
    app: AppHandle,
}

impl EmitObserver {
    pub fn new(store: Store, app: AppHandle) -> Arc<Self> {
        Arc::new(Self {
            inner: SqliteObserver::new(store),
            app,
        })
    }
}

impl RequestObserver for EmitObserver {
    fn on_request_started(&self, started: RequestStarted) {
        // Not persisted — §3.3 pairs `started` with `done` by id in the UI only,
        // and the durable record is the `RequestLog` that follows.
        let _ = self.app.emit(EV_REQUEST_STARTED, &started);
        self.inner.on_request_started(started);
    }

    fn on_request(&self, log: RequestLog) {
        self.inner.on_request(log.clone());
        let _ = self.app.emit(EV_REQUEST_DONE, &log);
    }
}

/// CONTRACT.md §3.3 makes per-key emission during `keys_probe` a hard guarantee
/// rather than a nicety: the command resolves only when the whole batch is done,
/// and a few hundred keys probed sequentially takes minutes. Without this the UI
/// can show nothing but an opaque spinner for that entire time.
pub struct EmitKeyObserver {
    app: AppHandle,
}

impl EmitKeyObserver {
    pub fn new(app: AppHandle) -> Arc<Self> {
        Arc::new(Self { app })
    }
}

impl KeyObserver for EmitKeyObserver {
    fn on_key_updated(&self, key: ApiKey) {
        let _ = self.app.emit(EV_KEY_UPDATED, &key);
    }
}
