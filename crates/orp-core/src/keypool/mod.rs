//! Liveness probing — CONTRACT.md §2.3.
//!
//! Cooling is only half a mechanism: without something to end it, every key
//! that ever hit a 429 drifts out of the pool permanently. This is the half
//! that brings them back.
//!
//! Two entry points, deliberately distinct:
//!
//! * [`Prober::sweep`] — the background pass. Touches **only** `cooling` keys
//!   whose cooldown has elapsed. §2.3 forbids auto-probing `dead` keys, and
//!   probing a `disabled` one would be the first step towards un-parking a key
//!   the user deliberately shelved.
//! * [`Prober::probe`] — the user's explicit "check these again". Includes
//!   `dead` and `disabled`, because a manual re-check is the only route back
//!   from `dead`.

use std::sync::Arc;
use std::time::Duration;

use crate::proxy::KeyObserver;
use crate::store::Store;
use crate::types::ApiKey;
use crate::{Config, Result};

pub struct Prober {
    store: Store,
    http: reqwest::Client,
    config: Arc<Config>,
    observer: Arc<dyn KeyObserver>,
}

impl Prober {
    pub fn new(
        store: Store,
        http: reqwest::Client,
        config: Arc<Config>,
        observer: Arc<dyn KeyObserver>,
    ) -> Self {
        Self {
            store,
            http,
            config,
            observer,
        }
    }

    /// The cheapest call that still proves a key works: a models listing costs
    /// no tokens and needs no request body, so probing a large pool is free
    /// apart from the round trips.
    async fn check(&self, secret: &str) -> std::result::Result<(), String> {
        let url = format!(
            "{}/v1/models",
            self.config.upstream_base.trim_end_matches('/')
        );
        let resp = self
            .http
            .get(&url)
            .header("authorization", format!("Bearer {secret}"))
            .send()
            .await
            .map_err(|e| format!("could not reach the upstream: {e}"))?;

        if resp.status().is_success() {
            Ok(())
        } else {
            // Any non-2xx keeps the key benched. Distinguishing 401 from 429
            // here would duplicate §2.2's table for no gain: the next real
            // request classifies it properly, and this only decides whether to
            // let it back in.
            Err(format!("probe returned {}", resp.status().as_u16()))
        }
    }

    /// Probe one key and write the §2.3 outcome back. Emits `key:updated`
    /// before returning, so a caller looping over hundreds of keys reports
    /// progress as it goes rather than only at the end.
    async fn probe_one(&self, id: &str, secret: &str, base: Duration) -> Result<ApiKey> {
        let updated = match self.check(secret).await {
            Ok(()) => self.store.mark_probe_success(id)?,
            Err(e) => self.store.mark_probe_failure(id, base, &e)?,
        };
        self.observer.on_key_updated(updated.clone());
        Ok(updated)
    }

    /// One background pass. Returns how many keys were probed.
    pub async fn sweep(&self) -> Result<usize> {
        let due = self.store.keys_due_for_probe()?;
        let base = Duration::from_secs(self.config.cooldown_server_error_secs);
        for (id, secret) in &due {
            self.probe_one(id, secret, base).await?;
        }
        if !due.is_empty() {
            tracing::info!(probed = due.len(), "probe sweep finished");
        }
        Ok(due.len())
    }

    /// The `keys_probe` command. `None` means every key.
    ///
    /// Sequential on purpose: firing hundreds of concurrent requests at
    /// OpenRouter to ask whether we are rate limited is a good way to become
    /// rate limited.
    pub async fn probe(&self, ids: Option<&[String]>) -> Result<Vec<ApiKey>> {
        let targets = self.store.keys_for_manual_probe(ids)?;
        let base = Duration::from_secs(self.config.cooldown_server_error_secs);
        let mut out = Vec::with_capacity(targets.len());
        for (id, secret) in &targets {
            out.push(self.probe_one(id, secret, base).await?);
        }
        Ok(out)
    }

    /// Run [`Prober::sweep`] on a timer until the process ends.
    ///
    /// Spawning this is fine and is not what §2.2's `tokio::spawn` ban is
    /// about: that ban protects the ownership chain from a client's connection
    /// to the upstream response body. Nothing here touches a proxied request.
    pub async fn run_forever(self) {
        let period = Duration::from_secs(self.config.probe_interval_secs.max(1));
        let mut ticker = tokio::time::interval(period);
        // The first tick fires immediately; skipping it avoids a probe storm
        // at startup when a restart has just reloaded a pool of cooling keys.
        ticker.tick().await;
        loop {
            ticker.tick().await;
            if let Err(e) = self.sweep().await {
                tracing::error!(error = %e, "probe sweep failed");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::store::{probe_backoff, MAX_PROBE_BACKOFF};
    use std::time::Duration;

    #[test]
    fn backoff_doubles_from_the_base() {
        let base = Duration::from_secs(15);
        assert_eq!(probe_backoff(base, 1), Duration::from_secs(15));
        assert_eq!(probe_backoff(base, 2), Duration::from_secs(30));
        assert_eq!(probe_backoff(base, 3), Duration::from_secs(60));
        assert_eq!(probe_backoff(base, 4), Duration::from_secs(120));
    }

    #[test]
    fn backoff_is_capped_at_thirty_minutes() {
        let base = Duration::from_secs(15);
        assert_eq!(probe_backoff(base, 12), MAX_PROBE_BACKOFF);
        // And stays capped rather than overflowing into something absurd.
        assert_eq!(probe_backoff(base, 64), MAX_PROBE_BACKOFF);
        assert_eq!(probe_backoff(base, u32::MAX), MAX_PROBE_BACKOFF);
    }

    #[test]
    fn a_huge_base_is_still_capped() {
        assert_eq!(
            probe_backoff(Duration::from_secs(u64::MAX), 1),
            MAX_PROBE_BACKOFF
        );
    }
}
