//! The single forwarding & retry loop shared by every provider route.
//!
//! Preserves CONTRACT.md §2.1's retry boundary strictly: once the retry loop
//! yields a `reqwest::Response`, we cross into [`crate::proxy::relay`] and
//! never retry again.

use std::time::{Duration, Instant};

use axum::extract::Request;
use axum::response::Response;
use bytes::{Bytes, BytesMut};
use http::header::WWW_AUTHENTICATE;
use http::{HeaderMap, HeaderValue, Method, StatusCode};

use crate::provider::ErrorDialect;
use crate::proxy::headers;
use crate::proxy::keysource::{KeyCapability, KeyLease, SelectionQuery};
use crate::proxy::policy::{self, FaultScope};
use crate::proxy::relay::{is_event_stream, relay_response, Recorder};
use crate::proxy::routing::{
    error_response, log_not_routed_parts, model_hint_from_body, resolve_route,
    AUTHENTICATION_ERROR, INVALID_REQUEST, UPSTREAM_ERROR,
};
use crate::proxy::server::AppState;
use crate::types::{ErrorKind, KeyProvider};

/// How long the retry loop waits for an error body before classifying it by
/// status alone.
const ERROR_BODY_PEEK_TIMEOUT: Duration = Duration::from_secs(3);

/// Cap on the buffered request body (64 MiB).
const MAX_BODY_BYTES: usize = 64 * 1024 * 1024;

