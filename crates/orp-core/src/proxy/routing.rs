//! Route resolution, lightweight model peeking, proxy-origin error envelopes,
//! and `notRouted` fallback logging — driven by [`crate::provider`].

use std::borrow::Cow;

use axum::body::Body;
use axum::extract::Request;
use axum::response::Response;
use chrono::Utc;
use http::header::CONTENT_TYPE;
use http::{HeaderValue, Method, StatusCode};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use crate::provider::{
    error_dialect_for_path, gemini_native_tail, is_gemini_stream_path, parse_custom_pool_path,
    provider_spec, route_by_client_path, ApiFormat, CustomPoolRegistry, ErrorDialect,
};
use crate::proxy::headers::{strip_query_key, UpstreamHeaderPolicy};
use crate::proxy::keysource::{KeyCapability, SelectionQuery};
use crate::proxy::server::AppState;
use crate::types::{ErrorKind, KeyProvider, RequestLog, RequestOrigin};
use crate::Config;

const CLAUDE_MODEL_PREFIX: &str = "anthropic/claude-";

#[derive(Deserialize)]
struct ModelHint<'a> {
    #[serde(borrow)]
    model: Option<Cow<'a, str>>,
}

/// Read only the top-level `model` field from a JSON body without building a
/// full `serde_json::Value` tree. The original `Bytes` remain untouched.
pub(crate) fn model_hint_from_body(body: &[u8]) -> Option<String> {
    serde_json::from_slice::<ModelHint<'_>>(body)
        .ok()?
        .model
        .map(Cow::into_owned)
}

pub(crate) fn selection_for_route(provider: KeyProvider, model: Option<&str>) -> SelectionQuery {
    if provider == KeyProvider::OpenRouter && is_claude_model(model) {
        SelectionQuery {
            provider,
            capability: Some(KeyCapability::Claude),
        }
    } else {
        SelectionQuery::provider(provider)
    }
}

fn is_claude_model(model: Option<&str>) -> bool {
    let Some(model) = model else {
        return false;
    };
    let claude_prefix = model
        .get(..CLAUDE_MODEL_PREFIX.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(CLAUDE_MODEL_PREFIX));
    claude_prefix && model.len() > CLAUDE_MODEL_PREFIX.len()
}

pub(crate) struct ResolvedRoute {
    pub url: String,
    pub selection: SelectionQuery,
    pub header_policy: UpstreamHeaderPolicy,
    pub format: ApiFormat,
    pub dialect: ErrorDialect,
    /// Relay incrementally even when the upstream response is not
    /// `text/event-stream` (Gemini `:streamGenerateContent` without
    /// `alt=sse` streams a chunked JSON array).
    pub force_stream: bool,
}

/// Resolve a local client route into its upstream URL, isolated pool query,
/// header policy, and wire format. Provider choice comes strictly from the
/// route prefix — never from the model name.
///
/// Returns `None` when the path is an unknown custom pool slug or an endpoint
/// disabled by that custom pool's `protocolPreset`, so the caller emits a
/// `404 notRouted` in the caller's error dialect.
pub(crate) fn resolve_route(
    config: &Config,
    custom_pools: &CustomPoolRegistry,
    client_path: &str,
    query: Option<&str>,
    model: Option<&str>,
) -> Option<ResolvedRoute> {
    if let Some(route) = route_by_client_path(client_path) {
        let spec = provider_spec(&route.provider)?;
        let base = spec.upstream_base(config);
        return Some(ResolvedRoute {
            url: upstream_url(base, route.upstream_path, query),
            selection: selection_for_route(route.provider.clone(), model),
            header_policy: UpstreamHeaderPolicy::new(
                route.auth_scheme,
                spec.send_openrouter_attribution,
            ),
            format: route.format,
            dialect: route.error_dialect,
            force_stream: false,
        });
    }

    if let Some((slug, format)) = parse_custom_pool_path(client_path) {
        let pool = custom_pools.get(slug)?;
        let resolved = pool.resolve_endpoint(format)?;
        let (url, force_stream) = if format == ApiFormat::GeminiNative {
            let (_, tail) = client_path.strip_prefix("/p/")?.split_once('/')?;
            let native_tail = gemini_native_tail(tail)?;
            let query = strip_query_key(query);
            (
                append_query(&pool.gemini_native_url(native_tail), query.as_deref()),
                is_gemini_stream_path(client_path),
            )
        } else {
            (append_query(&resolved.upstream_url, query), false)
        };
        return Some(ResolvedRoute {
            url,
            selection: SelectionQuery::provider(KeyProvider::Custom(pool.slug.clone())),
            header_policy: UpstreamHeaderPolicy::new(resolved.auth_scheme, false),
            format,
            dialect: resolved.error_dialect,
            force_stream,
        });
    }

    None
}

pub(crate) fn upstream_url(base: &str, path: &str, query: Option<&str>) -> String {
    let base = base.trim_end_matches('/');
    let full = format!("{base}{path}");
    append_query(&full, query)
}

