//! Liveness probing — CONTRACT.md §2.3.
//!
//! Cooling is only half a mechanism: without something to end it, every key
//! that ever hit a 429 drifts out of the pool permanently. This is the half
//! that brings them back.
//!
//! Two entry points, deliberately distinct:
//!
//! * [`Prober::sweep`] — the background pass. Liveness-probes `cooling` keys
//!   whose cooldown has elapsed, checks Claude access for keys that recover,
//!   then refreshes credits for `active` keys. §2.3 forbids automatically
//!   contacting `dead` or `disabled` keys.
//! * [`Prober::probe`] — the user's explicit "check these again". Includes
//!   `dead` and `disabled`, because a manual re-check is the only route back
//!   from `dead`.
//!
//! Manual probes and background sweeps also refresh each provider's balance
//! endpoint so the Keys table can show the most recent available credit.
//! Claude availability is an OpenRouter-only result: a provider/model denial
//! must not change global pool health.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// How often the background loop re-applies request-log retention.
const RETENTION_PERIOD: Duration = Duration::from_secs(24 * 60 * 60);

use futures::stream::{self, StreamExt};
use serde::Deserialize;
use serde_json::Value;
use tokio::sync::Semaphore;

use crate::proxy::KeyObserver;
use crate::store::{Store, LOG_MAX_ROWS, LOG_RETENTION_DAYS};
use crate::types::{ApiKey, KeyProvider, KeyStatus, OpenRouterModel};
use crate::{Config, Error, Result};

#[derive(Clone)]
pub struct Prober {
    store: Store,
    http: reqwest::Client,
    config: Arc<Config>,
    observer: Arc<dyn KeyObserver>,
}

#[derive(Debug, Deserialize)]
struct ModelsResponse {
    data: Vec<OpenRouterModel>,
}

/// Parsed provider balance payload. The scalar fields retain the default
/// snapshot while `by_currency` preserves every amount the provider returned.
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
/// This is backend-only metadata and is never serialized with [`ApiKey`].
#[derive(Debug, Clone)]
pub struct CreditsRefreshOutcome {
    pub key: ApiKey,
    pub http_status: Option<u16>,
}

#[derive(Clone)]
struct ProbeContext {
    store: Store,
    observer: Arc<dyn KeyObserver>,
    http: reqwest::Client,
    permits: Arc<Semaphore>,
}

fn parse_f64_field(v: Option<&Value>) -> Option<f64> {
    let parsed = match v? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }?;
    parsed.is_finite().then_some(parsed)
}

