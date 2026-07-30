//! Managed state: the store, the live settings, and the running server (if any).

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Instant;

use chrono::{DateTime, Duration, Utc};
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
    /// Captured when this server instance starts. The running prober owns an
    /// immutable Config, so status must describe that actual period rather
    /// than a subsequently saved setting that has not been applied yet.
    pub refresh_interval_secs: u64,
}

fn seconds_until_next_refresh(elapsed_secs: u64, interval_secs: u64) -> u64 {
    let interval_secs = interval_secs.max(1);
    interval_secs - elapsed_secs % interval_secs
}

fn next_refresh_at(
    elapsed_secs: u64,
    interval_secs: u64,
    now: DateTime<Utc>,
) -> Option<DateTime<Utc>> {
    let remaining = seconds_until_next_refresh(elapsed_secs, interval_secs);
    let remaining = i64::try_from(remaining).ok()?;
    now.checked_add_signed(Duration::seconds(remaining))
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
        let (running, port, uptime_secs, next_refresh_at) = match guard.as_ref() {
            Some(r) => {
                let uptime_secs = r.since.elapsed().as_secs();
                (
                    true,
                    r.handle.port,
                    uptime_secs,
                    next_refresh_at(uptime_secs, r.refresh_interval_secs, Utc::now()),
                )
            }
            None => (false, settings.port, 0, None),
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
            next_refresh_at,
            total_keys,
            active_keys,
            last_error: self.last_error.lock().unwrap().clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::seconds_until_next_refresh;

    #[test]
    fn next_refresh_countdown_wraps_at_the_running_interval() {
        assert_eq!(seconds_until_next_refresh(0, 300), 300);
        assert_eq!(seconds_until_next_refresh(299, 300), 1);
        assert_eq!(seconds_until_next_refresh(300, 300), 300);
        assert_eq!(seconds_until_next_refresh(123, 0), 1);
    }
}
