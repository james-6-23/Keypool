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
use crate::provider::{provider_spec, AuthScheme};
use crate::proxy::KeyObserver;
use crate::store::Store;
use crate::types::{ApiKey, BulkImportResult, KeyProvider, KeyStatus, OpenRouterModel};
use crate::{is_claude_model_id, is_valid_openrouter_model_id, Config, Error, Result};

const PROBE_REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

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
    }
}

impl Prober {
    /// Legacy constructor preserved for compatibility with existing tests.
    pub fn new(
        store: Store,
        http: reqwest::Client,
        config: Arc<Config>,
        observer: Arc<dyn KeyObserver>,
    ) -> Self {
        Self {
            store,
            pool: None,
            http,
            config: Arc::new(ArcSwap::from_pointee((*config).clone())),
            observer,
            progress: Arc::new(NoopTaskProgressObserver),
        }
    }

    /// Full constructor wired with live `ArcSwap<Config>`, optional in-memory
    /// pool sync, and structured task progress notifications.
    pub fn with_shared(
        store: Store,
        pool: Option<Arc<InMemoryKeyPool>>,
        http: reqwest::Client,
        config: Arc<ArcSwap<Config>>,
        observer: Arc<dyn KeyObserver>,
        progress: Arc<dyn TaskProgressObserver>,
    ) -> Self {
        Self {
            store,
            pool,
            http,
            config,
            observer,
            progress,
        }
    }

    fn current_config(&self) -> Arc<Config> {
        self.config.load_full()
    }

    fn publish_key(&self, updated: &ApiKey) {
        if let Some(pool) = &self.pool {
            pool.sync_key(updated);
        }
        self.observer.on_key_updated(updated.clone());
    }

    async fn check(&self, secret: &str, provider: KeyProvider) -> std::result::Result<(), String> {
        let cfg = self.current_config();
        let spec = provider_spec(provider);
        let base = spec.upstream_base(&cfg);
        let url = format!("{}{}", base.trim_end_matches('/'), spec.liveness_path);
        let resp = apply_auth_header(
            self.http.get(&url).timeout(PROBE_REQUEST_TIMEOUT),
            spec.liveness_auth,
            secret,
        )
        .send()
        .await
        .map_err(|e| format!("could not reach the upstream: {e}"))?;

        if resp.status().is_success() {
            Ok(())
        } else {
            Err(format!("probe returned {}", resp.status().as_u16()))
        }
    }

