//! SQLite persistence — Phase 4.
//!
//! Scope is storage and key CRUD. Rotation, cooldown transitions and probing
//! are Phase 5-7 and deliberately absent: nothing in here ever *changes* a
//! key's status on its own. It reads what is stored and writes what it is told.
//!
//! # Why the connection is a plain `Mutex`, not a pool or a writer task
//!
//! `rusqlite` is synchronous, and [`crate::proxy::RequestObserver::on_request`]
//! is a sync method called from an async handler, so a write does briefly
//! occupy the runtime worker. That is a deliberate trade:
//!
//! * a background writer thread would drop pending rows on shutdown, and the
//!   rows most worth keeping are the failures;
//! * fire-and-forget `spawn_blocking` would make every test racy, because a
//!   request could finish before its log lands;
//! * this is a loopback tool for one person, with WAL enabled and inserts of a
//!   few hundred bytes.
//!
//! If concurrency ever grows enough for this to matter, the fix is a bounded
//! channel to a dedicated writer plus an explicit flush on shutdown — not a
//! pool, since SQLite serialises writers regardless.

mod keys;
mod logs;
mod observer;

use std::path::Path;
use std::sync::{Arc, Mutex};

use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::Connection;

use crate::{Error, Result};

pub use keys::{probe_backoff, DbKeySource, StoredKeyRecord, MAX_PROBE_BACKOFF};
pub use logs::{
    LogPage, LogQuery, LOG_MAX_ROWS, LOG_RETENTION_DAYS, USAGE_DEFAULT_BUCKETS, USAGE_MAX_BUCKETS,
};
pub use observer::SqliteObserver;

