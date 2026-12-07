//! The HTTP proxy server, shared state, and provider-isolated routes.
//!
//! Routes are registered directly from [`crate::provider::all_routes`] and share
//! the single forwarding/retry pipeline in [`crate::proxy::retry`].

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use arc_swap::ArcSwap;
use axum::extract::{Request, State};
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};
use http::StatusCode;
use serde_json::{json, Value};
use tokio::net::TcpListener;

use crate::keypool::{
    build_probe_http_client, run_log_retention_forever, InMemoryKeyPool, NoopTaskProgressObserver,
    Prober, TaskProgressObserver,
};
use crate::provider::{all_routes, CustomPoolRegistry, RouteMethod, CUSTOM_POOL_ROUTE_PATTERNS};
use crate::proxy::affinity::AffinityCache;
use crate::proxy::keysource::{EnvKeySource, KeySource, SelectionQuery};
use crate::proxy::observer::{KeyObserver, RequestObserver, TracingKeyObserver, TracingObserver};
use crate::proxy::{retry, routing};
use crate::stats::{AsyncLogHandle, AsyncLogObserver};
use crate::store::{DbKeySource, SqliteObserver, Store};
use crate::types::{CustomPoolHealth, KeyProvider};
use crate::{Config, Error, Result};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const READ_TIMEOUT: Duration = Duration::from_secs(120);
const SHUTDOWN_GRACE: Duration = Duration::from_secs(30);

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<ArcSwap<Config>>,
    pub custom_pools: Arc<ArcSwap<CustomPoolRegistry>>,
    pub started_at: Instant,
    pub keys: Arc<dyn KeySource>,
    pub observer: Arc<dyn RequestObserver>,
    pub http: reqwest::Client,
    /// Session affinity bindings (conversation → key), in memory only.
    pub affinity: Arc<AffinityCache>,
}

impl AppState {
    pub fn new(config: Config) -> Result<Self> {
        Self::with_key_source(config, Arc::new(EnvKeySource::from_env()))
    }

    pub fn with_store(config: Config, store: Store) -> Result<Self> {
        let registry = CustomPoolRegistry::load_from_store(&store)?;
        Self::build_live_with_pools(
            Arc::new(ArcSwap::from_pointee(config)),
            Arc::new(ArcSwap::from_pointee(registry)),
            Arc::new(DbKeySource::new(store.clone())),
            Arc::new(SqliteObserver::new(store)),
            build_http_client()?,
        )
    }

    pub fn with_key_source(config: Config, keys: Arc<dyn KeySource>) -> Result<Self> {
        Self::build(config, keys, Arc::new(TracingObserver))
    }

    pub fn build(
        config: Config,
        keys: Arc<dyn KeySource>,
        observer: Arc<dyn RequestObserver>,
    ) -> Result<Self> {
        Self::build_live(
            Arc::new(ArcSwap::from_pointee(config)),
            keys,
            observer,
            build_http_client()?,
        )
    }

    pub fn build_live(
        config: Arc<ArcSwap<Config>>,
        keys: Arc<dyn KeySource>,
        observer: Arc<dyn RequestObserver>,
        http: reqwest::Client,
    ) -> Result<Self> {
        Self::build_live_with_pools(
            config,
            Arc::new(ArcSwap::from_pointee(CustomPoolRegistry::new())),
            keys,
            observer,
            http,
        )
    }

    pub fn build_live_with_pools(
        config: Arc<ArcSwap<Config>>,
        custom_pools: Arc<ArcSwap<CustomPoolRegistry>>,
        keys: Arc<dyn KeySource>,
        observer: Arc<dyn RequestObserver>,
        http: reqwest::Client,
    ) -> Result<Self> {
        Ok(Self {
            config,
            custom_pools,
            started_at: Instant::now(),
            keys,
            observer,
            http,
            affinity: Arc::new(AffinityCache::default()),
        })
    }
}

