//! Where the proxy gets the upstream API key.
//!
//! Phase 1-3 have exactly one key, read from `ORP_KEY`. Phase 5 replaces the
//! implementation with the rotating pool from CONTRACT.md §2. The forwarding
//! core only ever sees this trait, so that swap is a one-line change where
//! `AppState` is built — no handler is touched.

use std::fmt;

use crate::proxy::policy::KeyAction;
use crate::types::{mask_key, KeyProvider};

/// Optional capability constraint on top of provider selection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyCapability {
    /// OpenRouter Claude routing gate: `claude_usable = true` and `credits_remaining > 5.0`.
    Claude,
}

/// Orthogonal pool query: which provider pool to select from, plus any
/// optional capability constraint within that pool.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectionQuery {
    pub provider: KeyProvider,
    pub capability: Option<KeyCapability>,
}

impl SelectionQuery {
    pub const fn provider(provider: KeyProvider) -> Self {
        Self {
            provider,
            capability: None,
        }
    }

    pub const fn openrouter_claude() -> Self {
        Self {
            provider: KeyProvider::OpenRouter,
            capability: Some(KeyCapability::Claude),
        }
    }
}

/// Legacy flat selection enum kept for compatibility with existing callers/tests.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum KeySelection {
    #[default]
    General,
    Claude,
    DeepSeek,
}

impl From<KeySelection> for SelectionQuery {
    fn from(value: KeySelection) -> Self {
        match value {
            KeySelection::General => SelectionQuery::provider(KeyProvider::OpenRouter),
            KeySelection::Claude => SelectionQuery::openrouter_claude(),
            KeySelection::DeepSeek => SelectionQuery::provider(KeyProvider::DeepSeek),
        }
    }
}

/// One key checked out for one upstream attempt.
///
/// This carries an `id` rather than being a bare `String` because CONTRACT.md
/// §2.2 makes the outcome of an attempt (429 → cool the key, 402 → kill it)
/// belong to a *specific* key, and §3.1's `RequestLog.keyId` has to name it.
/// A bare string would force Phase 5 to change the handler signature, which is
/// exactly what this trait exists to avoid.
#[derive(Clone)]
pub struct KeyLease {
    /// Pool id. `None` for an env-var key: there is no pool to attribute to.
    pub id: Option<String>,
    pub secret: String,
}

impl KeyLease {
    pub fn masked(&self) -> String {
        mask_key(&self.secret)
    }
}

/// Hand-written rather than derived so that a stray `{:?}` in a log line or a
/// panic message can never print a live key.
impl fmt::Debug for KeyLease {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KeyLease")
            .field("id", &self.id)
            .field("secret", &self.masked())
            .finish()
    }
}

/// `Send + Sync` because one instance is shared by every concurrent request.
pub trait KeySource: Send + Sync {
    /// Lease a usable key, skipping any already tried **on this request**.
    ///
    /// `exclude` matters under concurrency: without it a round-robin pool can
    /// hand back a key the current retry loop has just cooled, and the loop
    /// burns an attempt re-testing a key it already knows is bad.
    ///
    /// `None` means nothing usable is left. The caller turns that into a 503
    /// if it never reached the upstream, or a 502 if it did — CONTRACT.md §1.
    fn next(&self, exclude: &[String]) -> Option<KeyLease>;

    /// Lease for a request whose provider or model imposes an additional
    /// constraint. Untyped sources retain their legacy OpenRouter behaviour,
    /// but never qualify for DeepSeek.
    fn next_for(&self, exclude: &[String], selection: KeySelection) -> Option<KeyLease> {
        self.next_query(exclude, selection.into())
    }

    /// Orthogonal provider + capability selection.
    fn next_query(&self, exclude: &[String], query: SelectionQuery) -> Option<KeyLease> {
        match query.provider {
            KeyProvider::OpenRouter => self.next(exclude),
            KeyProvider::DeepSeek | KeyProvider::Custom(_) => None,
        }
    }

    /// [`KeySource::next_query`] for a request naming `model`: keys whose
    /// access to that model is benched ([`KeySource::cool_model`]) are skipped
    /// while any other key qualifies. When every key is benched for the model
    /// the bench is ignored, so the client still hears the upstream's own
    /// answer instead of a synthesized "no keys".
    fn next_for_model(
        &self,
        exclude: &[String],
        query: SelectionQuery,
        _model: Option<&str>,
    ) -> Option<KeyLease> {
        self.next_query(exclude, query)
    }