/// Forward one client request upstream and relay the response back.
pub async fn forward(state: AppState, req: Request) -> Response {
    let started = Instant::now();
    let (parts, body) = req.into_parts();
    let cfg = state.config.load_full();
    // Snapshot custom pools once per request so hot edits/deletions never
    // perturb an in-flight request or stream.
    let custom_pools = state.custom_pools.load_full();

    let dialect = crate::provider::error_dialect_for_path(parts.uri.path());
    let mut rec = Recorder::new(&parts, started);

    // 1. Optional local proxy access key check.
    let authorized = headers::client_is_authorized(&parts.headers, &cfg.proxy_api_key)
        || (dialect == ErrorDialect::Google
            && headers::client_query_key_is_authorized(parts.uri.query(), &cfg.proxy_api_key));
    if !authorized {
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

    // 2. Browser origin gate.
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

    // 3. Reject unknown custom pool slugs or disabled protocol endpoints before
    // buffering the request body (still after auth + Origin gate).
    if resolve_route(
        &cfg,
        &custom_pools,
        parts.uri.path(),
        parts.uri.query(),
        None,
    )
    .is_none()
    {
        return log_not_routed_parts(
            &state,
            &parts.method,
            parts.uri.path(),
            StatusCode::NOT_FOUND,
        );
    }

    // 4. Buffer request body up front so retries can replay `Bytes` cheaply.
    let body = match axum::body::to_bytes(body, MAX_BODY_BYTES).await {
        Ok(b) => b,
        Err(e) => {
            let msg =
                format!("could not read the request body (limit {MAX_BODY_BYTES} bytes): {e}");
            rec.finish_proxy(
                &state,
                StatusCode::PAYLOAD_TOO_LARGE,
                Some(ErrorKind::BadRequest),
                &msg,
            );
            return error_response(StatusCode::PAYLOAD_TOO_LARGE, dialect, INVALID_REQUEST, msg);
        }
    };

    let model = model_hint_from_body(&body)
        .or_else(|| crate::provider::gemini_model_from_path(parts.uri.path()));
    rec.set_model(model.clone());
    let Some(route) = resolve_route(
        &cfg,
        &custom_pools,
        parts.uri.path(),
        parts.uri.query(),
        model.as_deref(),
    ) else {
        return log_not_routed_parts(
            &state,
            &parts.method,
            parts.uri.path(),
            StatusCode::NOT_FOUND,
        );
    };

    // ─────────────────────── RETRYABLE REGION — CONTRACT.md §2.1 ───────────────
    let deadline = started + Duration::from_secs(cfg.retry_budget_secs);
    let mut tried: Vec<String> = Vec::new();
    let mut attempts: u32 = 0;
    // Attempts spent on upstream-scoped faults (5xx, timeouts, connection
    // failures). Every key shares those, so they are capped separately.
    let mut upstream_faults: u32 = 0;
    let mut issued_a_request = false;
    let mut last_transport_error: Option<String> = None;
    // The earlier response we may still relay, *with the lease that produced
    // it* and any error-body bytes already read for classification: if it
    // ends up relayed, the log must name that key, not whichever key was
    // tried last, and the client must receive the body intact.
    let mut held: Option<(KeyLease, reqwest::Response, Bytes)> = None;
    // Prefetched lease for the next iteration so we never call `next_query`
    // twice (avoiding double LRU advancement on retryable statuses).
    let mut pending_lease: Option<KeyLease> = None;
    let model_ref = model.as_deref();

    // Session affinity: the first attempt prefers the key that last served
    // this conversation, so the upstream prompt cache keeps hitting. Retries
    // always rotate normally.
    let affinity_fp = cfg
        .session_affinity
        .then(|| state.affinity.fingerprint(route.format, &body))
        .flatten();
    let preferred_key =
        affinity_fp.and_then(|fp| state.affinity.preferred_key(&route.selection.provider, fp));

    let (upstream, prefix) = loop {
        let preferred_lease = match (&preferred_key, tried.is_empty()) {
            (Some(id), true) => {
                state
                    .keys
                    .next_preferring(&tried, route.selection.clone(), model_ref, id)
            }
            _ => None,
        };
        let lease = match pending_lease.take().or(preferred_lease) {
            Some(lease) => lease,
            None => match state
                .keys
                .next_for_model(&tried, route.selection.clone(), model_ref)
            {
                Some(lease) => lease,
                None => {
                    // CONTRACT.md §1 / §3.4: if any earlier attempt reached a
                    // real upstream response head, relay it rather than
                    // synthesizing a 502.
                    if let Some((lease, previous, prefix)) = held.take() {
                        tracing::warn!(
                            attempts,
                            status = previous.status().as_u16(),
                            "no more keys available; relaying an earlier upstream response"
                        );
                        rec.relaying(&lease);
                        break (previous, prefix);
                    }

                    let (status, kind, msg) = if issued_a_request && attempts == 1 {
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
                        (
                            StatusCode::SERVICE_UNAVAILABLE,
                            ErrorKind::NoKeys,
                            no_keys_message(&route.selection),
                        )
                    };
                    rec.finish_proxy(&state, status, Some(kind), &msg);
                    return error_response(status, route.dialect, UPSTREAM_ERROR, msg);
                }
            },
        };

        rec.attempt(&lease);
        tried.push(lease.id.clone().unwrap_or_else(|| lease.masked()));
        attempts += 1;

        let out_headers =
            headers::upstream_request_headers(&parts.headers, &lease.secret, route.header_policy);
        let attempt = attempt_upstream(
            &state.http,
            &parts.method,
            &route.url,
            out_headers,
            body.clone(),
        )
        .await;
        issued_a_request = true;

        let budget_spent = Instant::now() >= deadline;
        let attempts_spent = attempts >= cfg.retry_max;

        match attempt {
            Ok(mut resp) => {
                let status = resp.status();
                // Error bodies are small and say whose fault the failure is
                // (Gemini's `400 API key not valid`, a relay's `403 额度不足`).
                // The bytes read here are relayed to the client unchanged.
                let prefix = if status.is_client_error() || status.is_server_error() {
                    peek_error_body(&mut resp).await
                } else {
                    Bytes::new()
                };
                let d = policy::classify_response(status, resp.headers(), &prefix, &cfg);
                let reason =
                    (status.is_client_error() || status.is_server_error()).then(|| {
                        match d.reason {
                            Some(label) => format!("HTTP {}: {label}", status.as_u16()),
                            None => format!("HTTP {}", status.as_u16()),
                        }
                    });
                state
                    .keys
                    .report_with_reason(&lease, d.key_action, reason.as_deref());
                if let Some(model) = model_ref {
                    match (d.scope, d.model_cooldown) {
                        (FaultScope::Model, Some(bench)) => {
                            state.keys.cool_model(&lease, model, bench);
                        }
                        (FaultScope::Success, _) => state.keys.model_succeeded(&lease, model),
                        _ => {}
                    }
                }
                if d.scope == FaultScope::Upstream {
                    upstream_faults += 1;
                }
                if d.scope == FaultScope::Success {
                    if let (Some(fp), Some(id)) = (affinity_fp, lease.id.as_deref()) {
                        state.affinity.record(&route.selection.provider, fp, id);
                    }
                }

                if !d.retry {
                    break (resp, prefix);
                }
                let upstream_spent = d.scope == FaultScope::Upstream
                    && upstream_faults >= policy::MAX_UPSTREAM_FAULT_ATTEMPTS;
                if attempts_spent || budget_spent || upstream_spent {
                    tracing::warn!(
                        attempts,
                        budget_spent,
                        upstream_spent,
                        status = status.as_u16(),
                        "retry budget exhausted; relaying the last upstream response"
                    );
                    break (resp, prefix);
                }
                // Prefetch the next candidate once; if none exists, relay this
                // real upstream response immediately.
                match state
                    .keys
                    .next_for_model(&tried, route.selection.clone(), model_ref)
                {
                    Some(next) => {
                        pending_lease = Some(next);
                        tracing::info!(
                            key = %lease.masked(),
                            status = status.as_u16(),
                            scope = ?d.scope,
                            "retryable upstream status; trying another key"
                        );
                        held = Some((lease, resp, prefix));
                    }
                    None => {
                        tracing::warn!(
                            attempts,
                            status = status.as_u16(),
                            "pool exhausted; relaying the last upstream response"
                        );
                        break (resp, prefix);
                    }
                }
            }
            Err(e) => {
                let d = policy::classify_transport_failure(&cfg);
                let reason = format!("upstream transport error: {e}");
                state
                    .keys
                    .report_with_reason(&lease, d.key_action, Some(&reason));
                tracing::warn!(url = %route.url, key = %lease.masked(), error = %e, "upstream request failed");
                last_transport_error = Some(e.to_string());
                upstream_faults += 1;
                let upstream_spent = upstream_faults >= policy::MAX_UPSTREAM_FAULT_ATTEMPTS;

                if attempts_spent || budget_spent || upstream_spent {
                    if let Some((lease, previous, prefix)) = held.take() {
                        tracing::warn!(
                            attempts,
                            status = previous.status().as_u16(),
                            "last attempt failed to connect; relaying an earlier response"
                        );
                        rec.relaying(&lease);
                        break (previous, prefix);
                    }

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
                    return error_response(
                        StatusCode::BAD_GATEWAY,
                        route.dialect,
                        UPSTREAM_ERROR,
                        msg,
                    );
                }
            }
        }
    };

    // ══════════════════════ RETRY BOUNDARY — CONTRACT.md §2.1 ══════════════════
    let status = upstream.status();
    let streaming = is_event_stream(upstream.headers()) || route.force_stream;
    tracing::info!(
        method = %parts.method,
        path = %parts.uri.path(),
        attempts,
        status = status.as_u16(),
        streaming,
        head_ms = started.elapsed().as_millis() as u64,
        "upstream responded"
    );

    let pending = rec.emit_started(&state, streaming);
    relay_response(
        upstream,
        prefix,
        streaming,
        route.format,
        route.dialect,
        pending,
    )
    .await
}

/// Read up to [`policy::ERROR_BODY_PEEK_LIMIT`] bytes of an error response
/// for classification, giving up after [`ERROR_BODY_PEEK_TIMEOUT`] so a slow
/// upstream cannot stall the retry loop. The remaining body stays on `resp`.
async fn peek_error_body(resp: &mut reqwest::Response) -> Bytes {
    let mut buf = BytesMut::new();
    let deadline = tokio::time::sleep(ERROR_BODY_PEEK_TIMEOUT);
    tokio::pin!(deadline);
    while buf.len() < policy::ERROR_BODY_PEEK_LIMIT {
        tokio::select! {
            chunk = resp.chunk() => match chunk {
                Ok(Some(chunk)) => buf.extend_from_slice(&chunk),
                Ok(None) | Err(_) => break,
            },
            () = &mut deadline => break,
        }
    }
    buf.freeze()
}

fn no_keys_message(query: &SelectionQuery) -> String {
    match (&query.provider, query.capability) {
        (KeyProvider::OpenRouter, Some(KeyCapability::Claude)) => {
            "no usable Claude key: run the Claude availability check and refresh \
             credits; Claude routing requires more than $5 remaining"
                .to_string()
        }
        (KeyProvider::OpenRouter, None) => {
            "no usable API key: import one, or wait for a cooling key to recover".to_string()
        }
        (KeyProvider::DeepSeek, _) => {
            "no usable DeepSeek API key: import one, or wait for a cooling key to recover"
                .to_string()
        }
        (KeyProvider::Custom(slug), _) => {
            format!(
                "no usable API key for custom pool `{slug}`: import one, or wait for a cooling key to recover"
            )
        }
    }
}

async fn attempt_upstream(
    http: &reqwest::Client,
    method: &Method,
    url: &str,
    headers: HeaderMap,
    body: Bytes,
) -> reqwest::Result<reqwest::Response> {
    let mut rb = http.request(method.clone(), url).headers(headers);
    if !body.is_empty() {
        rb = rb.body(body);
    }
    rb.send().await
}
