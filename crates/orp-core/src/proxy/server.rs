//! Phase 0: the server exists and answers `/health`.
//!
//! Phases 1-3 fill in the three proxy routes. The two POST routes deliberately
//! share one forwarding core — per CONTRACT.md §1 the only difference between
//! the OpenAI path and the Anthropic path is the upstream URL suffix.

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Instant;

use axum::{extract::State, routing::get, Json, Router};
use serde_json::{json, Value};
use tokio::net::TcpListener;

use crate::Config;

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<Config>,
    pub started_at: Instant,
}

impl AppState {
    pub fn new(config: Config) -> Self {
        Self {
            config: Arc::new(config),
            started_at: Instant::now(),
        }
    }
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health))
        // Phase 1-3 land here:
        //   .route("/v1/chat/completions", post(forward_openai))
        //   .route("/v1/messages",         post(forward_anthropic))
        //   .route("/v1/models",           get(forward_models))
        .with_state(state)
}

async fn health(State(state): State<AppState>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "uptimeSecs": state.started_at.elapsed().as_secs(),
        "upstreamBase": state.config.upstream_base,
    }))
}

/// Binds to loopback only — CONTRACT.md §1 says no auth, so the address is the
/// security boundary. Do not change this to 0.0.0.0 without adding a token.
pub async fn serve(config: Config) -> anyhow::Result<()> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, config.port));
    let state = AppState::new(config);
    let listener = TcpListener::bind(addr).await?;
    tracing::info!("or-proxy listening on http://{addr}");
    axum::serve(listener, router(state)).await?;
    Ok(())
}