fn concise_error(body: &str) -> Option<String> {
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

impl Prober {
    pub fn new(
        store: Store,
        http: reqwest::Client,
        config: Arc<Config>,
        observer: Arc<dyn KeyObserver>,
    ) -> Self {
        Self {
            store,
            http,
            config,
            observer,
        }
    }

    /// The cheapest call that still proves a key works: a models listing costs
    /// no tokens and needs no request body, so probing a large pool is free
    /// apart from the round trips.
    async fn check(&self, secret: &str, provider: KeyProvider) -> std::result::Result<(), String> {
        let base = match provider {
            KeyProvider::OpenRouter => &self.config.upstream_base,
            KeyProvider::DeepSeek => &self.config.deepseek_upstream_base,
        };
        let path = match provider {
            KeyProvider::OpenRouter => "/v1/models",
            KeyProvider::DeepSeek => "/models",
        };
        let url = format!("{}{path}", base.trim_end_matches('/'));
        let resp = self
            .http
            .get(&url)
            .header("authorization", format!("Bearer {secret}"))
            .send()
            .await
            .map_err(|e| format!("could not reach the upstream: {e}"))?;

        if resp.status().is_success() {
            Ok(())
        } else {
            // Any non-2xx keeps the key benched. Distinguishing 401 from 429
            // here would duplicate §2.2's table for no gain: the next real
            // request classifies it properly, and this only decides whether to
            // let it back in.
            Err(format!("probe returned {}", resp.status().as_u16()))
        }
    }

    /// Fetch the provider's balance source of truth. Failure is non-fatal; the
    /// UI keeps the previous snapshot (or null) and stores this error as the
    /// most recent attempt.
    async fn fetch_credits(
        http: &reqwest::Client,
        upstream_base: &str,
        provider: KeyProvider,
        secret: &str,
    ) -> std::result::Result<Credits, CreditsFetchFailure> {
        let path = match provider {
            KeyProvider::OpenRouter => "/v1/credits",
            KeyProvider::DeepSeek => "/user/balance",
        };
        let url = format!("{}{path}", upstream_base.trim_end_matches('/'));
        let resp = http
            .get(&url)
            .header("authorization", format!("Bearer {secret}"))
            .header("accept", "application/json")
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
        match provider {
            KeyProvider::OpenRouter => {
                // Response shape:
                // { "data": { "total_credits": …, "total_usage": … } }
                let data = body.get("data").unwrap_or(&body);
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

    /// Make one real, minimal Anthropic Messages request through OpenRouter.
    ///
    /// Unlike `/v1/models`, this proves access to the requested Claude model,
    /// not merely that the credential itself is valid. The one-token ceiling
    /// keeps the paid probe as small as the API allows.
    async fn check_claude(
        http: &reqwest::Client,
        upstream_base: &str,
        secret: &str,
        model: &str,
    ) -> (bool, Option<String>) {
        let url = format!("{}/v1/messages", upstream_base.trim_end_matches('/'));
        let response = http
            .post(&url)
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

        let response = match response {
            Ok(response) => response,
            Err(error) => {
                return (
                    false,
                    Some(format!("could not reach the upstream: {error}")),
                );
            }
        };
        let status = response.status();
        let body = match response.text().await {
            Ok(body) => body,
            Err(error) => {
                return (
                    false,
                    Some(format!("Claude probe response ended unexpectedly: {error}")),
                );
            }
        };

        if status.is_success() {
            (true, None)
        } else {
            let detail = concise_error(&body)
                .or_else(|| status.canonical_reason().map(str::to_string))
                .unwrap_or_else(|| "upstream rejected the request".to_string());
            (false, Some(format!("HTTP {}: {detail}", status.as_u16())))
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
        context.observer.on_key_updated(updated.clone());
        Ok(CreditsRefreshOutcome {
            key: updated,
            http_status,
        })
    }

    async fn probe_one_claude(
        context: ProbeContext,
        upstream: String,
        model: String,
        id: String,
        secret: String,
    ) -> Result<ApiKey> {
        let (usable, error) = {
            let _permit = context
                .permits
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| Error::Config("probe concurrency limiter closed".into()))?;
            Self::check_claude(&context.http, &upstream, &secret, &model).await
        };
        let updated =
            context
                .store
                .keys_set_claude_status(&id, &model, usable, error.as_deref())?;
        context.observer.on_key_updated(updated.clone());
        Ok(updated)
    }

    /// Fetch the upstream model catalogue without exposing a key to the UI.
    ///
    /// OpenRouter's model catalogue is public, so this intentionally sends no
    /// `Authorization` header. The frontend receives only model metadata and
    /// applies the Claude-id regex used by the settings picker.
    pub async fn list_models(&self) -> Result<Vec<OpenRouterModel>> {
        let url = format!(
            "{}/v1/models",
            self.config.upstream_base.trim_end_matches('/')
        );
        let response = self
            .http
            .get(url)
            .header("accept", "application/json")
            .timeout(Duration::from_secs(20))
            .send()
            .await?
            .error_for_status()?;
        Ok(response.json::<ModelsResponse>().await?.data)
    }

    /// Liveness only — status transitions, no credits. Credits are refreshed
    /// separately with bounded concurrency (`credits_concurrency`).
    async fn probe_liveness(
        &self,
        id: &str,
        secret: &str,
        provider: KeyProvider,
        base: Duration,
    ) -> Result<ApiKey> {
        let updated = match self.check(secret, provider).await {
            Ok(()) => self.store.mark_probe_success(id)?,
            Err(e) => self.store.mark_probe_failure(id, base, &e)?,
        };
        self.observer.on_key_updated(updated.clone());
        Ok(updated)
    }

    /// One background pass.
    ///
    /// Cooling keys whose deadline elapsed are probed sequentially for
    /// liveness. Afterwards every active key gets a credits refresh with the
    /// configured concurrency, which keeps the Keys table current without a
    /// manual "probe all". Dead, disabled, and still-cooling keys are excluded
    /// from the periodic credits request.
    ///
    /// Returns how many cooling keys received a liveness probe.
    pub async fn sweep(&self) -> Result<usize> {
        let due = self.store.keys_due_for_probe()?;
        let base = Duration::from_secs(self.config.cooldown_server_error_secs);
        let mut recovered_ids = Vec::new();
        for (id, secret, provider) in &due {
            let updated = self.probe_liveness(id, secret, *provider, base).await?;
            if updated.status == KeyStatus::Active && updated.provider == KeyProvider::OpenRouter {
                recovered_ids.push(id.clone());
            }
        }

        // Re-read after liveness probes so a key recovered above participates
        // in this same credits cycle. Explicitly parked or dead keys stay
        // untouched; a background balance check must not override user intent
        // or keep sending credentials already judged invalid.
        let active_ids: Vec<String> = self
            .store
            .keys_list()?
            .into_iter()
            .filter(|key| key.status == KeyStatus::Active)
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

    /// The `keys_probe` command. `None` means every key.
    ///
    /// Liveness checks stay sequential (hammering `/v1/models` is how you
    /// become rate limited). As each liveness result arrives, that key enters
    /// a bounded credits → Claude pipeline instead of waiting for the entire
    /// liveness phase to finish first. One shared semaphore caps all upstream
    /// work at `credits_concurrency`.
    pub async fn probe(&self, ids: Option<&[String]>) -> Result<Vec<ApiKey>> {
        let targets = self.store.keys_for_manual_probe(ids)?;
        if targets.is_empty() {
            return Ok(Vec::new());
        }

        let base = Duration::from_secs(self.config.cooldown_server_error_secs);
        let order: Vec<String> = targets.iter().map(|(id, _, _)| id.clone()).collect();
        let concurrency = self.config.credits_concurrency.max(1) as usize;
        let permits = Arc::new(Semaphore::new(concurrency));
        let context = ProbeContext {
            store: self.store.clone(),
            observer: self.observer.clone(),
            http: self.http.clone(),
            permits: permits.clone(),
        };
        let openrouter_upstream = self.config.upstream_base.clone();
        let deepseek_upstream = self.config.deepseek_upstream_base.clone();
        let model = self.config.claude_probe_model.clone();
        let liveness_prober = self.clone();
        let liveness_permits = permits.clone();

        let results: Vec<Result<(String, ApiKey)>> = stream::iter(targets)
            // `then` is intentionally sequential: only one liveness request is
            // introduced at a time. `buffer_unordered` below keeps completed
            // keys moving through their credits/Claude work concurrently.
            .then(move |(id, secret, provider)| {
                let permits = liveness_permits.clone();
                let prober = liveness_prober.clone();
                async move {
                    let permit = permits
                        .acquire_owned()
                        .await
                        .map_err(|_| Error::Config("probe concurrency limiter closed".into()))?;
                    prober.probe_liveness(&id, &secret, provider, base).await?;
                    drop(permit);
                    Ok::<(String, String, KeyProvider), Error>((id, secret, provider))
                }
            })
            .map(|ready| {
                let context = context.clone();
                let openrouter_upstream = openrouter_upstream.clone();
                let deepseek_upstream = deepseek_upstream.clone();
                let model = model.clone();
                async move {
                    let (id, secret, provider) = ready?;
                    let upstream = match provider {
                        KeyProvider::OpenRouter => openrouter_upstream,
                        KeyProvider::DeepSeek => deepseek_upstream,
                    };
                    let balance_outcome = Self::refresh_one_credits(
                        context.clone(),
                        upstream.clone(),
                        provider,
                        id.clone(),
                        secret.clone(),
                    )
                    .await?;
                    let updated = if provider == KeyProvider::OpenRouter {
                        Self::probe_one_claude(context, upstream, model, id.clone(), secret).await?
                    } else {
                        balance_outcome.key
                    };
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

    /// Fetch and store the provider balance for the given keys **without**
    /// changing status. Used after bulk import, after manual probes, and by the
    /// periodic background sweep.
    ///
    /// Parallelism is capped by `Config::credits_concurrency` (default 10).
    /// `None` means every key; `Some(&[])` means none (same rule as `probe`).
    /// Emits `key:updated` after every completed attempt so the UI paints a new
    /// snapshot or a refresh failure as soon as it arrives.
    pub async fn refresh_credits(&self, ids: Option<&[String]>) -> Result<Vec<ApiKey>> {
        Ok(self
            .refresh_credits_detailed(ids)
            .await?
            .into_iter()
            .map(|outcome| outcome.key)
            .collect())
    }

    /// Detailed form used by import validation, where an explicit HTTP 401
    /// must remain distinguishable from transport failures and other statuses.
    pub async fn refresh_credits_detailed(
        &self,
        ids: Option<&[String]>,
    ) -> Result<Vec<CreditsRefreshOutcome>> {
        let targets = self.store.keys_for_manual_probe(ids)?;
        if targets.is_empty() {
            return Ok(Vec::new());
        }

        let order: Vec<String> = targets.iter().map(|(id, _, _)| id.clone()).collect();
        let concurrency = self.config.credits_concurrency.max(1) as usize;
        let openrouter_upstream = self.config.upstream_base.clone();
        let deepseek_upstream = self.config.deepseek_upstream_base.clone();
        let permits = Arc::new(Semaphore::new(concurrency));
        let context = ProbeContext {
            store: self.store.clone(),
            observer: self.observer.clone(),
            http: self.http.clone(),
            permits,
        };

        // buffer_unordered completes out of order; reassemble with `order`.
        let results: Vec<(String, Result<CreditsRefreshOutcome>)> = stream::iter(targets)
            .map(|(id, secret, provider)| {
                let context = context.clone();
                let upstream = match provider {
                    KeyProvider::OpenRouter => openrouter_upstream.clone(),
                    KeyProvider::DeepSeek => deepseek_upstream.clone(),
                };
                async move {
                    let outcome =
                        Self::refresh_one_credits(context, upstream, provider, id.clone(), secret)
                            .await;
                    (id, outcome)
                }
            })
            .buffer_unordered(concurrency)
            .collect()
            .await;

        let mut by_id: std::collections::HashMap<String, CreditsRefreshOutcome> =
            std::collections::HashMap::with_capacity(results.len());
        for (id, res) in results {
            by_id.insert(id, res?);
        }

        let mut out = Vec::with_capacity(order.len());
        for id in order {
            if let Some(outcome) = by_id.remove(&id) {
                out.push(outcome);
            }
        }
        Ok(out)
    }

    /// Test Claude access without changing global key health.
    ///
    /// Called after import, during an explicit manual probe, and when a
    /// cooling key recovers. It is intentionally absent from the periodic
    /// active-key credits refresh because every call is a paid model request.
    pub async fn probe_claude(&self, ids: Option<&[String]>) -> Result<Vec<ApiKey>> {
        let targets: Vec<(String, String, KeyProvider)> = self
            .store
            .keys_for_manual_probe(ids)?
            .into_iter()
            .filter(|(_, _, provider)| *provider == KeyProvider::OpenRouter)
            .collect();
        if targets.is_empty() {
            return Ok(Vec::new());
        }

        let order: Vec<String> = targets.iter().map(|(id, _, _)| id.clone()).collect();
        let concurrency = self.config.credits_concurrency.max(1) as usize;
        let upstream = self.config.upstream_base.clone();
        let model = self.config.claude_probe_model.clone();
        let permits = Arc::new(Semaphore::new(concurrency));
        let context = ProbeContext {
            store: self.store.clone(),
            observer: self.observer.clone(),
            http: self.http.clone(),
            permits,
        };

        let results: Vec<Result<(String, ApiKey)>> = stream::iter(targets)
            .map(|(id, secret, _provider)| {
                let context = context.clone();
                let upstream = upstream.clone();
                let model = model.clone();
                async move {
                    let updated =
                        Self::probe_one_claude(context, upstream, model, id.clone(), secret)
                            .await?;
                    Ok((id, updated))
                }
            })
            .buffer_unordered(concurrency)
            .collect::<Vec<Result<(String, ApiKey)>>>()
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

    /// Run [`Prober::sweep`] on a timer until the process ends.
    ///
    /// Spawning this is fine and is not what §2.2's `tokio::spawn` ban is
    /// about: that ban protects the ownership chain from a client's connection
    /// to the upstream response body. Nothing here touches a proxied request.
    pub async fn run_forever(self) {
        let period = Duration::from_secs(self.config.probe_interval_secs.max(1));
        let mut ticker = tokio::time::interval(period);
        // A large pool can take longer than one period to refresh. Do not burst
        // through accumulated ticks afterwards and hammer either provider.
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // The first tick fires immediately; skipping it avoids a probe storm
        // at startup when a restart has just reloaded a pool of cooling keys.
        ticker.tick().await;
        // Retention runs here so a proxy that stays up for months keeps its
        // request log bounded; `Store::open` already pruned once at startup.
        let mut last_prune = Instant::now();
        loop {
            ticker.tick().await;
            if last_prune.elapsed() >= RETENTION_PERIOD {
                if let Err(e) = self.store.prune_requests(
                    chrono::Utc::now() - chrono::Duration::days(LOG_RETENTION_DAYS),
                    LOG_MAX_ROWS,
                ) {
                    tracing::error!(error = %e, "request-log retention prune failed");
                }
                last_prune = Instant::now();
            }
            if let Err(e) = self.sweep().await {
                tracing::error!(error = %e, "probe sweep failed");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{concise_error, parse_f64_field};
    use crate::store::{probe_backoff, MAX_PROBE_BACKOFF};
    use serde_json::json;
    use std::time::Duration;

    #[test]
    fn backoff_doubles_from_the_base() {
        let base = Duration::from_secs(15);
        assert_eq!(probe_backoff(base, 1), Duration::from_secs(15));
        assert_eq!(probe_backoff(base, 2), Duration::from_secs(30));
        assert_eq!(probe_backoff(base, 3), Duration::from_secs(60));
        assert_eq!(probe_backoff(base, 4), Duration::from_secs(120));
    }

    #[test]
    fn backoff_is_capped_at_thirty_minutes() {
        let base = Duration::from_secs(15);
        assert_eq!(probe_backoff(base, 12), MAX_PROBE_BACKOFF);
        // And stays capped rather than overflowing into something absurd.
        assert_eq!(probe_backoff(base, 64), MAX_PROBE_BACKOFF);
        assert_eq!(probe_backoff(base, u32::MAX), MAX_PROBE_BACKOFF);
    }

    #[test]
    fn a_huge_base_is_still_capped() {
        assert_eq!(
            probe_backoff(Duration::from_secs(u64::MAX), 1),
            MAX_PROBE_BACKOFF
        );
    }

    #[test]
    fn credits_fields_parse_numbers_and_strings() {
        assert_eq!(parse_f64_field(Some(&json!(100.5))), Some(100.5));
        assert_eq!(parse_f64_field(Some(&json!("26.74"))), Some(26.74));
        assert_eq!(parse_f64_field(Some(&json!(null))), None);
        assert_eq!(parse_f64_field(None), None);
        assert_eq!(parse_f64_field(Some(&json!("NaN"))), None);
    }

    #[test]
    fn claude_error_prefers_the_structured_message_and_flattens_it() {
        assert_eq!(
            concise_error(r#"{"error":{"message":"model access\nnot available"}}"#).as_deref(),
            Some("model access not available")
        );
        assert_eq!(concise_error("{}"), None);
        assert_eq!(concise_error("not json"), None);
    }
}
