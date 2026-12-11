//! Liveness probing, balance refreshing, Claude verification, and unified
//! post-import verification — driven by [`crate::provider::ProviderSpec`] and
//! live [`ArcSwap<Config>`].

use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use arc_swap::ArcSwap;
use chrono::Utc;
use futures::stream::{self, StreamExt};
use reqwest::StatusCode;
use serde_json::Value;
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::keypool::catalog::list_openrouter_models;
use crate::keypool::pool::InMemoryKeyPool;
use crate::keypool::runner::{
    run_bounded_ordered, NoopTaskProgressObserver, TaskKind, TaskPhase, TaskProgress,
    TaskProgressObserver,
};
use crate::provider::{provider_spec, ApiFormat, AuthScheme, CustomPoolRegistry};
use crate::proxy::KeyObserver;
use crate::store::Store;
use crate::tester::protocols::{
    clean_gemini_model_id, hints_responses_endpoint, looks_like_html, needs_higher_token_limit,
    rejects_max_tokens, requires_streaming,
};
use crate::types::{
    ApiKey, BulkImportResult, CustomPool, CustomPoolBalanceMode, CustomPoolLivenessMode,
    CustomPoolProtocolPreset, KeyProvider, KeyStatus, OpenRouterModel,
};
use crate::{is_claude_model_id, is_valid_openrouter_model_id, Config, Error, Result};

const PROBE_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const ANTHROPIC_API_VERSION: &str = "2023-06-01";
const PROBE_RESPONSE_BODY_CAP: usize = 256 * 1024;

/// Process-wide in-flight guard preventing overlapping scheduled probes for the
/// same custom pool slug (e.g. when `Prober::sweep()` and the desktop shell
/// scheduler tick concurrently).
fn active_scheduled_pools() -> &'static Mutex<HashSet<String>> {
    static ACTIVE: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(HashSet::new()))
}

struct ScheduledPoolGuard {
    slug: String,
}

impl ScheduledPoolGuard {
    fn try_acquire(slug: &str) -> Option<Self> {
        let mut guard = active_scheduled_pools()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.insert(slug.to_string()) {
            Some(Self {
                slug: slug.to_string(),
            })
        } else {
            None
        }
    }
}

impl Drop for ScheduledPoolGuard {
    fn drop(&mut self) {
        let mut guard = active_scheduled_pools()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.remove(&self.slug);
    }
}

/// How stale an *unused* key's balance may get before the sweep re-checks it.
const IDLE_CREDITS_REFRESH: chrono::TimeDelta = chrono::TimeDelta::minutes(15);

/// Build a dedicated HTTP client for liveness, credits, and Claude probes with
/// a bounded 20s total request timeout so a trickling upstream never stalls a
/// sweep for 2 minutes.
pub fn build_probe_http_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(PROBE_REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| Error::Config(format!("could not build the probe HTTP client: {e}")))
}

#[derive(Debug, Clone)]
struct Credits {
    total: Option<f64>,
    used: Option<f64>,
    remaining: f64,
    currency: String,
    by_currency: BTreeMap<String, f64>,
}

#[derive(Debug)]
struct CreditsFetchFailure {
    message: String,
    http_status: Option<u16>,
}

impl From<String> for CreditsFetchFailure {
    fn from(message: String) -> Self {
        Self {
            message,
            http_status: None,
        }
    }
}

/// Stored result plus the structured upstream failure status, if one existed.
/// Backend-only metadata; never serialized with [`ApiKey`].
#[derive(Debug, Clone)]
pub struct CreditsRefreshOutcome {
    pub key: ApiKey,
    pub http_status: Option<u16>,
}

#[derive(Clone)]
struct ProbeContext {
    store: Store,
    pool: Option<Arc<InMemoryKeyPool>>,
    observer: Arc<dyn KeyObserver>,
    http: reqwest::Client,
    permits: Arc<Semaphore>,
}

impl ProbeContext {
    fn publish(&self, updated: &ApiKey) {
        if let Some(pool) = &self.pool {
            pool.sync_key(updated);
        }
        self.observer.on_key_updated(updated.clone());
    }
}

#[derive(Clone)]
pub struct Prober {
    store: Store,
    pool: Option<Arc<InMemoryKeyPool>>,
    http: reqwest::Client,
    config: Arc<ArcSwap<Config>>,
    custom_pools: Arc<ArcSwap<CustomPoolRegistry>>,
    observer: Arc<dyn KeyObserver>,
    progress: Arc<dyn TaskProgressObserver>,
}

pub(crate) fn parse_f64_field(v: Option<&Value>) -> Option<f64> {
    let parsed = match v? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }?;
    parsed.is_finite().then_some(parsed)
}

pub(crate) fn concise_error(body: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(body).ok()?;
    let message = parsed
        .pointer("/error/message")
        .or_else(|| parsed.get("message"))
        .and_then(Value::as_str)?
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if message.is_empty() {
        return None;
    }
    let mut out: String = message.chars().take(240).collect();
    if message.chars().count() > 240 {
        out.push('…');
    }
    Some(out)
}

fn apply_auth_header(
    rb: reqwest::RequestBuilder,
    scheme: AuthScheme,
    secret: &str,
) -> reqwest::RequestBuilder {
    match scheme {
        AuthScheme::Bearer => rb.header("authorization", format!("Bearer {secret}")),
        AuthScheme::XApiKey => rb.header("x-api-key", secret),
        AuthScheme::GoogApiKey => rb.header("x-goog-api-key", secret),
    }
}

impl Prober {
    /// Legacy constructor preserved for compatibility with existing tests.
    /// Automatically loads any persisted custom pools from `store`.
    pub fn new(
        store: Store,
        http: reqwest::Client,
        config: Arc<Config>,
        observer: Arc<dyn KeyObserver>,
    ) -> Self {
        let registry = CustomPoolRegistry::load_from_store(&store).unwrap_or_default();
        Self {
            store,
            pool: None,
            http,
            config: Arc::new(ArcSwap::from_pointee((*config).clone())),
            custom_pools: Arc::new(ArcSwap::from_pointee(registry)),
            observer,
            progress: Arc::new(NoopTaskProgressObserver),
        }
    }

    /// Full constructor wired with live `ArcSwap<Config>`, live
    /// `ArcSwap<CustomPoolRegistry>`, optional in-memory pool sync, and
    /// structured task progress notifications.
    pub fn with_shared(
        store: Store,
        pool: Option<Arc<InMemoryKeyPool>>,
        http: reqwest::Client,
        config: Arc<ArcSwap<Config>>,
        custom_pools: Arc<ArcSwap<CustomPoolRegistry>>,
        observer: Arc<dyn KeyObserver>,
        progress: Arc<dyn TaskProgressObserver>,
    ) -> Self {
        Self {
            store,
            pool,
            http,
            config,
            custom_pools,
            observer,
            progress,
        }
    }

    fn current_config(&self) -> Arc<Config> {
        self.config.load_full()
    }

    fn current_custom_pools(&self) -> Arc<CustomPoolRegistry> {
        self.custom_pools.load_full()
    }

    fn publish_key(&self, updated: &ApiKey) {
        if let Some(pool) = &self.pool {
            pool.sync_key(updated);
        }
        self.observer.on_key_updated(updated.clone());
    }

