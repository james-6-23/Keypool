//! Managed state: the store, the live settings, and the running server (if any).

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Instant;

use orp_core::proxy::ServerHandle;
use orp_core::store::Store;
use orp_core::types::ServerStatus;
use orp_core::Config;

pub struct Shared {
    pub data_dir: PathBuf,
    pub store: Store,
    pub settings: Mutex<Config>,
    /// `None` when stopped. A `tokio::sync::Mutex` rather than a `std` one
    /// because stopping the server awaits graceful shutdown, and holding a
    /// std guard across an await would deadlock the next caller.
    pub server: tokio::sync::Mutex<Option<Running>>,
    /// Surfaced through `ServerStatus.lastError` so a failed autostart — a port
    /// already in use is the usual one — is visible in the UI instead of only in
    /// the log.
    pub last_error: Mutex<Option<String>>,
}

pub struct Running {
    pub handle: ServerHandle,
    pub since: Instant,
}

impl Shared {
    pub fn new(data_dir: PathBuf, store: Store, settings: Config) -> Self {
        Self {
            data_dir,
            store,
            settings: Mutex::new(settings),
            server: tokio::sync::Mutex::new(None),
            last_error: Mutex::new(None),
        }
    }

    pub fn settings(&self) -> Config {
        self.settings.lock().unwrap().clone()
    }

    pub fn set_last_error(&self, e: Option<String>) {
        *self.last_error.lock().unwrap() = e;
    }

    /// Key counts are read from SQLite on every call rather than cached.
    ///
    /// The prober mutates key status from a background task, so a cached count
    /// would go stale silently — and "how many keys are usable right now" is the
    /// number the dashboard exists to show. A `SELECT COUNT` on a local file is
    /// not worth caching to get wrong.
    pub async fn status(&self) -> ServerStatus {
        let settings = self.settings();
        let guard = self.server.lock().await;
        let (running, port, uptime_secs) = match guard.as_ref() {
            Some(r) => (true, r.handle.port, r.since.elapsed().as_secs()),
            None => (false, settings.port, 0),
        };

        let (total_keys, active_keys) = self
            .store
            .keys_list()
            .map(|keys| {
                let total = keys.len();
                let active = keys
                    .iter()
                    .filter(|k| k.status == orp_core::types::KeyStatus::Active)
                    .count();
                (total, active)
            })
            .unwrap_or((0, 0));

        ServerStatus {
            running,
            port,
            uptime_secs,
            total_keys,
            active_keys,
            last_error: self.last_error.lock().unwrap().clone(),
        }
    }
}