/// Forward-only. To change the schema, append a new entry; never edit an
/// existing one, because it has already run on the owner's machine.
const MIGRATIONS: &[&str] = &[
    // v1 — Phase 4.
    r#"
    CREATE TABLE keys (
        id                   TEXT PRIMARY KEY,
        -- Plaintext. The DB file is the trust boundary; `mask_key` is applied
        -- at every boundary above this one (CONTRACT.md §3.1).
        secret               TEXT NOT NULL UNIQUE,
        label                TEXT NOT NULL DEFAULT '',
        status               TEXT NOT NULL,
        cooldown_until       TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_error           TEXT,
        last_used_at         TEXT,
        total_requests       INTEGER NOT NULL DEFAULT 0,
        total_tokens         INTEGER NOT NULL DEFAULT 0,
        created_at           TEXT NOT NULL
    );

    CREATE TABLE requests (
        id                TEXT PRIMARY KEY,
        ts                TEXT NOT NULL,
        endpoint          TEXT NOT NULL,
        model             TEXT,
        key_id            TEXT,
        key_masked        TEXT,
        -- JSON array. Normalising this into a join table would buy nothing:
        -- it is only ever read back whole, with its ordering intact.
        attempted_key_ids TEXT NOT NULL,
        origin            TEXT NOT NULL,
        error_kind        TEXT,
        status_code       INTEGER,
        client_status     INTEGER NOT NULL,
        latency_ms        INTEGER NOT NULL,
        total_ms          INTEGER NOT NULL,
        streamed          INTEGER NOT NULL,
        prompt_tokens     INTEGER,
        completion_tokens INTEGER,
        retry_count       INTEGER NOT NULL,
        error             TEXT
    );

    -- Matches the cursor ordering in `logs_list` exactly; see `logs.rs`.
    CREATE INDEX idx_requests_ts ON requests (ts DESC, id DESC);
    "#,
    // v2 — contract v3.3. `method` is needed to tell a 405 from a 404, and
    // router rejections now produce rows too. Existing rows predate the column;
    // the default keeps them readable rather than forcing a backfill guess.
    r#"
    ALTER TABLE requests ADD COLUMN method TEXT NOT NULL DEFAULT '';
    "#,
    // v3 — OpenRouter account credits (GET /v1/credits), same math as the
    // balance test script: remaining = total_credits - total_usage.
    r#"
    ALTER TABLE keys ADD COLUMN credits_total REAL;
    ALTER TABLE keys ADD COLUMN credits_used REAL;
    ALTER TABLE keys ADD COLUMN credits_remaining REAL;
    ALTER TABLE keys ADD COLUMN credits_checked_at TEXT;
    "#,
    // v4 — result of a real, minimal Claude request. This is deliberately
    // separate from the key's pool status: a model/provider denial does not
    // prove that the OpenRouter credential is globally unusable.
    r#"
    ALTER TABLE keys ADD COLUMN claude_usable INTEGER;
    ALTER TABLE keys ADD COLUMN claude_error TEXT;
    ALTER TABLE keys ADD COLUMN claude_checked_at TEXT;
    "#,
    // v5 — bind a Claude verdict to the exact configured model that produced
    // it. Without this, changing the setting would relabel stale results.
    r#"
    ALTER TABLE keys ADD COLUMN claude_model TEXT;
    "#,
    // v6 — remember failed credits refreshes without erasing the last good
    // balance. `credits_checked_at` remains success-only; attempted_at tells
    // the UI when the failure happened.
    r#"
    ALTER TABLE keys ADD COLUMN credits_error TEXT;
    ALTER TABLE keys ADD COLUMN credits_attempted_at TEXT;
    "#,
    // v7 — provider-isolated OpenRouter and DeepSeek pools. Existing rows are
    // OpenRouter by definition. DeepSeek's balance endpoint reports only the
    // currently available amount, so retain its currency without inventing
    // total/used values.
    r#"
    ALTER TABLE keys ADD COLUMN provider TEXT NOT NULL DEFAULT 'openRouter';
    ALTER TABLE keys ADD COLUMN credits_currency TEXT;
    UPDATE keys SET credits_currency = 'USD' WHERE credits_remaining IS NOT NULL;
    CREATE INDEX idx_keys_provider_status ON keys (provider, status);
    "#,
    // v8 — retain every currency in a provider balance response. The legacy
    // scalar fields remain the default display/routing snapshot. Row mapping
    // reconstructs this map for pre-v8 rows from those scalar fields.
    r#"
    ALTER TABLE keys ADD COLUMN credits_by_currency TEXT NOT NULL DEFAULT '{}';
    "#,
    // v9 — covering/filter indexes for provider, errorKind, and keyId log
    // queries introduced in CONTRACT v2.
    r#"
    CREATE INDEX IF NOT EXISTS idx_requests_endpoint_ts ON requests (endpoint, ts DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_requests_error_ts ON requests (error_kind, ts DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_requests_key_ts ON requests (key_id, ts DESC, id DESC);
    "#,
];

#[derive(Clone)]
pub struct Store {
    /// Every write in the system. Serialised by the mutex; see
    /// `from_connections` for why writes and reads use separate
    /// connections.
    conn: Arc<Mutex<Connection>>,
    /// A second, read-only connection for long aggregate queries
    /// (`logs_list`, `usage_summary`). WAL lets it read while the writer
    /// commits, so paging through a month of logs no longer stalls the
    /// proxy's per-request writes or key selection.
    read: Arc<Mutex<Connection>>,
}

impl Store {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        if let Some(dir) = path.as_ref().parent() {
            if !dir.as_os_str().is_empty() {
                std::fs::create_dir_all(dir).map_err(|e| {
                    Error::Config(format!("could not create the data directory: {e}"))
                })?;
            }
        }
        let write = Connection::open(path.as_ref())?;
        let read = Connection::open(path.as_ref())?;
        let store = Self::from_connections(write, read)?;
        // Enforce retention at every open (app start, CLI, tests). A prune
        // failure must not brick startup: the next open or the prober's
        // daily pass will retry.
        if let Err(e) = store.prune_requests(
            Utc::now() - chrono::Duration::days(crate::store::logs::LOG_RETENTION_DAYS),
            crate::store::logs::LOG_MAX_ROWS,
        ) {
            tracing::warn!(error = %e, "request-log retention prune failed");
        }
        Ok(store)
    }

    /// A private database that vanishes with the `Store`. Used by the tests.
    ///
    /// A shared-cache URI rather than `open_in_memory`: the read connection
    /// must see the same database as the writer, and plain in-memory
    /// databases are per-connection.
    pub fn open_in_memory() -> Result<Self> {
        let name = format!(
            "file:orp-mem-{}?mode=memory&cache=shared",
            uuid::Uuid::new_v4()
        );
        let write = Connection::open_with_flags(&name, rusqlite::OpenFlags::default())?;
        let read = Connection::open_with_flags(&name, rusqlite::OpenFlags::default())?;
        Self::from_connections(write, read)
    }

    fn from_connections(write: Connection, read: Connection) -> Result<Self> {
        // WAL lets a reader run while a writer commits. With the read
        // connection on the other side of its own mutex, a long aggregate
        // no longer holds the writer's lock for its whole duration.
        write.pragma_update(None, "journal_mode", "WAL")?;
        write.pragma_update(None, "foreign_keys", true)?;
        // Rather than failing instantly on a locked database.
        write.busy_timeout(std::time::Duration::from_secs(5))?;
        read.busy_timeout(std::time::Duration::from_secs(5))?;
        migrate(&write)?;
        // Enforce read-only at the SQLite engine level on the reader connection.
        read.pragma_update(None, "query_only", true)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(write)),
            read: Arc::new(Mutex::new(read)),
        })
    }

    /// A poisoned mutex means another thread panicked mid-write. The connection
    /// itself is still usable and the alternative is refusing to serve, so we
    /// take the guard and carry on.
    fn lock(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The read-only connection for long aggregate queries. Same poisoning
    /// policy as [`Self::lock`].
    fn reader(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.read.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn migrate(conn: &Connection) -> Result<()> {
    let applied: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(applied as usize) {
        conn.execute_batch(sql)?;
        // `pragma_update` will not accept a bound parameter here, and `i` is a
        // loop index over a const array, so the format is not injectable.
        conn.pragma_update(None, "user_version", (i + 1) as i64)?;
    }
    Ok(())
}

/// Fixed-width RFC3339 with nanosecond precision and a `Z` suffix.
///
/// The width matters: `logs_list` pages by comparing these as **strings**, so
/// lexicographic order has to equal chronological order. Chrono's default
/// `to_rfc3339` trims trailing zeros from the fraction, which breaks that.
/// Anything that writes a timestamp into the database must come through here.
pub(crate) fn encode_ts(ts: DateTime<Utc>) -> String {
    ts.to_rfc3339_opts(SecondsFormat::Nanos, true)
}

pub(crate) fn decode_ts(raw: &str) -> Result<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(raw)
        .map(|t| t.with_timezone(&Utc))
        .map_err(|e| Error::Config(format!("corrupt timestamp {raw:?} in the database: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrations_are_idempotent_across_reopens() {
        let dir = tempdir();
        let path = dir.join("orp.sqlite");
        for _ in 0..3 {
            Store::open(&path).expect("reopen must be a no-op");
        }
        let conn = Connection::open(&path).unwrap();
        let v: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(v, MIGRATIONS.len() as i64);
    }

    #[test]
    fn v6_databases_upgrade_existing_keys_to_openrouter_with_usd_balances() {
        let dir = tempdir();
        let path = dir.join("orp-v6.sqlite");
        let conn = Connection::open(&path).unwrap();
        for (index, sql) in MIGRATIONS[..6].iter().enumerate() {
            conn.execute_batch(sql).unwrap();
            conn.pragma_update(None, "user_version", (index + 1) as i64)
                .unwrap();
        }
        conn.execute(
            "INSERT INTO keys (
                id, secret, label, status, consecutive_failures,
                total_requests, total_tokens, created_at,
                credits_total, credits_used, credits_remaining
             ) VALUES (?1, ?2, '', 'active', 0, 0, 0, ?3, 20, 5, 15)",
            rusqlite::params!["legacy", "sk-or-v1-legacy1234", encode_ts(Utc::now())],
        )
        .unwrap();
        drop(conn);

        let store = Store::open(&path).unwrap();
        let key = store.key_by_id("legacy").unwrap();
        assert_eq!(key.provider, crate::types::KeyProvider::OpenRouter);
        assert_eq!(key.credits_currency.as_deref(), Some("USD"));
        assert_eq!(key.credits_remaining, Some(15.0));
        assert_eq!(key.credits_by_currency.get("USD"), Some(&15.0));
        assert_eq!(
            store
                .keys_count_for(crate::types::KeyProvider::DeepSeek)
                .unwrap(),
            0
        );
    }

    #[test]
    fn timestamps_sort_lexicographically() {
        // The property `logs_list`'s cursor depends on. A default `to_rfc3339`
        // would emit ".1Z" and ".01Z", which compare the wrong way round.
        let a = encode_ts(DateTime::from_timestamp(1, 100_000_000).unwrap());
        let b = encode_ts(DateTime::from_timestamp(1, 10_000_000).unwrap());
        assert!(b < a, "{b} should sort before {a}");
        assert_eq!(a.len(), b.len(), "widths must match: {a} vs {b}");
    }

    #[test]
    fn timestamps_round_trip() {
        let now = Utc::now();
        assert_eq!(decode_ts(&encode_ts(now)).unwrap(), now);
    }

    pub(crate) fn tempdir() -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("orp-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&p).unwrap();
        p
    }
}
