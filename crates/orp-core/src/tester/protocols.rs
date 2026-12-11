//! Dedicated HTTP client, auto-detection, streaming single-model probe, and
//! live streaming chat across OpenAI Chat, OpenAI Responses, Anthropic Messages,
//! and Google Gemini Native (`CONTRACT.md` §3.4).

use std::collections::{BTreeMap, HashSet};
use std::error::Error as StdError;
use std::fmt;
use std::time::{Duration, Instant};

use chrono::{Datelike, Utc};
use futures::StreamExt;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::redirect::Policy;
use serde_json::{json, Value};
use tokio::sync::watch;

use super::capabilities::{
    extract_supported_protocols_from_metadata, infer_capabilities, should_skip_batch_by_default,
};
use super::parser::extract_host;
use super::{
    BalanceSnapshot, ChatMessage, ChatRole, ChatStreamEvent, DetectedEndpoint, DiscoveredModel,
    ProbeErrorCategory, ProbeModelResult, ProbeModelStatus, ProbeProfile, ProtocolDetection,
    ProtocolDetectionStatus, ProtocolKind, ReasoningEffort, SecretString,
};
use crate::{Error, Result};

/// Maximum response body sizes (`CONTRACT.md` §3.4.4).
pub const MAX_MODELS_BODY_BYTES: usize = 8 * 1024 * 1024; // 8 MiB
pub const MAX_ERROR_BODY_BYTES: usize = 64 * 1024; // 64 KiB
pub const MAX_STREAM_BUFFER_BYTES: usize = 1024 * 1024; // 1 MiB

pub const PROBE_TOTAL_TIMEOUT: Duration = Duration::from_secs(30);
const DETECT_REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const BALANCE_REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
const ANTHROPIC_VERSION: &str = "2023-06-01";
const MAX_GEMINI_PAGES: usize = 20;

#[derive(Debug)]
struct RedirectBlockedError(String);

impl fmt::Display for RedirectBlockedError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl StdError for RedirectBlockedError {}

/// Build the dedicated `tester_http` client (`CONTRACT.md` §3.4.4).
///
/// - `connect_timeout = 10s`, `read_timeout = 15s`, no global total timeout
///   (per-probe 30s timeout is enforced via `tokio::time::timeout`).
/// - Always sends `Accept-Encoding: identity` and `Cache-Control: no-store`.
/// - Allows at most 2 redirects strictly on the identical host without
///   `https -> http` downgrade; blocks cross-host redirects to prevent API key
///   leakage (`ProbeErrorCategory::RedirectBlocked`).
pub fn build_tester_http_client() -> Result<reqwest::Client> {
    let mut default_headers = HeaderMap::new();
    default_headers.insert(
        HeaderName::from_static("accept-encoding"),
        HeaderValue::from_static("identity"),
    );
    default_headers.insert(
        HeaderName::from_static("cache-control"),
        HeaderValue::from_static("no-store"),
    );

    let redirect_policy = Policy::custom(|attempt| {
        if attempt.previous().len() > 2 {
            return attempt.error(RedirectBlockedError("too many redirects (max 2)".into()));
        }
        let next = attempt.url();
        if !matches!(next.scheme(), "http" | "https") {
            let scheme = next.scheme().to_string();
            return attempt.error(RedirectBlockedError(format!(
                "redirect to unsupported scheme `{scheme}` blocked"
            )));
        }
        if let Some(prev) = attempt.previous().last() {
            if prev.scheme() == "https" && next.scheme() == "http" {
                return attempt.error(RedirectBlockedError(
                    "redirect downgrading https to http blocked".into(),
                ));
            }
            let prev_host = prev.host_str().map(str::to_ascii_lowercase);
            let next_host = next.host_str().map(str::to_ascii_lowercase);
            if prev_host != next_host {
                return attempt.error(RedirectBlockedError(
                    "cross-host redirect blocked to protect API credentials".into(),
                ));
            }
            // Same scheme must stay on the same port as well (prevents loopback port hops).
            if prev.scheme() == next.scheme()
                && prev.port_or_known_default() != next.port_or_known_default()
            {
                return attempt.error(RedirectBlockedError(
                    "cross-port redirect blocked to protect API credentials".into(),
                ));
            }
        }
        attempt.follow()
    });

    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(15))
        .default_headers(default_headers)
        .redirect(redirect_policy)
        .build()
        .map_err(|e| Error::Config(format!("could not build the tester HTTP client: {e}")))
}

/// Validate that a base URL uses `http://` or `https://` and has a host.
/// Explicitly allows loopback (`127.0.0.1`, `localhost`, `[::1]`) and LAN IPs.
pub fn validate_http_url(raw: &str) -> Result<reqwest::Url> {
    let trimmed = raw.trim();
    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|e| Error::Config(format!("invalid endpoint URL: {e}")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(Error::Config(format!(
            "unsupported URL scheme `{}`: only http and https are allowed",
            parsed.scheme()
        )));
    }
    if parsed.host_str().is_none() {
        return Err(Error::Config("endpoint URL is missing a host".into()));
    }
    Ok(parsed)
}

/// Strip query parameters, fragment, and userinfo from a URL before logging or
/// returning it in `endpointUrl` / `errorDetail` (`CONTRACT.md` §3.4.4).
pub(crate) fn sanitize_url_for_display(url: &str) -> String {
    match reqwest::Url::parse(url) {
        Ok(mut parsed) => {
            parsed.set_query(None);
            parsed.set_fragment(None);
            let _ = parsed.set_username("");
            let _ = parsed.set_password(None);
            parsed.to_string()
        }
        Err(_) => url
            .split('#')
            .next()
            .unwrap_or(url)
            .split('?')
            .next()
            .unwrap_or(url)
            .to_string(),
    }
}

/// Defense-in-depth scrub ensuring neither plaintext nor URL-encoded secrets
/// nor `?key=...` query parameters ever appear in errors or returned headers.
pub(crate) fn scrub_secret(text: &str, secret: Option<&SecretString>) -> String {
    let mut out = strip_query_key_param(text);
    let Some(secret) = secret else {
        return out;
    };
    let raw = secret.expose();
    if raw.is_empty() {
        return out;
    }
    out = out.replace(raw, "[REDACTED]");
    if let Some(encoded) = percent_encode_query_value(raw) {
        if encoded != raw && !encoded.is_empty() {
            out = out.replace(&encoded, "[REDACTED]");
            let lower_enc = encoded.to_ascii_lowercase();
            if lower_enc != encoded {
                out = out.replace(&lower_enc, "[REDACTED]");
            }
        }
    }
    out
}

fn percent_encode_query_value(raw: &str) -> Option<String> {
    let mut url = reqwest::Url::parse("http://localhost/").ok()?;
    url.query_pairs_mut().append_pair("k", raw);
    url.query()
        .and_then(|q| q.strip_prefix("k="))
        .map(ToString::to_string)
}

/// Remove `?key=<val>` / `&key=<val>` query segments from arbitrary text so
/// legacy Gemini `?key=` fallbacks can never leak into `errorDetail` or logs.
fn strip_query_key_param(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(pos) = find_query_key_marker(rest) {
        out.push_str(&rest[..pos]);
        let after_marker = &rest[pos + 5..]; // skip "?key=" or "&key="
        let val_end = after_marker
            .find(|c: char| {
                c.is_whitespace()
                    || matches!(c, '&' | '#' | '"' | '\'' | ')' | ']' | '}' | '>' | ',')
            })
            .unwrap_or(after_marker.len());
        let trailing = &after_marker[val_end..];
        if rest.as_bytes()[pos] == b'?' && trailing.starts_with('&') {
            out.push('?');
            rest = &trailing[1..];
        } else {
            rest = trailing;
        }
    }
    out.push_str(rest);
    out
}

fn find_query_key_marker(s: &str) -> Option<usize> {
    let bytes = s.as_bytes();
    if bytes.len() < 5 {
        return None;
    }
    (0..=bytes.len() - 5).find(|&i| {
        (bytes[i] == b'?' || bytes[i] == b'&')
            && bytes[i + 1].eq_ignore_ascii_case(&b'k')
            && bytes[i + 2].eq_ignore_ascii_case(&b'e')
            && bytes[i + 3].eq_ignore_ascii_case(&b'y')
            && bytes[i + 4] == b'='
    })
}

/// Format a [`reqwest::Error`] without ever exposing query parameters (such as
/// Gemini `?key=...`) or raw/percent-encoded API keys (`CONTRACT.md` §3.4.4).
pub(crate) fn format_reqwest_error(err: reqwest::Error, secret: Option<&SecretString>) -> String {
    let sanitized_url = err.url().map(|u| sanitize_url_for_display(u.as_str()));
    let stripped = err.without_url();
    let msg = match sanitized_url {
        Some(url) => format!("{stripped} (for {url})"),
        None => stripped.to_string(),
    };
    scrub_secret(&msg, secret)
}

fn is_redirect_blocked_error(err: &reqwest::Error) -> bool {
    if err.is_redirect() {
        return true;
    }
    let mut cur: Option<&(dyn StdError + 'static)> = err.source();
    while let Some(source) = cur {
        if source.downcast_ref::<RedirectBlockedError>().is_some() {
            return true;
        }
        cur = source.source();
    }
    false
}

/// Normalize a user-provided base URL (when `raw_url_mode == false`).
pub(crate) fn normalize_base_url(base_url: &str, raw_url_mode: bool) -> String {
    let trimmed = base_url.trim();
    if raw_url_mode {
        return trimmed.trim_end_matches('#').to_string();
    }
    let stripped = trimmed
        .split('#')
        .next()
        .unwrap_or(trimmed)
        .split('?')
        .next()
        .unwrap_or(trimmed);
    let mut s = stripped.to_string();
    while s.ends_with('/') && !s.ends_with("://") {
        s.pop();
    }
    s
}

fn has_version_suffix(base: &str) -> bool {
    let lower = base.to_ascii_lowercase();
    for v in ["/v1", "/v1beta", "/v2", "/v3", "/v4"] {
        if lower.ends_with(v) {
            return true;
        }
    }
    false
}

fn strip_version_suffix(base: &str) -> &str {
    let lower = base.to_ascii_lowercase();
    for v in ["/v1beta", "/v1", "/v2", "/v3", "/v4"] {
        if lower.ends_with(v) {
            return &base[..base.len() - v.len()];
        }
    }
    base
}

fn openai_v1_base(base: &str, raw_url_mode: bool) -> String {
    let b = base.trim_end_matches('/');
    if raw_url_mode || has_version_suffix(b) {
        b.to_string()
    } else {
        format!("{b}/v1")
    }
}

pub(crate) fn clean_gemini_model_id(model_id: &str) -> &str {
    model_id.strip_prefix("models/").unwrap_or(model_id)
}

pub(crate) fn build_models_url(base: &str, raw_url_mode: bool, protocol: ProtocolKind) -> String {
    let b = base.trim_end_matches('/');
    match protocol {
        ProtocolKind::OpenAiChat | ProtocolKind::OpenAiResponses => {
            format!("{}/models", openai_v1_base(b, raw_url_mode))
        }
        ProtocolKind::AnthropicMessages => {
            if raw_url_mode || b.to_ascii_lowercase().ends_with("/v1") {
                format!("{b}/models")
            } else {
                format!("{b}/v1/models")
            }
        }
        ProtocolKind::GeminiNative => {
            if raw_url_mode || b.to_ascii_lowercase().ends_with("/v1beta") {
                format!("{b}/models")
            } else {
                format!("{}/v1beta/models", strip_version_suffix(b))
            }
        }
    }
}

pub(crate) fn build_protocol_endpoint_url(
    base: &str,
    raw_url_mode: bool,
    protocol: ProtocolKind,
    model_id: &str,
    streaming: bool,
) -> String {
    let b = base.trim_end_matches('/');
    let lower = b.to_ascii_lowercase();
    match protocol {
        ProtocolKind::OpenAiChat => {
            if raw_url_mode {
                if lower.ends_with("/chat/completions") {
                    b.to_string()
                } else {
                    format!("{b}/chat/completions")
                }
            } else {
                format!("{}/chat/completions", openai_v1_base(b, false))
            }
        }
        ProtocolKind::OpenAiResponses => {
            if raw_url_mode {
                if lower.ends_with("/responses") {
                    b.to_string()
                } else {
                    format!("{b}/responses")
                }
            } else {
                format!("{}/responses", openai_v1_base(b, false))
            }
        }
        ProtocolKind::AnthropicMessages => {
            if raw_url_mode {
                if lower.ends_with("/messages") {
                    b.to_string()
                } else {
                    format!("{b}/messages")
                }
            } else if lower.ends_with("/v1") {
                format!("{b}/messages")
            } else {
                format!("{b}/v1/messages")
            }
        }
        ProtocolKind::GeminiNative => {
            let clean_model = clean_gemini_model_id(model_id);
            let action = if streaming {
                "streamGenerateContent?alt=sse"
            } else {
                "generateContent"
            };
            if raw_url_mode {
                if lower.contains(":generatecontent") || lower.contains(":streamgeneratecontent") {
                    b.to_string()
                } else {
                    format!("{b}/models/{clean_model}:{action}")
                }
            } else if lower.ends_with("/v1beta") {
                format!("{b}/models/{clean_model}:{action}")
            } else {
                format!(
                    "{}/v1beta/models/{clean_model}:{action}",
                    strip_version_suffix(b)
                )
            }
        }
    }
}

pub(crate) fn apply_protocol_auth(
    rb: reqwest::RequestBuilder,
    protocol: ProtocolKind,
    secret: Option<&SecretString>,
) -> reqwest::RequestBuilder {
    let rb = rb
        .header("accept-encoding", "identity")
        .header("cache-control", "no-store");
    let rb = match protocol {
        ProtocolKind::AnthropicMessages => rb.header("anthropic-version", ANTHROPIC_VERSION),
        _ => rb,
    };
    let Some(secret) = secret.filter(|s| !s.is_empty()) else {
        return rb;
    };
    match protocol {
        ProtocolKind::OpenAiChat | ProtocolKind::OpenAiResponses => {
            rb.header("authorization", format!("Bearer {}", secret.expose()))
        }
        ProtocolKind::AnthropicMessages => rb.header("x-api-key", secret.expose()),
        ProtocolKind::GeminiNative => rb.header("x-goog-api-key", secret.expose()),
    }
}

/// Sanitize upstream response headers so credentials/cookies never leak.
pub(crate) fn collect_sanitized_headers(
    headers: &HeaderMap,
    secret: Option<&SecretString>,
) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for (name, val) in headers {
        let key = name.as_str().to_ascii_lowercase();
        if matches!(
            key.as_str(),
            "authorization"
                | "set-cookie"
                | "cookie"
                | "x-api-key"
                | "x-goog-api-key"
                | "proxy-authorization"
        ) {
            continue;
        }
        let keep = matches!(
            key.as_str(),
            "content-type"
                | "server"
                | "cf-ray"
                | "cf-mitigated"
                | "date"
                | "via"
                | "retry-after"
                | "x-request-id"
                | "request-id"
                | "openai-version"
                | "openai-organization"
                | "openai-processing-ms"
                | "anthropic-organization-id"
        ) || key.starts_with("x-ratelimit-")
            || key.starts_with("anthropic-ratelimit-")
            || key.starts_with("x-oneapi-")
            || key.starts_with("x-newapi-")
            || key.starts_with("x-relay-");
        if keep {
            if let Ok(text) = val.to_str() {
                out.insert(key, scrub_secret(text, secret));
            }
        }
    }
    out
}

