//! Where a finished request goes.
//!
//! CONTRACT.md §3.3 says every request — including every failure — produces a
//! `RequestLog` and a `request:done` event. The sqlite store (Phase 4) and the
//! Tauri emit (Phase 8) are not built yet, so this is the seam they will plug
//! into, and it exists now for the same reason `KeySource` does: so that adding
//! them is an impl swap rather than a rewrite of `forward`.
//!
//! It also makes the §3.1 discriminators testable today. Without it, the only
//! way to check that a proxy-origin 502 is distinguishable from an upstream 502
//! would be to read them back out of a database that does not exist.

use std::sync::Arc;

use crate::types::{RequestLog, RequestStarted};

/// `Send + Sync` because one instance is shared by every concurrent request.
pub trait RequestObserver: Send + Sync {
    /// CONTRACT.md §3.3 `request:started`, fired when the upstream response
    /// head arrives.
    ///
    /// It therefore does **not** fire for the three proxy-origin failures — no
    /// keys, connect failed, bad request — because no head ever arrives. Those
    /// produce a `request:done` with no preceding `request:started`, which any
    /// consumer pairing the two by `id` has to tolerate.
    fn on_request_started(&self, started: RequestStarted);

    fn on_request(&self, log: RequestLog);
}

/// The default. Logs at debug level and drops the record.
pub struct TracingObserver;

impl RequestObserver for TracingObserver {
    fn on_request_started(&self, started: RequestStarted) {
        tracing::debug!(
            id = %started.id,
            endpoint = %started.endpoint,
            streamed = started.streamed,
            "request started"
        );
    }

    fn on_request(&self, log: RequestLog) {
        tracing::debug!(
            endpoint = %log.endpoint,
            origin = ?log.origin,
            error_kind = ?log.error_kind,
            upstream_status = ?log.status_code,
            client_status = log.client_status,
            latency_ms = log.latency_ms,
            streamed = log.streamed,
            attempts = log.attempted_key_ids.len(),
            "request finished"
        );
    }
}

/// Records everything in memory. Used by the integration tests to assert on the
/// discriminators; also handy from `orp-cli` when debugging by hand.
#[derive(Default)]
pub struct RecordingObserver {
    logs: std::sync::Mutex<Vec<RequestLog>>,
    started: std::sync::Mutex<Vec<RequestStarted>>,
}

impl RecordingObserver {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn logs(&self) -> Vec<RequestLog> {
        self.logs.lock().unwrap().clone()
    }

    pub fn started(&self) -> Vec<RequestStarted> {
        self.started.lock().unwrap().clone()
    }

    /// The single record, panicking otherwise — the assertion nearly every
    /// test actually wants.
    pub fn only(&self) -> RequestLog {
        let all = self.logs();
        assert_eq!(all.len(), 1, "expected exactly one request log");
        all.into_iter().next().unwrap()
    }
}

impl RequestObserver for RecordingObserver {
    fn on_request_started(&self, started: RequestStarted) {
        self.started.lock().unwrap().push(started);
    }

    fn on_request(&self, log: RequestLog) {
        self.logs.lock().unwrap().push(log);
    }
}
