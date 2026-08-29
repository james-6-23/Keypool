//! The single forwarding core shared by every provider route.
//!
//! CONTRACT.md §1 says the OpenAI path, the Anthropic path and the models
//! listing differ only in method and URL suffix, so there is exactly one
//! function here and the routes are registrations of the same handler.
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

use std::borrow::Cow;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::Request;
use axum::response::Response;
use bytes::Bytes;
use chrono::{DateTime, Utc};
use http::header::{CONTENT_TYPE, WWW_AUTHENTICATE};
use http::{HeaderMap, HeaderValue, Method, StatusCode};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use crate::proxy::headers::{self, UpstreamAuth};
use crate::proxy::keysource::{KeyLease, KeySelection};
use crate::proxy::policy;
use crate::proxy::server::AppState;
use crate::types::{ErrorKind, RequestLog, RequestOrigin, RequestStarted};

/// Cap on the buffered request body. CONTRACT.md §2.1 requires buffering the
/// whole body so a retry can re-send it; buffering without a cap is a one-line
/// OOM. 64 MiB is orders of magnitude above any real chat payload.
const MAX_BODY_BYTES: usize = 64 * 1024 * 1024;
const CLAUDE_MODEL_PREFIX: &str = "anthropic/claude-";

#[derive(Deserialize)]
struct ModelHint<'a> {
    #[serde(borrow)]
    model: Option<Cow<'a, str>>,
}

/// Read only the top-level model hint from a JSON body. The original `Bytes`
/// are still relayed verbatim; this is metadata for scheduling and logs, never
/// a body transformation.
fn model_hint_from_body(body: &[u8]) -> Option<String> {
    serde_json::from_slice::<ModelHint<'_>>(body)
        .ok()?
        .model
        .map(Cow::into_owned)
}

fn key_selection_for_model(model: Option<&str>) -> KeySelection {
    let Some(model) = model else {
        return KeySelection::General;
    };
    let claude_prefix = model
        .get(..CLAUDE_MODEL_PREFIX.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(CLAUDE_MODEL_PREFIX));
    if claude_prefix && model.len() > CLAUDE_MODEL_PREFIX.len() {
        KeySelection::Claude
    } else {
        KeySelection::General
    }
}

/// Resolve the local route to its upstream URL, isolated key pool, and
/// credential shape. Provider choice comes only from the route prefix; model
/// names are never allowed to move a request between providers.
fn upstream_route(
    config: &crate::Config,
    client_path: &str,
    query: Option<&str>,
    model: Option<&str>,
) -> (String, KeySelection, UpstreamAuth) {
    let (base, upstream_path, selection, auth) = match client_path {
        "/deepseek/v1/chat/completions" => (
            config.deepseek_upstream_base.as_str(),
            "/chat/completions",
            KeySelection::DeepSeek,
            UpstreamAuth::DeepSeekOpenAi,
        ),
        "/deepseek/v1/responses" => (
            config.deepseek_upstream_base.as_str(),
            "/responses",
            KeySelection::DeepSeek,
            UpstreamAuth::DeepSeekOpenAi,
        ),
        "/deepseek/v1/messages" => (
            config.deepseek_upstream_base.as_str(),
            "/anthropic/v1/messages",
            KeySelection::DeepSeek,
            UpstreamAuth::DeepSeekAnthropic,
        ),
        "/deepseek/v1/models" => (
            config.deepseek_upstream_base.as_str(),
            "/models",
            KeySelection::DeepSeek,
            UpstreamAuth::DeepSeekOpenAi,
        ),
        _ => (
            config.upstream_base.as_str(),
            client_path,
            key_selection_for_model(model),
            UpstreamAuth::OpenRouter,
        ),
    };
    (upstream_url(base, upstream_path, query), selection, auth)
}

#[cfg(test)]
fn key_selection_for_body(body: &[u8]) -> KeySelection {
    let model = model_hint_from_body(body);
    key_selection_for_model(model.as_deref())
}