fn append_query(url: &str, query: Option<&str>) -> String {
    match query {
        Some(q) if !q.is_empty() => format!("{url}?{q}"),
        _ => url.to_string(),
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct ErrorTypeNames {
    pub openai: &'static str,
    pub anthropic: &'static str,
}

pub(crate) const UPSTREAM_ERROR: ErrorTypeNames = ErrorTypeNames {
    openai: "upstream_error",
    anthropic: "api_error",
};

pub(crate) const INVALID_REQUEST: ErrorTypeNames = ErrorTypeNames {
    openai: "invalid_request_error",
    anthropic: "invalid_request_error",
};

pub(crate) const AUTHENTICATION_ERROR: ErrorTypeNames = ErrorTypeNames {
    openai: "authentication_error",
    anthropic: "authentication_error",
};

/// Build a proxy-origin JSON error response shaped for the caller's API dialect.
pub(crate) fn error_response(
    status: StatusCode,
    dialect: ErrorDialect,
    types: ErrorTypeNames,
    message: impl Into<String>,
) -> Response {
    let message = message.into();
    let payload = match dialect {
        ErrorDialect::OpenAi => json!({
            "error": {
                "message": message,
                "type": types.openai,
                "code": serde_json::Value::Null,
            }
        }),
        ErrorDialect::Anthropic => json!({
            "type": "error",
            "error": {
                "type": types.anthropic,
                "message": message,
            }
        }),
        ErrorDialect::Google => json!({
            "error": {
                "code": status.as_u16(),
                "message": message,
                "status": google_status_name(status),
            }
        }),
    };
    let mut resp = Response::new(Body::from(payload.to_string()));
    *resp.status_mut() = status;
    resp.headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    resp
}

/// Canonical Google RPC status name for an HTTP status (used by the Gemini
/// error envelope so `google-genai` clients raise the right exception type).
fn google_status_name(status: StatusCode) -> &'static str {
    match status.as_u16() {
        400 | 413 => "INVALID_ARGUMENT",
        401 => "UNAUTHENTICATED",
        403 => "PERMISSION_DENIED",
        404 | 405 => "NOT_FOUND",
        409 => "ABORTED",
        429 => "RESOURCE_EXHAUSTED",
        499 => "CANCELLED",
        501 => "UNIMPLEMENTED",
        503 => "UNAVAILABLE",
        504 => "DEADLINE_EXCEEDED",
        500..=599 => "INTERNAL",
        _ => "UNKNOWN",
    }
}

/// CONTRACT.md §3.1 `notRouted`: record a request the router refused, then
/// answer in the caller's own error dialect.
pub(crate) fn log_not_routed(
    state: &AppState,
    req: &Request,
    client_status: StatusCode,
) -> Response {
    log_not_routed_parts(state, req.method(), req.uri().path(), client_status)
}

pub(crate) fn log_not_routed_parts(
    state: &AppState,
    method: &Method,
    path: &str,
    client_status: StatusCode,
) -> Response {
    let endpoint = path.to_string();
    let method = method.to_string();
    let dialect = error_dialect_for_path(&endpoint);
    let port = state.config.load().port;

    let message = format!(
        "{method} {endpoint} is not a route this proxy serves. Use \
         http://127.0.0.1:{port}/v1 for OpenRouter OpenAI clients, \
         http://127.0.0.1:{port} for OpenRouter Claude clients, \
         http://127.0.0.1:{port}/deepseek/v1 for DeepSeek OpenAI clients, \
         http://127.0.0.1:{port}/deepseek for DeepSeek Anthropic clients, or \
         http://127.0.0.1:{port}/p/<slug>/v1 for configured custom pools."
    );

    tracing::warn!(%method, %endpoint, status = client_status.as_u16(), "request not routed");

    state.observer.on_request(RequestLog {
        id: Uuid::new_v4().to_string(),
        ts: Utc::now(),
        endpoint,
        method,
        model: None,
        key_id: None,
        key_masked: None,
        attempted_key_ids: Vec::new(),
        origin: RequestOrigin::Proxy,
        error_kind: Some(ErrorKind::NotRouted),
        status_code: None,
        client_status: client_status.as_u16(),
        latency_ms: 0,
        total_ms: 0,
        streamed: false,
        prompt_tokens: None,
        completion_tokens: None,
        retry_count: 0,
        error: Some(message.clone()),
    });

    error_response(client_status, dialect, INVALID_REQUEST, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_models_route_to_claude_capability_on_openrouter_only() {
        assert_eq!(
            selection_for_route(KeyProvider::OpenRouter, Some("anthropic/claude-sonnet-4")),
            SelectionQuery::openrouter_claude()
        );
        assert_eq!(
            selection_for_route(KeyProvider::OpenRouter, Some("openai/gpt-4o")),
            SelectionQuery::provider(KeyProvider::OpenRouter)
        );
        // Never cross providers or require Claude capability on DeepSeek.
        assert_eq!(
            selection_for_route(KeyProvider::DeepSeek, Some("anthropic/claude-sonnet-4")),
            SelectionQuery::provider(KeyProvider::DeepSeek)
        );
    }

    #[test]
    fn upstream_url_handles_trailing_slash_and_query() {
        assert_eq!(
            upstream_url("https://openrouter.ai/api/", "/v1/models", Some("limit=5")),
            "https://openrouter.ai/api/v1/models?limit=5"
        );
        assert_eq!(
            upstream_url("https://api.deepseek.com", "/chat/completions", None),
            "https://api.deepseek.com/chat/completions"
        );
    }
}
