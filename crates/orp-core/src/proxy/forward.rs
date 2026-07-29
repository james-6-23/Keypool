//! The single forwarding core shared by all three proxy routes.
//!
//! CONTRACT.md §1 says the OpenAI path, the Anthropic path and the models
//! listing differ only in method and URL suffix, so there is exactly one
//! function here and the routes are three registrations of the same handler.
//!
//! The other thing this file owes the project is the retry boundary of
//! CONTRACT.md §2.1. It is marked in the source below and everything is
//! arranged around it.

use std::time::Instant;

use axum::body::Body;
use axum::extract::Request;
use axum::response::Response;
use bytes::Bytes;
use http::header::CONTENT_TYPE;
use http::{HeaderMap, HeaderValue, Method, StatusCode};
use serde_json::json;

use crate::proxy::headers;
use crate::proxy::server::AppState;

/// Cap on the buffered request body. CONTRACT.md §2.1 requires buffering the
/// whole body so a retry can re-send it; buffering without a cap is a one-line
/// OOM. 64 MiB is orders of magnitude above any real chat payload.
const MAX_BODY_BYTES: usize = 64 * 1024 * 1024;

/// Forward one client request upstream and relay the response back.
///
/// **Invariant:** the upstream path is the client's path, verbatim. Every route
/// in [`crate::proxy::server::router`] is registered at exactly the suffix the
/// upstream uses (`/v1/chat/completions`, `/v1/messages`, `/v1/models`), so
/// there is no route→URL mapping table that can drift. Adding a route whose
/// upstream path differs means giving this function an explicit path argument,
/// not special-casing it at the call site.
pub async fn forward(state: AppState, req: Request) -> Response {
    let started = Instant::now();
    let (parts, body) = req.into_parts();

    // CONTRACT.md §2.1, first line of the pseudocode: buffer the body up front.
    // There is no retry yet, but doing it now is the whole point — an axum
    // `Body` is a one-shot stream and cannot be re-sent, whereas `Bytes` clones
    // for free (it is refcounted, not copied). Phase 5 therefore adds a loop,
    // not a rewrite.
    let body = match axum::body::to_bytes(body, MAX_BODY_BYTES).await {
        Ok(b) => b,
        Err(e) => {
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                "invalid_request_error",
                format!("could not read the request body (limit {MAX_BODY_BYTES} bytes): {e}"),
            );
        }
    };

    let url = upstream_url(
        &state.config.upstream_base,
        parts.uri.path(),
        parts.uri.query(),
    );

    let Some(lease) = state.keys.next() else {
        return error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "no_api_key",
            format!(
                "no usable API key: set {} to an OpenRouter key",
                crate::proxy::keysource::EnvKeySource::VAR
            ),
        );
    };

    let out_headers = headers::upstream_request_headers(&parts.headers, &lease.secret);

    // ───────────────────────── retryable region starts ─────────────────────────
    // Phase 5 wraps *this call and nothing else* in `loop { .. }`, consulting
    // CONTRACT.md §2.2 on the returned status to decide continue-or-break.
    let attempt = attempt_upstream(&state.http, &parts.method, &url, out_headers, body).await;

    // ══════════════════════ RETRY BOUNDARY — CONTRACT.md §2.1 ══════════════════
    //
    // Above this line nothing is committed: the body is still an intact `Bytes`
    // we can re-send, no key outcome is final, and not one byte has reached the
    // client. That is the entire retryable window.
    //
    // Below this line we commit. `relay_response` decides streaming-vs-buffered
    // from the response head and then starts writing to the client. Once the
    // status line is out, an upstream failure mid-stream can only be recorded —
    // §2.1: "一旦开始向客户端写 body，永不重试".
    //
    // If a future change makes you want to retry from below here, the answer is
    // no: the client has already been told what is happening.
    // ═══════════════════════════════════════════════════════════════════════════

    let upstream = match attempt {
        Ok(resp) => resp,
        Err(e) => {
            // Phase 5: this is CONTRACT.md §2.2's last row (network timeout /
            // connect failure) — cool the key for 15s and try the next one.
            // With one env key there is nothing to rotate to, so it surfaces.
            tracing::warn!(%url, key = %lease.masked(), error = %e, "upstream request failed");
            return error_response(
                StatusCode::BAD_GATEWAY,
                "upstream_error",
                format!("could not reach the upstream: {e}"),
            );
        }
    };

    let status = upstream.status();
    let streaming = is_event_stream(upstream.headers());
    tracing::info!(
        method = %parts.method,
        path = %parts.uri.path(),
        key = %lease.masked(),
        key_id = ?lease.id,
        status = status.as_u16(),
        streaming,
        head_ms = started.elapsed().as_millis() as u64,
        "upstream responded"
    );

    relay_response(upstream, streaming).await
}