pub(crate) fn looks_like_html(content_type: Option<&str>, body: &str) -> bool {
    if let Some(ct) = content_type {
        if ct.to_ascii_lowercase().contains("text/html") {
            return true;
        }
    }
    let trimmed = body.trim_start().to_ascii_lowercase();
    trimmed.starts_with("<!doctype html")
        || trimmed.starts_with("<html")
        || trimmed.starts_with("<head")
        || (trimmed.starts_with('<') && trimmed.contains("</html>"))
}

pub(crate) fn extract_concise_error_detail(body: &str, status: Option<u16>) -> String {
    if let Ok(val) = serde_json::from_str::<Value>(body.trim()) {
        let msg = val
            .pointer("/error/message")
            .or_else(|| val.pointer("/error/msg"))
            .or_else(|| val.get("message"))
            .or_else(|| val.get("detail"))
            .or_else(|| val.get("error").filter(|v| v.is_string()))
            .and_then(Value::as_str);
        if let Some(m) = msg {
            let compact: String = m.split_whitespace().collect::<Vec<_>>().join(" ");
            if !compact.is_empty() {
                return truncate_chars(&compact, 280);
            }
        }
    }

    let compact: String = body.split_whitespace().collect::<Vec<_>>().join(" ");
    if !compact.is_empty() {
        return truncate_chars(&compact, 240);
    }

    match status {
        Some(code) => format!("HTTP {code}"),
        None => "upstream request failed".into(),
    }
}

pub(crate) fn truncate_chars(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        text.to_string()
    } else {
        let mut s: String = text.chars().take(max_chars).collect();
        s.push('…');
        s
    }
}

/// Classify an HTTP error response into one of the 11 contract categories.
pub(crate) fn classify_http_error(
    status: u16,
    headers: &HeaderMap,
    body: &str,
) -> ProbeErrorCategory {
    let content_type = headers.get("content-type").and_then(|v| v.to_str().ok());
    let lower = body.to_ascii_lowercase();
    let is_html = looks_like_html(content_type, body);
    let has_cf_header = headers.contains_key("cf-ray") || headers.contains_key("cf-mitigated");
    let has_waf_signature = lower.contains("cloudflare")
        || lower.contains("just a moment")
        || lower.contains("attention required")
        || lower.contains("cf-browser-verification")
        || lower.contains("enable javascript and cookies")
        || lower.contains("access denied") && is_html
        || lower.contains("waf");

    if (status == 403 || status == 503 || status == 429)
        && (has_waf_signature || (has_cf_header && is_html))
    {
        return ProbeErrorCategory::WafBlocked;
    }

    match status {
        401 => ProbeErrorCategory::AuthInvalid,
        402 => ProbeErrorCategory::PermissionOrQuota,
        429 => ProbeErrorCategory::RateLimited,
        403 => {
            if lower.contains("invalid api key")
                || lower.contains("api key not valid")
                || lower.contains("api_key_invalid")
                || lower.contains("incorrect api key")
                || lower.contains("authentication")
                || lower.contains("unauthorized")
            {
                ProbeErrorCategory::AuthInvalid
            } else {
                ProbeErrorCategory::PermissionOrQuota
            }
        }
        404 => {
            if lower.contains("model")
                || lower.contains("does not exist")
                || lower.contains("not_found")
                || lower.contains("no available channel")
                || lower.contains("无可用渠道")
            {
                ProbeErrorCategory::ModelNotFound
            } else {
                ProbeErrorCategory::WrongPathOrProtocol
            }
        }
        405 => ProbeErrorCategory::WrongPathOrProtocol,
        400 | 422 => {
            if lower.contains("model_not_found")
                || lower.contains("does not exist")
                || lower.contains("unknown model")
                || lower.contains("invalid model")
                || lower.contains("no available channel")
                || lower.contains("无可用渠道")
            {
                ProbeErrorCategory::ModelNotFound
            } else {
                ProbeErrorCategory::ParamOrProtocolMismatch
            }
        }
        500..=599 => {
            if is_html && has_waf_signature {
                ProbeErrorCategory::WafBlocked
            } else {
                ProbeErrorCategory::UpstreamError
            }
        }
        _ => {
            if is_html {
                ProbeErrorCategory::NonJsonHtml
            } else {
                ProbeErrorCategory::UpstreamError
            }
        }
    }
}

pub(crate) fn classify_reqwest_error(err: &reqwest::Error) -> ProbeErrorCategory {
    if is_redirect_blocked_error(err) {
        ProbeErrorCategory::RedirectBlocked
    } else {
        ProbeErrorCategory::NetworkOrTls
    }
}

