//! Post-retry-boundary response relay & Phase 10 telemetry finalization.
//!
//! Once the upstream response head arrives, we emit `request:started`
//! immediately (`latency_ms` pinned to head arrival), then:
//! - **Buffered responses**: read the full body *before* finalizing
//!   `RequestLog`, parse token usage (if uncompressed), and turn body read
//!   errors into an honest `502` + `streamTruncated` log instead of logging 200.
//! - **Streaming responses**: wrap `upstream.bytes_stream()` in a zero-spawn
//!   `UsageTeeStream` that yields raw bytes verbatim, incrementally parses
//!   uncompressed UTF-8 SSE frames for token usage, records `streamTruncated`
//!   on upstream mid-stream errors, and guarantees a paired `request:done` on
//!   EOF, error, or client-disconnect `Drop`.

use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Instant;

use axum::body::Body;
use axum::response::Response;
use bytes::{Bytes, BytesMut};
use chrono::{DateTime, Utc};
use futures::{Stream, StreamExt};
use http::header::{CONTENT_ENCODING, CONTENT_TYPE};
use http::{HeaderMap, StatusCode};
use uuid::Uuid;

use crate::provider::{ApiFormat, ErrorDialect};
use crate::proxy::headers;
use crate::proxy::keysource::KeyLease;
use crate::proxy::observer::RequestObserver;
use crate::proxy::routing::{error_response, UPSTREAM_ERROR};
use crate::proxy::server::AppState;
use crate::stats::{extract_usage_from_body, SseUsageParser, TokenUsage};
use crate::types::{ErrorKind, RequestLog, RequestOrigin, RequestStarted};

/// Accumulates request metadata across the retry loop before committing.
pub(crate) struct Recorder {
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
    pub(crate) fn new(parts: &http::request::Parts, started: Instant) -> Self {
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

    pub(crate) fn set_model(&mut self, model: Option<String>) {
        self.model = model;
    }

    pub(crate) fn attempt(&mut self, lease: &KeyLease) {
        if let Some(id) = &lease.id {
            self.attempted_key_ids.push(id.clone());
        }
        self.last_key = Some(lease.clone());
    }

    /// The response about to be relayed came from an *earlier* attempt (held
    /// while a later key failed). Attribute the log row to that key, without
    /// recording a new attempt.
    pub(crate) fn relaying(&mut self, lease: &KeyLease) {
        self.last_key = Some(lease.clone());
    }

    /// Proxy-origin failure: upstream never answered (`statusCode: None`,
    /// no preceding `request:started`).
    pub(crate) fn finish_proxy(
        self,
        state: &AppState,
        client_status: StatusCode,
        kind: Option<ErrorKind>,
        error: &str,
    ) {
        let latency_ms = self.started.elapsed().as_millis() as u64;
        let retry_count = self.attempted_key_ids.len().saturating_sub(1) as u32;
        state.observer.on_request(RequestLog {
            id: self.id,
            ts: self.ts,
            endpoint: self.endpoint,
            method: self.method,
            model: self.model,
            key_id: self.last_key.as_ref().and_then(|k| k.id.clone()),
            key_masked: self.last_key.as_ref().map(|k| k.masked()),
            attempted_key_ids: self.attempted_key_ids,
            origin: RequestOrigin::Proxy,
            error_kind: kind,
            status_code: None,
            client_status: client_status.as_u16(),
            latency_ms,
            total_ms: latency_ms,
            streamed: false,
            prompt_tokens: None,
            completion_tokens: None,
            retry_count,
            error: Some(error.to_string()),
        });
    }

    /// Response head arrived: emit `request:started` now and return a
    /// [`PendingRequest`] that finalizes `request:done` when the body ends.
    pub(crate) fn emit_started(self, state: &AppState, streamed: bool) -> PendingRequest {
        let latency_ms = self.started.elapsed().as_millis() as u64;
        let key_id = self.last_key.as_ref().and_then(|k| k.id.clone());
        let key_masked = self.last_key.as_ref().map(|k| k.masked());

        state.observer.on_request_started(RequestStarted {
            id: self.id.clone(),
            ts: self.ts,
            endpoint: self.endpoint.clone(),
            method: self.method.clone(),
            model: self.model.clone(),
            key_id: key_id.clone(),
            key_masked: key_masked.clone(),
            streamed,
        });

        let retry_count = self.attempted_key_ids.len().saturating_sub(1) as u32;
        PendingRequest(Some(PendingInner {
            upstream_status_hint: StatusCode::OK.as_u16(),
            observer: state.observer.clone(),
            id: self.id,
            ts: self.ts,
            endpoint: self.endpoint,
            method: self.method,
            model: self.model,
            key_id,
            key_masked,
            attempted_key_ids: self.attempted_key_ids,
            started: self.started,
            latency_ms,
            streamed,
            retry_count,
        }))
    }
}

/// A request whose response head has been announced (`request:started`) and
/// whose `RequestLog` is still owed. Finalized exactly once: explicitly by
/// [`PendingRequest::finish_upstream`], or — if hyper drops the handler future
/// because the client went away mid-body — by `Drop`, so the UI never keeps
/// an orphaned in-flight row and the log table never silently loses a request.
pub(crate) struct PendingRequest(Option<PendingInner>);

impl Drop for PendingRequest {
    fn drop(&mut self) {
        if let Some(inner) = self.0.take() {
            let status = StatusCode::from_u16(inner.upstream_status_hint).unwrap_or(StatusCode::OK);
            inner.finish(
                status,
                status,
                TokenUsage::default(),
                Some((
                    ErrorKind::StreamTruncated,
                    "client disconnected before the response completed".to_string(),
                )),
            );
        }
    }
}

struct PendingInner {
    /// Upstream status as known when the head arrived, for the `Drop` path.
    upstream_status_hint: u16,
    observer: Arc<dyn RequestObserver>,
    id: String,
    ts: DateTime<Utc>,
    endpoint: String,
    method: String,
    model: Option<String>,
    key_id: Option<String>,
    key_masked: Option<String>,
    attempted_key_ids: Vec<String>,
    started: Instant,
    latency_ms: u64,
    streamed: bool,
    retry_count: u32,
}

impl PendingRequest {
    fn finish_upstream(
        mut self,
        upstream_status: StatusCode,
        client_status: StatusCode,
        usage: TokenUsage,
        override_error: Option<(ErrorKind, String)>,
    ) {
        if let Some(inner) = self.0.take() {
            inner.finish(upstream_status, client_status, usage, override_error);
        }
    }