/// One upstream round trip with one key, stopping the instant the response
/// *head* is available.
///
/// This is deliberately the smallest unit that can be retried: it returns
/// before any of the body has been read, which is precisely the boundary
/// CONTRACT.md §2.1 draws. Phase 5's `forward_with_retry` loops over exactly
/// this signature.
async fn attempt_upstream(
    http: &reqwest::Client,
    method: &Method,
    url: &str,
    headers: HeaderMap,
    body: Bytes,
) -> reqwest::Result<reqwest::Response> {
    let mut rb = http.request(method.clone(), url).headers(headers);
    // A GET with an explicit empty body would add `content-length: 0`, which
    // some upstreams treat differently from no body at all.
    if !body.is_empty() {
        rb = rb.body(body);
    }
    rb.send().await
}

/// The point of no return. Relays status, headers and body to the client.
///
/// `streaming` is computed by the caller from the response head, so that the
/// decision is visibly *after* the retry boundary and cannot accidentally be
/// pulled back inside a retry loop.
async fn relay_response(upstream: reqwest::Response, streaming: bool) -> Response {
    let status = upstream.status();
    let out_headers = headers::client_response_headers(upstream.headers());

    let body = if streaming {
        // `bytes_stream()` yields each chunk as it comes off the socket;
        // `Body::from_stream` hands each one straight to the client without
        // collecting them. That is what makes tokens appear as they are
        // generated instead of all at once at the end.
        //
        // No SSE parsing here on purpose — CONTRACT.md puts usage accounting in
        // Phase 10, and a passthrough that does not understand the frames
        // cannot corrupt them.
        //
        // If the upstream stream breaks halfway, hyper aborts the response body
        // and the client sees a truncated stream. Per §2.1 that is the correct
        // outcome: we are past the boundary, so it is recorded, not repaired.
        Body::from_stream(upstream.bytes_stream())
    } else {
        // Buffered path. Reading the body can still fail, and because nothing
        // has been written to the client yet we can turn that into a clean 502
        // rather than a truncated 200.
        match upstream.bytes().await {
            Ok(b) => Body::from(b),
            Err(e) => {
                return error_response(
                    StatusCode::BAD_GATEWAY,
                    "upstream_error",
                    format!("upstream response body failed: {e}"),
                );
            }
        }
    };

    let mut resp = Response::new(body);
    *resp.status_mut() = status;
    *resp.headers_mut() = out_headers;
    resp
}

/// `text/event-stream`, tolerating a `; charset=utf-8` suffix and any casing.
fn is_event_stream(headers: &HeaderMap) -> bool {
    headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|essence| essence.trim().eq_ignore_ascii_case("text/event-stream"))
}

/// `{upstream_base}{path}?{query}`, tolerating a trailing slash on the base.
fn upstream_url(base: &str, path: &str, query: Option<&str>) -> String {
    let base = base.trim_end_matches('/');
    match query {
        Some(q) if !q.is_empty() => format!("{base}{path}?{q}"),
        _ => format!("{base}{path}"),
    }
}

/// Errors are shaped like OpenAI's so that clients which parse error bodies
/// (Claude Code among them) show something useful instead of choking.
fn error_response(status: StatusCode, kind: &str, message: impl Into<String>) -> Response {
    let message = message.into();
    let body = json!({ "error": { "message": message, "type": kind } }).to_string();
    let mut resp = Response::new(Body::from(body));
    *resp.status_mut() = status;
    resp.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_upstream_urls() {
        assert_eq!(
            upstream_url("https://openrouter.ai/api", "/v1/messages", None),
            "https://openrouter.ai/api/v1/messages"
        );
        assert_eq!(
            upstream_url("https://openrouter.ai/api/", "/v1/models", None),
            "https://openrouter.ai/api/v1/models"
        );
        assert_eq!(
            upstream_url("http://127.0.0.1:1", "/v1/models", Some("category=x")),
            "http://127.0.0.1:1/v1/models?category=x"
        );
        assert_eq!(
            upstream_url("http://127.0.0.1:1", "/v1/models", Some("")),
            "http://127.0.0.1:1/v1/models"
        );
    }

    #[test]
    fn detects_event_streams() {
        let mut h = HeaderMap::new();
        assert!(!is_event_stream(&h));

        h.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        assert!(!is_event_stream(&h));

        h.insert(CONTENT_TYPE, HeaderValue::from_static("text/event-stream"));
        assert!(is_event_stream(&h));

        h.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("Text/Event-Stream; charset=utf-8"),
        );
        assert!(is_event_stream(&h));
    }
}