    async fn fetch_credits(
        http: &reqwest::Client,
        upstream_base: &str,
        provider: KeyProvider,
        secret: &str,
    ) -> std::result::Result<Credits, CreditsFetchFailure> {
        let spec = provider_spec(provider);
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
        parse_provider_credits(provider, &body)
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
        upstream: String,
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
            Self::fetch_credits(&context.http, &upstream, provider, &secret).await
        };
        let (updated, http_status) = match result {
            Ok(credits) => (
                context.store.keys_set_balance(
                    &id,
                    credits.total,
                    credits.used,
                    credits.remaining,
                    &credits.currency,
                    &credits.by_currency,
                )?,
                None,
            ),
            Err(error) => (
                context.store.keys_set_credits_error(&id, &error.message)?,
                error.http_status,
            ),
        };
        context.publish(&updated);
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
        provider: KeyProvider,
        base: Duration,
        automatic: bool,
    ) -> Result<ApiKey> {
        let updated = match self.check(secret, provider).await {
            // A user-initiated re-check is authoritative; a background sweep
            // must not overrule state that changed while it was probing.
            Ok(()) if automatic => self.store.mark_probe_success_if_still_due(id)?,
            Ok(()) => self.store.mark_probe_success(id)?,
            Err(e) => self.store.mark_probe_failure(id, base, &e)?,
        };
        self.publish_key(&updated);
        Ok(updated)
    }

    /// Unified bulk import + post-import verification pipeline shared by both
    /// `src-tauri` and `orp-cli`:
    /// 1. Insert valid unique keys into SQLite & hydrate in-memory pool.
    /// 2. Refresh provider balance for newly added keys.
    /// 3. If `spec.prune_unauthorized_on_import` (DeepSeek), prune keys from
    ///    this batch whose balance check explicitly returned HTTP 401.
    /// 4. If `spec.supports_claude_probe` (OpenRouter), run Claude access check.
    pub async fn import_and_verify(
        &self,
        raw: &str,
        provider: KeyProvider,
    ) -> Result<BulkImportResult> {
        let mut result = self.store.keys_add_bulk_for(raw, provider)?;
        if let Some(pool) = &self.pool {
            let _ = pool.reload_from_store();
        }
        if result.added.is_empty() {
            return Ok(result);
        }

        let spec = provider_spec(provider);
        let run_id = Uuid::new_v4().to_string();
        let batch_len = result.added.len();
        let total_steps = if spec.supports_claude_probe {
            batch_len * 2
        } else {
            batch_len
        };
        self.progress.on_progress(TaskProgress {
            run_id: run_id.clone(),
            kind: TaskKind::Import,
            provider: Some(provider),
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
                let credits_done = credits_done.clone();
                move || {
                    let c = credits_done.fetch_add(1, Ordering::Relaxed) + 1;
                    progress.on_progress(TaskProgress {
                        run_id: run_id.clone(),
                        kind: TaskKind::Import,
                        provider: Some(provider),
                        phase: TaskPhase::Credits,
                        completed: c.min(total_steps),
                        total: total_steps,
                        phase_completed: c.min(batch_len),
                        phase_total: batch_len,
                        done: !spec.supports_claude_probe && c >= batch_len,
                    });
                }
            })
            .await;

        if let Ok(outcomes) = outcomes {
            if spec.prune_unauthorized_on_import {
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

        if spec.supports_claude_probe && !result.added.is_empty() {
            let claude_total = result.added.len();
            let claude_done = Arc::new(AtomicUsize::new(0));
            let _ = self
                .probe_claude_with_cb(Some(result.added.as_slice()), {
                    let progress = self.progress.clone();
                    let run_id = run_id.clone();
                    let claude_done = claude_done.clone();
                    move || {
                        let c = claude_done.fetch_add(1, Ordering::Relaxed) + 1;
                        let overall = (batch_len + c).min(total_steps);
                        progress.on_progress(TaskProgress {
                            run_id: run_id.clone(),
                            kind: TaskKind::Import,
                            provider: Some(provider),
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
            phase: if spec.supports_claude_probe {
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
                .probe_liveness(id, secret, *provider, base, true)
                .await?;
            if updated.status == KeyStatus::Active
                && provider_spec(updated.provider).supports_claude_probe
            {
                recovered_ids.push(id.clone());
            }
        }

        // Only keys whose balance can have moved: used since the last
        // attempt, never attempted, or not attempted for a while (a top-up on
        // an idle key). Refreshing *every* active key every minute was one
        // HTTP call + one write + one `key:updated` per key per minute.
        let now = chrono::Utc::now();
        let active_ids: Vec<String> = self
            .store
            .keys_list()?
            .into_iter()
            .filter(|key| key.status == KeyStatus::Active)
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

        let run_id = Uuid::new_v4().to_string();
        let single_provider = {
            let first = targets[0].2;
            targets.iter().all(|(_, _, p)| *p == first).then_some(first)
        };
        self.progress.on_progress(TaskProgress {
            run_id: run_id.clone(),
            kind: TaskKind::Probe,
            provider: single_provider,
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
                        .probe_liveness(&id, &secret, provider, base, false)
                        .await?;
                    drop(permit);
                    Ok::<(String, String, KeyProvider), Error>((id, secret, provider))
                }
            })
            .map(|ready| {
                let context = context.clone();
                let cfg = cfg.clone();
                let models = models.clone();
                let progress = self.progress.clone();
                let run_id = run_id.clone();
                let completed_counter = completed_counter.clone();
                async move {
                    let (id, secret, provider) = ready?;
                    let spec = provider_spec(provider);
                    let upstream = spec.upstream_base(&cfg).to_string();
                    let balance_outcome = Self::refresh_one_credits(
                        context.clone(),
                        upstream.clone(),
                        provider,
                        id.clone(),
                        secret.clone(),
                    )
                    .await?;
                    let updated = if spec.supports_claude_probe {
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
                        phase: if spec.supports_claude_probe {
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
            let first = targets[0].2;
            targets.iter().all(|(_, _, p)| *p == first).then_some(first)
        };
        let run_id = Uuid::new_v4().to_string();
        self.progress.on_progress(TaskProgress {
            run_id: run_id.clone(),
            kind: TaskKind::Credits,
            provider: single_provider,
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
                let done_counter = done_counter.clone();
                move || {
                    let c = done_counter.fetch_add(1, Ordering::Relaxed) + 1;
                    progress.on_progress(TaskProgress {
                        run_id: run_id.clone(),
                        kind: TaskKind::Credits,
                        provider: single_provider,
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
            let upstream = provider_spec(provider).upstream_base(&cfg).to_string();
            let on_one_done = on_one_done.clone();
            async move {
                let outcome =
                    Self::refresh_one_credits(context, upstream, provider, id.clone(), secret)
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
            .filter(|(_, _, provider)| provider_spec(*provider).supports_claude_probe)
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
    provider: KeyProvider,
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
    }
}