    fn set_upstream_status(&mut self, status: StatusCode) {
        if let Some(inner) = self.0.as_mut() {
            inner.upstream_status_hint = status.as_u16();
        }
    }
}

impl PendingInner {
    fn finish(
        self,
        upstream_status: StatusCode,
        client_status: StatusCode,
        usage: TokenUsage,
        override_error: Option<(ErrorKind, String)>,
    ) {
        // CONTRACT.md §3.1: `total_ms` tracks true end-of-stream duration for
        // streaming responses, and equals `latency_ms` for non-streaming ones.
        let total_ms = if self.streamed {
            (self.started.elapsed().as_millis() as u64).max(self.latency_ms)
        } else {
            self.latency_ms
        };
        let (error_kind, error) = if let Some((kind, msg)) = override_error {
            (Some(kind), Some(msg))
        } else if upstream_status.is_client_error() || upstream_status.is_server_error() {
            (
                Some(ErrorKind::UpstreamStatus),
                Some(format!("upstream returned {}", upstream_status.as_u16())),
            )
        } else {
            (None, None)
        };

        self.observer.on_request(RequestLog {
            id: self.id,
            ts: self.ts,
            endpoint: self.endpoint,
            method: self.method,
            model: self.model,
            key_id: self.key_id,
            key_masked: self.key_masked,
            attempted_key_ids: self.attempted_key_ids,
            origin: RequestOrigin::Upstream,
            error_kind,
            status_code: Some(upstream_status.as_u16()),
            client_status: client_status.as_u16(),
            latency_ms: self.latency_ms,
            total_ms,
            streamed: self.streamed,
            prompt_tokens: usage.prompt_tokens,
            completion_tokens: usage.completion_tokens,
            retry_count: self.retry_count,
            error,
        });
    }
}

/// `text/event-stream`, tolerating a `; charset=utf-8` suffix and any casing.
pub(crate) fn is_event_stream(headers: &HeaderMap) -> bool {
    headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|essence| essence.trim().eq_ignore_ascii_case("text/event-stream"))
}

fn is_compressed(headers: &HeaderMap) -> bool {
    headers
        .get(CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|enc| {
            let trimmed = enc.trim();
            !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("identity")
        })
}

/// Zero-spawn streaming adapter that relays raw upstream chunks verbatim while
/// teeing uncompressed SSE bytes into [`SseUsageParser`] and emitting the
/// paired `RequestLog` on EOF, upstream error, or early client disconnect.
struct UsageTeeStream<S> {
    inner: S,
    parser: Option<SseUsageParser>,
    pending: Option<PendingRequest>,
    upstream_status: StatusCode,
}