/// Read an HTTP response body up to `cap` bytes. When `fail_on_exceed` is true
/// (e.g. 8 MiB models list), exceeding `cap` returns an error; otherwise it
/// stops reading cleanly (e.g. 64 KiB error bodies).
pub(crate) async fn read_bounded_bytes(
    resp: reqwest::Response,
    cap: usize,
    fail_on_exceed: bool,
    mut cancel: Option<&mut watch::Receiver<bool>>,
) -> std::result::Result<Vec<u8>, (ProbeErrorCategory, String)> {
    let mut buf = Vec::new();
    let mut stream = resp.bytes_stream();
    loop {
        let next_chunk = if let Some(rx) = cancel.as_deref_mut() {
            if *rx.borrow() {
                return Err((ProbeErrorCategory::Cancelled, "probe cancelled".into()));
            }
            tokio::select! {
                _ = rx.changed() => {
                    if *rx.borrow() {
                        return Err((ProbeErrorCategory::Cancelled, "probe cancelled".into()));
                    }
                    continue;
                }
                chunk = stream.next() => chunk,
            }
        } else {
            stream.next().await
        };

        let Some(item) = next_chunk else {
            break;
        };
        let chunk = item.map_err(|e| {
            let cat = classify_reqwest_error(&e);
            (
                cat,
                format!("stream read error: {}", format_reqwest_error(e, None)),
            )
        })?;

        if buf.len() + chunk.len() > cap {
            if fail_on_exceed {
                return Err((
                    ProbeErrorCategory::UpstreamError,
                    format!("response body exceeded maximum size limit ({cap} bytes)"),
                ));
            }
            let remaining = cap.saturating_sub(buf.len());
            buf.extend_from_slice(&chunk[..remaining]);
            break;
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

// ---------------------------------------------------------------------------
// Auto-detection (Zero-token discovery + optional balance peek)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct DetectEndpointRequest {
    pub base_url: String,
    pub raw_url_mode: bool,
    pub secret: Option<SecretString>,
    pub protocol_hint: Option<ProtocolKind>,
    pub vendor_hint: Option<String>,
    pub candidate_models: Vec<String>,
}

struct ModelsFetchOutcome {
    protocol: ProtocolKind,
    endpoint_url: String,
    status: ProtocolDetectionStatus,
    detail: Option<String>,
    models: Vec<DiscoveredModel>,
    new_api_protocols: Vec<ProtocolKind>,
    warnings: Vec<String>,
}

/// Discover supported protocols, available models (with Tier-1 capabilities),
/// and optional read-only balance without sending any billable generation calls.
pub async fn detect_endpoint(
    http: &reqwest::Client,
    req: DetectEndpointRequest,
) -> Result<DetectedEndpoint> {
    let _validated = validate_http_url(&req.base_url)?;
    let normalized_base_url = normalize_base_url(&req.base_url, req.raw_url_mode);
    let mut warnings = Vec::new();

    // Stage 0: static protocol preference
    let primary = req
        .protocol_hint
        .or_else(|| infer_static_protocol(&normalized_base_url, req.secret.as_ref()))
        .unwrap_or(ProtocolKind::OpenAiChat);

    // Stage 1: primary `/models` GET
    let primary_outcome = fetch_models_for_protocol(
        http,
        &normalized_base_url,
        req.raw_url_mode,
        primary,
        req.secret.as_ref(),
        // Gemini was hinted or inferred from the host/key: the legacy
        // `?key=` fallback is a reasonable guess here.
        true,
    )
    .await;
    warnings.extend(primary_outcome.warnings.clone());

    let mut detections: BTreeMap<u8, ProtocolDetection> = BTreeMap::new();
    let proto_order = |p: ProtocolKind| match p {
        ProtocolKind::OpenAiChat => 0,
        ProtocolKind::OpenAiResponses => 1,
        ProtocolKind::AnthropicMessages => 2,
        ProtocolKind::GeminiNative => 3,
    };

    // Fast-path: New API / One API `supported_endpoint_types` gives authoritative
    // protocol coverage with 0 extra discovery calls!
    let mut models = primary_outcome.models.clone();
    let mut preferred_protocol = primary;
    let is_new_api_fast_path = !primary_outcome.new_api_protocols.is_empty();

    if is_new_api_fast_path {
        for p in ProtocolKind::ALL {
            let supported = primary_outcome.new_api_protocols.contains(&p);
            let status = if supported {
                ProtocolDetectionStatus::Verified
            } else {
                ProtocolDetectionStatus::Unsupported
            };
            let ep = sanitize_url_for_display(&build_protocol_endpoint_url(
                &normalized_base_url,
                req.raw_url_mode,
                p,
                "{model}",
                true,
            ));
            detections.insert(
                proto_order(p),
                ProtocolDetection {
                    protocol: p,
                    status,
                    endpoint_url: ep,
                    detail: if supported {
                        Some("detected via supported_endpoint_types".into())
                    } else {
                        None
                    },
                },
            );
        }
        if !primary_outcome
            .new_api_protocols
            .contains(&preferred_protocol)
        {
            if primary_outcome
                .new_api_protocols
                .contains(&ProtocolKind::OpenAiChat)
            {
                preferred_protocol = ProtocolKind::OpenAiChat;
            } else if let Some(&first) = primary_outcome.new_api_protocols.first() {
                preferred_protocol = first;
            }
        }
    } else {
        detections.insert(
            proto_order(primary),
            ProtocolDetection {
                protocol: primary,
                status: primary_outcome.status,
                endpoint_url: primary_outcome.endpoint_url.clone(),
                detail: primary_outcome.detail.clone(),
            },
        );

        // Stage 2: fallback parallel candidate GETs when primary did not verify
        if primary_outcome.status != ProtocolDetectionStatus::Verified {
            let candidates: Vec<ProtocolKind> = [
                ProtocolKind::OpenAiChat,
                ProtocolKind::AnthropicMessages,
                ProtocolKind::GeminiNative,
            ]
            .into_iter()
            .filter(|&p| p != primary)
            .collect();

            let futs = candidates.into_iter().map(|p| {
                let http = http.clone();
                let base = normalized_base_url.clone();
                let raw = req.raw_url_mode;
                let secret = req.secret.clone();
                // Speculative: never put the key in a URL query string for a
                // host we are only guessing speaks Gemini — it would land in
                // that relay's (or a WAF's) access logs on any 401/403.
                async move {
                    fetch_models_for_protocol(&http, &base, raw, p, secret.as_ref(), false).await
                }
            });

            let outcomes = futures::future::join_all(futs).await;
            for o in outcomes {
                warnings.extend(o.warnings.clone());
                detections.insert(
                    proto_order(o.protocol),
                    ProtocolDetection {
                        protocol: o.protocol,
                        status: o.status,
                        endpoint_url: o.endpoint_url.clone(),
                        detail: o.detail.clone(),
                    },
                );
                if o.status == ProtocolDetectionStatus::Verified && models.is_empty() {
                    models = o.models;
                    preferred_protocol = o.protocol;
                    // If fallback hit New API metadata, upgrade other protocols too.
                    if !o.new_api_protocols.is_empty() {
                        for p in &o.new_api_protocols {
                            detections.insert(
                                proto_order(*p),
                                ProtocolDetection {
                                    protocol: *p,
                                    status: ProtocolDetectionStatus::Verified,
                                    endpoint_url: sanitize_url_for_display(
                                        &build_protocol_endpoint_url(
                                            &normalized_base_url,
                                            req.raw_url_mode,
                                            *p,
                                            "{model}",
                                            true,
                                        ),
                                    ),
                                    detail: Some("detected via supported_endpoint_types".into()),
                                },
                            );
                        }
                    }
                }
            }
        }

        // Ensure all 4 protocols have a row in the output table
        for p in ProtocolKind::ALL {
            detections
                .entry(proto_order(p))
                .or_insert_with(|| ProtocolDetection {
                    protocol: p,
                    status: ProtocolDetectionStatus::Untested,
                    endpoint_url: sanitize_url_for_display(&build_protocol_endpoint_url(
                        &normalized_base_url,
                        req.raw_url_mode,
                        p,
                        "{model}",
                        true,
                    )),
                    detail: None,
                });
        }
    }

    // Graceful empty/disabled `/models` fallback using parsed candidate_models
    if models.is_empty() && !req.candidate_models.is_empty() {
        warnings.push(
            "Model directory endpoint returned no models; populated from pasted candidate models."
                .into(),
        );
        for id in &req.candidate_models {
            models.push(DiscoveredModel {
                id: id.clone(),
                owned_by: None,
                supported_protocols: vec![preferred_protocol],
                capabilities: infer_capabilities(id, None),
                skip_batch_by_default: should_skip_batch_by_default(id, None),
            });
        }
    } else if models.is_empty() {
        warnings.push(
            "No models discovered from /models endpoint; you can enter model IDs manually.".into(),
        );
    }

    // Best-effort read-only balance peek (never blocks or fails detect_endpoint)
    let balance = if let Some(secret) = req.secret.as_ref().filter(|s| !s.is_empty()) {
        peek_balance(
            http,
            &normalized_base_url,
            req.raw_url_mode,
            req.vendor_hint.as_deref(),
            is_new_api_fast_path,
            secret,
        )
        .await
    } else {
        None
    };

    Ok(DetectedEndpoint {
        normalized_base_url,
        raw_url_mode: req.raw_url_mode,
        vendor_hint: req.vendor_hint,
        preferred_protocol,
        protocols: detections.into_values().collect(),
        models,
        balance,
        warnings,
    })
}

fn infer_static_protocol(base_url: &str, secret: Option<&SecretString>) -> Option<ProtocolKind> {
    let lower = base_url.to_ascii_lowercase();
    if lower.contains("api.anthropic.com") {
        return Some(ProtocolKind::AnthropicMessages);
    }
    if lower.contains("generativelanguage.googleapis.com") {
        return Some(ProtocolKind::GeminiNative);
    }
    if let Some(s) = secret {
        let raw = s.expose();
        if raw.starts_with("sk-ant-") {
            return Some(ProtocolKind::AnthropicMessages);
        }
        if raw.starts_with("AIza") {
            return Some(ProtocolKind::GeminiNative);
        }
    }
    None
}

async fn fetch_models_for_protocol(
    http: &reqwest::Client,
    base_url: &str,
    raw_url_mode: bool,
    protocol: ProtocolKind,
    secret: Option<&SecretString>,
    allow_query_key_fallback: bool,
) -> ModelsFetchOutcome {
    if protocol == ProtocolKind::GeminiNative {
        return fetch_gemini_models(
            http,
            base_url,
            raw_url_mode,
            secret,
            allow_query_key_fallback,
        )
        .await;
    }

    let url = build_models_url(base_url, raw_url_mode, protocol);
    let display_url = sanitize_url_for_display(&url);

    let send_fut = apply_protocol_auth(
        http.get(&url).header("accept", "application/json"),
        protocol,
        secret,
    )
    .send();

    let resp = match tokio::time::timeout(DETECT_REQUEST_TIMEOUT, send_fut).await {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => {
            let cat = classify_reqwest_error(&e);
            let detail = format!("{cat:?}: {}", format_reqwest_error(e, secret));
            return ModelsFetchOutcome {
                protocol,
                endpoint_url: display_url,
                status: ProtocolDetectionStatus::Unsupported,
                detail: Some(detail),
                models: Vec::new(),
                new_api_protocols: Vec::new(),
                warnings: if cat == ProbeErrorCategory::RedirectBlocked {
                    vec!["Redirect blocked during model discovery.".into()]
                } else {
                    Vec::new()
                },
            };
        }
        Err(_) => {
            return ModelsFetchOutcome {
                protocol,
                endpoint_url: display_url,
                status: ProtocolDetectionStatus::Unsupported,
                detail: Some("timed out fetching /models".into()),
                models: Vec::new(),
                new_api_protocols: Vec::new(),
                warnings: Vec::new(),
            };
        }
    };

    let status_code = resp.status().as_u16();
    let headers = resp.headers().clone();
    let cap = if (200..300).contains(&status_code) {
        MAX_MODELS_BODY_BYTES
    } else {
        MAX_ERROR_BODY_BYTES
    };
    let fail_on_exceed = (200..300).contains(&status_code);

    let bytes = match tokio::time::timeout(
        DETECT_REQUEST_TIMEOUT,
        read_bounded_bytes(resp, cap, fail_on_exceed, None),
    )
    .await
    {
        Ok(Ok(b)) => b,
        Ok(Err((_cat, msg))) => {
            return ModelsFetchOutcome {
                protocol,
                endpoint_url: display_url,
                status: ProtocolDetectionStatus::Unsupported,
                detail: Some(scrub_secret(&msg, secret)),
                models: Vec::new(),
                new_api_protocols: Vec::new(),
                warnings: vec![scrub_secret(&msg, secret)],
            };
        }
        Err(_) => {
            return ModelsFetchOutcome {
                protocol,
                endpoint_url: display_url,
                status: ProtocolDetectionStatus::Unsupported,
                detail: Some("timed out reading /models body".into()),
                models: Vec::new(),
                new_api_protocols: Vec::new(),
                warnings: Vec::new(),
            };
        }
    };

    let body_text = String::from_utf8_lossy(&bytes);
    if !(200..300).contains(&status_code) {
        let cat = classify_http_error(status_code, &headers, &body_text);
        let detail = scrub_secret(
            &format!(
                "HTTP {status_code}: {}",
                extract_concise_error_detail(&body_text, Some(status_code))
            ),
            secret,
        );
        let det_status = match cat {
            ProbeErrorCategory::AuthInvalid
            | ProbeErrorCategory::PermissionOrQuota
            | ProbeErrorCategory::RateLimited => ProtocolDetectionStatus::Partial,
            _ => ProtocolDetectionStatus::Unsupported,
        };
        return ModelsFetchOutcome {
            protocol,
            endpoint_url: display_url,
            status: det_status,
            detail: Some(detail),
            models: Vec::new(),
            new_api_protocols: Vec::new(),
            warnings: Vec::new(),
        };
    }

    let ct = headers.get("content-type").and_then(|v| v.to_str().ok());
    if looks_like_html(ct, &body_text) {
        return ModelsFetchOutcome {
            protocol,
            endpoint_url: display_url,
            status: ProtocolDetectionStatus::Unsupported,
            detail: Some("HTTP 200 returned HTML instead of JSON model list".into()),
            models: Vec::new(),
            new_api_protocols: Vec::new(),
            warnings: vec!["/models returned HTML instead of JSON.".into()],
        };
    }

    let parsed: Value = match serde_json::from_str(body_text.trim()) {
        Ok(v) => v,
        Err(e) => {
            return ModelsFetchOutcome {
                protocol,
                endpoint_url: display_url,
                status: ProtocolDetectionStatus::Unsupported,
                detail: Some(format!("invalid JSON from /models: {e}")),
                models: Vec::new(),
                new_api_protocols: Vec::new(),
                warnings: Vec::new(),
            };
        }
    };

    let items = parsed
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| parsed.get("models").and_then(Value::as_array))
        .or_else(|| parsed.as_array());

    let Some(items) = items else {
        return ModelsFetchOutcome {
            protocol,
            endpoint_url: display_url,
            status: ProtocolDetectionStatus::Unsupported,
            detail: Some("JSON response did not contain a models array".into()),
            models: Vec::new(),
            new_api_protocols: Vec::new(),
            warnings: Vec::new(),
        };
    };

    let mut models = Vec::with_capacity(items.len());
    let mut seen_ids = HashSet::new();
    let mut new_api_protocols = Vec::new();

    for item in items {
        let Some(id) = item
            .get("id")
            .or_else(|| item.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if !seen_ids.insert(id.to_string()) {
            continue;
        }
        let owned_by = item
            .get("owned_by")
            .or_else(|| item.get("ownedBy"))
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let meta_protos = extract_supported_protocols_from_metadata(item);
        for &p in &meta_protos {
            if !new_api_protocols.contains(&p) {
                new_api_protocols.push(p);
            }
        }
        let supported_protocols = if meta_protos.is_empty() {
            vec![protocol]
        } else {
            meta_protos
        };

        models.push(DiscoveredModel {
            id: id.to_string(),
            owned_by,
            supported_protocols,
            capabilities: infer_capabilities(id, Some(item)),
            skip_batch_by_default: should_skip_batch_by_default(id, Some(item)),
        });
    }

    ModelsFetchOutcome {
        protocol,
        endpoint_url: display_url,
        status: ProtocolDetectionStatus::Verified,
        detail: Some(format!("{} models", models.len())),
        models,
        new_api_protocols,
        warnings: Vec::new(),
    }
}

async fn fetch_gemini_models(
    http: &reqwest::Client,
    base_url: &str,
    raw_url_mode: bool,
    secret: Option<&SecretString>,
    allow_query_key_fallback: bool,
) -> ModelsFetchOutcome {
    let base_models_url = build_models_url(base_url, raw_url_mode, ProtocolKind::GeminiNative);
    let display_url = sanitize_url_for_display(&base_models_url);

    let mut models = Vec::new();
    let mut seen_ids = HashSet::new();
    let mut seen_tokens = HashSet::new();
    let mut warnings = Vec::new();
    let mut page_token: Option<String> = None;
    let mut use_query_key_fallback = false;

    for _page in 0..MAX_GEMINI_PAGES {
        let mut url = match reqwest::Url::parse(&base_models_url) {
            Ok(u) => u,
            Err(e) => {
                return ModelsFetchOutcome {
                    protocol: ProtocolKind::GeminiNative,
                    endpoint_url: display_url,
                    status: ProtocolDetectionStatus::Unsupported,
                    detail: Some(format!("invalid Gemini models URL: {e}")),
                    models: Vec::new(),
                    new_api_protocols: Vec::new(),
                    warnings,
                };
            }
        };
        if let Some(tok) = page_token.as_deref() {
            url.query_pairs_mut().append_pair("pageToken", tok);
        }
        if use_query_key_fallback {
            if let Some(s) = secret.filter(|s| !s.is_empty()) {
                url.query_pairs_mut().append_pair("key", s.expose());
            }
        }

        let rb = if use_query_key_fallback {
            http.get(url.as_str())
                .header("accept", "application/json")
                .header("accept-encoding", "identity")
                .header("cache-control", "no-store")
        } else {
            apply_protocol_auth(
                http.get(url.as_str()).header("accept", "application/json"),
                ProtocolKind::GeminiNative,
                secret,
            )
        };

        let resp = match tokio::time::timeout(DETECT_REQUEST_TIMEOUT, rb.send()).await {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => {
                let cat = classify_reqwest_error(&e);
                let msg = format!("{cat:?}: {}", format_reqwest_error(e, secret));
                return ModelsFetchOutcome {
                    protocol: ProtocolKind::GeminiNative,
                    endpoint_url: display_url,
                    status: ProtocolDetectionStatus::Unsupported,
                    detail: Some(msg),
                    models: Vec::new(),
                    new_api_protocols: Vec::new(),
                    warnings,
                };
            }
            Err(_) => {
                return ModelsFetchOutcome {
                    protocol: ProtocolKind::GeminiNative,
                    endpoint_url: display_url,
                    status: ProtocolDetectionStatus::Unsupported,
                    detail: Some("timed out fetching Gemini models".into()),
                    models: Vec::new(),
                    new_api_protocols: Vec::new(),
                    warnings,
                };
            }
        };

        let status_code = resp.status().as_u16();
        // Legacy Gemini relay fallback: retry with `?key=` ONLY on 401/403 once.
        if (status_code == 401 || status_code == 403)
            && allow_query_key_fallback
            && !use_query_key_fallback
            && secret.is_some_and(|s| !s.is_empty())
            && page_token.is_none()
        {
            use_query_key_fallback = true;
            // Re-run page 0 with query key fallback
            let mut retry_url = reqwest::Url::parse(&base_models_url).unwrap();
            retry_url
                .query_pairs_mut()
                .append_pair("key", secret.unwrap().expose());
            let retry_resp = match tokio::time::timeout(
                DETECT_REQUEST_TIMEOUT,
                http.get(retry_url.as_str())
                    .header("accept", "application/json")
                    .header("accept-encoding", "identity")
                    .header("cache-control", "no-store")
                    .send(),
            )
            .await
            {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => {
                    let msg = format!("network error: {}", format_reqwest_error(e, secret));
                    return ModelsFetchOutcome {
                        protocol: ProtocolKind::GeminiNative,
                        endpoint_url: display_url,
                        status: ProtocolDetectionStatus::Unsupported,
                        detail: Some(msg),
                        models: Vec::new(),
                        new_api_protocols: Vec::new(),
                        warnings,
                    };
                }
                Err(_) => {
                    return ModelsFetchOutcome {
                        protocol: ProtocolKind::GeminiNative,
                        endpoint_url: display_url,
                        status: ProtocolDetectionStatus::Unsupported,
                        detail: Some("timed out fetching Gemini models".into()),
                        models: Vec::new(),
                        new_api_protocols: Vec::new(),
                        warnings,
                    };
                }
            };
            match process_gemini_models_page(
                retry_resp,
                secret,
                &mut models,
                &mut seen_ids,
                &mut seen_tokens,
                &mut warnings,
            )
            .await
            {
                Ok(Some(next)) => {
                    page_token = Some(next);
                    continue;
                }
                Ok(None) => break,
                Err((det_status, detail)) => {
                    return ModelsFetchOutcome {
                        protocol: ProtocolKind::GeminiNative,
                        endpoint_url: display_url,
                        status: det_status,
                        detail: Some(detail),
                        models: Vec::new(),
                        new_api_protocols: Vec::new(),
                        warnings,
                    };
                }
            }
        }

        match process_gemini_models_page(
            resp,
            secret,
            &mut models,
            &mut seen_ids,
            &mut seen_tokens,
            &mut warnings,
        )
        .await
        {
            Ok(Some(next)) => {
                page_token = Some(next);
            }
            Ok(None) => break,
            Err((det_status, detail)) => {
                if !models.is_empty() {
                    warnings.push(format!("Gemini pagination stopped early: {detail}"));
                    break;
                }
                return ModelsFetchOutcome {
                    protocol: ProtocolKind::GeminiNative,
                    endpoint_url: display_url,
                    status: det_status,
                    detail: Some(detail),
                    models: Vec::new(),
                    new_api_protocols: Vec::new(),
                    warnings,
                };
            }
        }
    }

    ModelsFetchOutcome {
        protocol: ProtocolKind::GeminiNative,
        endpoint_url: display_url,
        status: ProtocolDetectionStatus::Verified,
        detail: Some(format!("{} models", models.len())),
        models,
        new_api_protocols: Vec::new(),
        warnings,
    }
}

async fn process_gemini_models_page(
    resp: reqwest::Response,
    secret: Option<&SecretString>,
    models: &mut Vec<DiscoveredModel>,
    seen_ids: &mut HashSet<String>,
    seen_tokens: &mut HashSet<String>,
    warnings: &mut Vec<String>,
) -> std::result::Result<Option<String>, (ProtocolDetectionStatus, String)> {
    let status_code = resp.status().as_u16();
    let headers = resp.headers().clone();
    let cap = if (200..300).contains(&status_code) {
        MAX_MODELS_BODY_BYTES
    } else {
        MAX_ERROR_BODY_BYTES
    };
    let bytes = tokio::time::timeout(
        DETECT_REQUEST_TIMEOUT,
        read_bounded_bytes(resp, cap, (200..300).contains(&status_code), None),
    )
    .await
    .map_err(|_| {
        (
            ProtocolDetectionStatus::Unsupported,
            "timed out reading Gemini /models body".to_string(),
        )
    })?
    .map_err(|(_, msg)| {
        (
            ProtocolDetectionStatus::Unsupported,
            scrub_secret(&msg, secret),
        )
    })?;

    let body_text = String::from_utf8_lossy(&bytes);
    if !(200..300).contains(&status_code) {
        let cat = classify_http_error(status_code, &headers, &body_text);
        let det_status = match cat {
            ProbeErrorCategory::AuthInvalid
            | ProbeErrorCategory::PermissionOrQuota
            | ProbeErrorCategory::RateLimited => ProtocolDetectionStatus::Partial,
            _ => ProtocolDetectionStatus::Unsupported,
        };
        let detail = scrub_secret(
            &format!(
                "HTTP {status_code}: {}",
                extract_concise_error_detail(&body_text, Some(status_code))
            ),
            secret,
        );
        return Err((det_status, detail));
    }

    let ct = headers.get("content-type").and_then(|v| v.to_str().ok());
    if looks_like_html(ct, &body_text) {
        return Err((
            ProtocolDetectionStatus::Unsupported,
            "HTTP 200 returned HTML instead of JSON".into(),
        ));
    }

    let parsed: Value = serde_json::from_str(body_text.trim()).map_err(|e| {
        (
            ProtocolDetectionStatus::Unsupported,
            format!("invalid JSON from Gemini /models: {e}"),
        )
    })?;

    let arr = parsed
        .get("models")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            (
                ProtocolDetectionStatus::Unsupported,
                "Gemini response missing `models` array".to_string(),
            )
        })?;

    for item in arr {
        let Some(raw_name) = item.get("name").and_then(Value::as_str) else {
            continue;
        };
        let id = clean_gemini_model_id(raw_name.trim());
        if id.is_empty() || !seen_ids.insert(id.to_string()) {
            continue;
        }
        models.push(DiscoveredModel {
            id: id.to_string(),
            owned_by: Some("google".into()),
            supported_protocols: vec![ProtocolKind::GeminiNative],
            capabilities: infer_capabilities(id, Some(item)),
            skip_batch_by_default: should_skip_batch_by_default(id, Some(item)),
        });
    }

    if let Some(next_token) = parsed
        .get("nextPageToken")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !seen_tokens.insert(next_token.to_string()) {
            warnings.push(
                "Gemini models pagination returned a duplicate nextPageToken; stopped to avoid cycle."
                    .into(),
            );
            return Ok(None);
        }
        return Ok(Some(next_token.to_string()));
    }

    Ok(None)
}

