//! Upstream model catalogue retrieval for OpenRouter (public) and custom pools
//! (authenticated using Rust-side pool/preset credentials or unauthenticated
//! for local endpoints like Ollama/vLLM).

use std::collections::HashSet;
use std::time::Duration;

use futures::StreamExt;
use serde::Deserialize;
use serde_json::Value;

use crate::keypool::prober::concise_error;
use crate::provider::{ApiFormat, AuthScheme};
use crate::tester::capabilities::should_skip_batch_by_default;
use crate::tester::protocols::{clean_gemini_model_id, looks_like_html, MAX_MODELS_BODY_BYTES};
use crate::types::{CustomPool, CustomPoolProtocolPreset, OpenRouterModel, PoolModelOption};
use crate::{Error, Result};

const MODELS_REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const ANTHROPIC_API_VERSION: &str = "2023-06-01";
const MAX_GEMINI_MODEL_PAGES: usize = 5;

#[derive(Debug, Deserialize)]
struct ModelsResponse {
    data: Vec<OpenRouterModel>,
}

/// Fetch OpenRouter's public model catalogue without sending any pooled API key.
pub async fn list_openrouter_models(
    http: &reqwest::Client,
    upstream_base: &str,
) -> Result<Vec<OpenRouterModel>> {
    let url = format!("{}/v1/models", upstream_base.trim_end_matches('/'));
    let response = http
        .get(url)
        .header("accept", "application/json")
        .timeout(MODELS_REQUEST_TIMEOUT)
        .send()
        .await?
        .error_for_status()?;
    Ok(response.json::<ModelsResponse>().await?.data)
}

fn apply_auth(
    rb: reqwest::RequestBuilder,
    scheme: AuthScheme,
    secret: Option<&str>,
) -> reqwest::RequestBuilder {
    let Some(secret) = secret.map(str::trim).filter(|s| !s.is_empty()) else {
        return rb;
    };
    match scheme {
        AuthScheme::Bearer => rb.header("authorization", format!("Bearer {secret}")),
        AuthScheme::XApiKey => rb.header("x-api-key", secret),
        AuthScheme::GoogApiKey => rb.header("x-goog-api-key", secret),
    }
}