/// Forward one client request upstream and relay the response back.
///
/// OpenRouter paths are forwarded verbatim. DeepSeek's explicit `/deepseek`
/// namespace is mapped by [`upstream_route`] to its OpenAI or Anthropic API
/// path and to the DeepSeek-only key selection.
pub async fn forward(state: AppState, req: Request) -> Response {
    let started = Instant::now();
    let (parts, body) = req.into_parts();

    // Decided from the path before anything can fail, so that every early
    // return below is already shaped for the caller (CONTRACT.md §1).
    let dialect = ErrorDialect::for_path(parts.uri.path());

    // Accumulates the §3.1 record as we go. Every exit path below finishes it,
    // which is why it is built here rather than at each `return`.
    let mut rec = Recorder::new(&parts, started);

    // Authenticate before buffering the body or touching the key pool. The
    // client's credential is still stripped later and can never reach the
    // upstream; this check only decides whether the local caller may proceed.
    if !headers::client_is_authorized(&parts.headers, &state.config.proxy_api_key) {
        let message =
            "client authentication failed: use the proxy access key configured in Keypool Settings";
        rec.finish_proxy(
            &state,
            StatusCode::UNAUTHORIZED,
            Some(ErrorKind::Unauthorized),
            message,
        );
        let mut response = error_response(
            StatusCode::UNAUTHORIZED,
            dialect,
            AUTHENTICATION_ERROR,
            message,
        );
        response.headers_mut().insert(
            WWW_AUTHENTICATE,
            HeaderValue::from_static("Bearer realm=\"Keypool\""),
        );
        return response;
    }

    // Browser-origin gate, after authentication and before buffering the body
    // or touching the key pool. A website must not be able to spend pool keys
    // through this proxy: loopback blocks other machines, but any page in the
    // user's browser can fetch a loopback address without CORS preflight.
    // Native clients never send `Origin`, so only the Keypool webview itself
    // and the Vite dev server are allowed to arrive with one.
    if !headers::client_origin_is_allowed(&parts.headers) {
        let message = "requests from this browser origin are blocked: only the ".to_string()
            + "Keypool app itself may call the proxy from a browser; use curl, "
            + "Claude Code or an SDK (which send no Origin header) instead";
        rec.finish_proxy(
            &state,
            StatusCode::FORBIDDEN,
            Some(ErrorKind::OriginBlocked),
            &message,
        );
        return error_response(
            StatusCode::FORBIDDEN,
            dialect,
            AUTHENTICATION_ERROR,
            message,
        );
    }

    // CONTRACT.md §2.1, first line of the pseudocode: buffer the body up front.
    // There is no retry yet, but doing it now is the whole point — an axum
    // `Body` is a one-shot stream and cannot be re-sent, whereas `Bytes` clones
    // for free (it is refcounted, not copied). Phase 5 therefore adds a loop,
    // not a rewrite.
    let body = match axum::body::to_bytes(body, MAX_BODY_BYTES).await {
        Ok(b) => b,
        Err(e) => {
            let msg =
                format!("could not read the request body (limit {MAX_BODY_BYTES} bytes): {e}");
            // Proxy-origin: the upstream was never touched. v3 added
            // `BadRequest` for exactly this case, so `errorKind: null` now
            // means success and nothing else.
            rec.finish_proxy(
                &state,
                StatusCode::PAYLOAD_TOO_LARGE,
                Some(ErrorKind::BadRequest),
                &msg,
            );
            return error_response(StatusCode::PAYLOAD_TOO_LARGE, dialect, INVALID_REQUEST, msg);
        }
    };
    let model = model_hint_from_body(&body);
    rec.set_model(model.clone());
    let (url, key_selection, upstream_auth) = upstream_route(
        &state.config,
        parts.uri.path(),
        parts.uri.query(),
        model.as_deref(),
    );

    // ─────────────────────── RETRYABLE REGION — CONTRACT.md §2.1 ───────────────
    //
    // Everything inside this loop is repeatable: the body is an untouched
    // `Bytes`, no key verdict is final, and not one byte has reached the
    // client. `retry_max` is TOTAL attempts (§1), and `retry_budget_secs` caps
    // wall-clock so that three 10s connect timeouts cannot outlast the
    // client's own patience.
    //
    // There is no `tokio::spawn` here and there must never be: the upstream
    // response is dropped when the client disconnects only because it stays
    // owned by this task. §2.2 spells this out.
    let deadline = started + Duration::from_secs(state.config.retry_budget_secs);
    let mut tried: Vec<String> = Vec::new();
    let mut attempts: u32 = 0;
    let mut issued_a_request = false;
    let mut last_transport_error: Option<String> = None;
    // The most recent real response, kept across subsequent attempts.
    //
    // CONTRACT.md §3.4: if *any* attempt reached a response head, that response
    // is what the client gets — a 429 tells a client to back off, a synthesised
    // 502 tells it the gateway is broken. Without this, a 429 followed by a
    // connection blip on the next key would throw the actionable answer away.
    //
    // The cost is one idle upstream connection held for the length of one
    // retry. Bounded, and only in the branch where we already chose to retry.
    let mut held: Option<reqwest::Response> = None;

    let upstream = loop {
        let Some(lease) = state.keys.next_for(&tried, key_selection) else {
            // Reached only when we hold no usable response: either the pool was
            // empty to begin with, or every attempt failed at the transport
            // layer. A retryable *status* never lands here — that path relays
            // the response it already has, above.
            //
            // §1: 503 only if we never got as far as asking; once a request has
            // gone out, running dry is a 502.
            let (status, kind, msg) = if issued_a_request && attempts == 1 {
                // One key, one attempt, and it never reached a response head.
                // "Retries exhausted" would imply we burned through a pool;
                // the honest diagnosis is that the upstream was unreachable.
                let detail = last_transport_error.clone().unwrap_or_default();
                (
                    StatusCode::BAD_GATEWAY,
                    if detail.is_empty() {
                        ErrorKind::RetriesExhausted
                    } else {
                        ErrorKind::ConnectFailed
                    },
                    format!("could not reach the upstream: {detail}"),
                )
            } else if issued_a_request {
                (
                    StatusCode::BAD_GATEWAY,
                    ErrorKind::RetriesExhausted,
                    format!("every available key failed after {attempts} attempt(s)"),
                )
            } else {
                let message = match key_selection {
                    KeySelection::General => {
                        "no usable API key: import one, or wait for a cooling key to recover"
                    }
                    KeySelection::Claude => {
                        "no usable Claude key: run the Claude availability check and refresh \
                         credits; Claude routing requires more than $5 remaining"
                    }
                    KeySelection::DeepSeek => {
                        "no usable DeepSeek API key: import one, or wait for a cooling key to recover"
                    }
                };
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    ErrorKind::NoKeys,
                    message.to_string(),
                )
            };
            rec.finish_proxy(&state, status, Some(kind), &msg);
            return error_response(status, dialect, UPSTREAM_ERROR, msg);
        };

        // Recorded before the attempt: if the client vanishes mid-flight the
        // key must still show up in `attemptedKeyIds`.
        rec.attempt(&lease);
        // Track every lease, including id-less ones from single-key sources.
        // Keying only on `lease.id` left `tried` empty for those, so exclusion
        // silently did nothing and the loop re-leased the same key until the
        // attempt budget ran out. The masked form is stable per key and
        // carries no secret. Distinct from `attemptedKeyIds`, which is pool
        // ids only, per CONTRACT.md §3.1.
        tried.push(lease.id.clone().unwrap_or_else(|| lease.masked()));
        attempts += 1;

        let out_headers =
            headers::upstream_request_headers(&parts.headers, &lease.secret, upstream_auth);
        // Cloning `Bytes` bumps a refcount; the payload is not copied. This is
        // the whole reason §2.1 insists on buffering the body up front.
        let attempt =
            attempt_upstream(&state.http, &parts.method, &url, out_headers, body.clone()).await;
        issued_a_request = true;

        let budget_spent = Instant::now() >= deadline;
        let attempts_spent = attempts >= state.config.retry_max;

        match attempt {
            Ok(resp) => {
                let d = policy::classify(resp.status(), &state.config);
                state.keys.report(&lease, d.key_action);

                if !d.retry {
                    break resp;
                }
                // Out of road in any sense — attempts, wall clock, or keys —
                // while holding a real upstream response. Relaying it beats
                // synthesising a 502: the client learns the actual reason (a
                // 429, say), `statusCode` stays honest, and `attemptedKeyIds`
                // still records how many keys were burned getting here.
                //
                // Checking for a next key *before* dropping this response is
                // what keeps the three exhaustion routes consistent; an
                // earlier version synthesised a 502 when the pool ran dry and
                // relayed when the attempt count ran out, which is the same
                // situation with two different answers.
                let out_of_keys = state.keys.next_for(&tried, key_selection).is_none();
                if attempts_spent || budget_spent || out_of_keys {
                    tracing::warn!(
                        attempts,
                        budget_spent,
                        out_of_keys,
                        status = resp.status().as_u16(),
                        "giving up; relaying the last upstream response"
                    );
                    break resp;
                }
                // Retrying, but keep this one: if every remaining attempt dies
                // at the transport layer, §3.4 says the client gets this real
                // response rather than a synthesised 502.
                held = Some(resp);
                tracing::info!(
                    key = %lease.masked(),
                    "retryable upstream status; trying another key"
                );
            }
            Err(e) => {
                let d = policy::classify_transport_failure(&state.config);
                state.keys.report(&lease, d.key_action);
                tracing::warn!(%url, key = %lease.masked(), error = %e, "upstream request failed");
                last_transport_error = Some(e.to_string());

                if attempts_spent || budget_spent {
                    // §3.4: an earlier attempt may still have reached a head.
                    // Relay that rather than reporting a transport failure the
                    // client can do nothing with.
                    if let Some(previous) = held.take() {
                        tracing::warn!(
                            attempts,
                            status = previous.status().as_u16(),
                            "last attempt failed to connect; relaying an earlier response"
                        );
                        break previous;
                    }

                    // No attempt ever reached a head, so `statusCode` is null
                    // and this is proxy-origin. One attempt is `connectFailed`;
                    // more than one means we spent the budget getting nowhere.
                    let kind = if attempts > 1 {
                        ErrorKind::RetriesExhausted
                    } else {
                        ErrorKind::ConnectFailed
                    };
                    let msg = format!(
                        "could not reach the upstream after {attempts} attempt(s): {}",
                        last_transport_error.unwrap_or_default()
                    );
                    rec.finish_proxy(&state, StatusCode::BAD_GATEWAY, Some(kind), &msg);
                    return error_response(StatusCode::BAD_GATEWAY, dialect, UPSTREAM_ERROR, msg);
                }
            }
        }
    };

    // ══════════════════════ RETRY BOUNDARY — CONTRACT.md §2.1 ══════════════════
    //
    // The loop above is the entire retryable window. Below this line we commit:
    // `relay_response` decides streaming-vs-buffered from the response head and
    // starts writing. Once the status line is out, an upstream failure mid-stream
    // can only be recorded — §2.1: "一旦开始向客户端写 body，永不重试".
    //
    // If a future change makes you want to retry from below here, the answer is
    // no: the client has already been told what is happening.
    // ═══════════════════════════════════════════════════════════════════════════

    let status = upstream.status();
    let streaming = is_event_stream(upstream.headers());
    tracing::info!(
        method = %parts.method,
        path = %parts.uri.path(),
        attempts,
        status = status.as_u16(),
        streaming,
        head_ms = started.elapsed().as_millis() as u64,
        "upstream responded"
    );

    // The upstream answered, so `origin` is `Upstream` and — crucially —
    // `statusCode` and `clientStatus` are both its status, even when that
    // status is itself a 502. That is what keeps a real OpenRouter outage
    // distinguishable from our own inability to reach it.
    //
    // Emitted here rather than after the body finishes: for a stream, "the
    // request is done" would otherwise mean minutes later. Phase 10 needs the
    // end-of-stream moment for token counts and will have to revisit this.
    rec.finish_upstream(&state, status, streaming);

    relay_response(upstream, streaming, dialect).await
}

