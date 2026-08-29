//! The server, shared state, and provider-isolated proxy routes.
//!
//! All provider routes deliberately share one forwarding core. Per
//! CONTRACT.md §1, their meaningful differences are the provider, HTTP method,
//! upstream URL suffix, and proxy-origin error envelope; see
//! [`crate::proxy::forward::forward`] for why sharing the handler is safe.

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::{Request, State};
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};
use http::StatusCode;
use serde_json::{json, Value};
use tokio::net::TcpListener;

use crate::keypool::Prober;
use crate::proxy::forward;
use crate::proxy::keysource::{EnvKeySource, KeySelection, KeySource};
use crate::proxy::observer::{KeyObserver, RequestObserver, TracingKeyObserver, TracingObserver};
use crate::store::{DbKeySource, SqliteObserver, Store};
use crate::types::KeyProvider;
use crate::{Config, Error, Result};

/// How long to wait for the TCP+TLS handshake before giving up.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Idle gap allowed between two reads. See [`build_http_client`].
const READ_TIMEOUT: Duration = Duration::from_secs(120);
/// How long [`ServerHandle::shutdown`] waits for in-flight requests before
/// aborting them. Longer than any normal stream; far shorter than the
/// 120s read timeout that a hung upstream can burn.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(30);

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<Config>,
    pub started_at: Instant,
    /// `Arc<dyn KeySource>` is a *trait object*: the concrete implementation is
    /// chosen once at startup and shared by every request task, and the
    /// handlers never learn which one it is. Phase 5 swaps `EnvKeySource` for
    /// the rotating pool here and touches nothing else.
    pub keys: Arc<dyn KeySource>,
    /// Where finished requests go (CONTRACT.md §3.3). Phase 4 swaps in the
    /// sqlite store and Phase 8 the Tauri `request:done` emit; like `keys`,
    /// the handler never learns which is installed.
    pub observer: Arc<dyn RequestObserver>,
    /// One client for the whole process. `reqwest::Client` is an `Arc` inside,
    /// so cloning is cheap and every clone shares the same connection pool —
    /// building one per request would mean a fresh TLS handshake every time.
    pub http: reqwest::Client,
}

impl AppState {
    /// Phase 1-3 wiring: one key from `ORP_KEY`, logs to `tracing` only.
    /// Kept for the tests and for running without a database.
    pub fn new(config: Config) -> Result<Self> {
        Self::with_key_source(config, Arc::new(EnvKeySource::from_env()))
    }

    /// Phase 4 wiring: the key pool and the request log both live in SQLite.
    pub fn with_store(config: Config, store: Store) -> Result<Self> {
        Self::build(
            config,
            Arc::new(DbKeySource::new(store.clone())),
            Arc::new(SqliteObserver::new(store)),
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
        Ok(Self {
            config: Arc::new(config),
            started_at: Instant::now(),
            keys,
            observer,
            http: build_http_client()?,
        })
    }
}

/// Timeouts are the interesting part here.
///
/// A total request timeout (`.timeout()`) would kill a long SSE answer
/// mid-sentence, so it is not set. `read_timeout` is per-read instead: an
/// upstream that has gone silent trips it, while a slow-but-alive stream keeps
/// resetting it. That is the right shape for a proxy that mostly carries
/// streams.
pub fn build_http_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT)
        // Never follow redirects: reqwest would re-send the injected
        // `Authorization` to whatever host the redirect names, which is a key
        // leak to a destination we did not choose. Relay the 3xx instead.
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| Error::Config(format!("could not build the upstream HTTP client: {e}")))
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health))
        // CONTRACT.md §1. OpenRouter paths pass through verbatim; the explicit
        // DeepSeek namespace is mapped to that provider's path in `forward`.
        .route("/v1/chat/completions", post(proxy))
        .route("/v1/responses", post(proxy))
        .route("/v1/messages", post(proxy))
        .route("/v1/models", get(proxy))
        .route("/deepseek/v1/chat/completions", post(proxy))
        .route("/deepseek/v1/responses", post(proxy))
        .route("/deepseek/v1/messages", post(proxy))
        .route("/deepseek/v1/models", get(proxy))
        // CONTRACT.md §3.1 `notRouted`. Anything the routes above did not
        // match lands here — a wrong path, or a right path with the wrong
        // method, which axum would otherwise turn into a bare 404/405 that
        // never reaches `forward` and so never appears in the log.
        //
        // Deliberately a fallback rather than a change to the forwarding core:
        // these requests touch neither a key nor the upstream, and `forward`
        // should not grow a branch for traffic it does not forward.
        .fallback(unknown_path)
        .method_not_allowed_fallback(wrong_method)
        .with_state(state)
}

/// Both rejections share one `errorKind`, but not one status: they are
/// different user mistakes — unknown path versus right path with the wrong
/// verb — and the second is the more confusing, because the URL looks correct.
/// The distinction survives in `client_status` and `method`.
async fn unknown_path(State(state): State<AppState>, req: Request) -> Response {
    forward::log_not_routed(&state, &req, StatusCode::NOT_FOUND)
}

async fn wrong_method(State(state): State<AppState>, req: Request) -> Response {
    forward::log_not_routed(&state, &req, StatusCode::METHOD_NOT_ALLOWED)
}

