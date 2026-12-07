//! In-memory write-through key pool.
//!
//! SQLite remains the durable source of truth, while `InMemoryKeyPool` serves
//! hot-path key selection, atomic LRU advancement (eliminating concurrent
//! thundering-herd collisions), O(1) pool counts, and live `KeyObserver`
//! notifications when proxy traffic cools or kills a key.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::{Arc, RwLock};

use chrono::{DateTime, Utc};

use crate::proxy::keysource::{KeyCapability, KeyLease, KeySelection, KeySource, SelectionQuery};
use crate::proxy::observer::{KeyObserver, TracingKeyObserver};
use crate::proxy::policy::KeyAction;
use crate::store::{Store, StoredKeyRecord};
use crate::types::{ApiKey, KeyProvider, KeyStatus};
use crate::Result;

const CLAUDE_MIN_REMAINING_CREDITS: f64 = 5.0;

#[derive(Clone)]
struct PoolEntry {
    key: ApiKey,
    secret: String,
    rowid: i64,
    /// Updated atomically on lease so concurrent requests rotate immediately
    /// without waiting for the upstream response to commit `last_used_at`.
    last_leased_at: Option<DateTime<Utc>>,
    /// Model-scoped benches (`model → until`). In-memory only.
    model_cooldowns: HashMap<String, DateTime<Utc>>,
}

impl PoolEntry {
    fn model_benched(&self, model: Option<&str>, now: DateTime<Utc>) -> bool {
        model
            .and_then(|m| self.model_cooldowns.get(m))
            .is_some_and(|until| *until > now)
    }
}

#[derive(Default)]
struct PoolState {
    entries: HashMap<String, PoolEntry>,
    order: Vec<String>,
}

impl PoolState {
    fn from_records(records: Vec<StoredKeyRecord>) -> Self {
        let mut entries = HashMap::with_capacity(records.len());
        let mut order = Vec::with_capacity(records.len());
        for rec in records {
            let id = rec.key.id.clone();
            let last_leased_at = rec.key.last_used_at;
            order.push(id.clone());
            entries.insert(
                id,
                PoolEntry {
                    key: rec.key,
                    secret: rec.secret,
                    rowid: rec.rowid,
                    last_leased_at,
                    model_cooldowns: HashMap::new(),
                },
            );
        }
        Self { entries, order }
    }

    fn is_eligible(entry: &PoolEntry, query: &SelectionQuery, now: DateTime<Utc>) -> bool {
        if entry.key.provider != query.provider {
            return false;
        }
        let status_ok = match entry.key.status {
            KeyStatus::Active => true,
            KeyStatus::Cooling => entry.key.cooldown_until.is_some_and(|until| until <= now),
            KeyStatus::Dead | KeyStatus::Disabled => false,
        };
        if !status_ok {
            return false;
        }
        // OpenRouter-only Claude $5 gate: custom pools and DeepSeek never trigger it.
        if query.provider == KeyProvider::OpenRouter
            && query.capability == Some(KeyCapability::Claude)
        {
            let claude_ok = entry.key.claude_usable == Some(true);
            let credits_ok = entry
                .key
                .credits_remaining
                .is_some_and(|rem| rem > CLAUDE_MIN_REMAINING_CREDITS);
            if !(claude_ok && credits_ok) {
                return false;
            }
        }
        true
    }

    fn compare_candidates(a: &PoolEntry, b: &PoolEntry, query: &SelectionQuery) -> Ordering {
        if query.provider == KeyProvider::OpenRouter
            && query.capability == Some(KeyCapability::Claude)
        {
            let ca = a.key.credits_remaining.unwrap_or(f64::NEG_INFINITY);
            let cb = b.key.credits_remaining.unwrap_or(f64::NEG_INFINITY);
            // Higher remaining credits first.
            match cb.total_cmp(&ca) {
                Ordering::Equal => {}
                ord => return ord,
            }
        }
        // Never-leased keys first (`None < Some(_)`), then oldest lease, then insertion rowid.
        match (a.last_leased_at, b.last_leased_at) {
            (None, Some(_)) => Ordering::Less,
            (Some(_), None) => Ordering::Greater,
            (Some(ta), Some(tb)) => ta.cmp(&tb).then_with(|| a.rowid.cmp(&b.rowid)),
            (None, None) => a.rowid.cmp(&b.rowid),
        }
    }