/// CONTRACT.md §3.1 `notRouted`: record a request the router refused, then
/// answer in the caller's own error dialect.
///
/// Lives here rather than in `server.rs` only because `ErrorDialect` and
/// `error_response` do. It touches no key and no upstream, and it never calls
/// into the forwarding path.
pub(crate) fn log_not_routed(
    state: &AppState,
    req: &Request,
    client_status: StatusCode,
) -> Response {
    let endpoint = req.uri().path().to_string();
    let method = req.method().to_string();
    let dialect = ErrorDialect::for_path(&endpoint);

    let message = format!(
        "{method} {endpoint} is not a route this proxy serves. Use \
         http://127.0.0.1:{}/v1 for OpenRouter OpenAI clients, \
         http://127.0.0.1:{} for OpenRouter Claude clients, \
         http://127.0.0.1:{}/deepseek/v1 for DeepSeek OpenAI clients, or \
         http://127.0.0.1:{}/deepseek for DeepSeek Anthropic clients.",
        state.config.port, state.config.port, state.config.port, state.config.port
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
        // Nothing was asked of the upstream, so there is no upstream status.
        status_code: None,
        client_status: client_status.as_u16(),
        // Rejected before any work; a duration here would be noise.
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

/// Builds the CONTRACT.md §3.1 `RequestLog` for one request.
///
/// It exists to keep the `statusCode` / `clientStatus` distinction impossible
/// to get wrong: there is no constructor that lets you set both freely. A
/// proxy-origin failure goes through [`Recorder::finish_proxy`], which hard-
/// codes `statusCode: None` and `origin: Proxy`; an upstream response goes
/// through [`Recorder::finish_upstream`], which sets both to the same value.
/// Collapsing the two concepts back together would take a deliberate edit here
/// rather than an oversight at one of four call sites.
struct Recorder {
    id: String,
    ts: DateTime<Utc>,
    endpoint: String,
    method: String,
    model: Option<String>,
    started: Instant,
    attempted_key_ids: Vec<String>,
    last_key: Option<KeyLease>,
}

impl Recorder {
    fn new(parts: &http::request::Parts, started: Instant) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            ts: Utc::now(),
            endpoint: parts.uri.path().to_string(),
            method: parts.method.to_string(),
            model: None,
            started,
            attempted_key_ids: Vec::new(),
            last_key: None,
        }
    }

    /// The request body is buffered for retrying anyway. Retain only its
    /// top-level model identifier for request telemetry, never the body itself.
    fn set_model(&mut self, model: Option<String>) {
        self.model = model;
    }

    /// Call once per upstream attempt, before the attempt is made.
    fn attempt(&mut self, lease: &KeyLease) {
        // An env-var key has no pool id (CONTRACT.md §3.1 types this as
        // `string[]`, so there is nothing to push until Phase 5 supplies ids).
        if let Some(id) = &lease.id {
            self.attempted_key_ids.push(id.clone());
        }
        self.last_key = Some(lease.clone());
    }

    /// The upstream never answered. §1: `statusCode` is null and `origin` is
    /// `proxy` for every one of these.
    fn finish_proxy(
        self,
        state: &AppState,
        client_status: StatusCode,
        kind: Option<ErrorKind>,
        error: &str,
    ) {
        self.emit(
            state,
            RequestOrigin::Proxy,
            kind,
            None,
            client_status,
            false,
            Some(error.to_string()),
        );
    }

    /// The upstream answered. Its status is relayed verbatim, so the two status
    /// fields agree — including when the upstream itself said 502.
    ///
    /// This is the only path that fires `request:started`, because it is the
    /// only one where a response head exists. CONTRACT.md §3.3's interim
    /// behaviour has both events go out back to back here; Phase 10 moves
    /// `request:done` to end-of-stream and they separate.
    fn finish_upstream(self, state: &AppState, status: StatusCode, streamed: bool) {
        state.observer.on_request_started(RequestStarted {
            id: self.id.clone(),
            ts: self.ts,
            endpoint: self.endpoint.clone(),
            method: self.method.clone(),
            model: self.model.clone(),
            key_id: self.last_key.as_ref().and_then(|k| k.id.clone()),
            key_masked: self.last_key.as_ref().map(|k| k.masked()),
            streamed,
        });

        let failed = status.is_client_error() || status.is_server_error();
        self.emit(
            state,
            RequestOrigin::Upstream,
            failed.then_some(ErrorKind::UpstreamStatus),
            Some(status),
            status,
            streamed,
            failed.then(|| format!("upstream returned {}", status.as_u16())),
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn emit(
        self,
        state: &AppState,
        origin: RequestOrigin,
        error_kind: Option<ErrorKind>,
        upstream_status: Option<StatusCode>,
        client_status: StatusCode,
        streamed: bool,
        error: Option<String>,
    ) {
        debug_assert!(
            origin != RequestOrigin::Proxy || upstream_status.is_none(),
            "CONTRACT.md §1: origin=proxy requires statusCode=null"
        );

        // Attempts beyond the first. Always 0 until Phase 5 adds the loop.
        let retry_count = self.attempted_key_ids.len().saturating_sub(1) as u32;

        // Time to the response head. §3.1 pins this meaning permanently, so
        // Phase 10 must not repoint it at the end of the stream.
        let latency_ms = self.started.elapsed().as_millis() as u64;

        state.observer.on_request(RequestLog {
            id: self.id,
            ts: self.ts,
            endpoint: self.endpoint,
            method: self.method,
            model: self.model,
            key_id: self.last_key.as_ref().and_then(|k| k.id.clone()),
            key_masked: self.last_key.as_ref().map(|k| k.masked()),
            attempted_key_ids: self.attempted_key_ids,
            origin,
            error_kind,
            status_code: upstream_status.map(|s| s.as_u16()),
            client_status: client_status.as_u16(),
            latency_ms,
            // CONTRACT.md §3.1: identical to `latency_ms` until Phase 10 can
            // observe the end of a stream. Deliberately not "0" or "null" —
            // for every non-streaming request the two are genuinely equal, and
            // that stays true forever.
            total_ms: latency_ms,
            streamed,
            prompt_tokens: None,
            completion_tokens: None,
            retry_count,
            error,
        });
    }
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
        //
        // PHASE 10, READ THIS BEFORE PARSING THE BODY. Observed against live
        // OpenRouter: a non-streaming response can begin with several blank or
        // whitespace-only lines — anti-timeout padding emitted while the
        // upstream thinks — before the opening `{`. `jq` copes; a parser that
        // assumes byte 0 is `{` does not. We relay the bytes verbatim, which is
        // correct and must stay that way, so any usage parser added here has to
        // skip leading whitespace rather than trust the first byte.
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
            "/v1/messages" | "/deepseek/v1/messages" => Self::Anthropic,
            // Chat Completions, Responses, Models, and anything added later
            // that is not the Anthropic skin.
            _ => Self::OpenAi,
        }
    }
}