/// Best-effort, read-only balance peek (`CONTRACT.md` §3.4.2).
/// Never queries `/api/user/self` and never fails `detect_endpoint`.
async fn peek_balance(
    http: &reqwest::Client,
    base_url: &str,
    raw_url_mode: bool,
    vendor_hint: Option<&str>,
    is_new_api: bool,
    secret: &SecretString,
) -> Option<BalanceSnapshot> {
    let host = extract_host(base_url)
        .unwrap_or_default()
        .to_ascii_lowercase();
    let vendor_lower = vendor_hint.unwrap_or("").to_ascii_lowercase();

    // 1. OpenRouter: /api/v1/credits and/or /api/v1/auth/key
    if host.contains("openrouter.ai") || vendor_lower.contains("openrouter") {
        let v1 = openai_v1_base(base_url, raw_url_mode);
        if let Some(snap) = fetch_openrouter_credits(http, &v1, secret).await {
            return Some(snap);
        }
        if let Some(snap) = fetch_openrouter_auth_key(http, &v1, secret).await {
            return Some(snap);
        }
        return None;
    }

    // 2. DeepSeek: /user/balance
    if host.contains("deepseek.com") || vendor_lower.contains("deepseek") {
        let root = strip_version_suffix(base_url.trim_end_matches('/'));
        return fetch_deepseek_balance(http, root, secret).await;
    }

    // 3. New API / One API billing endpoints (never /api/user/self!)
    if is_new_api
        || vendor_lower.contains("new api")
        || vendor_lower.contains("one api")
        || vendor_lower.contains("newapi")
        || vendor_lower.contains("oneapi")
    {
        let v1 = openai_v1_base(base_url, raw_url_mode);
        return fetch_new_api_billing(http, &v1, secret).await;
    }

    None
}

async fn get_json_best_effort(
    http: &reqwest::Client,
    url: &str,
    secret: &SecretString,
) -> Option<Value> {
    let resp = tokio::time::timeout(
        BALANCE_REQUEST_TIMEOUT,
        http.get(url)
            .header("authorization", format!("Bearer {}", secret.expose()))
            .header("accept", "application/json")
            .header("accept-encoding", "identity")
            .header("cache-control", "no-store")
            .send(),
    )
    .await
    .ok()?
    .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let bytes = tokio::time::timeout(
        BALANCE_REQUEST_TIMEOUT,
        read_bounded_bytes(resp, MAX_ERROR_BODY_BYTES, false, None),
    )
    .await
    .ok()?
    .ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn parse_f64(v: Option<&Value>) -> Option<f64> {
    let n = match v? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.parse::<f64>().ok(),
        _ => None,
    }?;
    n.is_finite().then_some(n)
}

async fn fetch_openrouter_credits(
    http: &reqwest::Client,
    v1_base: &str,
    secret: &SecretString,
) -> Option<BalanceSnapshot> {
    let body = get_json_best_effort(http, &format!("{v1_base}/credits"), secret).await?;
    let data = body.get("data").unwrap_or(&body);
    let total = parse_f64(data.get("total_credits"))?;
    let used = parse_f64(data.get("total_usage")).unwrap_or(0.0);
    let remaining = (total - used).max(0.0);
    Some(BalanceSnapshot {
        source: "openrouter/credits".into(),
        total_usd: Some(total),
        used_usd: Some(used),
        remaining_usd: Some(remaining),
        currency: "USD".into(),
        raw_text: Some(format!("${remaining:.2} / ${total:.2}")),
    })
}

async fn fetch_openrouter_auth_key(
    http: &reqwest::Client,
    v1_base: &str,
    secret: &SecretString,
) -> Option<BalanceSnapshot> {
    let body = get_json_best_effort(http, &format!("{v1_base}/auth/key"), secret).await?;
    let data = body.get("data").unwrap_or(&body);
    let limit = parse_f64(data.get("limit"));
    let usage = parse_f64(data.get("usage"));
    let remaining = parse_f64(data.get("limit_remaining")).or_else(|| match (limit, usage) {
        (Some(l), Some(u)) => Some((l - u).max(0.0)),
        _ => None,
    });
    if limit.is_none() && usage.is_none() && remaining.is_none() {
        return None;
    }
    Some(BalanceSnapshot {
        source: "openrouter/auth/key".into(),
        total_usd: limit,
        used_usd: usage,
        remaining_usd: remaining,
        currency: "USD".into(),
        raw_text: remaining.map(|r| format!("${r:.2}")),
    })
}

async fn fetch_deepseek_balance(
    http: &reqwest::Client,
    root: &str,
    secret: &SecretString,
) -> Option<BalanceSnapshot> {
    let body = get_json_best_effort(http, &format!("{root}/user/balance"), secret).await?;
    let infos = body.get("balance_infos").and_then(Value::as_array)?;
    let chosen = infos
        .iter()
        .find(|i| i.get("currency").and_then(Value::as_str) == Some("USD"))
        .or_else(|| infos.first())?;
    let currency = chosen
        .get("currency")
        .and_then(Value::as_str)
        .unwrap_or("USD")
        .to_string();
    let remaining = parse_f64(chosen.get("total_balance"))?;
    Some(BalanceSnapshot {
        source: "deepseek/user/balance".into(),
        total_usd: None,
        used_usd: None,
        remaining_usd: Some(remaining),
        currency: currency.clone(),
        raw_text: Some(format!("{remaining:.2} {currency}")),
    })
}

async fn fetch_new_api_billing(
    http: &reqwest::Client,
    v1_base: &str,
    secret: &SecretString,
) -> Option<BalanceSnapshot> {
    let sub = get_json_best_effort(
        http,
        &format!("{v1_base}/dashboard/billing/subscription"),
        secret,
    )
    .await?;
    let total = parse_f64(
        sub.get("hard_limit_usd")
            .or_else(|| sub.get("system_hard_limit_usd")),
    )?;

    let now = Utc::now().date_naive();
    let start_date = format!("{:04}-{:02}-01", now.year(), now.month());
    let end_date = format!("{:04}-{:02}-{:02}", now.year(), now.month(), now.day());
    let usage_url =
        format!("{v1_base}/dashboard/billing/usage?start_date={start_date}&end_date={end_date}");
    let used = get_json_best_effort(http, &usage_url, secret)
        .await
        .and_then(|u| parse_f64(u.get("total_usage")))
        .map(|cents| cents / 100.0);

    let remaining = used.map(|u| (total - u).max(0.0));
    let raw_text = match remaining {
        Some(rem) => Some(format!("${rem:.2} / ${total:.2}")),
        None => Some(format!("${total:.2}")),
    };

    Some(BalanceSnapshot {
        source: "newapi/billing".into(),
        total_usd: Some(total),
        used_usd: used,
        remaining_usd: remaining,
        currency: "USD".into(),
        raw_text,
    })
}

// ---------------------------------------------------------------------------
// Single-model streaming probe across all 4 protocols
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct ProbeModelRequest {
    pub base_url: String,
    pub raw_url_mode: bool,
    pub secret: Option<SecretString>,
    pub protocol: ProtocolKind,
    pub model_id: String,
    pub profile: ProbeProfile,
    pub custom_prompt: Option<String>,
    pub language: String,
}

fn probe_prompt_and_max_tokens(
    profile: ProbeProfile,
    custom_prompt: Option<&str>,
    language: &str,
) -> (String, u32) {
    match profile {
        ProbeProfile::Ping => ("Reply with exactly: OK".into(), 16),
        ProbeProfile::Custom => {
            if let Some(p) = custom_prompt.map(str::trim).filter(|s| !s.is_empty()) {
                (p.to_string(), 256)
            } else {
                (default_identity_prompt(language), 256)
            }
        }
        ProbeProfile::Identity | ProbeProfile::Deep => (default_identity_prompt(language), 256),
    }
}

fn default_identity_prompt(language: &str) -> String {
    if language.eq_ignore_ascii_case("en") {
        "Reply in one short sentence: What model are you and who developed you?".into()
    } else {
        "用一句话简短回答：你是什么模型？由哪家公司开发？".into()
    }
}

/// Probe a single model using streaming transport, capturing TTFT, total latency,
/// token usage, tokens/sec, reply preview, returned model mismatch, repetition
/// warnings, sanitized response headers, and automatic protocol/param retries.
pub async fn probe_model(
    http: &reqwest::Client,
    req: &ProbeModelRequest,
    mut cancel: watch::Receiver<bool>,
) -> ProbeModelResult {
    let started = Instant::now();
    if let Err(err) = validate_http_url(&req.base_url) {
        return failed_probe_result(
            &req.model_id,
            req.protocol,
            started,
            None,
            ProbeErrorCategory::WrongPathOrProtocol,
            err.to_string(),
            None,
            BTreeMap::new(),
        );
    }

    let base = normalize_base_url(&req.base_url, req.raw_url_mode);
    let (prompt, max_tokens) =
        probe_prompt_and_max_tokens(req.profile, req.custom_prompt.as_deref(), &req.language);

    let fut = probe_model_inner(http, &base, req, &prompt, max_tokens, &mut cancel, started);
    match tokio::time::timeout(PROBE_TOTAL_TIMEOUT, fut).await {
        Ok(res) => res,
        Err(_) => failed_probe_result(
            &req.model_id,
            req.protocol,
            started,
            None,
            ProbeErrorCategory::NetworkOrTls,
            format!("probe timed out after {}s", PROBE_TOTAL_TIMEOUT.as_secs()),
            None,
            BTreeMap::new(),
        ),
    }
}

async fn probe_model_inner(
    http: &reqwest::Client,
    base: &str,
    req: &ProbeModelRequest,
    prompt: &str,
    max_tokens: u32,
    cancel: &mut watch::Receiver<bool>,
    started: Instant,
) -> ProbeModelResult {
    match req.protocol {
        ProtocolKind::OpenAiChat => {
            probe_openai_chat_with_retries(http, base, req, prompt, max_tokens, cancel, started)
                .await
        }
        ProtocolKind::OpenAiResponses => {
            let mut token_limit: Option<u32> = Some(max_tokens.max(16));
            for attempt in 0..3 {
                let mut payload = json!({
                    "model": req.model_id,
                    "input": prompt,
                    "stream": true,
                });
                if let (Some(obj), Some(limit)) = (payload.as_object_mut(), token_limit) {
                    obj.insert("max_output_tokens".into(), json!(limit));
                }
                let res = execute_single_probe(
                    http,
                    base,
                    req.raw_url_mode,
                    req.secret.as_ref(),
                    ProtocolKind::OpenAiResponses,
                    &req.model_id,
                    payload,
                    false,
                    cancel,
                    started,
                )
                .await;
                if res.status == ProbeModelStatus::Passed || *cancel.borrow() || attempt >= 2 {
                    return res;
                }
                let err_lower = res
                    .error_detail
                    .as_deref()
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if res.http_status == Some(400) && needs_higher_token_limit(&err_lower) {
                    token_limit = match token_limit {
                        Some(n) if n < 512 => Some(512),
                        Some(_) => None,
                        None => return res,
                    };
                    continue;
                }
                return res;
            }
            unreachable!()
        }
        ProtocolKind::AnthropicMessages => {
            execute_single_probe(
                http,
                base,
                req.raw_url_mode,
                req.secret.as_ref(),
                ProtocolKind::AnthropicMessages,
                &req.model_id,
                json!({
                    "model": req.model_id,
                    "max_tokens": max_tokens,
                    "stream": true,
                    "messages": [{ "role": "user", "content": prompt }],
                }),
                false,
                cancel,
                started,
            )
            .await
        }
        ProtocolKind::GeminiNative => {
            let body = json!({
                "contents": [{ "role": "user", "parts": [{ "text": prompt }] }],
                "generationConfig": { "maxOutputTokens": max_tokens },
            });
            let first = execute_single_probe(
                http,
                base,
                req.raw_url_mode,
                req.secret.as_ref(),
                ProtocolKind::GeminiNative,
                &req.model_id,
                body.clone(),
                false,
                cancel,
                started,
            )
            .await;
            if matches!(first.http_status, Some(401 | 403))
                && req.secret.as_ref().is_some_and(|s| !s.is_empty())
                && !*cancel.borrow()
            {
                return execute_single_probe(
                    http,
                    base,
                    req.raw_url_mode,
                    req.secret.as_ref(),
                    ProtocolKind::GeminiNative,
                    &req.model_id,
                    body,
                    true,
                    cancel,
                    started,
                )
                .await;
            }
            first
        }
    }
}

