//! Liveness probing, balance refreshing, Claude verification, and unified
//! post-import verification — driven by [`crate::provider::ProviderSpec`] and
//! live [`ArcSwap<Config>`].

use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use arc_swap::ArcSwap;
use futures::stream::{self, StreamExt};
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
use crate::types::{
    ApiKey, BulkImportResult, CustomPool, CustomPoolBalanceMode, CustomPoolLivenessMode,
    CustomPoolProtocolPreset, KeyProvider, KeyStatus, OpenRouterModel,
};
use crate::{is_claude_model_id, is_valid_openrouter_model_id, Config, Error, Result};

const PROBE_REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const ANTHROPIC_API_VERSION: &str = "2023-06-01";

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

    async fn check_custom_one_token(
        http: &reqwest::Client,
        pool: &CustomPool,
        secret: &str,
        model: &str,
    ) -> std::result::Result<(), OneTokenFailure> {
        if pool.protocol_preset == CustomPoolProtocolPreset::AnthropicCompatible {
            let url = pool.anthropic_messages_url();
            let resp = apply_auth_header(
                http.post(&url)
                    .timeout(PROBE_REQUEST_TIMEOUT)
                    .header("anthropic-version", ANTHROPIC_API_VERSION)
                    .header("accept", "application/json")
                    .header("content-type", "application/json"),
                pool.effective_anthropic_auth(),
                secret,
            )
            .json(&serde_json::json!({
                "model": model,
                "max_tokens": 1,
                "messages": [{ "role": "user", "content": "hi" }]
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
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            if status.is_success() {
                return Ok(());
            }
            let detail = concise_error(&body)
                .or_else(|| status.canonical_reason().map(str::to_string))
                .unwrap_or_else(|| "upstream rejected the probe".to_string());
            return Err((
                Some(status),
                body,
                format!("HTTP {}: {detail}", status.as_u16()),
            ));
        }

        let url = pool.openai_endpoint_url("/chat/completions");
        let auth = pool.effective_openai_auth();
        let send_chat = |use_max_completion: bool| {
            let mut payload = serde_json::json!({
                "model": model,
                "messages": [{ "role": "user", "content": "hi" }]
            });
            if use_max_completion {
                payload["max_completion_tokens"] = serde_json::json!(1);
            } else {
                payload["max_tokens"] = serde_json::json!(1);
            }
            apply_auth_header(
                http.post(&url)
                    .timeout(PROBE_REQUEST_TIMEOUT)
                    .header("accept", "application/json")
                    .header("content-type", "application/json"),
                auth,
                secret,
            )
            .json(&payload)
            .send()
        };

        let resp = send_chat(false).await.map_err(|e| {
            (
                None,
                String::new(),
                format!("could not reach the upstream: {e}"),
            )
        })?;
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        if status.is_success() {
            return Ok(());
        }
        if status.as_u16() == 400 && body.to_ascii_lowercase().contains("max_completion_tokens") {
            let retry = send_chat(true).await.map_err(|e| {
                (
                    None,
                    String::new(),
                    format!("could not reach the upstream: {e}"),
                )
            })?;
            let retry_status = retry.status();
            let retry_body = retry.text().await.unwrap_or_default();
            if retry_status.is_success() {
                return Ok(());
            }
            let detail = concise_error(&retry_body)
                .or_else(|| retry_status.canonical_reason().map(str::to_string))
                .unwrap_or_else(|| "upstream rejected the probe".to_string());
            return Err((
                Some(retry_status),
                retry_body,
                format!("HTTP {}: {detail}", retry_status.as_u16()),
            ));
        }
        let detail = concise_error(&body)
            .or_else(|| status.canonical_reason().map(str::to_string))
            .unwrap_or_else(|| "upstream rejected the probe".to_string());
        Err((
            Some(status),
            body,
            format!("HTTP {}: {detail}", status.as_u16()),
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
        let send_chat = |use_max_completion: bool| {
            let mut payload = serde_json::json!({
                "model": model,
                "messages": [{
                    "role": "user",
                    "content": "hi"
                }]
            });
            if use_max_completion {
                payload["max_completion_tokens"] = serde_json::json!(16);
            } else {
                payload["max_tokens"] = serde_json::json!(16);
            }
            http.post(&url)
                .timeout(PROBE_REQUEST_TIMEOUT)
                .header("authorization", format!("Bearer {secret}"))
                .header("accept", "application/json")
                .header("content-type", "application/json")
                .json(&payload)
                .send()
        };

        let response = match send_chat(false).await {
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

        if status.as_u16() == 400 && body.to_ascii_lowercase().contains("max_completion_tokens") {
            let retry_resp = send_chat(true).await;
            return Self::interpret_model_probe_response(retry_resp, started, "model").await;
        }

        let detail = concise_error(&body)
            .or_else(|| status.canonical_reason().map(str::to_string))
            .unwrap_or_else(|| "upstream rejected the request".to_string());
        (
            false,
            Some(format!("HTTP {}: {detail}", status.as_u16())),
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

        if !due.is_empty() || credits_attempted > 0 {
            tracing::info!(
                liveness_probed = due.len(),
                credits_attempted,
                claude_probed = recovered_ids.len(),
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
    if status.is_success() {
        return Ok(());
    }
    let body = resp.bytes().await.unwrap_or_default();
    Err(ProbeFailure::from_status(
        status,
        &body,
        format!("probe returned {}", status.as_u16()),
    ))
}