/// The two `type` strings for one failure, one per dialect. They differ because
/// each family has its own vocabulary — `api_error` is Anthropic's generic
/// server-side failure, and there is no Anthropic equivalent of the name
/// CONTRACT.md gives the OpenAI side.
///
/// Distinct from [`crate::types::ErrorKind`], which is the §3.1 discriminator
/// the UI branches on. This one only picks wording inside an error body.
#[derive(Debug, Clone, Copy)]
struct ErrorTypeNames {
    openai: &'static str,
    anthropic: &'static str,
}

/// Upstream unreachable, or (Phase 5) retries exhausted. CONTRACT.md §1 spells
/// both of these strings out.
const UPSTREAM_ERROR: ErrorTypeNames = ErrorTypeNames {
    openai: "upstream_error",
    anthropic: "api_error",
};

/// The client's own request was unusable — we never got as far as the upstream.
/// Not in CONTRACT.md's table, which only covers upstream-reachability
/// failures; `invalid_request_error` is the name both families already use.
const INVALID_REQUEST: ErrorTypeNames = ErrorTypeNames {
    openai: "invalid_request_error",
    anthropic: "invalid_request_error",
};

/// Missing or invalid local proxy credential. Both API families understand
/// this discriminator, and the HTTP 401 remains the primary contract.
const AUTHENTICATION_ERROR: ErrorTypeNames = ErrorTypeNames {
    openai: "authentication_error",
    anthropic: "authentication_error",
};