    async fn check(
        &self,
        secret: &str,
        provider: &KeyProvider,
        automatic: bool,
    ) -> std::result::Result<(), ProbeFailure> {
        let cfg = self.current_config();
        if let Some(spec) = provider_spec(provider) {
            let base = spec.upstream_base(&cfg);
            let url = format!("{}{}", base.trim_end_matches('/'), spec.liveness_path);
            let resp = apply_auth_header(
                self.http.get(&url).timeout(PROBE_REQUEST_TIMEOUT),
                spec.liveness_auth,
                secret,
            )
            .send()
            .await
            .map_err(ProbeFailure::transport)?;
            return liveness_verdict(resp).await;
        }

        let KeyProvider::Custom(slug) = provider else {
            return Err(ProbeFailure::Inconclusive(format!(
                "unknown provider {provider}"
            )));
        };
        let pools = self.current_custom_pools();
        let Some(pool) = pools.get(slug).cloned() else {
            return Err(ProbeFailure::Inconclusive(format!(
                "custom pool `{slug}` not found"
            )));
        };

        match pool.liveness_mode {
            CustomPoolLivenessMode::TrafficOnly if automatic => {
                // Cooldown elapsed: return to Active so real traffic verifies it.
                Ok(())
            }
            CustomPoolLivenessMode::TrafficOnly | CustomPoolLivenessMode::ModelsEndpoint => {
                let Some(endpoint) = pool.resolve_endpoint(ApiFormat::Models) else {
                    return Err(ProbeFailure::Inconclusive(
                        "models endpoint is unavailable for this pool".into(),
                    ));
                };
                let mut req = self
                    .http
                    .get(&endpoint.upstream_url)
                    .timeout(PROBE_REQUEST_TIMEOUT);
                if pool.protocol_preset == CustomPoolProtocolPreset::AnthropicCompatible {
                    req = req.header("anthropic-version", ANTHROPIC_API_VERSION);
                }
                let resp = apply_auth_header(req, endpoint.auth_scheme, secret)
                    .send()
                    .await
                    .map_err(ProbeFailure::transport)?;
                liveness_verdict(resp).await
            }
            CustomPoolLivenessMode::OneTokenModel => {
                let model = pool
                    .liveness_model
                    .as_deref()
                    .map(str::trim)
                    .filter(|m| !m.is_empty())
                    .ok_or_else(|| {
                        ProbeFailure::Inconclusive("livenessModel is not configured".to_string())
                    })?;
                Self::check_custom_one_token(&self.http, &pool, secret, model)
                    .await
                    .map_err(|(status, body, message)| match status {
                        Some(status) => ProbeFailure::from_status(status, body.as_bytes(), message),
                        None => ProbeFailure::Inconclusive(message),
                    })
            }
        }
    }