    /// Lease exactly `preferred` (session affinity's bound key) if it is
    /// eligible for this query right now: right provider/capability, usable
    /// status, not in `exclude`, not benched for `model`. `None` otherwise —
    /// the caller then falls back to normal rotation.
    fn next_preferring(
        &self,
        _exclude: &[String],
        _query: SelectionQuery,
        _model: Option<&str>,
        _preferred: &str,
    ) -> Option<KeyLease> {
        None
    }

    /// Bench one key's access to one model (CONTRACT.md §2.2, model-scoped
    /// faults). In-memory only: it is a routing hint, not key health.
    fn cool_model(&self, _lease: &KeyLease, _model: &str, _duration: std::time::Duration) {}

    /// Lift a model bench after that key served the model successfully.
    fn model_succeeded(&self, _lease: &KeyLease, _model: &str) {}

    /// Read-only availability check used by `/health` without advancing LRU or
    /// leasing a key.
    fn has_usable_key(&self, query: SelectionQuery) -> bool {
        self.next_query(&[], query).is_some()
    }

    /// Apply CONTRACT.md §2.2's verdict for one attempt.
    ///
    /// Separate from `next` because the pool cannot infer the outcome: only
    /// the caller sees the status code, and only [`crate::proxy::policy`]
    /// decides what it means. Sources without mutable state ignore it.
    fn report(&self, _lease: &KeyLease, _action: KeyAction) {}

    /// Apply a verdict together with an optional diagnostic error reason so
    /// traffic-induced cooldowns/kills populate `last_error`.
    fn report_with_reason(&self, lease: &KeyLease, action: KeyAction, _reason: Option<&str>) {
        self.report(lease, action);
    }
}

/// Phase 1-3 default: a single key from the `ORP_KEY` environment variable.
pub struct EnvKeySource {
    key: Option<String>,
}

impl EnvKeySource {
    pub const VAR: &'static str = "ORP_KEY";

    /// Snapshots the variable once. Process environment does not change under
    /// us, and re-reading per request would put a syscall on the hot path.
    pub fn from_env() -> Self {
        let key = std::env::var(Self::VAR)
            .ok()
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty());
        Self { key }
    }
}

impl KeySource for EnvKeySource {
    /// One key and no pool, so exclusion is moot: if it has been tried, there
    /// is nothing else to offer.
    fn next(&self, exclude: &[String]) -> Option<KeyLease> {
        if !exclude.is_empty() {
            return None;
        }
        self.key.clone().map(|secret| KeyLease { id: None, secret })
    }
}

/// A fixed key supplied in code. Used by the integration tests, and by any
/// caller that already has a key in hand and does not want the pool.
pub struct StaticKeySource {
    lease: Option<KeyLease>,
}

impl StaticKeySource {
    pub fn new(secret: impl Into<String>) -> Self {
        Self {
            lease: Some(KeyLease {
                id: None,
                secret: secret.into(),
            }),
        }
    }

    /// A source that never yields — lets tests exercise the "no usable key"
    /// path without having to manipulate process-global environment variables.
    pub fn empty() -> Self {
        Self { lease: None }
    }
}

impl KeySource for StaticKeySource {
    fn next(&self, exclude: &[String]) -> Option<KeyLease> {
        if !exclude.is_empty() {
            return None;
        }
        self.lease.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn static_source_yields_its_key() {
        let s = StaticKeySource::new("sk-or-v1-abc");
        assert_eq!(s.next(&[]).unwrap().secret, "sk-or-v1-abc");
    }

    #[test]
    fn empty_source_yields_nothing() {
        assert!(StaticKeySource::empty().next(&[]).is_none());
    }

    #[test]
    fn an_untyped_static_key_never_crosses_into_deepseek() {
        let source = StaticKeySource::new("sk-or-v1-abc");
        assert!(source.next_for(&[], KeySelection::DeepSeek).is_none());
    }

    #[test]
    fn debug_never_prints_the_secret() {
        let lease = KeyLease {
            id: Some("k1".into()),
            secret: "sk-or-v1-0123456789abcdef".into(),
        };
        let rendered = format!("{lease:?}");
        assert!(!rendered.contains("0123456789abcdef"), "{rendered}");
        assert!(rendered.contains("sk-or-v1-012...cdef"), "{rendered}");
    }
}