async fn probe_openai_chat_with_retries(
    http: &reqwest::Client,
    base: &str,
    req: &ProbeModelRequest,
    prompt: &str,
    max_tokens: u32,
    cancel: &mut watch::Receiver<bool>,
    started: Instant,
) -> ProbeModelResult {
    let mut use_max_completion_tokens = false;
    let mut include_stream_options = true;
    let mut token_limit: Option<u32> = Some(max_tokens);

    let mut attempt = 0;
    loop {
        let mut payload = json!({
            "model": req.model_id,
            "messages": [{ "role": "user", "content": prompt }],
            "stream": true,
        });
        if let Some(obj) = payload.as_object_mut() {
            if let Some(limit) = token_limit {
                if use_max_completion_tokens {
                    obj.insert("max_completion_tokens".into(), json!(limit));
                } else {
                    obj.insert("max_tokens".into(), json!(limit));
                }
            }
            if include_stream_options {
                obj.insert("stream_options".into(), json!({ "include_usage": true }));
            }
        }

        let res = execute_single_probe(
            http,
            base,
            req.raw_url_mode,
            req.secret.as_ref(),
            ProtocolKind::OpenAiChat,
            &req.model_id,
            payload,
            false,
            cancel,
            started,
        )
        .await;

        if res.status == ProbeModelStatus::Passed || *cancel.borrow() || attempt >= 3 {
            return res;
        }

        let err_lower = res
            .error_detail
            .as_deref()
            .unwrap_or("")
            .to_ascii_lowercase();

        // Retry 1: 400 complaining about `max_tokens` -> switch to `max_completion_tokens`
        if res.http_status == Some(400)
            && !use_max_completion_tokens
            && rejects_max_tokens(&err_lower)
        {
            use_max_completion_tokens = true;
            if let Some(n) = token_limit {
                token_limit = Some(n.max(256));
            }
            attempt += 1;
            continue;
        }

        // Retry 2: 400 complaining about output limit / max_tokens too small (reasoning models)
        if res.http_status == Some(400) && needs_higher_token_limit(&err_lower) {
            let next_limit = match token_limit {
                Some(n) if n < 512 => Some(512),
                Some(_) => None,
                None => return res,
            };
            token_limit = next_limit;
            attempt += 1;
            continue;
        }

        // Retry 3: 400 complaining about `stream_options` -> omit `stream_options`
        if res.http_status == Some(400)
            && include_stream_options
            && err_lower.contains("stream_options")
        {
            include_stream_options = false;
            attempt += 1;
            continue;
        }

        // Auto-fallback: 400/404 hinting `/v1/responses` or non-chat model -> try OpenAiResponses
        if matches!(res.http_status, Some(400 | 404)) && hints_responses_endpoint(&err_lower) {
            let mut resp_limit: Option<u32> = Some(max_tokens.max(64));
            let mut resp_res = loop {
                let mut resp_payload = json!({
                    "model": req.model_id,
                    "input": prompt,
                    "stream": true,
                });
                if let (Some(obj), Some(limit)) = (resp_payload.as_object_mut(), resp_limit) {
                    obj.insert("max_output_tokens".into(), json!(limit));
                }
                let out = execute_single_probe(
                    http,
                    base,
                    req.raw_url_mode,
                    req.secret.as_ref(),
                    ProtocolKind::OpenAiResponses,
                    &req.model_id,
                    resp_payload,
                    false,
                    cancel,
                    started,
                )
                .await;
                let resp_err = out
                    .error_detail
                    .as_deref()
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if out.status != ProbeModelStatus::Passed
                    && out.http_status == Some(400)
                    && !*cancel.borrow()
                    && needs_higher_token_limit(&resp_err)
                {
                    match resp_limit {
                        Some(n) if n < 512 => {
                            resp_limit = Some(512);
                            continue;
                        }
                        Some(_) => {
                            resp_limit = None;
                            continue;
                        }
                        None => break out,
                    }
                }
                break out;
            };
            resp_res.suggested_protocol = Some(ProtocolKind::OpenAiResponses);
            return resp_res;
        }

        return res;
    }
}

pub(crate) fn hints_responses_endpoint(err_lower: &str) -> bool {
    err_lower.contains("/v1/responses")
        || err_lower.contains("responses api")
        || err_lower.contains("responses endpoint")
        || err_lower.contains("not a chat model")
        || err_lower.contains("v1/responses")
        || err_lower.contains("does not support chat completions")
}

#[allow(clippy::too_many_arguments)]
async fn execute_single_probe(
    http: &reqwest::Client,
    base: &str,
    raw_url_mode: bool,
    secret: Option<&SecretString>,
    protocol: ProtocolKind,
    model_id: &str,
    payload: Value,
    gemini_query_key_fallback: bool,
    cancel: &mut watch::Receiver<bool>,
    started: Instant,
) -> ProbeModelResult {
    if *cancel.borrow() {
        return failed_probe_result(
            model_id,
            protocol,
            started,
            None,
            ProbeErrorCategory::Cancelled,
            "probe cancelled".into(),
            None,
            BTreeMap::new(),
        );
    }

    let mut url = build_protocol_endpoint_url(base, raw_url_mode, protocol, model_id, true);
    if gemini_query_key_fallback && protocol == ProtocolKind::GeminiNative {
        if let Some(s) = secret.filter(|s| !s.is_empty()) {
            if let Ok(mut parsed) = reqwest::Url::parse(&url) {
                parsed.query_pairs_mut().append_pair("key", s.expose());
                url = parsed.to_string();
            }
        }
    }

    let sanitized_request_url = format!("POST {}", scrub_secret(&url, secret));
    let sanitized_request_headers =
        collect_sanitized_request_headers(protocol, secret, gemini_query_key_fallback);
    let sanitized_request_body = serde_json::to_string_pretty(&payload)
        .ok()
        .map(|s| scrub_secret(&s, secret));

    let rb = if gemini_query_key_fallback && protocol == ProtocolKind::GeminiNative {
        http.post(&url)
            .header("content-type", "application/json")
            .header("accept", "text/event-stream, application/json")
            .header("accept-encoding", "identity")
            .header("cache-control", "no-store")
            .json(&payload)
    } else {
        apply_protocol_auth(
            http.post(&url)
                .header("content-type", "application/json")
                .header("accept", "text/event-stream, application/json"),
            protocol,
            secret,
        )
        .json(&payload)
    };

    let send_res = tokio::select! {
        _ = cancel.changed() => {
            if *cancel.borrow() {
                return failed_probe_result(
                    model_id,
                    protocol,
                    started,
                    None,
                    ProbeErrorCategory::Cancelled,
                    "probe cancelled".into(),
                    None,
                    BTreeMap::new(),
                );
            }
            return failed_probe_result(
                model_id,
                protocol,
                started,
                None,
                ProbeErrorCategory::Cancelled,
                "probe cancelled".into(),
                None,
                BTreeMap::new(),
            );
        }
        r = rb.send() => r,
    };

    let resp = match send_res {
        Ok(r) => r,
        Err(e) => {
            let cat = classify_reqwest_error(&e);
            let msg = format_reqwest_error(e, secret);
            return attach_exchange(
                failed_probe_result(
                    model_id,
                    protocol,
                    started,
                    None,
                    cat,
                    msg,
                    None,
                    BTreeMap::new(),
                ),
                sanitized_request_url,
                sanitized_request_headers,
                sanitized_request_body,
                None,
            );
        }
    };

    let status_code = resp.status().as_u16();
    let headers = resp.headers().clone();
    let sanitized_headers = collect_sanitized_headers(&headers, secret);

    if !(200..300).contains(&status_code) {
        let body_bytes =
            match read_bounded_bytes(resp, MAX_ERROR_BODY_BYTES, false, Some(cancel)).await {
                Ok(b) => b,
                Err((cat, msg)) => {
                    return attach_exchange(
                        failed_probe_result(
                            model_id,
                            protocol,
                            started,
                            Some(status_code),
                            cat,
                            scrub_secret(&msg, secret),
                            None,
                            sanitized_headers,
                        ),
                        sanitized_request_url,
                        sanitized_request_headers,
                        sanitized_request_body,
                        None,
                    );
                }
            };
        let body_text = String::from_utf8_lossy(&body_bytes);
        let cat = classify_http_error(status_code, &headers, &body_text);
        let detail = scrub_secret(
            &extract_concise_error_detail(&body_text, Some(status_code)),
            secret,
        );
        let sanitized_response_body =
            (!body_text.trim().is_empty()).then(|| scrub_secret(&body_text, secret));
        return attach_exchange(
            failed_probe_result(
                model_id,
                protocol,
                started,
                Some(status_code),
                cat,
                detail,
                None,
                sanitized_headers,
            ),
            sanitized_request_url,
            sanitized_request_headers,
            sanitized_request_body,
            sanitized_response_body,
        );
    }

    let content_type = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    // Consume streaming or buffered response up to MAX_STREAM_BUFFER_BYTES
    let mut acc = StreamAccumulator::new(protocol, started);
    let mut stream = resp.bytes_stream();
    let mut raw_total = 0usize;
    let mut raw_buf = Vec::new();
    let mut sse_line_buf = Vec::new();
    let is_sse_header = content_type.contains("text/event-stream");

    loop {
        if *cancel.borrow() {
            return failed_probe_result(
                model_id,
                protocol,
                started,
                Some(status_code),
                ProbeErrorCategory::Cancelled,
                "probe cancelled".into(),
                None,
                sanitized_headers,
            );
        }

        let next_item = tokio::select! {
            _ = cancel.changed() => {
                if *cancel.borrow() {
                    return failed_probe_result(
                        model_id,
                        protocol,
                        started,
                        Some(status_code),
                        ProbeErrorCategory::Cancelled,
                        "probe cancelled".into(),
                        None,
                        sanitized_headers,
                    );
                }
                continue;
            }
            item = stream.next() => item,
        };

        let Some(item) = next_item else {
            break;
        };

        let chunk = match item {
            Ok(c) => c,
            Err(e) => {
                let cat = classify_reqwest_error(&e);
                return failed_probe_result(
                    model_id,
                    protocol,
                    started,
                    Some(status_code),
                    cat,
                    format!("stream interrupted: {}", format_reqwest_error(e, secret)),
                    None,
                    sanitized_headers,
                );
            }
        };

        let remaining = MAX_STREAM_BUFFER_BYTES.saturating_sub(raw_total);
        if remaining == 0 {
            break;
        }
        let slice = &chunk[..chunk.len().min(remaining)];
        raw_total += slice.len();

        // Keep initial raw bytes so we can fall back to buffered JSON or HTML detection
        if raw_buf.len() < 64 * 1024 {
            let take = (64 * 1024 - raw_buf.len()).min(slice.len());
            raw_buf.extend_from_slice(&slice[..take]);
        }

        // Incremental SSE parsing
        for &b in slice {
            if b == b'\n' {
                if let Ok(line) = std::str::from_utf8(&sse_line_buf) {
                    acc.feed_sse_line(line);
                }
                sse_line_buf.clear();
            } else if sse_line_buf.len() < 256 * 1024 {
                sse_line_buf.push(b);
            }
        }
    }

    // Flush trailing SSE line
    if !sse_line_buf.is_empty() {
        if let Ok(line) = std::str::from_utf8(&sse_line_buf) {
            acc.feed_sse_line(line);
        }
    }

    let sanitized_response_body =
        (!raw_buf.is_empty()).then(|| scrub_secret(&String::from_utf8_lossy(&raw_buf), secret));

    // If no SSE events were parsed, try parsing as buffered JSON (some relays ignore stream:true)
    if !acc.saw_sse_data {
        let raw_text = String::from_utf8_lossy(&raw_buf);
        if looks_like_html(Some(&content_type), &raw_text) {
            return attach_exchange(
                failed_probe_result(
                    model_id,
                    protocol,
                    started,
                    Some(status_code),
                    ProbeErrorCategory::NonJsonHtml,
                    "HTTP 200 returned HTML instead of API response".into(),
                    None,
                    sanitized_headers,
                ),
                sanitized_request_url,
                sanitized_request_headers,
                sanitized_request_body,
                sanitized_response_body,
            );
        }
        if let Ok(val) = serde_json::from_str::<Value>(raw_text.trim()) {
            // Check for embedded error object inside HTTP 200 JSON (common in broken proxies!)
            if let Some(err_obj) = val.get("error") {
                if !err_obj.is_null() {
                    let detail = scrub_secret(
                        &extract_concise_error_detail(&raw_text, Some(status_code)),
                        secret,
                    );
                    let cat = classify_http_error(400, &headers, &raw_text);
                    return attach_exchange(
                        failed_probe_result(
                            model_id,
                            protocol,
                            started,
                            Some(status_code),
                            cat,
                            detail,
                            None,
                            sanitized_headers,
                        ),
                        sanitized_request_url,
                        sanitized_request_headers,
                        sanitized_request_body,
                        sanitized_response_body,
                    );
                }
            }
            acc.feed_buffered_json(&val);
        } else if !is_sse_header {
            return attach_exchange(
                failed_probe_result(
                    model_id,
                    protocol,
                    started,
                    Some(status_code),
                    ProbeErrorCategory::NonJsonHtml,
                    "HTTP 200 returned non-JSON body".into(),
                    None,
                    sanitized_headers,
                ),
                sanitized_request_url,
                sanitized_request_headers,
                sanitized_request_body,
                sanitized_response_body,
            );
        }
    }

    if let Some(stream_err) = acc.stream_error.take() {
        return attach_exchange(
            failed_probe_result(
                model_id,
                protocol,
                started,
                Some(status_code),
                ProbeErrorCategory::UpstreamError,
                scrub_secret(&stream_err, secret),
                None,
                sanitized_headers,
            ),
            sanitized_request_url,
            sanitized_request_headers,
            sanitized_request_body,
            sanitized_response_body,
        );
    }

    let total_ms = started.elapsed().as_millis() as u64;
    let combined_reply = if !acc.text.trim().is_empty() {
        acc.text.trim().to_string()
    } else if !acc.reasoning.trim().is_empty() {
        acc.reasoning.trim().to_string()
    } else {
        String::new()
    };

    // No text, no reasoning, no billed output tokens: the "model" said nothing.
    // A stream of just a role chunk and `[DONE]` used to pass because *some*
    // SSE data had arrived; that is exactly what a dead relay looks like.
    if combined_reply.is_empty() && acc.output_tokens.unwrap_or(0) == 0 {
        return attach_exchange(
            failed_probe_result(
                model_id,
                protocol,
                started,
                Some(status_code),
                ProbeErrorCategory::UpstreamError,
                "upstream returned empty response body".into(),
                None,
                sanitized_headers,
            ),
            sanitized_request_url,
            sanitized_request_headers,
            sanitized_request_body,
            sanitized_response_body,
        );
    }

    let ttft_ms = acc.ttft_ms.or(Some(total_ms));
    let tokens_per_sec = compute_tokens_per_sec(acc.output_tokens, ttft_ms, total_ms);
    let reply_preview = (!combined_reply.is_empty()).then(|| {
        let one_line: String = combined_reply
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        truncate_chars(&one_line, 180)
    });
    let full_reply = (!combined_reply.is_empty()).then_some(combined_reply.clone());
    let model_mismatch = acc
        .returned_model
        .as_deref()
        .is_some_and(|ret| is_model_mismatch(model_id, ret));
    let repetition_warning = detect_repetition(&combined_reply);

    ProbeModelResult {
        model_id: model_id.to_string(),
        protocol,
        status: ProbeModelStatus::Passed,
        ttft_ms,
        total_ms,
        output_tokens: acc.output_tokens,
        input_tokens: acc.input_tokens,
        tokens_per_sec,
        reply_preview,
        full_reply,
        returned_model: acc.returned_model,
        model_mismatch,
        repetition_warning,
        http_status: Some(status_code),
        error_category: None,
        error_detail: None,
        suggested_protocol: None,
        active_probes: Vec::new(),
        response_headers: sanitized_headers,
        request_url: Some(sanitized_request_url),
        request_headers: sanitized_request_headers,
        request_body: sanitized_request_body,
        response_body: sanitized_response_body,
    }
}