    async fn read_probe_response(
        resp: reqwest::Response,
    ) -> std::result::Result<(StatusCode, Option<String>, String), OneTokenFailure> {
        let status = resp.status();
        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let mut buf = Vec::new();
        let mut stream = resp.bytes_stream();
        while let Some(item) = stream.next().await {
            match item {
                Ok(chunk) => {
                    let remaining = PROBE_RESPONSE_BODY_CAP.saturating_sub(buf.len());
                    if remaining == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
                    if buf.len() >= PROBE_RESPONSE_BODY_CAP {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let body = String::from_utf8_lossy(&buf).into_owned();
        Ok((status, content_type, body))
    }

    /// Inspect an HTTP 2xx probe body for broken-proxy anomalies (HTML error
    /// pages, embedded JSON `"error"` objects, or SSE `"error"` events),
    /// matching `tester::protocols::execute_single_probe`.
    fn verify_success_body(
        status: StatusCode,
        content_type: Option<&str>,
        body: &str,
    ) -> std::result::Result<(), OneTokenFailure> {
        if looks_like_html(content_type, body) {
            return Err((
                Some(StatusCode::BAD_GATEWAY),
                body.to_string(),
                format!(
                    "HTTP {}: returned HTML instead of API response",
                    status.as_u16()
                ),
            ));
        }
        let trimmed = body.trim();
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            if let Some(err_obj) = val.get("error") {
                if !err_obj.is_null() {
                    let detail = concise_error(trimmed)
                        .unwrap_or_else(|| "upstream returned embedded error".to_string());
                    return Err((
                        Some(StatusCode::BAD_REQUEST),
                        body.to_string(),
                        format!("HTTP {}: {detail}", status.as_u16()),
                    ));
                }
            }
            return Ok(());
        }
        // Check SSE stream lines for embedded error events (`data: {"error": ...}`).
        for line in trimmed.lines() {
            let line = line.trim();
            let Some(data) = line.strip_prefix("data:") else {
                continue;
            };
            let data = data.trim();
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<Value>(data) {
                if let Some(err_obj) = val.get("error") {
                    if !err_obj.is_null() {
                        let detail = concise_error(data)
                            .unwrap_or_else(|| "upstream returned stream error".to_string());
                        return Err((
                            Some(StatusCode::BAD_REQUEST),
                            data.to_string(),
                            format!("HTTP {}: {detail}", status.as_u16()),
                        ));
                    }
                }
            }
        }
        Ok(())
    }

    fn format_http_error(status: StatusCode, body: &str) -> OneTokenFailure {
        let detail = concise_error(body)
            .or_else(|| status.canonical_reason().map(str::to_string))
            .unwrap_or_else(|| "upstream rejected the probe".to_string());
        (
            Some(status),
            body.to_string(),
            format!("HTTP {}: {detail}", status.as_u16()),
        )
    }

    async fn check_custom_one_token(
        http: &reqwest::Client,
        pool: &CustomPool,
        secret: &str,
        model: &str,
    ) -> std::result::Result<(), OneTokenFailure> {
        const PROBE_PROMPT: &str = "Reply with OK";

        if pool.protocol_preset == CustomPoolProtocolPreset::AnthropicCompatible {
            let url = pool.anthropic_messages_url();
            let auth = pool.effective_anthropic_auth();
            let mut max_tokens: u32 = 16;
            for attempt in 0..2 {
                let resp = apply_auth_header(
                    http.post(&url)
                        .timeout(PROBE_REQUEST_TIMEOUT)
                        .header("anthropic-version", ANTHROPIC_API_VERSION)
                        .header("accept", "application/json")
                        .header("content-type", "application/json"),
                    auth,
                    secret,
                )
                .json(&serde_json::json!({
                    "model": model,
                    "max_tokens": max_tokens,
                    "messages": [{ "role": "user", "content": PROBE_PROMPT }]
                }))
                .send()
                .await
                .map_err(|e| {
                    (
                        None,
                        String::new(),
                        format!("could not reach the upstream: {e}"),
                    )
                })?;
                let (status, content_type, body) = Self::read_probe_response(resp).await?;
                if status.is_success() {
                    return Self::verify_success_body(status, content_type.as_deref(), &body);
                }
                let err_lower = body.to_ascii_lowercase();
                if attempt == 0 && status.as_u16() == 400 && needs_higher_token_limit(&err_lower) {
                    max_tokens = 512;
                    continue;
                }
                return Err(Self::format_http_error(status, &body));
            }
        }

        if pool.protocol_preset == CustomPoolProtocolPreset::GeminiNative
            && pool.openai_path_prefix.is_none()
        {
            let clean_model = clean_gemini_model_id(model);
            let url = pool.gemini_native_url(&format!("models/{clean_model}:generateContent"));
            let mut max_tokens: Option<u32> = Some(64);
            for attempt in 0..2 {
                let mut payload = serde_json::json!({
                    "contents": [{ "role": "user", "parts": [{ "text": PROBE_PROMPT }] }]
                });
                if let Some(limit) = max_tokens {
                    payload["generationConfig"] = serde_json::json!({ "maxOutputTokens": limit });
                }
                let resp = apply_auth_header(
                    http.post(&url)
                        .timeout(PROBE_REQUEST_TIMEOUT)
                        .header("accept", "application/json")
                        .header("content-type", "application/json"),
                    AuthScheme::GoogApiKey,
                    secret,
                )
                .json(&payload)
                .send()
                .await
                .map_err(|e| {
                    (
                        None,
                        String::new(),
                        format!("could not reach the upstream: {e}"),
                    )
                })?;
                let (status, content_type, body) = Self::read_probe_response(resp).await?;
                if status.is_success() {
                    return Self::verify_success_body(status, content_type.as_deref(), &body);
                }
                let err_lower = body.to_ascii_lowercase();
                if attempt == 0 && status.as_u16() == 400 && needs_higher_token_limit(&err_lower) {
                    max_tokens = None;
                    continue;
                }
                return Err(Self::format_http_error(status, &body));
            }
        }

        // OpenAI-compatible & DualRelay pools: mirror Endpoint Lab's adaptive
        // retry strategy (`tester::protocols::probe_openai_chat_with_retries`):
        // 1. Start with `/chat/completions` + `max_tokens: 16`.
        // 2. If 400 rejects `max_tokens`, switch to `max_completion_tokens` (>= 256).
        // 3. If 400 hits output token limit (reasoning models like o-series / GPT-5 /
        //    GPT-6), escalate limit `16 -> 512 -> omit`.
        // 4. If 400 requires streaming, retry with `stream: true`.
        // 5. If 400/404 hints `/v1/responses` (Responses-only models), fall back to
        //    `/responses` with `max_output_tokens` escalation (`64 -> 512 -> omit`).
        let chat_url = pool.openai_endpoint_url("/chat/completions");
        let auth = pool.effective_openai_auth();
        let mut use_max_completion = false;
        let mut token_limit: Option<u32> = Some(16);
        let mut stream_mode = false;

        for attempt in 0..4 {
            let mut payload = serde_json::json!({
                "model": model,
                "messages": [{ "role": "user", "content": PROBE_PROMPT }]
            });
            if let Some(obj) = payload.as_object_mut() {
                if let Some(limit) = token_limit {
                    if use_max_completion {
                        obj.insert("max_completion_tokens".into(), serde_json::json!(limit));
                    } else {
                        obj.insert("max_tokens".into(), serde_json::json!(limit));
                    }
                }
                if stream_mode {
                    obj.insert("stream".into(), serde_json::json!(true));
                }
            }

            let accept = if stream_mode {
                "text/event-stream, application/json"
            } else {
                "application/json"
            };
            let resp = apply_auth_header(
                http.post(&chat_url)
                    .timeout(PROBE_REQUEST_TIMEOUT)
                    .header("accept", accept)
                    .header("content-type", "application/json"),
                auth,
                secret,
            )
            .json(&payload)
            .send()
            .await
            .map_err(|e| {
                (
                    None,
                    String::new(),
                    format!("could not reach the upstream: {e}"),
                )
            })?;

            let (status, content_type, body) = Self::read_probe_response(resp).await?;
            if status.is_success() {
                return Self::verify_success_body(status, content_type.as_deref(), &body);
            }

            let err_lower = body.to_ascii_lowercase();
            let code = status.as_u16();

            if attempt < 3 {
                if code == 400 && !use_max_completion && rejects_max_tokens(&err_lower) {
                    use_max_completion = true;
                    if let Some(n) = token_limit {
                        token_limit = Some(n.max(256));
                    }
                    continue;
                }

                if code == 400 && needs_higher_token_limit(&err_lower) {
                    match token_limit {
                        Some(n) if n < 512 => {
                            token_limit = Some(512);
                            continue;
                        }
                        Some(_) => {
                            token_limit = None;
                            continue;
                        }
                        None => {}
                    }
                }

                if code == 400 && !stream_mode && requires_streaming(&err_lower) {
                    stream_mode = true;
                    continue;
                }
            }

            if matches!(code, 400 | 404)
                && hints_responses_endpoint(&err_lower)
                && pool.resolve_endpoint(ApiFormat::Responses).is_some()
            {
                return Self::check_openai_responses_fallback(http, pool, auth, secret, model)
                    .await;
            }

            return Err(Self::format_http_error(status, &body));
        }

        Err((
            None,
            String::new(),
            "probe exhausted adaptation retries".to_string(),
        ))
    }

    async fn check_openai_responses_fallback(
        http: &reqwest::Client,
        pool: &CustomPool,
        auth: AuthScheme,
        secret: &str,
        model: &str,
    ) -> std::result::Result<(), OneTokenFailure> {
        const PROBE_PROMPT: &str = "Reply with OK";
        let url = pool.openai_endpoint_url("/responses");
        let mut token_limit: Option<u32> = Some(64);

        for attempt in 0..3 {
            let mut payload = serde_json::json!({
                "model": model,
                "input": PROBE_PROMPT,
            });
            if let (Some(obj), Some(limit)) = (payload.as_object_mut(), token_limit) {
                obj.insert("max_output_tokens".into(), serde_json::json!(limit));
            }
            let resp = apply_auth_header(
                http.post(&url)
                    .timeout(PROBE_REQUEST_TIMEOUT)
                    .header("accept", "application/json")
                    .header("content-type", "application/json"),
                auth,
                secret,
            )
            .json(&payload)
            .send()
            .await
            .map_err(|e| {
                (
                    None,
                    String::new(),
                    format!("could not reach the upstream: {e}"),
                )
            })?;

            let (status, content_type, body) = Self::read_probe_response(resp).await?;
            if status.is_success() {
                return Self::verify_success_body(status, content_type.as_deref(), &body);
            }
            let err_lower = body.to_ascii_lowercase();
            if attempt < 2 && status.as_u16() == 400 && needs_higher_token_limit(&err_lower) {
                match token_limit {
                    Some(n) if n < 512 => {
                        token_limit = Some(512);
                        continue;
                    }
                    Some(_) => {
                        token_limit = None;
                        continue;
                    }
                    None => {}
                }
            }
            return Err(Self::format_http_error(status, &body));
        }

        Err((
            None,
            String::new(),
            "responses probe exhausted retries".to_string(),
        ))
    }

    async fn fetch_credits(
        http: &reqwest::Client,
        cfg: &Config,
        custom_pools: &CustomPoolRegistry,
        provider: &KeyProvider,
        secret: &str,
    ) -> std::result::Result<Option<Credits>, CreditsFetchFailure> {
        if let Some(spec) = provider_spec(provider) {
            let upstream_base = spec.upstream_base(cfg);
            let url = format!(
                "{}{}",
                upstream_base.trim_end_matches('/'),
                spec.balance_path
            );
            let resp = apply_auth_header(
                http.get(&url)
                    .header("accept", "application/json")
                    .timeout(PROBE_REQUEST_TIMEOUT),
                spec.balance_auth,
                secret,
            )
            .send()
            .await
            .map_err(|error| format!("could not reach the upstream: {error}"))?;

            let status = resp.status();
            let body = resp.text().await.map_err(|error| CreditsFetchFailure {
                message: format!("credits response ended unexpectedly: {error}"),
                http_status: (!status.is_success()).then_some(status.as_u16()),
            })?;
            if !status.is_success() {
                let detail = concise_error(&body)
                    .or_else(|| status.canonical_reason().map(str::to_string))
                    .unwrap_or_else(|| "upstream rejected the request".to_string());
                return Err(CreditsFetchFailure {
                    message: format!("HTTP {}: {detail}", status.as_u16()),
                    http_status: Some(status.as_u16()),
                });
            }
            let body: Value = serde_json::from_str(&body)
                .map_err(|error| format!("invalid credits response: {error}"))?;
            return parse_provider_credits(provider, &body).map(Some);
        }

        let KeyProvider::Custom(slug) = provider else {
            return Ok(None);
        };
        let Some(pool) = custom_pools.get(slug) else {
            return Ok(None);
        };
        match pool.balance_mode {
            CustomPoolBalanceMode::None => Ok(None),
            CustomPoolBalanceMode::NewApi => Self::fetch_new_api_credits(http, pool, secret)
                .await
                .map(Some),
        }
    }

    async fn fetch_new_api_credits(
        http: &reqwest::Client,
        pool: &CustomPool,
        secret: &str,
    ) -> std::result::Result<Credits, CreditsFetchFailure> {
        let base = pool.base_url.trim_end_matches('/');
        let root = base.strip_suffix("/v1").unwrap_or(base);
        let auth = pool.effective_openai_auth();
        let primary_url = match pool.balance_path.as_deref() {
            Some(path) => format!("{base}{path}"),
            None => format!("{root}/v1/dashboard/billing/subscription"),
        };

        let resp = apply_auth_header(
            http.get(&primary_url)
                .header("accept", "application/json")
                .timeout(PROBE_REQUEST_TIMEOUT),
            auth,
            secret,
        )
        .send()
        .await
        .map_err(|error| format!("could not reach the upstream: {error}"))?;

        let status = resp.status();
        let body_text = resp.text().await.map_err(|error| CreditsFetchFailure {
            message: format!("credits response ended unexpectedly: {error}"),
            http_status: (!status.is_success()).then_some(status.as_u16()),
        })?;
        if !status.is_success() {
            let detail = concise_error(&body_text)
                .or_else(|| status.canonical_reason().map(str::to_string))
                .unwrap_or_else(|| "upstream rejected the request".to_string());
            return Err(CreditsFetchFailure {
                message: format!("HTTP {}: {detail}", status.as_u16()),
                http_status: Some(status.as_u16()),
            });
        }

        let body: Value = serde_json::from_str(&body_text)
            .map_err(|error| format!("invalid credits response: {error}"))?;

        // 1. One API / credit_grants style: total_granted / total_used / total_available
        if let Some(available) = parse_f64_field(body.get("total_available")) {
            let total = parse_f64_field(body.get("total_granted"));
            let used = parse_f64_field(body.get("total_used"));
            return Ok(Credits {
                total,
                used,
                remaining: available,
                currency: "USD".to_string(),
                by_currency: BTreeMap::from([("USD".to_string(), available)]),
            });
        }

        // 2. New API / OpenAI billing subscription style: hard_limit_usd (+ optional /usage in cents)
        if let Some(total) = parse_f64_field(body.get("hard_limit_usd"))
            .or_else(|| parse_f64_field(body.get("system_hard_limit_usd")))
        {
            let mut used = parse_f64_field(body.get("total_usage")).map(|cents| cents / 100.0);
            if used.is_none() && pool.balance_path.is_none() {
                let tomorrow = (chrono::Utc::now() + chrono::TimeDelta::days(1))
                    .format("%Y-%m-%d")
                    .to_string();
                let usage_url = format!(
                    "{root}/v1/dashboard/billing/usage?start_date=2020-01-01&end_date={tomorrow}"
                );
                if let Ok(usage_resp) = apply_auth_header(
                    http.get(&usage_url)
                        .header("accept", "application/json")
                        .timeout(PROBE_REQUEST_TIMEOUT),
                    auth,
                    secret,
                )
                .send()
                .await
                {
                    if usage_resp.status().is_success() {
                        if let Ok(text) = usage_resp.text().await {
                            if let Ok(val) = serde_json::from_str::<Value>(&text) {
                                used = parse_f64_field(val.get("total_usage"))
                                    .map(|cents| cents / 100.0);
                            }
                        }
                    }
                }
            }
            let remaining = used.map(|u| (total - u).max(0.0)).unwrap_or(total);
            return Ok(Credits {
                total: Some(total),
                used,
                remaining,
                currency: "USD".to_string(),
                by_currency: BTreeMap::from([("USD".to_string(), remaining)]),
            });
        }

        // 3. New API `/api/user/self` style: `{ data: { quota, used_quota } }` (500_000 = $1)
        let data = body.get("data").unwrap_or(&body);
        if let Some(quota) = parse_f64_field(data.get("quota")) {
            const QUOTA_PER_USD: f64 = 500_000.0;
            let remaining = quota / QUOTA_PER_USD;
            let used = parse_f64_field(data.get("used_quota")).map(|u| u / QUOTA_PER_USD);
            let total = used.map(|u| u + remaining);
            return Ok(Credits {
                total,
                used,
                remaining,
                currency: "USD".to_string(),
                by_currency: BTreeMap::from([("USD".to_string(), remaining)]),
            });
        }

        // 4. OpenRouter-like `{ data: { total_credits, total_usage } }` fallback
        if let (Some(total), Some(used)) = (
            parse_f64_field(data.get("total_credits")),
            parse_f64_field(data.get("total_usage")),
        ) {
            let remaining = total - used;
            return Ok(Credits {
                total: Some(total),
                used: Some(used),
                remaining,
                currency: "USD".to_string(),
                by_currency: BTreeMap::from([("USD".to_string(), remaining)]),
            });
        }

        Err("balance response did not match a recognized New API schema"
            .to_string()
            .into())
    }

    async fn check_model(
        http: &reqwest::Client,
        upstream_base: &str,
        secret: &str,
        model: &str,
    ) -> (bool, Option<String>, Option<u64>) {
        let started = Instant::now();
        let base = upstream_base.trim_end_matches('/');

        if is_claude_model_id(model) {
            let url = format!("{base}/v1/messages");
            let response = http
                .post(&url)
                .timeout(PROBE_REQUEST_TIMEOUT)
                .header("authorization", format!("Bearer {secret}"))
                .header("accept", "application/json")
                .header("content-type", "application/json")
                .json(&serde_json::json!({
                    "model": model,
                    "max_tokens": 1,
                    "messages": [{
                        "role": "user",
                        "content": "hi"
                    }]
                }))
                .send()
                .await;
            return Self::interpret_model_probe_response(response, started, "Claude").await;
        }

        // Non-Claude OpenRouter models (OpenAI, Google, DeepSeek, Qwen, :free,
        // etc.) use the standard OpenAI-compatible chat completions endpoint.
        let url = format!("{base}/v1/chat/completions");
        let mut use_max_completion = false;
        let mut token_limit: Option<u32> = Some(16);

        for attempt in 0..3 {
            let mut payload = serde_json::json!({
                "model": model,
                "messages": [{
                    "role": "user",
                    "content": "hi"
                }]
            });
            if let Some(limit) = token_limit {
                if use_max_completion {
                    payload["max_completion_tokens"] = serde_json::json!(limit);
                } else {
                    payload["max_tokens"] = serde_json::json!(limit);
                }
            }
            let response = match http
                .post(&url)
                .timeout(PROBE_REQUEST_TIMEOUT)
                .header("authorization", format!("Bearer {secret}"))
                .header("accept", "application/json")
                .header("content-type", "application/json")
                .json(&payload)
                .send()
                .await
            {
                Ok(resp) => resp,
                Err(error) => {
                    return (
                        false,
                        Some(format!("could not reach the upstream: {error}")),
                        Some(started.elapsed().as_millis() as u64),
                    );
                }
            };

            let status = response.status();
            let body = match response.text().await {
                Ok(body) => body,
                Err(error) => {
                    return (
                        false,
                        Some(format!("model probe response ended unexpectedly: {error}")),
                        Some(started.elapsed().as_millis() as u64),
                    );
                }
            };

            if status.is_success() {
                return (true, None, Some(started.elapsed().as_millis() as u64));
            }

            let err_lower = body.to_ascii_lowercase();
            if attempt < 2 && status.as_u16() == 400 {
                if !use_max_completion && rejects_max_tokens(&err_lower) {
                    use_max_completion = true;
                    if let Some(n) = token_limit {
                        token_limit = Some(n.max(256));
                    }
                    continue;
                }
                if needs_higher_token_limit(&err_lower) {
                    match token_limit {
                        Some(n) if n < 512 => {
                            token_limit = Some(512);
                            continue;
                        }
                        Some(_) => {
                            token_limit = None;
                            continue;
                        }
                        None => {}
                    }
                }
            }

            let detail = concise_error(&body)
                .or_else(|| status.canonical_reason().map(str::to_string))
                .unwrap_or_else(|| "upstream rejected the request".to_string());
            return (
                false,
                Some(format!("HTTP {}: {detail}", status.as_u16())),
                Some(started.elapsed().as_millis() as u64),
            );
        }

        (
            false,
            Some("model probe exhausted retries".to_string()),
            Some(started.elapsed().as_millis() as u64),
        )
    }

    async fn interpret_model_probe_response(
        response: std::result::Result<reqwest::Response, reqwest::Error>,
        started: Instant,
        label: &str,
    ) -> (bool, Option<String>, Option<u64>) {
        let response = match response {
            Ok(response) => response,
            Err(error) => {
                return (
                    false,
                    Some(format!("could not reach the upstream: {error}")),
                    Some(started.elapsed().as_millis() as u64),
                );
            }
        };
        let status = response.status();
        let body = match response.text().await {
            Ok(body) => body,
            Err(error) => {
                return (
                    false,
                    Some(format!(
                        "{label} probe response ended unexpectedly: {error}"
                    )),
                    Some(started.elapsed().as_millis() as u64),
                );
            }
        };
        let latency_ms = Some(started.elapsed().as_millis() as u64);

        if status.is_success() {
            (true, None, latency_ms)
        } else {
            let detail = concise_error(&body)
                .or_else(|| status.canonical_reason().map(str::to_string))
                .unwrap_or_else(|| "upstream rejected the request".to_string());
            (
                false,
                Some(format!("HTTP {}: {detail}", status.as_u16())),
                latency_ms,
            )
        }
    }

    async fn refresh_one_credits(
        context: ProbeContext,
        cfg: Arc<Config>,
        custom_pools: Arc<CustomPoolRegistry>,
        provider: KeyProvider,
        id: String,
        secret: String,
    ) -> Result<CreditsRefreshOutcome> {
        let result = {
            let _permit = context
                .permits
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| Error::Config("probe concurrency limiter closed".into()))?;
            Self::fetch_credits(&context.http, &cfg, &custom_pools, &provider, &secret).await
        };
        let (updated, http_status) = match result {
            Ok(Some(credits)) => {
                let key = context.store.keys_set_balance(
                    &id,
                    credits.total,
                    credits.used,
                    credits.remaining,
                    &credits.currency,
                    &credits.by_currency,
                )?;
                context.publish(&key);
                (key, None)
            }
            Ok(None) => {
                // Balance mode is `none` (unsupported): skip without error or mutation.
                let key = context.store.key_by_id(&id)?;
                (key, None)
            }
            Err(error) => {
                let key = context.store.keys_set_credits_error(&id, &error.message)?;
                context.publish(&key);
                (key, error.http_status)
            }
        };
        Ok(CreditsRefreshOutcome {
            key: updated,
            http_status,
        })
    }

    async fn probe_one_model(
        context: ProbeContext,
        upstream: String,
        model: String,
        id: String,
        secret: String,
    ) -> Result<ApiKey> {
        let (usable, error, latency_ms) = {
            let _permit = context
                .permits
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| Error::Config("probe concurrency limiter closed".into()))?;
            Self::check_model(&context.http, &upstream, &secret, &model).await
        };
        let updated = context.store.keys_set_model_probe_status(
            &id,
            &model,
            usable,
            error.as_deref(),
            latency_ms,
        )?;
        context.publish(&updated);
        Ok(updated)
    }

    pub async fn list_models(&self) -> Result<Vec<OpenRouterModel>> {
        let cfg = self.current_config();
        list_openrouter_models(&self.http, &cfg.upstream_base).await
    }

    async fn probe_liveness(
        &self,
        id: &str,
        secret: &str,
        provider: &KeyProvider,
        base: Duration,
        automatic: bool,
    ) -> Result<ApiKey> {
        let updated = match self.check(secret, provider, automatic).await {
            // A user-initiated re-check is authoritative; a background sweep
            // must not overrule state that changed while it was probing.
            Ok(()) if automatic => self.store.mark_probe_success_if_still_due(id)?,
            Ok(()) => self.store.mark_probe_success(id)?,
            Err(ProbeFailure::Auth(e)) => {
                let threshold = self.current_config().auth_failure_threshold;
                self.store
                    .mark_probe_auth_failure(id, base, threshold, &e)?
            }
            Err(ProbeFailure::Inconclusive(e)) => {
                self.store.mark_probe_inconclusive(id, base, &e)?
            }
            Err(ProbeFailure::Rejected(e)) => self.store.mark_probe_failure(id, base, &e)?,
        };
        self.publish_key(&updated);
        Ok(updated)
    }

    fn provider_supports_balance(&self, provider: &KeyProvider) -> bool {
        if provider_spec(provider).is_some() {
            return true;
        }
        let KeyProvider::Custom(slug) = provider else {
            return false;
        };
        self.current_custom_pools()
            .get(slug)
            .is_some_and(|pool| pool.balance_mode != CustomPoolBalanceMode::None)
    }

    /// Unified bulk import + post-import verification pipeline shared by both
    /// `src-tauri` and `orp-cli`:
    /// 1. Insert valid unique keys into SQLite & hydrate in-memory pool.
    /// 2. Refresh provider balance for newly added keys (skipped for custom
    ///    pools with `balanceMode == none`).
    /// 3. If `spec.prune_unauthorized_on_import` (DeepSeek), prune keys from
    ///    this batch whose balance check explicitly returned HTTP 401.
    /// 4. If `spec.supports_claude_probe` (OpenRouter), run Claude access check.
    pub async fn import_and_verify(
        &self,
        raw: &str,
        provider: KeyProvider,
    ) -> Result<BulkImportResult> {
        let mut result = self.store.keys_add_bulk_for(raw, provider.clone())?;
        if let Some(pool) = &self.pool {
            let _ = pool.reload_from_store();
        }
        if result.added.is_empty() {
            return Ok(result);
        }

        let spec = provider_spec(&provider);
        let supports_claude = spec.is_some_and(|s| s.supports_claude_probe);
        let prune_unauth = spec.is_some_and(|s| s.prune_unauthorized_on_import);
        let supports_balance = self.provider_supports_balance(&provider);
        if !supports_balance && !supports_claude {
            return Ok(result);
        }

        let run_id = Uuid::new_v4().to_string();
        let batch_len = result.added.len();
        let total_steps = if supports_claude {
            batch_len * 2
        } else {
            batch_len
        };
        self.progress.on_progress(TaskProgress {
            run_id: run_id.clone(),
            kind: TaskKind::Import,
            provider: Some(provider.clone()),
            phase: TaskPhase::Credits,
            completed: 0,
            total: total_steps,
            phase_completed: 0,
            phase_total: batch_len,
            done: false,
        });

        let credits_done = Arc::new(AtomicUsize::new(0));
        let outcomes = self
            .refresh_credits_detailed_with_cb(Some(result.added.as_slice()), {
                let progress = self.progress.clone();
                let run_id = run_id.clone();
                let provider = provider.clone();
                let credits_done = credits_done.clone();
                move || {
                    let c = credits_done.fetch_add(1, Ordering::Relaxed) + 1;
                    progress.on_progress(TaskProgress {
                        run_id: run_id.clone(),
                        kind: TaskKind::Import,
                        provider: Some(provider.clone()),
                        phase: TaskPhase::Credits,
                        completed: c.min(total_steps),
                        total: total_steps,
                        phase_completed: c.min(batch_len),
                        phase_total: batch_len,
                        done: !supports_claude && c >= batch_len,
                    });
                }
            })
            .await;

        if let Ok(outcomes) = outcomes {
            if prune_unauth {
                let added_set: HashSet<&str> = result.added.iter().map(String::as_str).collect();
                let unauthorized_ids: Vec<String> = outcomes
                    .iter()
                    .filter(|o| o.http_status == Some(401) && added_set.contains(o.key.id.as_str()))
                    .map(|o| o.key.id.clone())
                    .collect();
                if !unauthorized_ids.is_empty() && self.store.keys_delete(&unauthorized_ids).is_ok()
                {
                    if let Some(pool) = &self.pool {
                        pool.remove_keys(&unauthorized_ids);
                    }
                    let removed: HashSet<&str> =
                        unauthorized_ids.iter().map(String::as_str).collect();
                    result.added.retain(|id| !removed.contains(id.as_str()));
                    result.unauthorized_removed = unauthorized_ids.len();
                }
            }
        }

        if supports_claude && !result.added.is_empty() {
            let claude_total = result.added.len();
            let claude_done = Arc::new(AtomicUsize::new(0));
            let _ = self
                .probe_claude_with_cb(Some(result.added.as_slice()), {
                    let progress = self.progress.clone();
                    let run_id = run_id.clone();
                    let provider = provider.clone();
                    let claude_done = claude_done.clone();
                    move || {
                        let c = claude_done.fetch_add(1, Ordering::Relaxed) + 1;
                        let overall = (batch_len + c).min(total_steps);
                        progress.on_progress(TaskProgress {
                            run_id: run_id.clone(),
                            kind: TaskKind::Import,
                            provider: Some(provider.clone()),
                            phase: TaskPhase::Claude,
                            completed: overall,
                            total: total_steps,
                            phase_completed: c.min(claude_total),
                            phase_total: claude_total,
                            done: c >= claude_total,
                        });
                    }
                })
                .await;
        }

        self.progress.on_progress(TaskProgress {
            run_id,
            kind: TaskKind::Import,
            provider: Some(provider),
            phase: if supports_claude {
                TaskPhase::Claude
            } else {
                TaskPhase::Credits
            },
            completed: total_steps,
            total: total_steps,
            phase_completed: batch_len,
            phase_total: batch_len,
            done: true,
        });

        Ok(result)
    }

    async fn probe_scheduled_liveness(
        &self,
        id: &str,
        secret: &str,
        provider: &KeyProvider,
        base: Duration,
    ) -> Result<ApiKey> {
        // Explicit scheduled testing runs a real upstream check even for
        // `trafficOnly` pools (via GET /models) while never reviving `dead` or
        // `disabled` keys.
        let updated = match self.check(secret, provider, false).await {
            Ok(()) => self.store.mark_scheduled_probe_success(id)?,
            Err(ProbeFailure::Auth(e)) => {
                let threshold = self.current_config().auth_failure_threshold;
                self.store
                    .mark_probe_auth_failure(id, base, threshold, &e)?
            }
            Err(ProbeFailure::Inconclusive(e)) => {
                self.store.mark_probe_inconclusive(id, base, &e)?
            }
            Err(ProbeFailure::Rejected(e)) => self.store.mark_probe_failure(id, base, &e)?,
        };
        self.publish_key(&updated);
        Ok(updated)
    }

    /// Execute scheduled key health checks for any custom pool whose configured
    /// `scheduled_probe_interval_secs` has elapsed since `last_scheduled_probe_at`
    /// (or `updated_at` if never run yet).
    ///
    /// Probes all `active` and `cooling` keys in the pool with bounded concurrency
    /// while skipping `disabled` and `dead` keys. Returns the pools that ran.
    pub async fn run_due_scheduled_probes(&self) -> Result<Vec<CustomPool>> {
        let pools = self.store.custom_pools_list()?;
        self.custom_pools
            .store(Arc::new(CustomPoolRegistry::from_pools(pools.clone())));

        let now = Utc::now();
        let cfg = self.current_config();
        let base = Duration::from_secs(cfg.cooldown_server_error_secs.max(1));
        let concurrency = cfg.credits_concurrency.max(1) as usize;
        let mut ran_pools = Vec::new();

        for pool in pools {
            let Some(interval_secs) = pool.scheduled_probe_interval_secs.filter(|&v| v > 0) else {
                continue;
            };
            let interval =
                chrono::TimeDelta::seconds(i64::try_from(interval_secs).unwrap_or(i64::MAX));
            let anchor = pool.last_scheduled_probe_at.unwrap_or(pool.updated_at);
            if now < anchor + interval {
                continue;
            }

            let Some(_guard) = ScheduledPoolGuard::try_acquire(&pool.slug) else {
                continue;
            };

            // Re-read authoritative row under the in-flight guard so two
            // overlapping ticks can never run the same schedule window twice.
            let Some(fresh_pool) = self.store.custom_pools_get(&pool.slug)? else {
                continue;
            };
            let Some(fresh_interval_secs) =
                fresh_pool.scheduled_probe_interval_secs.filter(|&v| v > 0)
            else {
                continue;
            };
            let fresh_interval =
                chrono::TimeDelta::seconds(i64::try_from(fresh_interval_secs).unwrap_or(i64::MAX));
            let fresh_anchor = fresh_pool
                .last_scheduled_probe_at
                .unwrap_or(fresh_pool.updated_at);
            if now < fresh_anchor + fresh_interval {
                continue;
            }

            let provider = fresh_pool.provider();
            let targets = self.store.keys_for_scheduled_probe(&provider)?;
            if targets.is_empty() {
                continue;
            }

            let stamped = self
                .store
                .custom_pools_mark_scheduled_probe_at(&fresh_pool.slug, now)?;
            if let Ok(all_pools) = self.store.custom_pools_list() {
                self.custom_pools
                    .store(Arc::new(CustomPoolRegistry::from_pools(all_pools)));
            }

            let total_keys = targets.len();
            let run_id = Uuid::new_v4().to_string();
            self.progress.on_progress(TaskProgress {
                run_id: run_id.clone(),
                kind: TaskKind::Probe,
                provider: Some(provider.clone()),
                phase: TaskPhase::Liveness,
                completed: 0,
                total: total_keys,
                phase_completed: 0,
                phase_total: total_keys,
                done: false,
            });

            let permits = Arc::new(Semaphore::new(concurrency));
            let context = ProbeContext {
                store: self.store.clone(),
                pool: self.pool.clone(),
                observer: self.observer.clone(),
                http: self.http.clone(),
                permits: permits.clone(),
            };
            let custom_pools_snapshot = self.current_custom_pools();
            let completed_counter = Arc::new(AtomicUsize::new(0));
            let check_balance = fresh_pool.balance_mode != CustomPoolBalanceMode::None;

            let _: Vec<Result<()>> = stream::iter(targets)
                .map(|(id, secret, prov)| {
                    let prober = self.clone();
                    let permits = permits.clone();
                    let context = context.clone();
                    let cfg = cfg.clone();
                    let custom_pools = custom_pools_snapshot.clone();
                    let progress = self.progress.clone();
                    let run_id = run_id.clone();
                    let provider_for_ev = provider.clone();
                    let completed_counter = completed_counter.clone();
                    async move {
                        let permit = permits
                            .acquire_owned()
                            .await
                            .map_err(|_| Error::Config("probe concurrency limiter closed".into()))?;
                        let _ = prober
                            .probe_scheduled_liveness(&id, &secret, &prov, base)
                            .await;
                        drop(permit);

                        if check_balance {
                            let _ = Self::refresh_one_credits(
                                context,
                                cfg,
                                custom_pools,
                                prov,
                                id,
                                secret,
                            )
                            .await;
                        }

                        let done_count = completed_counter.fetch_add(1, Ordering::Relaxed) + 1;
                        progress.on_progress(TaskProgress {
                            run_id,
                            kind: TaskKind::Probe,
                            provider: Some(provider_for_ev),
                            phase: if check_balance {
                                TaskPhase::Credits
                            } else {
                                TaskPhase::Liveness
                            },
                            completed: done_count.min(total_keys),
                            total: total_keys,
                            phase_completed: done_count.min(total_keys),
                            phase_total: total_keys,
                            done: done_count >= total_keys,
                        });
                        Ok(())
                    }
                })
                .buffer_unordered(concurrency)
                .collect()
                .await;

            tracing::info!(
                pool = %fresh_pool.slug,
                keys_probed = total_keys,
                interval_secs = fresh_interval_secs,
                "scheduled custom pool probe finished"
            );
            if let Some(updated_pool) = stamped {
                ran_pools.push(updated_pool);
            }
        }

        Ok(ran_pools)
    }

    pub async fn sweep(&self) -> Result<usize> {
        let cfg = self.current_config();
        let due = self.store.keys_due_for_probe()?;
        let base = Duration::from_secs(cfg.cooldown_server_error_secs.max(1));
        let mut recovered_ids = Vec::new();
        for (id, secret, provider) in &due {
            let updated = self
                .probe_liveness(id, secret, provider, base, true)
                .await?;
            if updated.status == KeyStatus::Active
                && provider_spec(&updated.provider).is_some_and(|s| s.supports_claude_probe)
            {
                recovered_ids.push(id.clone());
            }
        }

        // Only keys whose balance can have moved: used since the last
        // attempt, never attempted, or not attempted for a while (a top-up on
        // an idle key). Custom pools with `balanceMode == none` are skipped.
        let now = chrono::Utc::now();
        let active_ids: Vec<String> = self
            .store
            .keys_list()?
            .into_iter()
            .filter(|key| key.status == KeyStatus::Active)
            .filter(|key| self.provider_supports_balance(&key.provider))
            .filter(|key| match key.credits_attempted_at {
                None => true,
                Some(attempted) => {
                    key.last_used_at.is_some_and(|used| used > attempted)
                        || now - attempted >= IDLE_CREDITS_REFRESH
                }
            })
            .map(|key| key.id)
            .collect();
        let credits_attempted = active_ids.len();
        self.refresh_credits(Some(active_ids.as_slice())).await?;
        self.probe_claude(Some(recovered_ids.as_slice())).await?;
        let scheduled_ran = self.run_due_scheduled_probes().await?;

        if !due.is_empty() || credits_attempted > 0 || !scheduled_ran.is_empty() {
            tracing::info!(
                liveness_probed = due.len(),
                credits_attempted,
                claude_probed = recovered_ids.len(),
                scheduled_pools = scheduled_ran.len(),
                "background key sweep finished"
            );
        }
        Ok(due.len())
    }

    pub async fn probe(&self, ids: Option<&[String]>) -> Result<Vec<ApiKey>> {
        self.probe_with_model(ids, None).await
    }

    pub async fn probe_with_model(
        &self,
        ids: Option<&[String]>,
        model_override: Option<&str>,
    ) -> Result<Vec<ApiKey>> {
        let cfg = self.current_config();
        let models: Vec<String> = match model_override.map(str::trim).filter(|m| !m.is_empty()) {
            Some(m) => {
                if !is_valid_openrouter_model_id(m) {
                    return Err(Error::Config(format!(
                        "invalid OpenRouter probe model id: {m:?}"
                    )));
                }
                vec![m.to_string()]
            }
            None => {
                let mut list = vec![cfg.claude_probe_model.clone()];
                let general = cfg.openrouter_probe_model.trim();
                if !general.is_empty() && !general.eq_ignore_ascii_case(&cfg.claude_probe_model) {
                    list.push(general.to_string());
                }
                list
            }
        };

        let targets = self.store.keys_for_manual_probe(ids)?;
        if targets.is_empty() {
            return Ok(Vec::new());
        }

        let base = Duration::from_secs(cfg.cooldown_server_error_secs.max(1));
        let order: Vec<String> = targets.iter().map(|(id, _, _)| id.clone()).collect();
        let total_keys = targets.len();
        let concurrency = cfg.credits_concurrency.max(1) as usize;
        let permits = Arc::new(Semaphore::new(concurrency));
        let context = ProbeContext {
            store: self.store.clone(),
            pool: self.pool.clone(),
            observer: self.observer.clone(),
            http: self.http.clone(),
            permits: permits.clone(),
        };
        let liveness_prober = self.clone();
        let liveness_permits = permits.clone();

        let custom_pools = self.current_custom_pools();
        let run_id = Uuid::new_v4().to_string();
        let single_provider = {
            let first = &targets[0].2;
            targets
                .iter()
                .all(|(_, _, p)| p == first)
                .then(|| first.clone())
        };
        self.progress.on_progress(TaskProgress {
            run_id: run_id.clone(),
            kind: TaskKind::Probe,
            provider: single_provider.clone(),
            phase: TaskPhase::Liveness,
            completed: 0,
            total: total_keys,
            phase_completed: 0,
            phase_total: total_keys,
            done: false,
        });
        let completed_counter = Arc::new(AtomicUsize::new(0));

        let results: Vec<Result<(String, ApiKey)>> = stream::iter(targets)
            .then(move |(id, secret, provider)| {
                let permits = liveness_permits.clone();
                let prober = liveness_prober.clone();
                async move {
                    let permit = permits
                        .acquire_owned()
                        .await
                        .map_err(|_| Error::Config("probe concurrency limiter closed".into()))?;
                    prober
                        .probe_liveness(&id, &secret, &provider, base, false)
                        .await?;
                    drop(permit);
                    Ok::<(String, String, KeyProvider), Error>((id, secret, provider))
                }
            })
            .map(|ready| {
                let context = context.clone();
                let cfg = cfg.clone();
                let custom_pools = custom_pools.clone();
                let models = models.clone();
                let progress = self.progress.clone();
                let run_id = run_id.clone();
                let single_provider = single_provider.clone();
                let completed_counter = completed_counter.clone();
                async move {
                    let (id, secret, provider) = ready?;
                    let supports_claude =
                        provider_spec(&provider).is_some_and(|s| s.supports_claude_probe);
                    let balance_outcome = Self::refresh_one_credits(
                        context.clone(),
                        cfg.clone(),
                        custom_pools,
                        provider.clone(),
                        id.clone(),
                        secret.clone(),
                    )
                    .await?;
                    let updated = if supports_claude {
                        let upstream = cfg.upstream_base.clone();
                        let mut latest = balance_outcome.key;
                        for model in &models {
                            latest = Self::probe_one_model(
                                context.clone(),
                                upstream.clone(),
                                model.clone(),
                                id.clone(),
                                secret.clone(),
                            )
                            .await?;
                        }
                        latest
                    } else {
                        balance_outcome.key
                    };
                    let done_count = completed_counter.fetch_add(1, Ordering::Relaxed) + 1;
                    progress.on_progress(TaskProgress {
                        run_id,
                        kind: TaskKind::Probe,
                        provider: single_provider,
                        phase: if supports_claude {
                            TaskPhase::Claude
                        } else {
                            TaskPhase::Credits
                        },
                        completed: done_count.min(total_keys),
                        total: total_keys,
                        phase_completed: done_count.min(total_keys),
                        phase_total: total_keys,
                        done: done_count >= total_keys,
                    });
                    Ok((id, updated))
                }
            })
            .buffer_unordered(concurrency)
            .collect()
            .await;

        let mut by_id = std::collections::HashMap::with_capacity(results.len());
        for result in results {
            let (id, key) = result?;
            by_id.insert(id, key);
        }

        let mut out = Vec::with_capacity(order.len());
        for id in order {
            if let Some(key) = by_id.remove(&id) {
                out.push(key);
            }
        }
        Ok(out)
    }

    pub async fn refresh_credits(&self, ids: Option<&[String]>) -> Result<Vec<ApiKey>> {
        let targets = self.store.keys_for_manual_probe(ids)?;
        if targets.is_empty() {
            return Ok(Vec::new());
        }
        let total = targets.len();
        let single_provider = {
            let first = &targets[0].2;
            targets
                .iter()
                .all(|(_, _, p)| p == first)
                .then(|| first.clone())
        };
        let run_id = Uuid::new_v4().to_string();
        self.progress.on_progress(TaskProgress {
            run_id: run_id.clone(),
            kind: TaskKind::Credits,
            provider: single_provider.clone(),
            phase: TaskPhase::Credits,
            completed: 0,
            total,
            phase_completed: 0,
            phase_total: total,
            done: false,
        });
        let done_counter = Arc::new(AtomicUsize::new(0));
        let outcomes = self
            .refresh_credits_detailed_with_cb(ids, {
                let progress = self.progress.clone();
                let run_id = run_id.clone();
                let single_provider = single_provider.clone();
                let done_counter = done_counter.clone();
                move || {
                    let c = done_counter.fetch_add(1, Ordering::Relaxed) + 1;
                    progress.on_progress(TaskProgress {
                        run_id: run_id.clone(),
                        kind: TaskKind::Credits,
                        provider: single_provider.clone(),
                        phase: TaskPhase::Credits,
                        completed: c.min(total),
                        total,
                        phase_completed: c.min(total),
                        phase_total: total,
                        done: c >= total,
                    });
                }
            })
            .await?;
        Ok(outcomes.into_iter().map(|o| o.key).collect())
    }

    pub async fn refresh_credits_detailed(
        &self,
        ids: Option<&[String]>,
    ) -> Result<Vec<CreditsRefreshOutcome>> {
        self.refresh_credits_detailed_with_cb(ids, || {}).await
    }

    async fn refresh_credits_detailed_with_cb<F>(
        &self,
        ids: Option<&[String]>,
        on_one_done: F,
    ) -> Result<Vec<CreditsRefreshOutcome>>
    where
        F: Fn() + Send + Sync + 'static,
    {
        let targets = self.store.keys_for_manual_probe(ids)?;
        if targets.is_empty() {
            return Ok(Vec::new());
        }

        let cfg = self.current_config();
        let custom_pools = self.current_custom_pools();
        let concurrency = cfg.credits_concurrency.max(1) as usize;
        let permits = Arc::new(Semaphore::new(concurrency));
        let context = ProbeContext {
            store: self.store.clone(),
            pool: self.pool.clone(),
            observer: self.observer.clone(),
            http: self.http.clone(),
            permits,
        };
        let on_one_done = Arc::new(on_one_done);
        let items: Vec<(String, (String, KeyProvider))> = targets
            .into_iter()
            .map(|(id, secret, provider)| (id, (secret, provider)))
            .collect();

        run_bounded_ordered(items, concurrency, move |id, (secret, provider)| {
            let context = context.clone();
            let cfg = cfg.clone();
            let custom_pools = custom_pools.clone();
            let on_one_done = on_one_done.clone();
            async move {
                let outcome = Self::refresh_one_credits(
                    context,
                    cfg,
                    custom_pools,
                    provider,
                    id.clone(),
                    secret,
                )
                .await?;
                on_one_done();
                Ok((id, outcome))
            }
        })
        .await
    }

    pub async fn probe_claude(&self, ids: Option<&[String]>) -> Result<Vec<ApiKey>> {
        self.probe_claude_with_cb(ids, || {}).await
    }

    async fn probe_claude_with_cb<F>(
        &self,
        ids: Option<&[String]>,
        on_one_done: F,
    ) -> Result<Vec<ApiKey>>
    where
        F: Fn() + Send + Sync + 'static,
    {
        let targets: Vec<(String, String, KeyProvider)> = self
            .store
            .keys_for_manual_probe(ids)?
            .into_iter()
            .filter(|(_, _, provider)| {
                provider_spec(provider).is_some_and(|s| s.supports_claude_probe)
            })
            .collect();
        if targets.is_empty() {
            return Ok(Vec::new());
        }

        let cfg = self.current_config();
        let concurrency = cfg.credits_concurrency.max(1) as usize;
        let upstream = cfg.upstream_base.clone();
        let mut models = vec![cfg.claude_probe_model.clone()];
        let general = cfg.openrouter_probe_model.trim();
        if !general.is_empty() && !general.eq_ignore_ascii_case(&cfg.claude_probe_model) {
            models.push(general.to_string());
        }
        let permits = Arc::new(Semaphore::new(concurrency));
        let context = ProbeContext {
            store: self.store.clone(),
            pool: self.pool.clone(),
            observer: self.observer.clone(),
            http: self.http.clone(),
            permits,
        };
        let on_one_done = Arc::new(on_one_done);
        let items: Vec<(String, String)> = targets
            .into_iter()
            .map(|(id, secret, _)| (id, secret))
            .collect();

        run_bounded_ordered(items, concurrency, move |id, secret| {
            let context = context.clone();
            let upstream = upstream.clone();
            let models = models.clone();
            let on_one_done = on_one_done.clone();
            async move {
                let mut updated = None;
                for model in &models {
                    updated = Some(
                        Self::probe_one_model(
                            context.clone(),
                            upstream.clone(),
                            model.clone(),
                            id.clone(),
                            secret.clone(),
                        )
                        .await?,
                    );
                }
                on_one_done();
                Ok((id, updated.expect("models list is never empty")))
            }
        })
        .await
    }

    /// Run [`Prober::sweep`] on a dynamic interval that respects live config
    /// updates to `probe_interval_secs`.
    pub async fn run_forever(self) {
        loop {
            let period = Duration::from_secs(self.current_config().probe_interval_secs.max(1));
            tokio::time::sleep(period).await;
            if let Err(e) = self.sweep().await {
                tracing::error!(error = %e, "probe sweep failed");
            }
        }
    }
}

fn parse_provider_credits(
    provider: &KeyProvider,
    body: &Value,
) -> std::result::Result<Credits, CreditsFetchFailure> {
    match provider {
        KeyProvider::OpenRouter => {
            let data = body.get("data").unwrap_or(body);
            let total = parse_f64_field(data.get("total_credits"))
                .ok_or_else(|| "credits response is missing total_credits".to_string())?;
            let used = parse_f64_field(data.get("total_usage"))
                .ok_or_else(|| "credits response is missing total_usage".to_string())?;
            let remaining = total - used;
            Ok(Credits {
                total: Some(total),
                used: Some(used),
                remaining,
                currency: "USD".to_string(),
                by_currency: BTreeMap::from([("USD".to_string(), remaining)]),
            })
        }
        KeyProvider::DeepSeek => {
            let balances = body
                .get("balance_infos")
                .and_then(Value::as_array)
                .filter(|items| !items.is_empty())
                .ok_or_else(|| "balance response is missing balance_infos".to_string())?;
            let mut by_currency = BTreeMap::new();
            let mut first_currency = None;
            for entry in balances {
                let Some(currency) = entry
                    .get("currency")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                else {
                    continue;
                };
                let Some(remaining) = parse_f64_field(entry.get("total_balance")) else {
                    continue;
                };
                let currency = currency.to_uppercase();
                first_currency.get_or_insert_with(|| currency.clone());
                by_currency.insert(currency, remaining);
            }
            let currency = if by_currency.contains_key("USD") {
                "USD".to_string()
            } else {
                first_currency.ok_or_else(|| {
                    "balance response contains no valid currency balances".to_string()
                })?
            };
            let remaining = by_currency[&currency];
            Ok(Credits {
                total: None,
                used: None,
                remaining,
                currency,
                by_currency,
            })
        }
        KeyProvider::Custom(slug) => Err(format!(
            "custom pool `{slug}` balance is handled by custom pool balance mode"
        )
        .into()),
    }
}

/// `(status, body, message)` from a failed one-token probe; `status` is `None`
/// when no response arrived.
type OneTokenFailure = (Option<reqwest::StatusCode>, String, String);

/// How a liveness probe failed, which decides what it does to the key (§2.3).
#[derive(Debug)]
enum ProbeFailure {
    /// The upstream says the credential is invalid: a strike towards
    /// [`Config::auth_failure_threshold`].
    Auth(String),
    /// No verdict on the key — unreachable upstream, timeout, 408/429/5xx, or
    /// a pool misconfiguration. Re-cool without escalating the backoff.
    Inconclusive(String),
    /// Any other rejection: re-cool with the backoff doubled.
    Rejected(String),
}

impl ProbeFailure {
    fn transport(e: reqwest::Error) -> Self {
        Self::Inconclusive(format!("could not reach the upstream: {e}"))
    }