async fn read_bounded_text(resp: reqwest::Response) -> Result<String> {
    let mut buf = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(item) = stream.next().await {
        let chunk = item.map_err(|e| Error::Config(format!("failed reading /models body: {e}")))?;
        if buf.len() + chunk.len() > MAX_MODELS_BODY_BYTES {
            return Err(Error::Config(format!(
                "/models response exceeded maximum size ({MAX_MODELS_BODY_BYTES} bytes)"
            )));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn sort_pool_models(models: &mut [PoolModelOption]) {
    models.sort_by(|a, b| {
        a.skip_by_default
            .cmp(&b.skip_by_default)
            .then_with(|| a.id.to_ascii_lowercase().cmp(&b.id.to_ascii_lowercase()))
    });
}

fn parse_standard_models_json(body: &str) -> Result<Vec<PoolModelOption>> {
    let parsed: Value = serde_json::from_str(body.trim())
        .map_err(|e| Error::Config(format!("invalid JSON from /models: {e}")))?;
    if let Some(err_obj) = parsed.get("error") {
        if !err_obj.is_null() {
            let detail = concise_error(body).unwrap_or_else(|| "upstream returned error".into());
            return Err(Error::Config(detail));
        }
    }
    let items = parsed
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| parsed.get("models").and_then(Value::as_array))
        .or_else(|| parsed.as_array())
        .ok_or_else(|| {
            Error::Config("upstream /models response did not contain a models array".into())
        })?;

    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(raw_id) = item
            .get("id")
            .or_else(|| item.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let id = clean_gemini_model_id(raw_id).to_string();
        if !seen.insert(id.clone()) {
            continue;
        }
        let owned_by = item
            .get("owned_by")
            .or_else(|| item.get("ownedBy"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let skip_by_default = should_skip_batch_by_default(&id, Some(item));
        out.push(PoolModelOption {
            id,
            owned_by,
            skip_by_default,
        });
    }
    sort_pool_models(&mut out);
    Ok(out)
}

async fn fetch_gemini_native_models(
    http: &reqwest::Client,
    pool: &CustomPool,
    secret: Option<&str>,
) -> std::result::Result<Vec<PoolModelOption>, (Option<u16>, String)> {
    let base_url = pool.gemini_native_url("models");
    let mut page_token: Option<String> = None;
    let mut seen = HashSet::new();
    let mut out = Vec::new();

    for _ in 0..MAX_GEMINI_MODEL_PAGES {
        let mut parsed_url = reqwest::Url::parse(&base_url)
            .map_err(|e| (None, format!("invalid models URL: {e}")))?;
        {
            let mut pairs = parsed_url.query_pairs_mut();
            pairs.append_pair("pageSize", "200");
            if let Some(ref token) = page_token {
                pairs.append_pair("pageToken", token);
            }
        }
        let resp = apply_auth(
            http.get(parsed_url)
                .header("accept", "application/json")
                .timeout(MODELS_REQUEST_TIMEOUT),
            AuthScheme::GoogApiKey,
            secret,
        )
        .send()
        .await
        .map_err(|e| (None, format!("could not reach upstream: {e}")))?;

        let status = resp.status();
        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let body = read_bounded_text(resp)
            .await
            .map_err(|e| (Some(status.as_u16()), e.to_string()))?;

        if !status.is_success() {
            let detail = concise_error(&body)
                .or_else(|| status.canonical_reason().map(str::to_string))
                .unwrap_or_else(|| "upstream rejected /models request".into());
            return Err((
                Some(status.as_u16()),
                format!("HTTP {}: {detail}", status.as_u16()),
            ));
        }
        if looks_like_html(content_type.as_deref(), &body) {
            return Err((
                Some(status.as_u16()),
                "HTTP 200 returned HTML instead of JSON model list".into(),
            ));
        }

        let val: Value = serde_json::from_str(body.trim()).map_err(|e| {
            (
                Some(status.as_u16()),
                format!("invalid JSON from /models: {e}"),
            )
        })?;
        if let Some(models) = val.get("models").and_then(Value::as_array) {
            for item in models {
                let Some(raw_name) = item
                    .get("name")
                    .or_else(|| item.get("id"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let id = clean_gemini_model_id(raw_name).to_string();
                if !seen.insert(id.clone()) {
                    continue;
                }
                let supports_generate = item
                    .get("supportedGenerationMethods")
                    .and_then(Value::as_array)
                    .map(|methods| {
                        methods.is_empty()
                            || methods
                                .iter()
                                .filter_map(Value::as_str)
                                .any(|m| m.eq_ignore_ascii_case("generateContent"))
                    })
                    .unwrap_or(true);
                let skip_by_default =
                    !supports_generate || should_skip_batch_by_default(&id, Some(item));
                out.push(PoolModelOption {
                    id,
                    owned_by: Some("google".into()),
                    skip_by_default,
                });
            }
        }

        match val
            .get("nextPageToken")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(next) => page_token = Some(next.to_string()),
            None => break,
        }
    }

    sort_pool_models(&mut out);
    Ok(out)
}

async fn fetch_standard_models(
    http: &reqwest::Client,
    pool: &CustomPool,
    secret: Option<&str>,
) -> std::result::Result<Vec<PoolModelOption>, (Option<u16>, String)> {
    let endpoint = pool.resolve_endpoint(ApiFormat::Models).ok_or_else(|| {
        (
            None,
            "models endpoint is unavailable for this pool".to_string(),
        )
    })?;
    let mut rb = http
        .get(&endpoint.upstream_url)
        .header("accept", "application/json")
        .timeout(MODELS_REQUEST_TIMEOUT);
    if pool.protocol_preset == CustomPoolProtocolPreset::AnthropicCompatible {
        rb = rb.header("anthropic-version", ANTHROPIC_API_VERSION);
    }
    let resp = apply_auth(rb, endpoint.auth_scheme, secret)
        .send()
        .await
        .map_err(|e| (None, format!("could not reach upstream: {e}")))?;

    let status = resp.status();
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let body = read_bounded_text(resp)
        .await
        .map_err(|e| (Some(status.as_u16()), e.to_string()))?;

    if !status.is_success() {
        let detail = concise_error(&body)
            .or_else(|| status.canonical_reason().map(str::to_string))
            .unwrap_or_else(|| "upstream rejected /models request".into());
        return Err((
            Some(status.as_u16()),
            format!("HTTP {}: {detail}", status.as_u16()),
        ));
    }
    if looks_like_html(content_type.as_deref(), &body) {
        return Err((
            Some(status.as_u16()),
            "HTTP 200 returned HTML instead of JSON model list".into(),
        ));
    }

    parse_standard_models_json(&body).map_err(|e| (Some(status.as_u16()), e.to_string()))
}

/// Fetch selectable models for a custom pool from its upstream `/models`
/// endpoint. Tries candidate secrets in order (falling back to the next key on
/// auth/rate-limit errors), or makes an unauthenticated request when `secrets`
/// is empty (e.g. Ollama / public endpoints).
pub async fn list_custom_pool_models(
    http: &reqwest::Client,
    pool: &CustomPool,
    secrets: &[String],
) -> Result<Vec<PoolModelOption>> {
    let candidates: Vec<Option<&str>> = if secrets.is_empty() {
        vec![None]
    } else {
        secrets.iter().map(|s| Some(s.as_str())).collect()
    };

    let use_gemini_native = pool.protocol_preset == CustomPoolProtocolPreset::GeminiNative
        && pool.openai_path_prefix.is_none();

    let mut last_err: Option<String> = None;
    for (idx, secret) in candidates.iter().copied().enumerate() {
        let attempt = if use_gemini_native {
            match fetch_gemini_native_models(http, pool, secret).await {
                Ok(models) => Ok(models),
                Err((Some(404), _)) => fetch_standard_models(http, pool, secret).await,
                Err(err) => Err(err),
            }
        } else {
            fetch_standard_models(http, pool, secret).await
        };

        match attempt {
            Ok(models) => return Ok(models),
            Err((status, msg)) => {
                let try_next =
                    idx + 1 < candidates.len() && matches!(status, Some(401 | 403 | 429));
                last_err = Some(msg);
                if !try_next {
                    break;
                }
            }
        }
    }

    Err(Error::Config(last_err.unwrap_or_else(|| {
        "failed to fetch models from upstream".into()
    })))
}