fn collect_sanitized_request_headers(
    protocol: ProtocolKind,
    secret: Option<&SecretString>,
    gemini_query_key_fallback: bool,
) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    out.insert("content-type".into(), "application/json".into());
    out.insert(
        "accept".into(),
        "text/event-stream, application/json".into(),
    );
    out.insert("accept-encoding".into(), "identity".into());
    out.insert("cache-control".into(), "no-store".into());
    if protocol == ProtocolKind::AnthropicMessages {
        out.insert("anthropic-version".into(), ANTHROPIC_VERSION.into());
    }
    if !(gemini_query_key_fallback && protocol == ProtocolKind::GeminiNative) {
        if let Some(s) = secret.filter(|s| !s.is_empty()) {
            let masked = super::mask_api_key(s.expose());
            match protocol {
                ProtocolKind::OpenAiChat | ProtocolKind::OpenAiResponses => {
                    out.insert("authorization".into(), format!("Bearer {masked}"));
                }
                ProtocolKind::AnthropicMessages => {
                    out.insert("x-api-key".into(), masked);
                }
                ProtocolKind::GeminiNative => {
                    out.insert("x-goog-api-key".into(), masked);
                }
            }
        }
    }
    out
}

fn attach_exchange(
    mut res: ProbeModelResult,
    request_url: String,
    request_headers: BTreeMap<String, String>,
    request_body: Option<String>,
    response_body: Option<String>,
) -> ProbeModelResult {
    res.request_url = Some(request_url);
    res.request_headers = request_headers;
    res.request_body = request_body;
    res.response_body = response_body;
    res
}

#[allow(clippy::too_many_arguments)]
fn failed_probe_result(
    model_id: &str,
    protocol: ProtocolKind,
    started: Instant,
    http_status: Option<u16>,
    error_category: ProbeErrorCategory,
    error_detail: String,
    suggested_protocol: Option<ProtocolKind>,
    response_headers: BTreeMap<String, String>,
) -> ProbeModelResult {
    ProbeModelResult {
        model_id: model_id.to_string(),
        protocol,
        status: ProbeModelStatus::Failed,
        ttft_ms: None,
        total_ms: started.elapsed().as_millis() as u64,
        output_tokens: None,
        input_tokens: None,
        tokens_per_sec: None,
        reply_preview: None,
        full_reply: None,
        returned_model: None,
        model_mismatch: false,
        repetition_warning: false,
        http_status,
        error_category: Some(error_category),
        error_detail: Some(error_detail),
        suggested_protocol,
        active_probes: Vec::new(),
        response_headers,
        request_url: None,
        request_headers: BTreeMap::new(),
        request_body: None,
        response_body: None,
    }
}

fn compute_tokens_per_sec(
    output_tokens: Option<u64>,
    ttft_ms: Option<u64>,
    total_ms: u64,
) -> Option<f64> {
    let tokens = output_tokens.filter(|&t| t > 0)?;
    let gen_ms = match ttft_ms {
        Some(ttft) if total_ms > ttft + 40 => total_ms - ttft,
        _ => total_ms.max(1),
    };
    let tps = (tokens as f64) / (gen_ms as f64 / 1000.0);
    Some((tps * 10.0).round() / 10.0)
}

/// An OpenAI-style 400 saying this model wants `max_completion_tokens`
/// instead of `max_tokens` (o-series, GPT-5). `err_lower` must be lowercase.
pub(crate) fn rejects_max_tokens(err_lower: &str) -> bool {
    err_lower.contains("max_completion_tokens")
        || (err_lower.contains("max_tokens")
            && (err_lower.contains("unsupported")
                || err_lower.contains("not supported")
                || err_lower.contains("invalid")))
}

/// An OpenAI-style 400 saying the output token cap was too small for the model
/// (common on reasoning models like o-series / GPT-5 / GPT-6, or Responses API
/// enforcing `max_output_tokens >= 16`). `err_lower` must be lowercase.
pub(crate) fn needs_higher_token_limit(err_lower: &str) -> bool {
    err_lower.contains("output limit was reached")
        || err_lower.contains("could not finish the message")
        || err_lower.contains("higher max_tokens")
        || err_lower.contains("higher max_completion_tokens")
        || err_lower.contains("higher max_output_tokens")
        || err_lower.contains("max_tokens or model output limit")
        || ((err_lower.contains("max_tokens")
            || err_lower.contains("max_completion_tokens")
            || err_lower.contains("max_output_tokens")
            || err_lower.contains("maxoutputtokens"))
            && (err_lower.contains("below minimum")
                || err_lower.contains("must be at least")
                || err_lower.contains("too small")
                || err_lower.contains("at least")))
}

/// An OpenAI-compatible 400 saying the upstream only accepts streaming requests.
pub(crate) fn requires_streaming(err_lower: &str) -> bool {
    err_lower.contains("stream must be true")
        || err_lower.contains("stream must be set to true")
        || err_lower.contains("streaming is required")
        || err_lower.contains("only supports streaming")
}

/// An OpenAI-style 400 rejecting a non-default `temperature` (reasoning
/// models only accept the default). `err_lower` must be lowercase.
pub(crate) fn rejects_temperature(err_lower: &str) -> bool {
    err_lower.contains("temperature")
        && (err_lower.contains("unsupported")
            || err_lower.contains("not supported")
            || err_lower.contains("only the default")
            || err_lower.contains("does not support"))
}

/// Compare requested model ID with upstream's returned model ID, tolerating
/// provider prefixes (`openai/gpt-4o` vs `gpt-4o`), separator spelling
/// (`claude-sonnet-4.5` vs `claude-sonnet-4-5`) and *snapshot* suffixes
/// (`gpt-4o` vs `gpt-4o-2024-08-06`, `gpt-4` vs `gpt-4-0613`,
/// `gemini-1.5-pro` vs `gemini-1.5-pro-002`, `-latest`, `-preview-06-05`,
/// `@20241022`).
///
/// Anything else is a different model. In particular a same-family
/// *downgrade* — `gpt-4o` → `gpt-4o-mini`, `gemini-2.5-flash` →
/// `gemini-2.5-flash-lite`, `claude-opus-4-1` → `claude-opus-4` — is the most
/// common substitution a relay makes, so a bare shared prefix is never enough.
pub(crate) fn is_model_mismatch(requested: &str, returned: &str) -> bool {
    let req = canonical_model_cmp(requested);
    let ret = canonical_model_cmp(returned);
    if req.is_empty() || ret.is_empty() {
        return false;
    }
    req != ret
}

fn canonical_model_cmp(id: &str) -> String {
    let lower = id.trim().to_ascii_lowercase();
    let lower = lower.strip_prefix("models/").unwrap_or(&lower);
    let lower = lower.rsplit_once('/').map(|(_, t)| t).unwrap_or(lower);
    let lower = lower.split(':').next().unwrap_or(lower);
    // Vertex spells snapshots `claude-3-5-sonnet@20241022`.
    let lower = match lower.split_once('@') {
        Some((head, tail)) if is_date8(tail) => head,
        _ => lower,
    };
    let normalized: String = lower
        .chars()
        .map(|c| if c == '.' || c == '_' { '-' } else { c })
        .collect();
    let mut tokens: Vec<&str> = normalized.split('-').filter(|t| !t.is_empty()).collect();
    strip_snapshot_tokens(&mut tokens);
    tokens.join("-")
}

fn all_digits(t: &str) -> bool {
    !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit())
}

fn is_date8(t: &str) -> bool {
    t.len() == 8 && all_digits(t) && t.starts_with("20")
}

/// `0613`, `1106`, `0125`: a month-day snapshot, not a version number.
fn is_mmdd(t: &str) -> bool {
    if t.len() != 4 || !all_digits(t) {
        return false;
    }
    let month: u32 = t[..2].parse().unwrap_or(0);
    let day: u32 = t[2..].parse().unwrap_or(0);
    (1..=12).contains(&month) && (1..=31).contains(&day)
}

/// Pop trailing snapshot markers until none is left. Never pops a plain
/// version number (`4`, `4o`, `1`), which is what distinguishes
/// `claude-opus-4-1` from `claude-opus-4`.
fn strip_snapshot_tokens(tokens: &mut Vec<&str>) {
    loop {
        let n = tokens.len();
        if n < 2 {
            return;
        }
        let last = tokens[n - 1];
        // `-2024-08-06`
        if n >= 4
            && tokens[n - 3].len() == 4
            && tokens[n - 3].starts_with("20")
            && all_digits(tokens[n - 3])
            && tokens[n - 2].len() == 2
            && all_digits(tokens[n - 2])
            && last.len() == 2
            && all_digits(last)
        {
            tokens.truncate(n - 3);
            continue;
        }
        // `-preview-06-05` / `-exp-03-25`
        if n >= 4
            && matches!(tokens[n - 3], "preview" | "exp")
            && tokens[n - 2].len() == 2
            && all_digits(tokens[n - 2])
            && last.len() == 2
            && all_digits(last)
        {
            tokens.truncate(n - 2);
            continue;
        }
        let snapshot = matches!(last, "latest" | "preview")
            || is_date8(last)
            || is_mmdd(last)
            // Gemini revisions: `-001`, `-002`.
            || (last.len() == 3 && last.starts_with('0') && all_digits(last));
        if snapshot {
            tokens.truncate(n - 1);
            continue;
        }
        return;
    }
}

/// Detect severe repetitive looping in model replies (e.g. a broken relay model
/// repeating the same phrase or sentence 3+ times).
pub(crate) fn detect_repetition(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.chars().count() < 36 {
        return false;
    }

    // 1. Check repeated sentences / lines (>= 10 chars occurring >= 3 times)
    let mut sentence_counts: BTreeMap<String, usize> = BTreeMap::new();
    for seg in trimmed.split(['\n', '.', '。', '!', '！', '?', '？', ';', '；']) {
        let norm: String = seg.split_whitespace().collect::<Vec<_>>().join(" ");
        if norm.chars().count() >= 10 {
            let count = sentence_counts
                .entry(norm.to_ascii_lowercase())
                .or_insert(0);
            *count += 1;
            if *count >= 3 {
                return true;
            }
        }
    }

    // 2. Check consecutive repeated 12-char substring loops (works for CJK & Latin without spaces)
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() >= 48 {
        let mut window_counts: BTreeMap<String, usize> = BTreeMap::new();
        let win = 16usize;
        let step = 4usize;
        let mut i = 0;
        while i + win <= chars.len() {
            let chunk: String = chars[i..i + win].iter().collect();
            let norm = chunk.trim().to_ascii_lowercase();
            if norm.chars().count() >= 12 {
                let c = window_counts.entry(norm).or_insert(0);
                *c += 1;
                if *c >= 3 {
                    return true;
                }
            }
            i += step;
        }
    }

    false
}

struct StreamAccumulator {
    protocol: ProtocolKind,
    started: Instant,
    ttft_ms: Option<u64>,
    text: String,
    reasoning: String,
    returned_model: Option<String>,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    saw_sse_data: bool,
    stream_error: Option<String>,
}

impl StreamAccumulator {
    fn new(protocol: ProtocolKind, started: Instant) -> Self {
        Self {
            protocol,
            started,
            ttft_ms: None,
            text: String::new(),
            reasoning: String::new(),
            returned_model: None,
            input_tokens: None,
            output_tokens: None,
            saw_sse_data: false,
            stream_error: None,
        }
    }

    fn note_token_arrival(&mut self) -> Option<u64> {
        if self.ttft_ms.is_none() {
            let ms = self.started.elapsed().as_millis() as u64;
            self.ttft_ms = Some(ms);
            Some(ms)
        } else {
            None
        }
    }

    fn feed_sse_line(&mut self, line: &str) -> Option<(String, Option<String>, Option<u64>)> {
        let trimmed = line.trim();
        let payload = trimmed.strip_prefix("data:")?.trim();
        if payload.is_empty() || payload == "[DONE]" {
            return None;
        }
        let val: Value = serde_json::from_str(payload).ok()?;
        self.saw_sse_data = true;
        self.ingest_event_value(&val)
    }

    fn feed_buffered_json(&mut self, val: &Value) {
        self.ingest_event_value(val);
    }