pub fn build_http_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT)
        // Never follow redirects: prevents leaking injected credentials to an
        // unchosen host.
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| Error::Config(format!("could not build the upstream HTTP client: {e}")))
}

pub fn router(state: AppState) -> Router {
    let mut r = Router::new().route("/health", get(health));
    for route in all_routes() {
        let handler = match route.method {
            RouteMethod::Get => get(proxy),
            RouteMethod::Post => post(proxy),
        };
        r = r.route(route.client_path, handler);
    }
    for (pattern, method) in CUSTOM_POOL_ROUTE_PATTERNS {
        let handler = match method {
            RouteMethod::Get => get(proxy),
            RouteMethod::Post => post(proxy),
        };
        r = r.route(pattern, handler);
    }
    r.fallback(unknown_path)
        .method_not_allowed_fallback(wrong_method)
        .with_state(state)
}

async fn unknown_path(State(state): State<AppState>, req: Request) -> Response {
    routing::log_not_routed(&state, &req, StatusCode::NOT_FOUND)
}

async fn wrong_method(State(state): State<AppState>, req: Request) -> Response {
    routing::log_not_routed(&state, &req, StatusCode::METHOD_NOT_ALLOWED)
}

async fn proxy(State(state): State<AppState>, req: Request) -> Response {
    retry::forward(state, req).await
}

async fn health(State(state): State<AppState>) -> Json<Value> {
    let cfg = state.config.load();
    let pools = state.custom_pools.load();
    let has_openrouter_key = state
        .keys
        .has_usable_key(SelectionQuery::provider(KeyProvider::OpenRouter));
    let has_deepseek_key = state
        .keys
        .has_usable_key(SelectionQuery::provider(KeyProvider::DeepSeek));
    let custom_pools: Vec<CustomPoolHealth> = pools
        .iter()
        .map(|pool| CustomPoolHealth {
            slug: pool.slug.clone(),
            display_name: pool.display_name.clone(),
            base_url: pool.base_url.clone(),
            protocol_preset: pool.protocol_preset,
            has_key: state
                .keys
                .has_usable_key(SelectionQuery::provider(pool.provider())),
        })
        .collect();
    let has_custom_key = custom_pools.iter().any(|p| p.has_key);
    Json(json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "uptimeSecs": state.started_at.elapsed().as_secs(),
        "upstreamBase": cfg.upstream_base,
        "deepseekUpstreamBase": cfg.deepseek_upstream_base,
        "hasKey": has_openrouter_key || has_deepseek_key || has_custom_key,
        "hasOpenRouterKey": has_openrouter_key,
        "hasDeepSeekKey": has_deepseek_key,
        "customPools": custom_pools,
    }))
}

pub struct ServerHandle {
    pub port: u16,
    shutdown: Option<tokio::sync::oneshot::Sender<()>>,
    server: tokio::task::JoinHandle<()>,
    prober: tokio::task::JoinHandle<()>,
    housekeeping: tokio::task::JoinHandle<()>,
    log_handle: Option<AsyncLogHandle>,
}

impl ServerHandle {
    /// Stops accepting, lets in-flight requests finish (up to 30s), stops
    /// background tasks, and flushes all buffered async request logs to disk.
    pub async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        if tokio::time::timeout(SHUTDOWN_GRACE, &mut self.server)
            .await
            .is_err()
        {
            tracing::warn!(
                "graceful shutdown timed out after {SHUTDOWN_GRACE:?}; aborting in-flight requests"
            );
            self.server.abort();
        }
        self.prober.abort();
        self.housekeeping.abort();
        if let Some(log_handle) = self.log_handle.take() {
            let _ = tokio::time::timeout(Duration::from_secs(5), log_handle.flush()).await;
        }
    }
}

