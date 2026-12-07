//! Observers bridging `orp-core` callbacks to CONTRACT v2 Tauri events.

use std::sync::Arc;

use orp_core::keypool::{TaskKind, TaskPhase, TaskProgress, TaskProgressObserver};
use orp_core::proxy::{KeyObserver, RequestObserver};
use orp_core::store::{SqliteObserver, Store};
use orp_core::tester::{ProbeProgressObserver, TesterProbeProgress};
use orp_core::types::{ApiKey, KeyProvider, RequestLog, RequestStarted};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

pub const EV_SERVER_STATUS: &str = "server:status";
pub const EV_KEY_UPDATED: &str = "key:updated";
pub const EV_KEYS_DELETED: &str = "keys:deleted";
pub const EV_KEYS_IMPORT_PROGRESS: &str = "keys:import-progress";
pub const EV_KEYS_TASK_PROGRESS: &str = "keys:task-progress";
pub const EV_REQUEST_STARTED: &str = "request:started";
pub const EV_REQUEST_DONE: &str = "request:done";
pub const EV_SETTINGS_UPDATED: &str = "settings:updated";
pub const EV_POOLS_CHANGED: &str = "pools:changed";
pub const EV_UI_NAVIGATE: &str = "ui:navigate";
pub const EV_UI_CHECK_UPDATES: &str = "ui:check-updates";
pub const EVENT_TESTER_PROBE_PROGRESS: &str = "tester:probe-progress";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiNavigatePayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screen: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<KeyProvider>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeysDeletedPayload {
    pub ids: Vec<String>,
}

/// Persists first via `SqliteObserver`, then emits `request:done`.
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
        let _ = self.app.emit(EV_REQUEST_STARTED, &started);
        self.inner.on_request_started(started);
    }

    fn on_request(&self, log: RequestLog) {
        self.inner.on_request(log.clone());
        let _ = self.app.emit(EV_REQUEST_DONE, &log);
    }
}

/// Emits `key:updated` whenever a key changes from traffic, probing, or CRUD.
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
enum LegacyImportPhase {
    Credits,
    Claude,
    Complete,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LegacyImportProgress {
    run_id: String,
    provider: KeyProvider,
    phase: LegacyImportPhase,
    completed: usize,
    total: usize,
    phase_completed: usize,
    phase_total: usize,
}

/// Emits unified `keys:task-progress` for import/probe/credits batches, plus
/// backwards-compatible `keys:import-progress` when `kind == TaskKind::Import`.
pub struct EmitTaskProgressObserver {
    app: AppHandle,
}

impl EmitTaskProgressObserver {
    pub fn new(app: AppHandle) -> Arc<Self> {
        Arc::new(Self { app })
    }
}

impl TaskProgressObserver for EmitTaskProgressObserver {
    fn on_progress(&self, progress: TaskProgress) {
        let _ = self.app.emit(EV_KEYS_TASK_PROGRESS, &progress);

        if progress.kind == TaskKind::Import {
            if let Some(provider) = progress.provider {
                let legacy_phase = if progress.done {
                    LegacyImportPhase::Complete
                } else {
                    match progress.phase {
                        TaskPhase::Claude => LegacyImportPhase::Claude,
                        TaskPhase::Credits | TaskPhase::Liveness => LegacyImportPhase::Credits,
                    }
                };
                let legacy = LegacyImportProgress {
                    run_id: progress.run_id,
                    provider,
                    phase: legacy_phase,
                    completed: progress.completed,
                    total: progress.total,
                    phase_completed: progress.phase_completed,
                    phase_total: progress.phase_total,
                };
                let _ = self.app.emit(EV_KEYS_IMPORT_PROGRESS, &legacy);
            }
        }
    }
}

/// Emits `tester:probe-progress` to the `main` window for each model probe
/// start (`running`) and completion (`done`).
pub struct EmitTesterProbeProgressObserver {
    app: AppHandle,
}

impl EmitTesterProbeProgressObserver {
    pub fn new(app: AppHandle) -> Arc<Self> {
        Arc::new(Self { app })
    }
}

impl ProbeProgressObserver for EmitTesterProbeProgressObserver {
    fn on_progress(&self, progress: TesterProbeProgress) {
        let _ = self
            .app
            .emit_to("main", EVENT_TESTER_PROBE_PROGRESS, &progress);
    }
}