fn error_response(
    status: StatusCode,
    dialect: ErrorDialect,
    kind: ErrorTypeNames,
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
    fn deepseek_routes_are_explicit_and_use_the_deepseek_pool() {
        let config = crate::Config {
            upstream_base: "https://openrouter.example".into(),
            deepseek_upstream_base: "https://deepseek.example".into(),
            ..crate::Config::default()
        };
        assert_eq!(
            upstream_route(
                &config,
                "/deepseek/v1/chat/completions",
                Some("trace=1"),
                Some("deepseek-v4-pro"),
            ),
            (
                "https://deepseek.example/chat/completions?trace=1".into(),
                KeySelection::DeepSeek,
                UpstreamAuth::DeepSeekOpenAi,
            )
        );
        assert_eq!(
            upstream_route(
                &config,
                "/deepseek/v1/responses",
                None,
                Some("deepseek-v4-flash"),
            ),
            (
                "https://deepseek.example/responses".into(),
                KeySelection::DeepSeek,
                UpstreamAuth::DeepSeekOpenAi,
            )
        );
        assert_eq!(
            upstream_route(
                &config,
                "/deepseek/v1/messages",
                None,
                Some("deepseek-v4-pro"),
            ),
            (
                "https://deepseek.example/anthropic/v1/messages".into(),
                KeySelection::DeepSeek,
                UpstreamAuth::DeepSeekAnthropic,
            )
        );
        assert_eq!(
            upstream_route(&config, "/deepseek/v1/models", None, None),
            (
                "https://deepseek.example/models".into(),
                KeySelection::DeepSeek,
                UpstreamAuth::DeepSeekOpenAi,
            )
        );
    }

    #[test]
    fn openrouter_model_names_cannot_select_the_deepseek_pool() {
        let config = crate::Config::default();
        let (_, selection, auth) = upstream_route(
            &config,
            "/v1/chat/completions",
            None,
            Some("deepseek/deepseek-chat"),
        );
        assert_eq!(selection, KeySelection::General);
        assert_eq!(auth, UpstreamAuth::OpenRouter);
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
        assert_eq!(
            ErrorDialect::for_path("/deepseek/v1/responses"),
            ErrorDialect::OpenAi
        );
        assert_eq!(
            ErrorDialect::for_path("/deepseek/v1/messages"),
            ErrorDialect::Anthropic
        );
    }

    #[test]
    fn selects_the_claude_pool_only_for_claude_model_ids() {
        assert_eq!(
            key_selection_for_body(br#"{"model":"anthropic/claude-sonnet-4"}"#),
            KeySelection::Claude
        );
        assert_eq!(
            key_selection_for_body(br#"{"model":"ANTHROPIC/CLAUDE-HAIKU-4.5"}"#),
            KeySelection::Claude
        );
        assert_eq!(
            key_selection_for_body(br#"{"model":"openai/gpt-4o"}"#),
            KeySelection::General
        );
        assert_eq!(key_selection_for_body(b"not-json"), KeySelection::General);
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