/// Start the proxy with shared live config, live custom pools registry,
/// in-memory key pool, HTTP clients, and structured observers.
#[allow(clippy::too_many_arguments)]
pub async fn spawn_live(
    config: Arc<ArcSwap<Config>>,
    custom_pools: Arc<ArcSwap<CustomPoolRegistry>>,
    store: Store,
    pool: Arc<InMemoryKeyPool>,
    proxy_http: reqwest::Client,
    probe_http: reqwest::Client,
    observer: Arc<dyn RequestObserver>,
    key_observer: Arc<dyn KeyObserver>,
    progress_observer: Arc<dyn TaskProgressObserver>,
) -> anyhow::Result<ServerHandle> {
    let bind_port = config.load().port;
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, bind_port));
    let openrouter_keys = pool.count_for(&KeyProvider::OpenRouter);
    let deepseek_keys = pool.count_for(&KeyProvider::DeepSeek);

    let (async_observer, log_handle) = AsyncLogObserver::spawn(observer);
    let state = AppState::build_live_with_pools(
        config.clone(),
        custom_pools.clone(),
        pool.clone(),
        async_observer,
        proxy_http,
    )?;

    if !state
        .keys
        .has_usable_key(SelectionQuery::provider(KeyProvider::OpenRouter))
    {
        tracing::warn!(
            "no usable OpenRouter key ({openrouter_keys} in that pool) — /v1 routes \
             will return 503 until one is imported or recovers"
        );
    }
    if !state
        .keys
        .has_usable_key(SelectionQuery::provider(KeyProvider::DeepSeek))
    {
        tracing::warn!(
            "no usable DeepSeek key ({deepseek_keys} in that pool) — /deepseek routes \
             will return 503 until one is imported or recovers"
        );
    }

    let listener = TcpListener::bind(addr).await?;
    let port = listener.local_addr()?.port();

    let prober = Prober::with_shared(
        store.clone(),
        Some(pool),
        probe_http,
        config,
        custom_pools,
        key_observer,
        progress_observer,
    );
    let prober_task = tokio::spawn(prober.run_forever());
    let housekeeping_task = tokio::spawn(run_log_retention_forever(store));

    let (tx, rx) = tokio::sync::oneshot::channel();
    let app = router(state);
    let server_task = tokio::spawn(async move {
        tracing::info!("Keypool listening on http://127.0.0.1:{port}");
        let served = axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = rx.await;
            })
            .await;
        if let Err(e) = served {
            tracing::error!("proxy server stopped: {e}");
        }
    });

    Ok(ServerHandle {
        port,
        shutdown: Some(tx),
        server: server_task,
        prober: prober_task,
        housekeeping: housekeeping_task,
        log_handle: Some(log_handle),
    })
}

/// Convenience wrapper for callers that own a plain `Config` value.
pub async fn spawn(
    config: Config,
    store: Store,
    observer: Arc<dyn RequestObserver>,
    key_observer: Arc<dyn KeyObserver>,
) -> anyhow::Result<ServerHandle> {
    let shared_cfg = Arc::new(ArcSwap::from_pointee(config));
    let custom_pools = Arc::new(ArcSwap::from_pointee(CustomPoolRegistry::load_from_store(
        &store,
    )?));
    let pool = Arc::new(InMemoryKeyPool::load(store.clone(), key_observer.clone())?);
    let proxy_http = build_http_client()?;
    let probe_http = build_probe_http_client()?;
    spawn_live(
        shared_cfg,
        custom_pools,
        store,
        pool,
        proxy_http,
        probe_http,
        observer,
        key_observer,
        Arc::new(NoopTaskProgressObserver),
    )
    .await
}

/// Headless CLI entry point with graceful shutdown on SIGINT / SIGTERM.
pub async fn serve(config: Config, store: Store) -> anyhow::Result<()> {
    let handle = spawn(
        config,
        store.clone(),
        Arc::new(SqliteObserver::new(store)),
        Arc::new(TracingKeyObserver),
    )
    .await?;

    wait_for_shutdown_signal().await;
    tracing::info!("shutdown signal received; draining in-flight requests and flushing logs");
    handle.shutdown().await;
    Ok(())
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async {
                if let Some(ref mut s) = sigterm {
                    s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