    fn pick_best_id(
        &self,
        exclude: &[String],
        query: &SelectionQuery,
        model: Option<&str>,
        now: DateTime<Utc>,
    ) -> Option<String> {
        let mut best: Option<&PoolEntry> = None;
        for id in &self.order {
            if exclude.iter().any(|e| e == id) {
                continue;
            }
            let Some(entry) = self.entries.get(id) else {
                continue;
            };
            if !Self::is_eligible(entry, query, now) || entry.model_benched(model, now) {
                continue;
            }
            match best {
                None => best = Some(entry),
                Some(current) => {
                    if Self::compare_candidates(entry, current, query) == Ordering::Less {
                        best = Some(entry);
                    }
                }
            }
        }
        best.map(|e| e.key.id.clone())
    }
}

/// Thread-safe in-memory key pool backed by [`Store`].
#[derive(Clone)]
pub struct InMemoryKeyPool {
    store: Store,
    state: Arc<RwLock<PoolState>>,
    observer: Arc<dyn KeyObserver>,
    /// Serializes "write outcome to SQLite → copy the row into memory" for
    /// traffic reports. Without it two concurrent reports can commit A then B
    /// but sync B then A, leaving memory on the older state. Reports already
    /// serialize on SQLite's single writer, so this costs nothing extra.
    report_lock: Arc<std::sync::Mutex<()>>,
}

impl InMemoryKeyPool {
    pub fn load(store: Store, observer: Arc<dyn KeyObserver>) -> Result<Self> {
        let records = store.keys_list_with_secrets()?;
        Ok(Self {
            store,
            state: Arc::new(RwLock::new(PoolState::from_records(records))),
            observer,
            report_lock: Arc::default(),
        })
    }

    pub fn load_tracing(store: Store) -> Result<Self> {
        Self::load(store, Arc::new(TracingKeyObserver))
    }

    /// Replace the observer (used when the desktop shell attaches an emitter).
    pub fn with_observer(&self, observer: Arc<dyn KeyObserver>) -> Self {
        Self {
            store: self.store.clone(),
            state: self.state.clone(),
            observer,
            // Shared, not fresh: both handles write the same state.
            report_lock: self.report_lock.clone(),
        }
    }

    /// Re-hydrate the entire pool from SQLite (e.g., after bulk import).
    pub fn reload_from_store(&self) -> Result<()> {
        let records = self.store.keys_list_with_secrets()?;
        let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
        // Preserve in-memory `last_leased_at` for keys that remain in the pool
        // so reloading after an import does not discard active LRU order.
        let previous_leases: HashMap<String, Option<DateTime<Utc>>> = guard
            .entries
            .iter()
            .map(|(id, entry)| (id.clone(), entry.last_leased_at))
            .collect();
        let mut next = PoolState::from_records(records);
        for (id, entry) in &mut next.entries {
            if let Some(prev) = guard.entries.get(id) {
                entry.model_cooldowns = prev.model_cooldowns.clone();
            }
            if let Some(prev_lease) = previous_leases.get(id).copied().flatten() {
                entry.last_leased_at = match entry.last_leased_at {
                    Some(db_ts) => Some(db_ts.max(prev_lease)),
                    None => Some(prev_lease),
                };
            }
        }
        *guard = next;
        Ok(())
    }

    /// Active, zero failures, no error recorded — a success would change nothing.
    fn is_clean_active(&self, id: &str) -> bool {
        let guard = self.state.read().unwrap_or_else(|e| e.into_inner());
        guard.entries.get(id).is_some_and(|entry| {
            entry.key.status == KeyStatus::Active
                && entry.key.consecutive_failures == 0
                && entry.key.last_error.is_none()
        })
    }

    /// Synchronize one updated `ApiKey` into memory (preserving its secret and
    /// latest lease timestamp).
    pub fn sync_key(&self, updated: &ApiKey) {
        let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard.entries.get_mut(&updated.id) {
            entry.key = updated.clone();
            if let Some(db_ts) = updated.last_used_at {
                entry.last_leased_at = Some(match entry.last_leased_at {
                    Some(prev) => prev.max(db_ts),
                    None => db_ts,
                });
            }
        }
    }

    /// Remove deleted keys from memory immediately.
    pub fn remove_keys(&self, ids: &[String]) {
        if ids.is_empty() {
            return;
        }
        let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
        for id in ids {
            guard.entries.remove(id);
        }
        guard.order.retain(|id| !ids.iter().any(|del| del == id));
    }

