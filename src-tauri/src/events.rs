//! The observers that turn `orp-core` callbacks into CONTRACT.md §3.3 events.
//!
//! `orp-core` knows nothing about Tauri; it takes `Arc<dyn RequestObserver>`
//! and `Arc<dyn KeyObserver>`. These are the implementations the GUI installs.
//! The CLI installs tracing ones instead, which is why the whole proxy is still
//! debuggable without building the app.

use std::sync::{Arc, Mutex};

use orp_core::proxy::{KeyObserver, RequestObserver};
use orp_core::store::{SqliteObserver, Store};
use orp_core::types::{ApiKey, KeyProvider, RequestLog, RequestStarted};
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

pub const EV_SERVER_STATUS: &str = "server:status";
pub const EV_KEY_UPDATED: &str = "key:updated";
pub const EV_KEYS_IMPORT_PROGRESS: &str = "keys:import-progress";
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum KeyImportProgressPhase {
    Credits,
    Claude,
    Complete,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct KeyImportProgress {
    run_id: String,
    provider: KeyProvider,
    phase: KeyImportProgressPhase,
    completed: usize,
    total: usize,
    phase_completed: usize,
    phase_total: usize,
}

#[derive(Debug)]
struct ImportProgressState {
    phase: KeyImportProgressPhase,
    phase_completed: usize,
}

impl ImportProgressState {
    fn new() -> Self {
        Self {
            phase: KeyImportProgressPhase::Credits,
            phase_completed: 0,
        }
    }

    fn set_phase(&mut self, phase: KeyImportProgressPhase) {
        self.phase = phase;
        self.phase_completed = 0;
    }

    fn advance(&mut self, phase_total: usize) {
        self.phase_completed = self.phase_completed.saturating_add(1).min(phase_total);
    }

    fn payload(
        &self,
        run_id: &str,
        provider: KeyProvider,
        phase_total: usize,
        include_claude: bool,
    ) -> KeyImportProgress {
        let total = phase_total.saturating_mul(if include_claude { 2 } else { 1 });
        let (completed, phase_completed) = match self.phase {
            KeyImportProgressPhase::Credits => (self.phase_completed, self.phase_completed),
            KeyImportProgressPhase::Claude => (
                phase_total.saturating_add(self.phase_completed),
                self.phase_completed,
            ),
            KeyImportProgressPhase::Complete => (total, phase_total),
        };
        KeyImportProgress {
            run_id: run_id.to_owned(),
            provider,
            phase: self.phase,
            completed,
            total,
            phase_completed,
            phase_total,
        }
    }
}

/// Emits the ordinary `key:updated` snapshots plus a count-only progress stream
/// for the balance stage and, for OpenRouter, the Claude stage. The mutex is
/// required because checks complete concurrently within each stage.
pub struct EmitImportKeyObserver {
    app: AppHandle,
    run_id: String,
    provider: KeyProvider,
    phase_total: usize,
    include_claude: bool,
    state: Mutex<ImportProgressState>,
}

impl EmitImportKeyObserver {
    pub fn new(
        app: AppHandle,
        provider: KeyProvider,
        phase_total: usize,
        include_claude: bool,
    ) -> Arc<Self> {
        Arc::new(Self {
            app,
            run_id: Uuid::new_v4().to_string(),
            provider,
            phase_total,
            include_claude,
            state: Mutex::new(ImportProgressState::new()),
        })
    }

    pub fn start(&self) {
        self.emit_current();
    }

    pub fn start_claude(&self) {
        self.set_phase(KeyImportProgressPhase::Claude);
    }

    pub fn complete(&self) {
        self.set_phase(KeyImportProgressPhase::Complete);
    }

    fn set_phase(&self, phase: KeyImportProgressPhase) {
        let progress = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.set_phase(phase);
            state.payload(
                &self.run_id,
                self.provider,
                self.phase_total,
                self.include_claude,
            )
        };
        let _ = self.app.emit(EV_KEYS_IMPORT_PROGRESS, &progress);
    }

    fn emit_current(&self) {
        let progress = self
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .payload(
                &self.run_id,
                self.provider,
                self.phase_total,
                self.include_claude,
            );
        let _ = self.app.emit(EV_KEYS_IMPORT_PROGRESS, &progress);
    }
}

impl KeyObserver for EmitImportKeyObserver {
    fn on_key_updated(&self, key: ApiKey) {
        let _ = self.app.emit(EV_KEY_UPDATED, &key);
        let progress = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.advance(self.phase_total);
            state.payload(
                &self.run_id,
                self.provider,
                self.phase_total,
                self.include_claude,
            )
        };
        let _ = self.app.emit(EV_KEYS_IMPORT_PROGRESS, &progress);
    }
}

#[cfg(test)]
mod import_progress_tests {
    use super::*;

    #[test]
    fn import_progress_covers_credits_then_claude_without_leaking_key_data() {
        let mut state = ImportProgressState::new();
        assert_eq!(
            state.payload("run", KeyProvider::OpenRouter, 2, true),
            KeyImportProgress {
                run_id: "run".into(),
                provider: KeyProvider::OpenRouter,
                phase: KeyImportProgressPhase::Credits,
                completed: 0,
                total: 4,
                phase_completed: 0,
                phase_total: 2,
            }
        );

        state.advance(2);
        assert_eq!(
            state
                .payload("run", KeyProvider::OpenRouter, 2, true)
                .completed,
            1
        );
        state.set_phase(KeyImportProgressPhase::Claude);
        assert_eq!(
            state
                .payload("run", KeyProvider::OpenRouter, 2, true)
                .completed,
            2
        );
        state.advance(2);
        assert_eq!(
            state
                .payload("run", KeyProvider::OpenRouter, 2, true)
                .completed,
            3
        );
        state.set_phase(KeyImportProgressPhase::Complete);
        assert_eq!(
            state
                .payload("run", KeyProvider::OpenRouter, 2, true)
                .completed,
            4
        );
    }

    #[test]
    fn deepseek_import_progress_has_only_the_balance_phase() {
        let mut state = ImportProgressState::new();
        state.advance(2);
        assert_eq!(
            state
                .payload("deepseek-run", KeyProvider::DeepSeek, 2, false)
                .total,
            2
        );
        state.set_phase(KeyImportProgressPhase::Complete);
        let complete = state.payload("deepseek-run", KeyProvider::DeepSeek, 2, false);
        assert_eq!(complete.completed, 2);
        assert_eq!(complete.provider, KeyProvider::DeepSeek);
    }
}