    fn ingest_event_value(&mut self, val: &Value) -> Option<(String, Option<String>, Option<u64>)> {
        // Check for mid-stream error events
        if val.get("type").and_then(Value::as_str) == Some("error")
            || val.get("type").and_then(Value::as_str) == Some("response.failed")
        {
            let msg = val
                .pointer("/error/message")
                .or_else(|| val.pointer("/response/error/message"))
                .or_else(|| val.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("upstream stream returned an error");
            self.stream_error = Some(msg.to_string());
            return None;
        }
        // New API / One API relays commonly answer HTTP 200 and then put the
        // failure in the stream as `data: {"error":{...}}` with no `type`.
        // Without this the probe sees "some SSE data, no text" and passes.
        if let Some(err) = val.get("error").filter(|e| !e.is_null()) {
            let msg = err
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| err.as_str())
                .unwrap_or("upstream stream returned an error");
            self.stream_error = Some(msg.to_string());
            return None;
        }
        // Gemini blocks a prompt with 200 + `promptFeedback.blockReason`.
        if let Some(reason) = val
            .pointer("/promptFeedback/blockReason")
            .and_then(Value::as_str)
        {
            self.stream_error = Some(format!("prompt blocked by upstream: {reason}"));
            return None;
        }

        let mut delta_text = String::new();
        let mut delta_reasoning = String::new();

        match self.protocol {
            ProtocolKind::OpenAiChat => {
                if let Some(m) = val.get("model").and_then(Value::as_str) {
                    self.returned_model = Some(m.to_string());
                }
                if let Some(choices) = val.get("choices").and_then(Value::as_array) {
                    if let Some(first) = choices.first() {
                        // Streaming delta
                        if let Some(delta) = first.get("delta") {
                            if let Some(c) = delta.get("content").and_then(Value::as_str) {
                                delta_text.push_str(c);
                            }
                            if let Some(r) = delta
                                .get("reasoning_content")
                                .or_else(|| delta.get("reasoning"))
                                .and_then(Value::as_str)
                            {
                                delta_reasoning.push_str(r);
                            }
                        }
                        // Non-streaming message fallback
                        if let Some(msg) = first.get("message") {
                            if let Some(c) = msg.get("content").and_then(Value::as_str) {
                                delta_text.push_str(c);
                            }
                            if let Some(r) = msg
                                .get("reasoning_content")
                                .or_else(|| msg.get("reasoning"))
                                .and_then(Value::as_str)
                            {
                                delta_reasoning.push_str(r);
                            }
                        }
                    }
                }
                if let Some(usage) = val.get("usage") {
                    if let Some(p) = usage
                        .get("prompt_tokens")
                        .or_else(|| usage.get("input_tokens"))
                        .and_then(Value::as_u64)
                    {
                        self.input_tokens = Some(p);
                    }
                    if let Some(c) = usage
                        .get("completion_tokens")
                        .or_else(|| usage.get("output_tokens"))
                        .and_then(Value::as_u64)
                    {
                        self.output_tokens = Some(c);
                    }
                }
            }
            ProtocolKind::OpenAiResponses => {
                if let Some(m) = val
                    .pointer("/response/model")
                    .or_else(|| val.get("model"))
                    .and_then(Value::as_str)
                {
                    self.returned_model = Some(m.to_string());
                }
                let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
                match ev_type {
                    "response.output_text.delta" => {
                        if let Some(d) = val.get("delta").and_then(Value::as_str) {
                            delta_text.push_str(d);
                        }
                    }
                    "response.reasoning_text.delta" | "response.reasoning_summary_text.delta" => {
                        if let Some(d) = val.get("delta").and_then(Value::as_str) {
                            delta_reasoning.push_str(d);
                        }
                    }
                    "response.completed" | "response.incomplete" | "" => {
                        // Buffered or terminal response body fallback if no deltas were streamed
                        if self.text.is_empty() {
                            let output = val
                                .pointer("/response/output")
                                .or_else(|| val.get("output"))
                                .and_then(Value::as_array);
                            if let Some(items) = output {
                                for item in items {
                                    if let Some(content) =
                                        item.get("content").and_then(Value::as_array)
                                    {
                                        for part in content {
                                            if let Some(t) =
                                                part.get("text").and_then(Value::as_str)
                                            {
                                                delta_text.push_str(t);
                                            }
                                        }
                                    }
                                }
                            }
                            if delta_text.is_empty() {
                                if let Some(t) = val
                                    .pointer("/response/output_text")
                                    .or_else(|| val.get("output_text"))
                                    .and_then(Value::as_str)
                                {
                                    delta_text.push_str(t);
                                }
                            }
                        }
                    }
                    _ => {}
                }
                if let Some(usage) = val.pointer("/response/usage").or_else(|| val.get("usage")) {
                    if let Some(p) = usage
                        .get("input_tokens")
                        .or_else(|| usage.get("prompt_tokens"))
                        .and_then(Value::as_u64)
                    {
                        self.input_tokens = Some(p);
                    }
                    if let Some(c) = usage
                        .get("output_tokens")
                        .or_else(|| usage.get("completion_tokens"))
                        .and_then(Value::as_u64)
                    {
                        self.output_tokens = Some(c);
                    }
                }
            }
            ProtocolKind::AnthropicMessages => {
                if let Some(m) = val
                    .pointer("/message/model")
                    .or_else(|| val.get("model"))
                    .and_then(Value::as_str)
                {
                    self.returned_model = Some(m.to_string());
                }
                if let Some(delta) = val.get("delta") {
                    match delta.get("type").and_then(Value::as_str) {
                        Some("text_delta") => {
                            if let Some(t) = delta.get("text").and_then(Value::as_str) {
                                delta_text.push_str(t);
                            }
                        }
                        Some("thinking_delta") => {
                            if let Some(t) = delta.get("thinking").and_then(Value::as_str) {
                                delta_reasoning.push_str(t);
                            }
                        }
                        _ => {}
                    }
                }
                // Non-streaming Anthropic fallback
                if let Some(blocks) = val.get("content").and_then(Value::as_array) {
                    for b in blocks {
                        match b.get("type").and_then(Value::as_str) {
                            Some("text") => {
                                if let Some(t) = b.get("text").and_then(Value::as_str) {
                                    delta_text.push_str(t);
                                }
                            }
                            Some("thinking") => {
                                if let Some(t) = b.get("thinking").and_then(Value::as_str) {
                                    delta_reasoning.push_str(t);
                                }
                            }
                            _ => {}
                        }
                    }
                }
                if let Some(usage) = val.pointer("/message/usage").or_else(|| val.get("usage")) {
                    let base_in = usage.get("input_tokens").and_then(Value::as_u64);
                    let cache_read = usage.get("cache_read_input_tokens").and_then(Value::as_u64);
                    let cache_create = usage
                        .get("cache_creation_input_tokens")
                        .and_then(Value::as_u64);
                    if base_in.is_some() || cache_read.is_some() || cache_create.is_some() {
                        self.input_tokens = Some(
                            base_in.unwrap_or(0)
                                + cache_read.unwrap_or(0)
                                + cache_create.unwrap_or(0),
                        );
                    }
                    if let Some(out) = usage.get("output_tokens").and_then(Value::as_u64) {
                        self.output_tokens = Some(out);
                    }
                }
            }
            ProtocolKind::GeminiNative => {
                // Gemini non-streaming responses may wrap chunks in a JSON array
                let items: Vec<&Value> = if let Some(arr) = val.as_array() {
                    arr.iter().collect()
                } else {
                    vec![val]
                };
                for item in items {
                    if let Some(m) = item.get("modelVersion").and_then(Value::as_str) {
                        self.returned_model = Some(m.to_string());
                    }
                    if let Some(parts) = item
                        .pointer("/candidates/0/content/parts")
                        .and_then(Value::as_array)
                    {
                        for part in parts {
                            if let Some(t) = part.get("text").and_then(Value::as_str) {
                                if part.get("thought").and_then(Value::as_bool) == Some(true) {
                                    delta_reasoning.push_str(t);
                                } else {
                                    delta_text.push_str(t);
                                }
                            }
                        }
                    }
                    if let Some(usage) = item.get("usageMetadata") {
                        if let Some(p) = usage.get("promptTokenCount").and_then(Value::as_u64) {
                            self.input_tokens = Some(p);
                        }
                        if let Some(c) = usage.get("candidatesTokenCount").and_then(Value::as_u64) {
                            self.output_tokens = Some(c);
                        }
                    }
                }
            }
        }

        if delta_text.is_empty() && delta_reasoning.is_empty() {
            return None;
        }

        let first_ttft = self.note_token_arrival();
        self.text.push_str(&delta_text);
        self.reasoning.push_str(&delta_reasoning);
        let reasoning_opt = (!delta_reasoning.is_empty()).then_some(delta_reasoning);
        Some((delta_text, reasoning_opt, first_ttft))
    }
}

// ---------------------------------------------------------------------------
// Live Streaming Chat (`tester_chat_stream`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct ChatStreamRequest {
    pub base_url: String,
    pub raw_url_mode: bool,
    pub secret: Option<SecretString>,
    pub protocol: ProtocolKind,
    pub model: String,
    pub messages: Vec<ChatMessage>,
    pub temperature: Option<f64>,
    pub max_tokens: Option<u32>,
    pub enable_reasoning: bool,
    pub reasoning_effort: Option<ReasoningEffort>,
}

/// Stream a live multi-turn chat against any of the 4 protocols, pushing
/// [`ChatStreamEvent`]s (`Delta`, `Done`, `Error`) to `on_event` and aborting
/// immediately when `cancel` fires.
pub async fn chat_stream<F>(
    http: &reqwest::Client,
    req: ChatStreamRequest,
    mut cancel: watch::Receiver<bool>,
    mut on_event: F,
) where
    F: FnMut(ChatStreamEvent) + Send,
{
    let started = Instant::now();
    if let Err(e) = validate_http_url(&req.base_url) {
        on_event(ChatStreamEvent::Error {
            error_category: ProbeErrorCategory::WrongPathOrProtocol,
            message: e.to_string(),
            http_status: None,
        });
        return;
    }
    let base = normalize_base_url(&req.base_url, req.raw_url_mode);
    let mut payload = build_chat_payload(&req);

    let url = build_protocol_endpoint_url(&base, req.raw_url_mode, req.protocol, &req.model, true);
    // At most two parameter adaptations (`max_tokens` → `max_completion_tokens`,
    // drop `temperature`) for OpenAI reasoning models, mirroring the probe path.
    let mut adaptations_left = 2u8;
    let resp =
        loop {
            let rb = apply_protocol_auth(
                http.post(&url)
                    .header("content-type", "application/json")
                    .header("accept", "text/event-stream, application/json"),
                req.protocol,
                req.secret.as_ref(),
            )
            .json(&payload);

            let send_res = tokio::select! {
                _ = cancel.changed() => {
                    on_event(ChatStreamEvent::Error {
                        error_category: ProbeErrorCategory::Cancelled,
                        message: "chat cancelled".into(),
                        http_status: None,
                    });
                    return;
                }
                r = rb.send() => r,
            };

            let resp = match send_res {
                Ok(r) => r,
                Err(e) => {
                    on_event(ChatStreamEvent::Error {
                        error_category: classify_reqwest_error(&e),
                        message: format_reqwest_error(e, req.secret.as_ref()),
                        http_status: None,
                    });
                    return;
                }
            };

            let status_code = resp.status().as_u16();
            let headers = resp.headers().clone();

            if !(200..300).contains(&status_code) {
                let body =
                    match read_bounded_bytes(resp, MAX_ERROR_BODY_BYTES, false, Some(&mut cancel))
                        .await
                    {
                        Ok(b) => String::from_utf8_lossy(&b).to_string(),
                        Err((cat, msg)) => {
                            on_event(ChatStreamEvent::Error {
                                error_category: cat,
                                message: scrub_secret(&msg, req.secret.as_ref()),
                                http_status: Some(status_code),
                            });
                            return;
                        }
                    };
                if status_code == 400
                    && req.protocol == ProtocolKind::OpenAiChat
                    && adaptations_left > 0
                    && adapt_openai_chat_params(&mut payload, &body.to_ascii_lowercase())
                {
                    adaptations_left -= 1;
                    continue;
                }
                on_event(ChatStreamEvent::Error {
                    error_category: classify_http_error(status_code, &headers, &body),
                    message: scrub_secret(
                        &extract_concise_error_detail(&body, Some(status_code)),
                        req.secret.as_ref(),
                    ),
                    http_status: Some(status_code),
                });
                return;
            }
            break resp;
        };
    let status_code = resp.status().as_u16();
    let headers = resp.headers().clone();

    let content_type = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    let mut acc = StreamAccumulator::new(req.protocol, started);
    let mut stream = resp.bytes_stream();
    let mut raw_total = 0usize;
    let mut raw_buf = Vec::new();
    let mut line_buf = Vec::new();

    loop {
        if *cancel.borrow() {
            on_event(ChatStreamEvent::Error {
                error_category: ProbeErrorCategory::Cancelled,
                message: "chat cancelled".into(),
                http_status: Some(status_code),
            });
            return;
        }

        let item = tokio::select! {
            _ = cancel.changed() => {
                if *cancel.borrow() {
                    on_event(ChatStreamEvent::Error {
                        error_category: ProbeErrorCategory::Cancelled,
                        message: "chat cancelled".into(),
                        http_status: Some(status_code),
                    });
                    return;
                }
                continue;
            }
            c = stream.next() => c,
        };

        let Some(item) = item else {
            break;
        };
        let chunk = match item {
            Ok(c) => c,
            Err(e) => {
                on_event(ChatStreamEvent::Error {
                    error_category: classify_reqwest_error(&e),
                    message: format!(
                        "stream interrupted: {}",
                        format_reqwest_error(e, req.secret.as_ref())
                    ),
                    http_status: Some(status_code),
                });
                return;
            }
        };

        let remaining = MAX_STREAM_BUFFER_BYTES.saturating_sub(raw_total);
        if remaining == 0 {
            break;
        }
        let slice = &chunk[..chunk.len().min(remaining)];
        raw_total += slice.len();

        if raw_buf.len() < 64 * 1024 {
            let take = (64 * 1024 - raw_buf.len()).min(slice.len());
            raw_buf.extend_from_slice(&slice[..take]);
        }

        for &b in slice {
            if b == b'\n' {
                if let Ok(line) = std::str::from_utf8(&line_buf) {
                    if let Some((text, reasoning, ttft_ms)) = acc.feed_sse_line(line) {
                        on_event(ChatStreamEvent::Delta {
                            text,
                            reasoning,
                            ttft_ms,
                        });
                    }
                }
                line_buf.clear();
            } else if line_buf.len() < 256 * 1024 {
                line_buf.push(b);
            }
        }
    }

    if !line_buf.is_empty() {
        if let Ok(line) = std::str::from_utf8(&line_buf) {
            if let Some((text, reasoning, ttft_ms)) = acc.feed_sse_line(line) {
                on_event(ChatStreamEvent::Delta {
                    text,
                    reasoning,
                    ttft_ms,
                });
            }
        }
    }

    if !acc.saw_sse_data {
        let raw_text = String::from_utf8_lossy(&raw_buf);
        if looks_like_html(Some(&content_type), &raw_text) {
            on_event(ChatStreamEvent::Error {
                error_category: ProbeErrorCategory::NonJsonHtml,
                message: "HTTP 200 returned HTML instead of API response".into(),
                http_status: Some(status_code),
            });
            return;
        }
        if let Ok(val) = serde_json::from_str::<Value>(raw_text.trim()) {
            if let Some((text, reasoning, ttft_ms)) = acc.ingest_event_value(&val) {
                on_event(ChatStreamEvent::Delta {
                    text,
                    reasoning,
                    ttft_ms,
                });
            }
        }
    }

    if let Some(err_msg) = acc.stream_error.take() {
        on_event(ChatStreamEvent::Error {
            error_category: ProbeErrorCategory::UpstreamError,
            message: scrub_secret(&err_msg, req.secret.as_ref()),
            http_status: Some(status_code),
        });
        return;
    }

    if acc.text.trim().is_empty()
        && acc.reasoning.trim().is_empty()
        && acc.output_tokens.unwrap_or(0) == 0
    {
        on_event(ChatStreamEvent::Error {
            error_category: ProbeErrorCategory::UpstreamError,
            message: "upstream returned an empty reply".into(),
            http_status: Some(status_code),
        });
        return;
    }

    let total_ms = started.elapsed().as_millis() as u64;
    let tokens_per_sec = compute_tokens_per_sec(acc.output_tokens, acc.ttft_ms, total_ms);
    on_event(ChatStreamEvent::Done {
        total_ms,
        input_tokens: acc.input_tokens,
        output_tokens: acc.output_tokens,
        tokens_per_sec,
        returned_model: acc.returned_model,
    });
}

