//! The single forwarding core shared by all three proxy routes.
//!
//! CONTRACT.md §1 says the OpenAI path, the Anthropic path and the models
//! listing differ only in method and URL suffix, so there is exactly one
//! function here and the routes are three registrations of the same handler.
//!
//! The other thing this file owes the project is the retry boundary of
//! CONTRACT.md §2.1. It is marked in the source below and everything is
//! arranged around it.
//!
//! # Bodies are relayed byte-verbatim — do not enable reqwest decompression
//!
//! This proxy never re-encodes a response body: whatever bytes the upstream
//! sent are the bytes the client gets, and the upstream's `content-encoding`
//! is relayed alongside them. That is only true because the workspace builds
//! `reqwest` with `default-features = false` and no `gzip`/`brotli`/`deflate`/
//! `zstd` feature. With any of those on, reqwest transparently decompresses
//! and the relayed `content-encoding: gzip` becomes a lie the client cannot
//! detect — it will try to gunzip plaintext and fail with something
//! unrecognisable.
//!
//! A `#[cfg(feature = "gzip")] compile_error!(..)` guard here does **not**
//! work, and this was measured rather than assumed. Adding `features =
//! ["gzip"]` to this crate's own `reqwest` dependency and then building:
//!
//!   * the guard does not fire — the build succeeds. `feature = "gzip"` names
//!     an `orp-core` feature, not a `reqwest` one, so it is simply never set.
//!     rustc says as much via `unexpected_cfg_value`, suggesting we declare a
//!     `zstd` feature of our own.
//!   * worse, those `unexpected_cfgs` warnings fire whether or not
//!     decompression is on, so the guard breaks `clippy -- -D warnings`
//!     unconditionally: a tripwire that is always tripped and never right.
//!
//! Cargo feature unification also means any crate in the graph can enable
//! `reqwest/gzip` without this crate's feature set changing at all, so even a
//! passthrough feature would leave the hole open.
//!
//! The guard is therefore behavioural, and it was verified to catch the real
//! regression the compile guard missed: with `reqwest/gzip` enabled,
//! `compressed_bodies_are_relayed_without_re_encoding` in `tests/forwarding.rs`
//! fails with "content-encoding was dropped — reqwest decompressed the body".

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

    // Decided from the path before anything can fail, so that every early
    // return below is already shaped for the caller (CONTRACT.md §1).
    let dialect = ErrorDialect::for_path(parts.uri.path());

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
                dialect,
                INVALID_REQUEST,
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
        // CONTRACT.md §1 groups "no usable key" with the upstream failures and
        // gives them one pair of `type` strings, so the distinguishing detail
        // lives in the message and the 503 rather than in a bespoke type name.
        return error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            dialect,
            UPSTREAM_ERROR,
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
                dialect,
                UPSTREAM_ERROR,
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

    relay_response(upstream, streaming, dialect).await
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
async fn relay_response(
    upstream: reqwest::Response,
    streaming: bool,
    dialect: ErrorDialect,
) -> Response {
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
                    dialect,
                    UPSTREAM_ERROR,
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

/// Which error dialect the caller speaks.
///
/// CONTRACT.md §1: an error the *proxy* originates has to be shaped for the
/// route family, because the two client families parse different envelopes.
/// Claude Code reads the Anthropic shape and renders garbage on an OpenAI one.
/// Errors the *upstream* returns are relayed verbatim and never come here.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ErrorDialect {
    OpenAi,
    Anthropic,
}

impl ErrorDialect {
    fn for_path(path: &str) -> Self {
        match path {
            "/v1/messages" => Self::Anthropic,
            // `/v1/chat/completions`, `/v1/models`, and anything added later
            // that is not the Anthropic skin.
            _ => Self::OpenAi,
        }
    }
}

/// The two `type` strings for one failure, one per dialect. They differ because
/// each family has its own vocabulary — `api_error` is Anthropic's generic
/// server-side failure, and there is no Anthropic equivalent of the name
/// CONTRACT.md gives the OpenAI side.
#[derive(Debug, Clone, Copy)]
struct ErrorKind {
    openai: &'static str,
    anthropic: &'static str,
}

/// Upstream unreachable, or (Phase 5) retries exhausted. CONTRACT.md §1 spells
/// both of these strings out.
const UPSTREAM_ERROR: ErrorKind = ErrorKind {
    openai: "upstream_error",
    anthropic: "api_error",
};

/// The client's own request was unusable — we never got as far as the upstream.
/// Not in CONTRACT.md's table, which only covers upstream-reachability
/// failures; `invalid_request_error` is the name both families already use.
const INVALID_REQUEST: ErrorKind = ErrorKind {
    openai: "invalid_request_error",
    anthropic: "invalid_request_error",
};

fn error_response(
    status: StatusCode,
    dialect: ErrorDialect,
    kind: ErrorKind,
    message: impl Into<String>,
) -> Response {
    let message = message.into();
    // Shapes are quoted verbatim from CONTRACT.md §1. `code` is explicitly
    // present-and-null on the OpenAI side; some SDKs distinguish absent
    // from null.
    let body = match dialect {
        ErrorDialect::OpenAi => json!({
            "error": { "message": message, "type": kind.openai, "code": null }
        }),
        ErrorDialect::Anthropic => json!({
            "type": "error",
            "error": { "type": kind.anthropic, "message": message }
        }),
    };

    let mut resp = Response::new(Body::from(body.to_string()));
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
    fn picks_the_error_dialect_from_the_route() {
        assert_eq!(
            ErrorDialect::for_path("/v1/messages"),
            ErrorDialect::Anthropic
        );
        assert_eq!(
            ErrorDialect::for_path("/v1/chat/completions"),
            ErrorDialect::OpenAi
        );
        assert_eq!(ErrorDialect::for_path("/v1/models"), ErrorDialect::OpenAi);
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
