//! Independent background housekeeping tasks (request-log retention).

use std::time::Duration;

use crate::store::{Store, LOG_MAX_ROWS, LOG_RETENTION_DAYS};

/// Hourly rather than daily: a busy day could otherwise overshoot the row cap
/// by a full day's traffic before the next prune.
const RETENTION_PERIOD: Duration = Duration::from_secs(60 * 60);

/// Periodically enforces the 30-day / 200k-row request log retention policy.
pub async fn run_log_retention_forever(store: Store) {
    let mut ticker = tokio::time::interval(RETENTION_PERIOD);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    // `Store::open` already pruned once at startup; wait one full period first.
    ticker.tick().await;
    loop {
        ticker.tick().await;
        // Blocking SQLite work belongs off the async workers.
        let store = store.clone();
        let outcome = tokio::task::spawn_blocking(move || {
            store.prune_requests(
                chrono::Utc::now() - chrono::Duration::days(LOG_RETENTION_DAYS),
                LOG_MAX_ROWS,
            )
        })
        .await;
        match outcome {
            Ok(Ok(0)) => {}
            Ok(Ok(n)) => tracing::info!(removed = n, "request-log retention pruned rows"),
            Ok(Err(e)) => tracing::error!(error = %e, "request-log retention prune failed"),
            Err(e) => tracing::error!(error = %e, "request-log retention task panicked"),
        }
    }
}