/// Rewrite an OpenAI Chat payload after a 400 that names a parameter the
/// model refuses. Returns whether anything changed (and so a resend helps).
fn adapt_openai_chat_params(payload: &mut Value, err_lower: &str) -> bool {
    let Some(obj) = payload.as_object_mut() else {
        return false;
    };
    let mut changed = false;
    if rejects_max_tokens(err_lower) {
        if let Some(max) = obj.remove("max_tokens") {
            obj.insert("max_completion_tokens".into(), max);
            changed = true;
        }
    }
    if rejects_temperature(err_lower) && obj.remove("temperature").is_some() {
        changed = true;
    }
    if err_lower.contains("stream_options") && obj.remove("stream_options").is_some() {
        changed = true;
    }
    changed
}

fn effective_reasoning_effort(req: &ChatStreamRequest) -> Option<ReasoningEffort> {
    req.reasoning_effort
        .or_else(|| req.enable_reasoning.then_some(ReasoningEffort::Medium))
}

fn build_chat_payload(req: &ChatStreamRequest) -> Value {
    let max_tokens = req.max_tokens.unwrap_or(1024);
    let reasoning_effort = effective_reasoning_effort(req);
    match req.protocol {
        ProtocolKind::OpenAiChat => {
            let messages: Vec<Value> = req
                .messages
                .iter()
                .map(|m| {
                    let role = match m.role {
                        ChatRole::System => "system",
                        ChatRole::User => "user",
                        ChatRole::Assistant => "assistant",
                    };
                    json!({ "role": role, "content": m.content })
                })
                .collect();
            let mut body = json!({
                "model": req.model,
                "messages": messages,
                "stream": true,
                "stream_options": { "include_usage": true },
                "max_tokens": max_tokens,
            });
            if let Some(t) = req.temperature {
                body["temperature"] = json!(t);
            }
            if let Some(effort) = reasoning_effort {
                body["reasoning_effort"] = json!(effort.as_str());
            }
            body
        }
        ProtocolKind::OpenAiResponses => {
            let mut instructions = Vec::new();
            let mut input = Vec::new();
            for m in &req.messages {
                match m.role {
                    ChatRole::System => instructions.push(m.content.clone()),
                    ChatRole::User => input.push(json!({ "role": "user", "content": m.content })),
                    ChatRole::Assistant => {
                        input.push(json!({ "role": "assistant", "content": m.content }))
                    }
                }
            }
            let mut body = json!({
                "model": req.model,
                "input": input,
                "stream": true,
                "max_output_tokens": max_tokens,
            });
            if !instructions.is_empty() {
                body["instructions"] = json!(instructions.join("\n"));
            }
            if let Some(t) = req.temperature {
                body["temperature"] = json!(t);
            }
            if let Some(effort) = reasoning_effort {
                body["reasoning"] = json!({ "effort": effort.as_str() });
            }
            body
        }
        ProtocolKind::AnthropicMessages => {
            let mut system_parts = Vec::new();
            let mut messages = Vec::new();
            for m in &req.messages {
                match m.role {
                    ChatRole::System => system_parts.push(m.content.clone()),
                    ChatRole::User => {
                        messages.push(json!({ "role": "user", "content": m.content }))
                    }
                    ChatRole::Assistant => {
                        messages.push(json!({ "role": "assistant", "content": m.content }))
                    }
                }
            }
            let mut body = json!({
                "model": req.model,
                "messages": messages,
                "max_tokens": max_tokens,
                "stream": true,
            });
            if !system_parts.is_empty() {
                body["system"] = json!(system_parts.join("\n"));
            }
            match reasoning_effort {
                Some(effort) if effort.is_disabled() => {
                    body["thinking"] = json!({ "type": "disabled" });
                    if let Some(t) = req.temperature {
                        body["temperature"] = json!(t);
                    }
                }
                Some(effort) => {
                    // Anthropic requires `budget_tokens < max_tokens` and rejects
                    // any temperature but the default while thinking. The UI's
                    // defaults (1024 tokens, 0.7) violate both.
                    let budget = effort.budget_tokens().unwrap_or(1024);
                    if max_tokens <= budget {
                        body["max_tokens"] = json!(budget + max_tokens.max(1024));
                    }
                    body["thinking"] = json!({ "type": "enabled", "budget_tokens": budget });
                }
                None => {
                    if let Some(t) = req.temperature {
                        body["temperature"] = json!(t);
                    }
                }
            }
            body
        }
        ProtocolKind::GeminiNative => {
            let mut system_parts = Vec::new();
            let mut contents = Vec::new();
            for m in &req.messages {
                match m.role {
                    ChatRole::System => system_parts.push(m.content.clone()),
                    ChatRole::User => contents.push(json!({
                        "role": "user",
                        "parts": [{ "text": m.content }]
                    })),
                    ChatRole::Assistant => contents.push(json!({
                        "role": "model",
                        "parts": [{ "text": m.content }]
                    })),
                }
            }
            let mut gen_cfg = json!({ "maxOutputTokens": max_tokens });
            if let Some(t) = req.temperature {
                gen_cfg["temperature"] = json!(t);
            }
            if let Some(effort) = reasoning_effort {
                if effort.is_disabled() {
                    gen_cfg["thinkingConfig"] = json!({
                        "includeThoughts": false,
                        "thinkingBudget": 0
                    });
                } else if req.model.to_ascii_lowercase().contains("gemini-3") {
                    if let Some(level) = effort.gemini_thinking_level() {
                        gen_cfg["thinkingConfig"] = json!({
                            "includeThoughts": true,
                            "thinkingLevel": level
                        });
                    }
                } else if let Some(budget) = effort.budget_tokens() {
                    gen_cfg["thinkingConfig"] = json!({
                        "includeThoughts": true,
                        "thinkingBudget": budget
                    });
                }
            }
            let mut body = json!({
                "contents": contents,
                "generationConfig": gen_cfg,
            });
            if !system_parts.is_empty() {
                body["systemInstruction"] = json!({
                    "parts": [{ "text": system_parts.join("\n") }]
                });
            }
            body
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_mismatch_tolerates_dated_snapshots_and_catches_spoofs() {
        assert!(!is_model_mismatch("gpt-4o", "gpt-4o-2024-08-06"));
        assert!(!is_model_mismatch("openai/gpt-5", "gpt-5-2025-08-07"));
        assert!(!is_model_mismatch(
            "claude-sonnet-4-5",
            "claude-sonnet-4-5-20250929"
        ));
        assert!(!is_model_mismatch("gpt-4", "gpt-4-0613"));
        assert!(!is_model_mismatch(
            "gemini-1.5-pro",
            "models/gemini-1.5-pro-002"
        ));
        assert!(!is_model_mismatch(
            "claude-3-5-sonnet-20241022",
            "claude-3-5-sonnet@20241022"
        ));
        assert!(!is_model_mismatch(
            "gemini-2.5-pro",
            "gemini-2.5-pro-preview-06-05"
        ));
        assert!(!is_model_mismatch(
            "claude-3-7-sonnet-latest",
            "claude-3-7-sonnet-20250219"
        ));
        assert!(!is_model_mismatch("claude-sonnet-4.5", "claude-sonnet-4-5"));
        assert!(!is_model_mismatch("gpt-4o", "openai/gpt-4o"));
        assert!(is_model_mismatch("gpt-6-astra", "codex-gpt-5"));
        assert!(is_model_mismatch("claude-opus-4", "gpt-4o-mini"));
    }

    #[test]
    fn model_mismatch_catches_same_family_downgrades() {
        // The substitutions relays actually make: same family, cheaper tier.
        for (requested, returned) in [
            ("gpt-4o", "gpt-4o-mini"),
            ("gpt-4o", "gpt-4o-mini-2024-07-18"),
            ("gemini-2.5-flash", "gemini-2.5-flash-lite"),
            ("claude-sonnet-4-5", "claude-sonnet-4"),
            ("claude-opus-4-1", "claude-opus-4"),
            ("claude-opus-4-1-20250805", "claude-opus-4-20250514"),
            ("gpt-5", "gpt-5-nano"),
            ("deepseek-reasoner", "deepseek-chat"),
        ] {
            assert!(
                is_model_mismatch(requested, returned),
                "{requested} -> {returned} must be flagged"
            );
        }
    }

    #[test]
    fn repetition_detector_flags_looping_output() {
        let normal = "I am Claude, an AI assistant created by Anthropic.";
        assert!(!detect_repetition(normal));

        let looping = "Hello world from this broken model. Hello world from this broken model. Hello world from this broken model.";
        assert!(detect_repetition(looping));
    }

    #[test]
    fn sanitize_url_strips_query_and_credentials() {
        assert_eq!(
            sanitize_url_for_display(
                "https://generativelanguage.googleapis.com/v1beta/models?key=AIzaSecret123#frag"
            ),
            "https://generativelanguage.googleapis.com/v1beta/models"
        );
    }

    #[test]
    fn rejects_non_http_schemes_and_allows_loopback() {
        assert!(validate_http_url("http://127.0.0.1:11434/v1").is_ok());
        assert!(validate_http_url("http://[::1]:8080/v1").is_ok());
        assert!(validate_http_url("http://192.168.1.50:1234/v1").is_ok());
        assert!(validate_http_url("file:///etc/passwd").is_err());
        assert!(validate_http_url("ftp://example.com").is_err());
    }

    fn sample_chat_req(
        protocol: ProtocolKind,
        model: &str,
        enable_reasoning: bool,
        reasoning_effort: Option<ReasoningEffort>,
    ) -> ChatStreamRequest {
        ChatStreamRequest {
            base_url: "https://api.example.com/v1".into(),
            raw_url_mode: false,
            secret: None,
            protocol,
            model: model.into(),
            messages: vec![ChatMessage {
                role: ChatRole::User,
                content: "hi".into(),
            }],
            temperature: Some(0.7),
            max_tokens: Some(1024),
            enable_reasoning,
            reasoning_effort,
        }
    }

    #[test]
    fn build_chat_payload_applies_reasoning_effort_across_protocols() {
        // OpenAI Chat: default omits reasoning_effort
        let p = build_chat_payload(&sample_chat_req(
            ProtocolKind::OpenAiChat,
            "gpt-5",
            false,
            None,
        ));
        assert!(p.get("reasoning_effort").is_none());

        // Legacy enable_reasoning=true without explicit effort falls back to medium
        let p = build_chat_payload(&sample_chat_req(
            ProtocolKind::OpenAiChat,
            "gpt-5",
            true,
            None,
        ));
        assert_eq!(p["reasoning_effort"], json!("medium"));

        // Explicit xhigh & off are sent verbatim
        let p = build_chat_payload(&sample_chat_req(
            ProtocolKind::OpenAiChat,
            "qwen3-max",
            true,
            Some(ReasoningEffort::Xhigh),
        ));
        assert_eq!(p["reasoning_effort"], json!("xhigh"));

        let p = build_chat_payload(&sample_chat_req(
            ProtocolKind::OpenAiChat,
            "qwen3-max",
            false,
            Some(ReasoningEffort::Off),
        ));
        assert_eq!(p["reasoning_effort"], json!("off"));

        // OpenAI Responses
        let p = build_chat_payload(&sample_chat_req(
            ProtocolKind::OpenAiResponses,
            "gpt-5.2",
            true,
            Some(ReasoningEffort::High),
        ));
        assert_eq!(p["reasoning"], json!({ "effort": "high" }));

        let p = build_chat_payload(&sample_chat_req(
            ProtocolKind::OpenAiResponses,
            "gpt-5.2",
            false,
            Some(ReasoningEffort::None),
        ));
        assert_eq!(p["reasoning"], json!({ "effort": "none" }));

        // Anthropic Messages: high maps to budget_tokens=8192 and strips temperature
        let p = build_chat_payload(&sample_chat_req(
            ProtocolKind::AnthropicMessages,
            "claude-sonnet-4-5",
            true,
            Some(ReasoningEffort::High),
        ));
        assert_eq!(
            p["thinking"],
            json!({ "type": "enabled", "budget_tokens": 8192 })
        );
        assert_eq!(p["max_tokens"], json!(9216));
        assert!(p.get("temperature").is_none());

        // Anthropic Messages: off disables thinking and preserves temperature
        let p = build_chat_payload(&sample_chat_req(
            ProtocolKind::AnthropicMessages,
            "claude-sonnet-4-5",
            false,
            Some(ReasoningEffort::Off),
        ));
        assert_eq!(p["thinking"], json!({ "type": "disabled" }));
        assert_eq!(p["temperature"], json!(0.7));

        // Gemini 2.5 uses thinkingBudget
        let p = build_chat_payload(&sample_chat_req(
            ProtocolKind::GeminiNative,
            "gemini-2.5-pro",
            true,
            Some(ReasoningEffort::Low),
        ));
        assert_eq!(
            p["generationConfig"]["thinkingConfig"],
            json!({ "includeThoughts": true, "thinkingBudget": 2048 })
        );

        // Gemini 3 uses thinkingLevel
        let p = build_chat_payload(&sample_chat_req(
            ProtocolKind::GeminiNative,
            "gemini-3-flash-preview",
            true,
            Some(ReasoningEffort::High),
        ));
        assert_eq!(
            p["generationConfig"]["thinkingConfig"],
            json!({ "includeThoughts": true, "thinkingLevel": "HIGH" })
        );

        // Gemini off sets thinkingBudget: 0
        let p = build_chat_payload(&sample_chat_req(
            ProtocolKind::GeminiNative,
            "gemini-2.5-flash",
            false,
            Some(ReasoningEffort::Off),
        ));
        assert_eq!(
            p["generationConfig"]["thinkingConfig"],
            json!({ "includeThoughts": false, "thinkingBudget": 0 })
        );
    }
}