impl<S> UsageTeeStream<S> {
    fn new(
        inner: S,
        format: ApiFormat,
        compressed: bool,
        pending: PendingRequest,
        upstream_status: StatusCode,
    ) -> Self {
        let parser = if compressed || format == ApiFormat::Models {
            None
        } else {
            Some(SseUsageParser::new(format))
        };
        Self {
            inner,
            parser,
            pending: Some(pending),
            upstream_status,
        }
    }
}

impl<S> Stream for UsageTeeStream<S>
where
    S: Stream<Item = std::result::Result<Bytes, reqwest::Error>> + Unpin,
{
    type Item = std::result::Result<Bytes, reqwest::Error>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        match Pin::new(&mut this.inner).poll_next(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Some(Ok(chunk))) => {
                if let Some(parser) = &mut this.parser {
                    parser.push_chunk(&chunk);
                }
                Poll::Ready(Some(Ok(chunk)))
            }
            Poll::Ready(Some(Err(err))) => {
                let usage = this
                    .parser
                    .take()
                    .map(SseUsageParser::finish)
                    .unwrap_or_default();
                if let Some(pending) = this.pending.take() {
                    pending.finish_upstream(
                        this.upstream_status,
                        this.upstream_status,
                        usage,
                        Some((
                            ErrorKind::StreamTruncated,
                            format!("upstream stream interrupted: {err}"),
                        )),
                    );
                }
                Poll::Ready(Some(Err(err)))
            }
            Poll::Ready(None) => {
                let usage = this
                    .parser
                    .take()
                    .map(SseUsageParser::finish)
                    .unwrap_or_default();
                if let Some(pending) = this.pending.take() {
                    pending.finish_upstream(
                        this.upstream_status,
                        this.upstream_status,
                        usage,
                        None,
                    );
                }
                Poll::Ready(None)
            }
        }
    }
}

impl<S> Drop for UsageTeeStream<S> {
    fn drop(&mut self) {
        if let Some(pending) = self.pending.take() {
            let usage = self.parser.take().map(|p| p.snapshot()).unwrap_or_default();
            // Client closed the connection before upstream EOF; finalize the
            // paired `request:done` so the UI never leaves an orphaned
            // in-flight row.
            pending.finish_upstream(
                self.upstream_status,
                self.upstream_status,
                usage,
                Some((
                    ErrorKind::StreamTruncated,
                    "client disconnected before stream completed".to_string(),
                )),
            );
        }
    }
}

/// Relay status, headers, and body to the client and finalize Phase 10 telemetry.
pub(crate) async fn relay_response(
    upstream: reqwest::Response,
    prefix: Bytes,
    streaming: bool,
    format: ApiFormat,
    dialect: ErrorDialect,
    mut pending: PendingRequest,
) -> Response {
    let status = upstream.status();
    pending.set_upstream_status(status);
    let compressed = is_compressed(upstream.headers());
    let out_headers = headers::client_response_headers(upstream.headers());

    let body = if streaming {
        // `prefix` holds error-body bytes the retry loop already read for
        // classification; they go out first, unchanged.
        let stream = futures::stream::once(futures::future::ready(Ok(prefix)))
            .filter(|chunk| futures::future::ready(chunk.as_ref().map_or(true, |c| !c.is_empty())))
            .chain(upstream.bytes_stream());
        let tee = UsageTeeStream::new(Box::pin(stream), format, compressed, pending, status);
        Body::from_stream(tee)
    } else {
        match upstream.bytes().await {
            Ok(rest) => {
                let bytes = if prefix.is_empty() {
                    rest
                } else {
                    let mut joined = BytesMut::with_capacity(prefix.len() + rest.len());
                    joined.extend_from_slice(&prefix);
                    joined.extend_from_slice(&rest);
                    joined.freeze()
                };
                let usage = if compressed {
                    TokenUsage::default()
                } else {
                    extract_usage_from_body(format, &bytes)
                };
                pending.finish_upstream(status, status, usage, None);
                Body::from(bytes)
            }
            Err(e) => {
                let msg = format!("upstream response body failed: {e}");
                pending.finish_upstream(
                    status,
                    StatusCode::BAD_GATEWAY,
                    TokenUsage::default(),
                    Some((ErrorKind::StreamTruncated, msg.clone())),
                );
                return error_response(StatusCode::BAD_GATEWAY, dialect, UPSTREAM_ERROR, msg);
            }
        }
    };

    let mut resp = Response::new(body);
    *resp.status_mut() = status;
    *resp.headers_mut() = out_headers;
    resp
}