    /// Remove all keys belonging to a provider (e.g. when a custom pool is deleted).
    pub fn remove_provider(&self, provider: &KeyProvider) -> usize {
        let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
        let removed_ids: Vec<String> = guard
            .entries
            .iter()
            .filter(|(_, entry)| &entry.key.provider == provider)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &removed_ids {
            guard.entries.remove(id);
        }
        guard
            .order
            .retain(|id| !removed_ids.iter().any(|del| del == id));
        removed_ids.len()
    }

    /// O(1)-ish in-memory `(total_keys, active_keys)` count for `ServerStatus`.
    pub fn pool_counts(&self) -> (usize, usize) {
        let guard = self.state.read().unwrap_or_else(|e| e.into_inner());
        let total = guard.entries.len();
        let active = guard
            .entries
            .values()
            .filter(|e| e.key.status == KeyStatus::Active)
            .count();
        (total, active)
    }

    /// Count keys for a specific provider without touching SQLite.
    pub fn count_for(&self, provider: &KeyProvider) -> usize {
        let guard = self.state.read().unwrap_or_else(|e| e.into_inner());
        guard
            .entries
            .values()
            .filter(|e| &e.key.provider == provider)
            .count()
    }
}

impl KeySource for InMemoryKeyPool {
    fn next(&self, exclude: &[String]) -> Option<KeyLease> {
        self.next_query(exclude, SelectionQuery::provider(KeyProvider::OpenRouter))
    }

    fn next_for(&self, exclude: &[String], selection: KeySelection) -> Option<KeyLease> {
        self.next_query(exclude, selection.into())
    }

    fn next_query(&self, exclude: &[String], query: SelectionQuery) -> Option<KeyLease> {
        self.next_for_model(exclude, query, None)
    }

    fn next_for_model(
        &self,
        exclude: &[String],
        query: SelectionQuery,
        model: Option<&str>,
    ) -> Option<KeyLease> {
        let now = Utc::now();
        let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
        let chosen_id = guard
            .pick_best_id(exclude, &query, model, now)
            .or_else(|| model.and_then(|_| guard.pick_best_id(exclude, &query, None, now)))?;
        let entry = guard.entries.get_mut(&chosen_id)?;
        // Advance in-memory lease timestamp atomically so concurrent requests
        // immediately fan out across the pool instead of piling onto one key.
        entry.last_leased_at = Some(now);
        Some(KeyLease {
            id: Some(entry.key.id.clone()),
            secret: entry.secret.clone(),
        })
    }

    fn has_usable_key(&self, query: SelectionQuery) -> bool {
        let now = Utc::now();
        let guard = self.state.read().unwrap_or_else(|e| e.into_inner());
        guard.pick_best_id(&[], &query, None, now).is_some()
    }

    fn next_preferring(
        &self,
        exclude: &[String],
        query: SelectionQuery,
        model: Option<&str>,
        preferred: &str,
    ) -> Option<KeyLease> {
        if exclude.iter().any(|e| e == preferred) {
            return None;
        }
        let now = Utc::now();
        let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entries.get_mut(preferred)?;
        if !PoolState::is_eligible(entry, &query, now) || entry.model_benched(model, now) {
            return None;
        }
        entry.last_leased_at = Some(now);
        Some(KeyLease {
            id: Some(entry.key.id.clone()),
            secret: entry.secret.clone(),
        })
    }

    fn cool_model(&self, lease: &KeyLease, model: &str, duration: std::time::Duration) {
        let Some(id) = &lease.id else { return };
        let model = model.trim();
        if model.is_empty() {
            return;
        }
        let now = Utc::now();
        let until = now + chrono::Duration::from_std(duration).unwrap_or_default();
        let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard.entries.get_mut(id) {
            entry.model_cooldowns.retain(|_, at| *at > now);
            let slot = entry
                .model_cooldowns
                .entry(model.to_string())
                .or_insert(until);
            if *slot < until {
                *slot = until;
            }
        }
    }

    fn model_succeeded(&self, lease: &KeyLease, model: &str) {
        let Some(id) = &lease.id else { return };
        let benched = {
            let guard = self.state.read().unwrap_or_else(|e| e.into_inner());
            guard
                .entries
                .get(id)
                .is_some_and(|e| e.model_cooldowns.contains_key(model.trim()))
        };
        if benched {
            let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = guard.entries.get_mut(id) {
                entry.model_cooldowns.remove(model.trim());
            }
        }
    }

