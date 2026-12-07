//! Managed desktop state: SQLite store, live `ArcSwap<Config>`, in-memory
//! write-through `InMemoryKeyPool`, shared HTTP clients, and the running proxy.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use arc_swap::ArcSwap;
use chrono::{DateTime, Duration, Utc};
use orp_core::keypool::{build_probe_http_client, InMemoryKeyPool};
use orp_core::proxy::{build_http_client, KeyObserver, ServerHandle};
use orp_core::store::Store;
use orp_core::tester::{build_tester_http_client, ModelsCatalogService};
use orp_core::types::ServerStatus;
use orp_core::Config;
use tokio::sync::watch;

pub struct Shared {
    pub data_dir: PathBuf,
    pub store: Store,
    pub pool: Arc<InMemoryKeyPool>,
    /// Live configuration shared with the proxy and prober via `ArcSwap`.
    pub config: Arc<ArcSwap<Config>>,
    /// Serializes `settings_update` read-modify-save cycles so concurrent
    /// patches cannot lose updates.
    pub settings_lock: tokio::sync::Mutex<()>,
    pub proxy_http: reqwest::Client,
    pub probe_http: reqwest::Client,
    /// Dedicated Endpoint Lab HTTP client (`CONTRACT.md` §3.4.4); never shares
    /// pooling or redirect settings with `proxy_http` or `probe_http`.
    pub tester_http: reqwest::Client,
    /// Active Endpoint Lab probe/chat cancellation handles keyed by `runId`.
    pub tester_runs: Mutex<HashMap<String, watch::Sender<bool>>>,
    /// Dynamic `models.dev` catalog with local disk cache + ETag background refresh.
    pub models_catalog: Arc<ModelsCatalogService>,
    pub server: tokio::sync::Mutex<Option<Running>>,
    pub last_error: Mutex<Option<String>>,
}

pub struct Running {
    pub handle: ServerHandle,
    pub since: Instant,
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
    pub fn new(
        data_dir: PathBuf,
        store: Store,
        settings: Config,
        key_observer: Arc<dyn KeyObserver>,
    ) -> anyhow::Result<Self> {
        let pool = Arc::new(InMemoryKeyPool::load(store.clone(), key_observer)?);
        let proxy_http = build_http_client()?;
        let probe_http = build_probe_http_client()?;
        let tester_http = match build_tester_http_client() {
            Ok(client) => client,
            Err(err) => {
                tracing::warn!(
                    error = %err,
                    "failed to build dedicated tester HTTP client; falling back to no-redirect client"
                );
                reqwest::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .build()?
            }
        };
        let models_catalog = Arc::new(ModelsCatalogService::load(&data_dir));
        Ok(Self {
            data_dir,
            store,
            pool,
            config: Arc::new(ArcSwap::from_pointee(settings)),
            settings_lock: tokio::sync::Mutex::new(()),
            proxy_http,
            probe_http,
            tester_http,
            tester_runs: Mutex::new(HashMap::new()),
            models_catalog,
            server: tokio::sync::Mutex::new(None),
            last_error: Mutex::new(None),
        })
    }

    pub fn settings(&self) -> Config {
        (*self.config.load_full()).clone()
    }

    pub fn set_last_error(&self, e: Option<String>) {
        *self.last_error.lock().unwrap_or_else(|p| p.into_inner()) = e;
    }

    /// O(1) status snapshot reading counts directly from `InMemoryKeyPool`.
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
                    next_refresh_at(uptime_secs, settings.probe_interval_secs, Utc::now()),
                )
            }
            None => (false, settings.port, 0, None),
        };

        let (total_keys, active_keys) = self.pool.pool_counts();

        ServerStatus {
            running,
            port,
            uptime_secs,
            next_refresh_at,
            total_keys,
            active_keys,
            last_error: self
                .last_error
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clone(),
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
