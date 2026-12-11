//! Managed desktop state: SQLite store, live `ArcSwap<Config>`, in-memory
//! write-through `InMemoryKeyPool`, shared HTTP clients, and the running proxy.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use arc_swap::ArcSwap;
use chrono::{DateTime, Duration, Utc};
use orp_core::keypool::{build_probe_http_client, InMemoryKeyPool};
use orp_core::provider::CustomPoolRegistry;
use orp_core::proxy::{build_http_client, KeyObserver, ServerHandle};
use orp_core::store::Store;
use orp_core::tester::{build_tester_http_client, ModelsCatalogService};
use orp_core::types::{CustomPool, ServerStatus};
use orp_core::Config;
use tokio::sync::watch;

pub struct Shared {
    pub data_dir: PathBuf,
    pub store: Store,
    pub pool: Arc<InMemoryKeyPool>,
    /// Live configuration shared with the proxy and prober via `ArcSwap`.
    pub config: Arc<ArcSwap<Config>>,
    /// Live custom provider pool registry shared with the proxy and prober via `ArcSwap`.
    pub custom_pools: Arc<ArcSwap<CustomPoolRegistry>>,
    /// Serializes `settings_update` read-modify-save cycles so concurrent
    /// patches cannot lose updates.
    pub settings_lock: tokio::sync::Mutex<()>,
    /// Serializes custom pool mutations and `ArcSwap` reloads so concurrent
    /// CRUD calls cannot publish stale snapshots out of order.
    pub pools_lock: tokio::sync::Mutex<()>,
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
        let custom_pools = Arc::new(ArcSwap::from_pointee(CustomPoolRegistry::load_from_store(
            &store,
        )?));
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
            custom_pools,
            settings_lock: tokio::sync::Mutex::new(()),
            pools_lock: tokio::sync::Mutex::new(()),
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

    /// Re-reads all persisted custom pools from SQLite and atomically swaps
    /// the live `CustomPoolRegistry` snapshot shared with the proxy and prober.
    pub fn reload_custom_pools(&self) -> orp_core::Result<Vec<CustomPool>> {
        let pools = self.store.custom_pools_list()?;
        self.custom_pools
            .store(Arc::new(CustomPoolRegistry::from_pools(pools.clone())));
        Ok(pools)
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
    use std::sync::Arc;

    use orp_core::proxy::TracingKeyObserver;
    use orp_core::store::{SaveEndpointPresetInput, Store};
    use orp_core::tester::EndpointAuth;
    use orp_core::types::{
        CreateCustomPoolInput, CustomPoolBalanceMode, CustomPoolLivenessMode,
        CustomPoolProtocolPreset, KeyProvider, PromotePresetToPoolInput, UpdateCustomPoolInput,
    };
    use orp_core::Config;

    use super::{seconds_until_next_refresh, Shared};

    #[test]
    fn next_refresh_countdown_wraps_at_the_running_interval() {
        assert_eq!(seconds_until_next_refresh(0, 300), 300);
        assert_eq!(seconds_until_next_refresh(299, 300), 1);
        assert_eq!(seconds_until_next_refresh(300, 300), 300);
        assert_eq!(seconds_until_next_refresh(123, 0), 1);
    }

    #[test]
    fn custom_pools_hot_swap_promote_and_delete_sync_memory_pool() {
        let store = Store::open_in_memory().expect("in-memory store");
        let dir = std::env::temp_dir().join(format!("keypool-state-test-{}", uuid::Uuid::new_v4()));
        let shared = Shared::new(
            dir.clone(),
            store,
            Config::default(),
            Arc::new(TracingKeyObserver),
        )
        .expect("Shared::new");

        assert!(shared.custom_pools.load().is_empty());

        // Save an Endpoint Lab preset with a secret, then promote it into a custom pool.
        let preset = shared
            .store
            .save_endpoint_preset(SaveEndpointPresetInput {
                id: None,
                label: "My Relay".into(),
                base_url: "https://relay.example.com".into(),
                raw_url_mode: false,
                protocol_hint: None,
                vendor_hint: None,
                auth: EndpointAuth::Ephemeral {
                    api_key: "sk-relay-secret-123456".into(),
                },
            })
            .expect("save preset");

        let promoted = shared
            .store
            .custom_pools_promote_from_preset(PromotePresetToPoolInput {
                pool: CreateCustomPoolInput {
                    slug: "my-relay".into(),
                    display_name: "My Relay".into(),
                    base_url: "https://relay.example.com".into(),
                    protocol_preset: CustomPoolProtocolPreset::DualRelay,
                    openai_auth_scheme: None,
                    anthropic_auth_scheme: None,
                    openai_path_prefix: None,
                    anthropic_messages_path: None,
                    balance_mode: CustomPoolBalanceMode::NewApi,
                    balance_path: None,
                    liveness_mode: CustomPoolLivenessMode::TrafficOnly,
                    liveness_model: None,
                    key_prefix_hint: None,
                    scheduled_probe_interval_secs: None,
                },
                auth: EndpointAuth::Preset {
                    preset_id: preset.id,
                },
                extra_api_keys: vec![],
                key_label: Some("promoted".into()),
            })
            .expect("promote preset");

        assert_eq!(promoted.imported_keys, 1);
        shared.pool.reload_from_store().expect("reload pool");
        let list = shared.reload_custom_pools().expect("reload custom pools");
        assert_eq!(list.len(), 1);
        assert_eq!(
            shared
                .custom_pools
                .load()
                .get("my-relay")
                .expect("pool in registry")
                .base_url,
            "https://relay.example.com"
        );
        let provider = KeyProvider::Custom("my-relay".into());
        assert_eq!(shared.pool.count_for(&provider), 1);

        // Update base URL and verify ArcSwap hot-swap reflects it immediately.
        shared
            .store
            .custom_pools_update(UpdateCustomPoolInput {
                slug: "my-relay".into(),
                display_name: "My Relay v2".into(),
                base_url: "https://relay2.example.com".into(),
                protocol_preset: CustomPoolProtocolPreset::OpenAiCompatible,
                openai_auth_scheme: None,
                anthropic_auth_scheme: None,
                openai_path_prefix: None,
                anthropic_messages_path: None,
                balance_mode: CustomPoolBalanceMode::None,
                balance_path: None,
                liveness_mode: CustomPoolLivenessMode::ModelsEndpoint,
                liveness_model: None,
                key_prefix_hint: None,
                scheduled_probe_interval_secs: None,
            })
            .expect("update pool");
        shared.reload_custom_pools().expect("reload after update");
        assert_eq!(
            shared
                .custom_pools
                .load()
                .get("my-relay")
                .expect("updated pool")
                .base_url,
            "https://relay2.example.com"
        );

        // Delete cascade removes from registry and memory pool.
        let deleted = shared
            .store
            .custom_pools_delete_cascade("my-relay")
            .expect("delete pool");
        assert_eq!(deleted.deleted_keys, 1);
        let after_delete = shared.reload_custom_pools().expect("reload after delete");
        assert!(after_delete.is_empty());
        assert!(shared.custom_pools.load().get("my-relay").is_none());
        assert_eq!(shared.pool.remove_provider(&provider), 1);
        assert_eq!(shared.pool.count_for(&provider), 0);

        let _ = std::fs::remove_dir_all(dir);
    }
}
