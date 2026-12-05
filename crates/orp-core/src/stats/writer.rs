//! Bounded asynchronous request-log writer with explicit flush-on-shutdown.
//!
//! Phase 10 finalizes `RequestLog` from `UsageTeeStream::poll_next` and `Drop`,
//! both of which run on hyper's async I/O worker tasks. Writing directly to
//! SQLite there would block the runtime; instead, `AsyncLogObserver` hands
//! finished logs off via a bounded channel to a dedicated blocking worker that
//! drains cleanly during `ServerHandle::shutdown`.

use std::sync::{Arc, Mutex};

use tokio::sync::mpsc;

use crate::proxy::observer::RequestObserver;
use crate::types::{RequestLog, RequestStarted};

const LOG_QUEUE_CAPACITY: usize = 4096;

/// Wraps any inner [`RequestObserver`] (typically `SqliteObserver` or Tauri's
/// `EmitObserver`) so `on_request` is non-blocking on the hot path.
pub struct AsyncLogObserver {
    inner: Arc<dyn RequestObserver>,
    tx: Mutex<Option<mpsc::Sender<RequestLog>>>,
}

/// Shutdown handle returned alongside [`AsyncLogObserver`].
pub struct AsyncLogHandle {
    observer: Arc<AsyncLogObserver>,
    worker: tokio::task::JoinHandle<()>,
}

impl AsyncLogObserver {
    pub fn spawn(inner: Arc<dyn RequestObserver>) -> (Arc<Self>, AsyncLogHandle) {
        let (tx, mut rx) = mpsc::channel::<RequestLog>(LOG_QUEUE_CAPACITY);
        let worker_inner = inner.clone();
        let worker = tokio::task::spawn_blocking(move || {
            while let Some(log) = rx.blocking_recv() {
                worker_inner.on_request(log);
            }
        });
        let observer = Arc::new(Self {
            inner,
            tx: Mutex::new(Some(tx)),
        });
        let handle = AsyncLogHandle {
            observer: observer.clone(),
            worker,
        };
        (observer, handle)
    }
}

impl RequestObserver for AsyncLogObserver {
    fn on_request_started(&self, started: RequestStarted) {
        // `request:started` never touches SQLite (only tracing/Tauri emit), so
        // forwarding immediately keeps live-stream UI latency at zero.
        self.inner.on_request_started(started);
    }

    fn on_request(&self, log: RequestLog) {
        let sender = {
            let guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
            guard.clone()
        };
        let Some(tx) = sender else {
            // Shutdown already closed the channel; fall back directly so a late
            // in-flight request is not silently dropped.
            self.inner.on_request(log);
            return;
        };
        match tx.try_send(log) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(log)) => {
                tracing::warn!("async log queue full; writing request log synchronously");
                self.inner.on_request(log);
            }
            Err(mpsc::error::TrySendError::Closed(log)) => {
                self.inner.on_request(log);
            }
        }
    }
}

impl AsyncLogHandle {
    /// Close the queue and wait for every buffered `RequestLog` to be written.
    pub async fn flush(self) {
        {
            let mut guard = self
                .observer
                .tx
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.take();
        }
        let _ = self.worker.await;
    }
}