    fn from_status(status: reqwest::StatusCode, body: &[u8], message: String) -> Self {
        let code = status.as_u16();
        if code == 401 || crate::proxy::policy::body_names_invalid_key(body) {
            Self::Auth(message)
        } else if code == 402 || crate::proxy::policy::body_names_quota_exhausted(body) {
            // Quota exhaustion (including OpenAI's `429 insufficient_quota`) is
            // a real key rejection, not a transient rate-limit blip.
            Self::Rejected(message)
        } else if code == 408 || code == 429 || status.is_server_error() {
            Self::Inconclusive(message)
        } else {
            Self::Rejected(message)
        }
    }
}

/// Verdict of a `GET` liveness probe.
async fn liveness_verdict(resp: reqwest::Response) -> std::result::Result<(), ProbeFailure> {
    let status = resp.status();
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let body = resp.bytes().await.unwrap_or_default();
    let body_text = String::from_utf8_lossy(&body);
    if status.is_success() {
        if looks_like_html(content_type.as_deref(), &body_text) {
            return Err(ProbeFailure::Rejected(format!(
                "HTTP {}: returned HTML instead of API response",
                status.as_u16()
            )));
        }
        if let Ok(val) = serde_json::from_str::<Value>(body_text.trim()) {
            if let Some(err_obj) = val.get("error") {
                if !err_obj.is_null() {
                    let detail = concise_error(&body_text)
                        .unwrap_or_else(|| "upstream returned embedded error".to_string());
                    return Err(ProbeFailure::from_status(
                        StatusCode::BAD_REQUEST,
                        &body,
                        format!("HTTP {}: {detail}", status.as_u16()),
                    ));
                }
            }
        }
        return Ok(());
    }
    let message = match concise_error(&body_text) {
        Some(detail) => format!("HTTP {}: {detail}", status.as_u16()),
        None => format!("probe returned {}", status.as_u16()),
    };
    Err(ProbeFailure::from_status(status, &body, message))
}
