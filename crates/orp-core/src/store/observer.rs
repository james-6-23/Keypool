//! The [`RequestObserver`] that writes to SQLite.

use super::Store;
use crate::proxy::RequestObserver;
use crate::types::{RequestLog, RequestStarted};

pub struct SqliteObserver {
    store: Store,
}

impl SqliteObserver {
    pub fn new(store: Store) -> Self {
        Self { store }
    }
}

impl RequestObserver for SqliteObserver {
    /// Not persisted. CONTRACT.md §3.3 makes `request:started` a live UI signal
    /// with no durable counterpart — the `RequestLog` that follows is the
    /// record. Phase 8 emits it over Tauri from here.
    fn on_request_started(&self, started: RequestStarted) {
        tracing::debug!(id = %started.id, endpoint = %started.endpoint, "request started");
    }

    /// A failure to persist must not fail the request: the client has already
    /// been served by this point, and the alternative is turning a logging
    /// problem into a proxy outage. Logged loudly instead.
    fn on_request(&self, log: RequestLog) {
        if let Err(e) = self.store.log_request(&log) {
            tracing::error!(id = %log.id, error = %e, "could not persist the request log");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::LogQuery;
    use crate::types::{ErrorKind, RequestOrigin};
    use chrono::Utc;

    fn sample() -> RequestLog {
        RequestLog {
            id: uuid::Uuid::new_v4().to_string(),
            ts: Utc::now(),
            endpoint: "/v1/messages".into(),
            method: "POST".into(),
            model: None,
            key_id: None,
            key_masked: None,
            attempted_key_ids: vec![],
            origin: RequestOrigin::Proxy,
            error_kind: Some(ErrorKind::NoKeys),
            status_code: None,
            client_status: 503,
            latency_ms: 1,
            total_ms: 1,
            streamed: false,
            prompt_tokens: None,
            completion_tokens: None,
            retry_count: 0,
            error: Some("no usable API key".into()),
        }
    }

    #[test]
    fn persists_what_it_observes() {
        let store = Store::open_in_memory().unwrap();
        let obs = SqliteObserver::new(store.clone());
        let log = sample();
        obs.on_request(log.clone());

        let page = store
            .logs_list(&LogQuery {
                limit: 10,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].id, log.id);
        assert_eq!(page.items[0].error_kind, Some(ErrorKind::NoKeys));
    }

    #[test]
    fn a_duplicate_id_is_swallowed_rather_than_panicking() {
        // Persisting the same id twice violates the primary key. The proxy has
        // already answered the client, so this must degrade to a log line.
        let store = Store::open_in_memory().unwrap();
        let obs = SqliteObserver::new(store.clone());
        let log = sample();
        obs.on_request(log.clone());
        obs.on_request(log);

        let page = store
            .logs_list(&LogQuery {
                limit: 10,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(page.items.len(), 1);
    }
}