    fn report(&self, lease: &KeyLease, action: KeyAction) {
        self.report_with_reason(lease, action, None);
    }

    fn report_with_reason(&self, lease: &KeyLease, action: KeyAction, reason: Option<&str>) {
        let Some(id) = &lease.id else { return };
        // Hot path: the overwhelmingly common outcome is a success on a key
        // that is already active and clean. Writing that to SQLite (and
        // emitting `key:updated`) on every request changed nothing but cost a
        // blocking write on the async runtime, contending with the log writer.
        if action == KeyAction::Succeeded && self.is_clean_active(id) {
            return;
        }
        let _ordered = self.report_lock.lock().unwrap_or_else(|e| e.into_inner());
        match self.store.apply_key_action_with_reason(id, action, reason) {
            Ok(Some(updated)) => {
                self.sync_key(&updated);
                self.observer.on_key_updated(updated);
            }
            Ok(None) => {}
            Err(e) => {
                tracing::error!(key = %lease.masked(), error = %e, "could not record key outcome");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proxy::observer::RecordingKeyObserver;
    use std::time::Duration;

    #[test]
    fn concurrent_leases_rotate_without_waiting_for_db_usage_commit() {
        let store = Store::open_in_memory().unwrap();
        let imported = store
            .keys_add_bulk("sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb")
            .unwrap();
        let pool = InMemoryKeyPool::load_tracing(store).unwrap();

        let first = pool.next(&[]).unwrap();
        let second = pool.next(&[]).unwrap();
        assert_ne!(
            first.id, second.id,
            "second concurrent lease must advance LRU immediately"
        );
        assert_eq!(first.id.as_deref(), Some(imported.added[0].as_str()));
        assert_eq!(first.secret, "sk-or-v1-aaaaaaaa");
        assert_eq!(second.id.as_deref(), Some(imported.added[1].as_str()));
        assert_eq!(second.secret, "sk-or-v1-bbbbbbbb");
    }

    #[test]
    fn remove_provider_evicts_only_matching_custom_pool() {
        let store = Store::open_in_memory().unwrap();
        store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap();
        let custom_a = KeyProvider::Custom("pool-a".into());
        let custom_b = KeyProvider::Custom("pool-b".into());
        store.keys_add_bulk_for("ollama", custom_a.clone()).unwrap();
        store.keys_add_bulk_for("ollama", custom_b.clone()).unwrap();

        let pool = InMemoryKeyPool::load_tracing(store).unwrap();
        assert_eq!(pool.count_for(&custom_a), 1);
        assert_eq!(pool.count_for(&custom_b), 1);

        let removed = pool.remove_provider(&custom_a);
        assert_eq!(removed, 1);
        assert_eq!(pool.count_for(&custom_a), 0);
        assert_eq!(pool.count_for(&custom_b), 1);
        assert_eq!(pool.count_for(&KeyProvider::OpenRouter), 1);
        assert!(!pool.has_usable_key(SelectionQuery::provider(custom_a)));
        assert!(pool.has_usable_key(SelectionQuery::provider(custom_b)));
    }

    #[test]
    fn has_usable_key_does_not_advance_lru() {
        let store = Store::open_in_memory().unwrap();
        let imported = store
            .keys_add_bulk("sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb")
            .unwrap();
        let pool = InMemoryKeyPool::load_tracing(store).unwrap();

        assert!(pool.has_usable_key(SelectionQuery::provider(KeyProvider::OpenRouter)));
        let first = pool.next(&[]).unwrap();
        assert_eq!(first.id.as_deref(), Some(imported.added[0].as_str()));
    }

    #[test]
    fn report_with_reason_updates_last_error_and_emits_key_updated() {
        let store = Store::open_in_memory().unwrap();
        let imported = store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap();
        let obs = RecordingKeyObserver::new();
        let pool = InMemoryKeyPool::load(store.clone(), obs.clone()).unwrap();

        let lease = pool.next(&[]).unwrap();
        pool.report_with_reason(
            &lease,
            KeyAction::Cool(Duration::from_secs(60)),
            Some("HTTP 429 rate limited"),
        );

        let updates = obs.updates();
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0].id, imported.added[0]);
        assert_eq!(updates[0].status, KeyStatus::Cooling);
        assert_eq!(
            updates[0].last_error.as_deref(),
            Some("HTTP 429 rate limited")
        );
        assert!(!pool.has_usable_key(SelectionQuery::provider(KeyProvider::OpenRouter)));
    }
}