/// One handler for every provider route. Not a stub to be specialised later —
/// whole point is that there is nothing route-specific to say.
async fn proxy(State(state): State<AppState>, req: Request) -> Response {
    forward::forward(state, req).await
}

async fn health(State(state): State<AppState>) -> Json<Value> {
    let has_openrouter_key = state.keys.next_for(&[], KeySelection::General).is_some();
    let has_deepseek_key = state.keys.next_for(&[], KeySelection::DeepSeek).is_some();
    Json(json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "uptimeSecs": state.started_at.elapsed().as_secs(),
        "upstreamBase": state.config.upstream_base,
        "deepseekUpstreamBase": state.config.deepseek_upstream_base,
        // Whether a key is available at all, without revealing it. Saves a
        // round trip to either upstream when someone is debugging a 503.
        "hasKey": has_openrouter_key || has_deepseek_key,
        "hasOpenRouterKey": has_openrouter_key,
        "hasDeepSeekKey": has_deepseek_key,
    }))
}

/// A server that is running right now, and the two tasks keeping it up.
///
/// Phase 8 needs start/stop from the UI, which `serve`'s run-until-killed shape
/// could not offer. Dropping this does **not** stop anything — the tasks are
/// detached — so a caller that loses the handle leaks a listening socket. Call
/// [`ServerHandle::shutdown`].
pub struct ServerHandle {
    pub port: u16,
    /// Consumed by `shutdown`. `None` only after that has happened.
    shutdown: Option<tokio::sync::oneshot::Sender<()>>,
    server: tokio::task::JoinHandle<()>,
    prober: tokio::task::JoinHandle<()>,
}

impl ServerHandle {
    /// Stops accepting, lets in-flight requests finish, then stops the prober.
    ///
    /// Graceful rather than an abort because an in-flight request holds an
    /// upstream connection we have already paid for; tearing it down mid-stream
    /// would bill the user for tokens they never see. The grace period exists
    /// because "paid for" must stay bounded: an upstream that has gone silent
    /// (read timeout 120s) would otherwise pin a Quit in the tray for minutes.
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
        // The prober has no shutdown channel: it is a `select!`-free sleep loop
        // and aborting between ticks cannot corrupt anything, since every state
        // change it makes is a committed sqlite write.
        self.prober.abort();
    }
}

/// Starts the proxy and returns immediately.
///
/// The observers are parameters rather than constructed here because the GUI
/// needs them to emit Tauri events *and* persist, while the CLI wants tracing
/// only. `orp-core` stays free of any Tauri dependency — that separation is what
/// keeps the whole proxy debuggable with `cargo run -p orp-cli` and `curl`.
///
/// Binds to loopback only — CONTRACT.md §1 says no auth, so the address is the
/// security boundary. Do not change this to 0.0.0.0 without adding a token.
pub async fn spawn(
    config: Config,
    store: Store,
    observer: Arc<dyn RequestObserver>,
    key_observer: Arc<dyn KeyObserver>,
) -> anyhow::Result<ServerHandle> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, config.port));
    let openrouter_keys = store.keys_count_for(KeyProvider::OpenRouter)?;
    let deepseek_keys = store.keys_count_for(KeyProvider::DeepSeek)?;
    let state = AppState::build(config, Arc::new(DbKeySource::new(store.clone())), observer)?;

    if state.keys.next_for(&[], KeySelection::General).is_none() {
        tracing::warn!(
            "no usable OpenRouter key ({openrouter_keys} in that pool) — /v1 routes \
             will return 503 until one is imported or recovers"
        );
    }
    if state.keys.next_for(&[], KeySelection::DeepSeek).is_none() {
        tracing::warn!(
            "no usable DeepSeek key ({deepseek_keys} in that pool) — /deepseek routes \
             will return 503 until one is imported or recovers"
        );
    }

    // Bind before spawning so a port clash is reported to the caller as an
    // error it can show the user, rather than dying inside a detached task
    // where the UI would only see "started" followed by silence.
    let listener = TcpListener::bind(addr).await?;
    let port = listener.local_addr()?.port();

    // §2.3's prober. Spawning this is unrelated to §2.2's `tokio::spawn` ban:
    // that protects the ownership chain between a client's connection and the
    // upstream response body, and nothing here touches a proxied request.
    // Without it, cooling is a one-way door and the pool drains over time.
    let prober = Prober::new(
        store.clone(),
        state.http.clone(),
        state.config.clone(),
        key_observer,
    );
    let prober = tokio::spawn(prober.run_forever());

    let (tx, rx) = tokio::sync::oneshot::channel();
    let router = router(state);
    let server = tokio::spawn(async move {
        tracing::info!("Keypool listening on http://127.0.0.1:{port}");
        let served = axum::serve(listener, router)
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
        server,
        prober,
    })
}

/// Run until the process is killed. The CLI's entry point; a thin wrapper over
/// [`spawn`] so there is only one place that knows how to assemble the server.
pub async fn serve(config: Config, store: Store) -> anyhow::Result<()> {
    let handle = spawn(
        config,
        store.clone(),
        Arc::new(SqliteObserver::new(store)),
        Arc::new(TracingKeyObserver),
    )
    .await?;
    // Never resolves; the process exits via signal.
    let _ = handle.server.await;
    Ok(())
}
