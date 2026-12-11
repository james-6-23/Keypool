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

mod custom_pools;
mod keys;
mod logs;
mod observer;
mod probe_history;

pub use probe_history::{InsertProbeRunInput, MAX_UNPINNED_PROBE_RUNS};

use std::path::Path;
use std::str::FromStr;
use std::sync::{Arc, Mutex};

use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension, Row};
use uuid::Uuid;

use crate::tester::{
    mask_api_key, EndpointAuth, EndpointPresetSummary, ProtocolKind, SecretString,
};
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
    // v10 — Endpoint Lab presets and probe run history (`CONTRACT.md` §3.4).
    // `probe_runs` deliberately has NO plaintext `api_key` column.
    r#"
    CREATE TABLE endpoint_presets (
        id            TEXT PRIMARY KEY,
        label         TEXT NOT NULL,
        base_url      TEXT NOT NULL,
        raw_url_mode  INTEGER NOT NULL DEFAULT 0,
        protocol_hint TEXT,
        vendor_hint   TEXT,
        api_key       TEXT,
        key_masked    TEXT,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
    );

    CREATE TABLE probe_runs (
        id            TEXT PRIMARY KEY,
        preset_id     TEXT,
        host          TEXT NOT NULL,
        base_url      TEXT NOT NULL,
        protocol      TEXT NOT NULL,
        vendor_hint   TEXT,
        key_masked    TEXT,
        models_total  INTEGER NOT NULL,
        models_passed INTEGER NOT NULL,
        models_failed INTEGER NOT NULL,
        summary_json  TEXT NOT NULL,
        created_at    TEXT NOT NULL
    );

    CREATE INDEX idx_endpoint_presets_updated ON endpoint_presets (updated_at DESC, id DESC);
    CREATE INDEX idx_probe_runs_created ON probe_runs (created_at DESC, id DESC);
    "#,
    // v11 — detailed Endpoint Lab history. Run-level parameters live on
    // `probe_runs`; every model's full `ProbeModelResult` (reply, returned
    // model, active probes, sanitised headers) is one `probe_run_models` row.
    // Still no plaintext key anywhere.
    r#"
    ALTER TABLE probe_runs ADD COLUMN profile TEXT;
    ALTER TABLE probe_runs ADD COLUMN custom_prompt TEXT;
    ALTER TABLE probe_runs ADD COLUMN language TEXT;
    ALTER TABLE probe_runs ADD COLUMN concurrency INTEGER;
    ALTER TABLE probe_runs ADD COLUMN active_capabilities TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE probe_runs ADD COLUMN raw_url_mode INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE probe_runs ADD COLUMN started_at TEXT;
    ALTER TABLE probe_runs ADD COLUMN duration_ms INTEGER;
    ALTER TABLE probe_runs ADD COLUMN cancelled INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE probe_runs ADD COLUMN models_mismatch INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE probe_runs ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE probe_runs ADD COLUMN balance_json TEXT;

    CREATE TABLE probe_run_models (
        run_id         TEXT NOT NULL REFERENCES probe_runs (id) ON DELETE CASCADE,
        position       INTEGER NOT NULL,
        model_id       TEXT NOT NULL,
        status         TEXT NOT NULL,
        model_mismatch INTEGER NOT NULL DEFAULT 0,
        result_json    TEXT NOT NULL,
        PRIMARY KEY (run_id, position)
    );

    CREATE INDEX idx_probe_run_models_model ON probe_run_models (model_id);
    CREATE INDEX idx_probe_runs_pinned_created ON probe_runs (pinned, created_at DESC, id DESC);
    "#,
    // v12 — multi-model availability probe records per pooled key.
    // Allows probing any OpenRouter model (GPT, Gemini, DeepSeek, :free, etc.)
    // without overwriting or polluting the Claude routing gate (`claude_usable`).
    r#"
    CREATE TABLE key_model_probes (
        key_id     TEXT NOT NULL REFERENCES keys (id) ON DELETE CASCADE,
        model_id   TEXT NOT NULL,
        usable     INTEGER NOT NULL,
        error      TEXT,
        latency_ms INTEGER,
        checked_at TEXT NOT NULL,
        PRIMARY KEY (key_id, model_id)
    );

    CREATE INDEX idx_key_model_probes_key_checked ON key_model_probes (key_id, checked_at DESC);

    INSERT OR IGNORE INTO key_model_probes (key_id, model_id, usable, error, latency_ms, checked_at)
    SELECT id, claude_model, claude_usable, claude_error, NULL, claude_checked_at
    FROM keys
    WHERE claude_usable IS NOT NULL
      AND claude_checked_at IS NOT NULL
      AND claude_model IS NOT NULL
      AND claude_model != '';
    "#,
    // v13 — Dynamic custom provider pools + per-provider key uniqueness.
    // Rebuilds `keys` to replace global UNIQUE(secret) with UNIQUE(provider, secret)
    // so separate custom pools (e.g., local Ollama/vLLM endpoints) can share placeholder
    // keys without colliding, while preserving all 24 columns, rows, and indexes.
    r#"
    CREATE TABLE custom_pools (
        slug                    TEXT PRIMARY KEY,
        display_name            TEXT NOT NULL,
        base_url                TEXT NOT NULL,
        protocol_preset         TEXT NOT NULL,
        openai_auth_scheme      TEXT,
        anthropic_auth_scheme   TEXT,
        openai_path_prefix      TEXT,
        anthropic_messages_path TEXT,
        balance_mode            TEXT NOT NULL DEFAULT 'none',
        balance_path            TEXT,
        liveness_mode           TEXT NOT NULL DEFAULT 'trafficOnly',
        liveness_model          TEXT,
        key_prefix_hint         TEXT,
        created_at              TEXT NOT NULL,
        updated_at              TEXT NOT NULL
    );

    CREATE TABLE keys_new (
        id                   TEXT PRIMARY KEY,
        secret               TEXT NOT NULL,
        label                TEXT NOT NULL DEFAULT '',
        status               TEXT NOT NULL,
        cooldown_until       TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_error           TEXT,
        last_used_at         TEXT,
        total_requests       INTEGER NOT NULL DEFAULT 0,
        total_tokens         INTEGER NOT NULL DEFAULT 0,
        created_at           TEXT NOT NULL,
        credits_total        REAL,
        credits_used         REAL,
        credits_remaining    REAL,
        credits_checked_at   TEXT,
        claude_usable        INTEGER,
        claude_error         TEXT,
        claude_checked_at    TEXT,
        claude_model         TEXT,
        credits_error        TEXT,
        credits_attempted_at TEXT,
        provider             TEXT NOT NULL DEFAULT 'openRouter',
        credits_currency     TEXT,
        credits_by_currency  TEXT NOT NULL DEFAULT '{}',
        UNIQUE(provider, secret)
    );

    INSERT INTO keys_new (
        id, secret, label, status, cooldown_until, consecutive_failures,
        last_error, last_used_at, total_requests, total_tokens, created_at,
        credits_total, credits_used, credits_remaining, credits_checked_at,
        claude_usable, claude_error, claude_checked_at, claude_model,
        credits_error, credits_attempted_at, provider, credits_currency,
        credits_by_currency
    )
    SELECT
        id, secret, label, status, cooldown_until, consecutive_failures,
        last_error, last_used_at, total_requests, total_tokens, created_at,
        credits_total, credits_used, credits_remaining, credits_checked_at,
        claude_usable, claude_error, claude_checked_at, claude_model,
        credits_error, credits_attempted_at, provider, credits_currency,
        credits_by_currency
    FROM keys;

    DROP TABLE keys;
    ALTER TABLE keys_new RENAME TO keys;
    CREATE INDEX idx_keys_provider_status ON keys (provider, status);
    "#,
    // v14 — persist API key on `probe_runs` inside the local 0600 SQLite DB
    // (mirroring `endpoint_presets.api_key`) so users can re-test history runs
    // seamlessly without re-pasting keys. Plaintext is never returned over IPC;
    // summaries only expose `has_key` and `key_masked`, and Rust resolves
    // `EndpointAuth::HistoryRun` with strict host-binding enforcement.
    r#"
    ALTER TABLE probe_runs ADD COLUMN api_key TEXT;
    "#,
    // v15 — consecutive *authentication* failures, kept apart from
    // `consecutive_failures` (which also counts 429/5xx cooldowns) so
    // `Config::auth_failure_threshold` counts only 401-style verdicts.
    // Internal bookkeeping: not part of the `ApiKey` wire shape.
    r#"
    ALTER TABLE keys ADD COLUMN auth_failures INTEGER NOT NULL DEFAULT 0;
    "#,
    // v16 — per-pool scheduled key health testing. `scheduled_probe_interval_secs`
    // is NULL when disabled; `last_scheduled_probe_at` tracks the last automatic
    // scheduled run across app restarts.
    r#"
    ALTER TABLE custom_pools ADD COLUMN scheduled_probe_interval_secs INTEGER;
    ALTER TABLE custom_pools ADD COLUMN last_scheduled_probe_at TEXT;
    "#,
];

/// Create the database file as 0600 *before* SQLite opens it, so there is no
/// window in which a fresh database full of secrets is world-readable.
#[cfg(unix)]
fn precreate_private(path: &Path) {
    use std::os::unix::fs::OpenOptionsExt;
    let _ = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(path);
}

#[cfg(not(unix))]
fn precreate_private(_path: &Path) {}

/// 0600 on the database and the WAL/SHM sidecars that exist right now.
#[cfg(unix)]
fn harden_db_files(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let mut targets = vec![path.to_path_buf()];
    for suffix in ["-wal", "-shm"] {
        let mut sidecar = path.as_os_str().to_owned();
        sidecar.push(suffix);
        targets.push(sidecar.into());
    }
    for target in targets {
        if target.exists() {
            let _ = std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600));
        }
    }
}

#[cfg(not(unix))]
fn harden_db_files(_path: &Path) {}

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
        precreate_private(path.as_ref());
        let write = Connection::open(path.as_ref())?;
        let read = Connection::open(path.as_ref())?;
        let store = Self::from_connections(write, read)?;
        // The DB holds plaintext keys, and so do its WAL/SHM sidecars (which
        // SQLite creates with the process umask, typically 0644).
        harden_db_files(path.as_ref());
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
        // In WAL mode NORMAL is still crash-safe for the database (a power cut
        // can lose only the last commits, never corrupt). FULL fsyncs on every
        // commit — i.e. on every proxied request's log row.
        write.pragma_update(None, "synchronous", "NORMAL")?;
        // SQLite requires foreign_keys = OFF outside a transaction when a
        // migration rebuilds a table referenced by foreign keys (e.g., v13
        // rebuilding `keys` referenced by `key_model_probes`). `migrate()`
        // runs `PRAGMA foreign_key_check` before committing, and we enable
        // `foreign_keys = ON` immediately afterwards.
        write.pragma_update(None, "foreign_keys", false)?;
        // Rather than failing instantly on a locked database.
        write.busy_timeout(std::time::Duration::from_secs(5))?;
        read.busy_timeout(std::time::Duration::from_secs(5))?;
        migrate(&write)?;
        write.pragma_update(None, "foreign_keys", true)?;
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

    // -----------------------------------------------------------------------
    // Endpoint Lab presets & probe run history (Migration v10)
    // -----------------------------------------------------------------------

    /// List all saved Endpoint Lab presets, newest updated first.
    /// Never returns plaintext `api_key` — only `key_masked` and `has_key`.
    pub fn list_endpoint_presets(&self) -> Result<Vec<EndpointPresetSummary>> {
        let conn = self.reader();
        let mut stmt = conn.prepare(
            "SELECT id, label, base_url, raw_url_mode, protocol_hint, vendor_hint,
                    api_key, key_masked, created_at, updated_at
             FROM endpoint_presets
             ORDER BY updated_at DESC, id DESC",
        )?;
        let rows = stmt.query_map([], row_to_endpoint_preset)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Create or update an Endpoint Lab preset (`CONTRACT.md` §3.4.2 rule 3).
    ///
    /// - Updating (`id: Some(...)`) with `EndpointAuth::Preset` preserves the
    ///   already-stored secret without overwriting it.
    /// - `EndpointAuth::Ephemeral { api_key }` replaces the stored secret.
    /// - `EndpointAuth::None` clears the stored secret (`has_key = false`).
    pub fn save_endpoint_preset(
        &self,
        input: SaveEndpointPresetInput,
    ) -> Result<EndpointPresetSummary> {
        let label = input.label.trim().to_string();
        if label.is_empty() {
            return Err(Error::Config("preset label cannot be empty".into()));
        }
        let base_url = input.base_url.trim().to_string();
        if base_url.is_empty() {
            return Err(Error::Config("preset base_url cannot be empty".into()));
        }

        let conn = self.lock();
        let now = Utc::now();
        let now_str = encode_ts(now);
        let proto_str = input.protocol_hint.map(|p| p.as_wire_str().to_string());
        let vendor = input
            .vendor_hint
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());

        if let Some(existing_id) = input.id.filter(|s| !s.trim().is_empty()) {
            let existing: Option<(Option<String>, Option<String>, String)> = conn
                .query_row(
                    "SELECT api_key, key_masked, created_at FROM endpoint_presets WHERE id = ?1",
                    params![&existing_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;

            let (api_key, key_masked, created_at_str) = match existing {
                Some((old_key, old_masked, old_created)) => {
                    let (new_key, new_masked) = match input.auth {
                        EndpointAuth::Preset { preset_id } => {
                            if preset_id == existing_id {
                                (old_key, old_masked)
                            } else {
                                let looked_up: Option<(Option<String>, Option<String>)> = conn
                                    .query_row(
                                        "SELECT api_key, key_masked FROM endpoint_presets WHERE id = ?1",
                                        params![&preset_id],
                                        |r| Ok((r.get(0)?, r.get(1)?)),
                                    )
                                    .optional()?;
                                looked_up.ok_or_else(|| {
                                    Error::Config(format!(
                                        "endpoint preset `{preset_id}` not found"
                                    ))
                                })?
                            }
                        }
                        EndpointAuth::HistoryRun { run_id } => {
                            resolve_history_run_key_for_host(&conn, &run_id, &base_url)?
                        }
                        EndpointAuth::Ephemeral { api_key } => {
                            let trimmed = api_key.trim();
                            if trimmed.is_empty() {
                                (None, None)
                            } else {
                                (Some(trimmed.to_string()), Some(mask_api_key(trimmed)))
                            }
                        }
                        EndpointAuth::None => (None, None),
                    };
                    (new_key, new_masked, old_created)
                }
                None => {
                    let (new_key, new_masked) =
                        resolve_new_preset_key(&conn, input.auth, &base_url)?;
                    (new_key, new_masked, now_str.clone())
                }
            };

            conn.execute(
                "INSERT INTO endpoint_presets (
                    id, label, base_url, raw_url_mode, protocol_hint, vendor_hint,
                    api_key, key_masked, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                 ON CONFLICT(id) DO UPDATE SET
                    label = excluded.label,
                    base_url = excluded.base_url,
                    raw_url_mode = excluded.raw_url_mode,
                    protocol_hint = excluded.protocol_hint,
                    vendor_hint = excluded.vendor_hint,
                    api_key = excluded.api_key,
                    key_masked = excluded.key_masked,
                    updated_at = excluded.updated_at",
                params![
                    &existing_id,
                    &label,
                    &base_url,
                    i64::from(input.raw_url_mode),
                    &proto_str,
                    &vendor,
                    &api_key,
                    &key_masked,
                    &created_at_str,
                    &now_str,
                ],
            )?;

            let has_key = api_key.as_deref().is_some_and(|k| !k.is_empty());
            return Ok(EndpointPresetSummary {
                id: existing_id,
                label,
                base_url,
                raw_url_mode: input.raw_url_mode,
                protocol_hint: input.protocol_hint,
                vendor_hint: vendor,
                key_masked,
                has_key,
                created_at: decode_ts(&created_at_str)?,
                updated_at: now,
            });
        }

        let id = Uuid::new_v4().to_string();
        let (api_key, key_masked) = resolve_new_preset_key(&conn, input.auth, &base_url)?;
        conn.execute(
            "INSERT INTO endpoint_presets (
                id, label, base_url, raw_url_mode, protocol_hint, vendor_hint,
                api_key, key_masked, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                &id,
                &label,
                &base_url,
                i64::from(input.raw_url_mode),
                &proto_str,
                &vendor,
                &api_key,
                &key_masked,
                &now_str,
                &now_str,
            ],
        )?;

        let has_key = api_key.as_deref().is_some_and(|k| !k.is_empty());
        Ok(EndpointPresetSummary {
            id,
            label,
            base_url,
            raw_url_mode: input.raw_url_mode,
            protocol_hint: input.protocol_hint,
            vendor_hint: vendor,
            key_masked,
            has_key,
            created_at: now,
            updated_at: now,
        })
    }

    /// Delete an Endpoint Lab preset by ID. Returns `true` if a row was removed.
    pub fn delete_endpoint_preset(&self, id: &str) -> Result<bool> {
        let conn = self.lock();
        let affected = conn.execute("DELETE FROM endpoint_presets WHERE id = ?1", params![id])?;
        Ok(affected > 0)
    }

    /// Resolve a saved preset's plaintext secret by ID for Rust-side HTTP calls
    /// or clipboard report assembly. Never expose this across IPC.
    ///
    /// Returns `Err` if `id` does not exist, `Ok(None)` if the preset has no key,
    /// and `Ok(Some(SecretString))` if a key is stored.
    pub fn get_endpoint_preset_secret(&self, id: &str) -> Result<Option<SecretString>> {
        let conn = self.reader();
        let row: Option<Option<String>> = conn
            .query_row(
                "SELECT api_key FROM endpoint_presets WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()?;
        match row {
            None => Err(Error::Config(format!("endpoint preset `{id}` not found"))),
            Some(None) => Ok(None),
            Some(Some(raw)) if raw.trim().is_empty() => Ok(None),
            Some(Some(raw)) => Ok(Some(SecretString::new(raw))),
        }
    }

    /// [`Self::get_endpoint_preset_secret`], bound to the preset's own host.
    ///
    /// The renderer supplies `target_base_url` separately from the preset id;
    /// without this check any webview code could ask Rust to attach a stored
    /// key to a request for an arbitrary host. The path may differ (switching
    /// between `/v1` and raw mode is normal), the host and port may not.
    pub fn get_endpoint_preset_secret_for(
        &self,
        id: &str,
        target_base_url: &str,
    ) -> Result<Option<SecretString>> {
        let stored: Option<String> = self
            .reader()
            .query_row(
                "SELECT base_url FROM endpoint_presets WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(stored) = stored else {
            return Err(Error::Config(format!("endpoint preset `{id}` not found")));
        };
        let host = |url: &str| crate::tester::parser::extract_host(url.trim());
        match (host(&stored), host(target_base_url)) {
            (Some(a), Some(b)) if a.eq_ignore_ascii_case(&b) => {}
            _ => {
                return Err(Error::Config(
                    "the saved preset's key can only be sent to the preset's own host; \
                     re-enter the key to test a different endpoint"
                        .into(),
                ))
            }
        }
        self.get_endpoint_preset_secret(id)
    }
}

#[derive(Debug, Clone)]
pub struct SaveEndpointPresetInput {
    pub id: Option<String>,
    pub label: String,
    pub base_url: String,
    pub raw_url_mode: bool,
    pub protocol_hint: Option<ProtocolKind>,
    pub vendor_hint: Option<String>,
    pub auth: EndpointAuth,
}

fn resolve_history_run_key_for_host(
    conn: &Connection,
    run_id: &str,
    target_base_url: &str,
) -> Result<(Option<String>, Option<String>)> {
    let row: Option<(String, Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT base_url, api_key, key_masked FROM probe_runs WHERE id = ?1",
            params![run_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((stored_base_url, api_key, key_masked)) = row else {
        return Err(Error::Config(format!(
            "probe history run `{run_id}` not found"
        )));
    };
    let host = |url: &str| crate::tester::parser::extract_host(url.trim());
    match (host(&stored_base_url), host(target_base_url)) {
        (Some(a), Some(b)) if a.eq_ignore_ascii_case(&b) => {}
        _ => {
            return Err(Error::Config(
                "the saved history run's key can only be sent to the run's own host; \
                 re-enter the key to test a different endpoint"
                    .into(),
            ));
        }
    }
    let trimmed = api_key.as_deref().map(str::trim).filter(|k| !k.is_empty());
    match trimmed {
        Some(raw) => {
            let masked = key_masked
                .filter(|m| !m.trim().is_empty())
                .unwrap_or_else(|| mask_api_key(raw));
            Ok((Some(raw.to_string()), Some(masked)))
        }
        None => Ok((None, None)),
    }
}

fn resolve_new_preset_key(
    conn: &Connection,
    auth: EndpointAuth,
    target_base_url: &str,
) -> Result<(Option<String>, Option<String>)> {
    match auth {
        EndpointAuth::Ephemeral { api_key } => {
            let trimmed = api_key.trim();
            if trimmed.is_empty() {
                Ok((None, None))
            } else {
                Ok((Some(trimmed.to_string()), Some(mask_api_key(trimmed))))
            }
        }
        EndpointAuth::Preset { preset_id } => {
            let looked_up: Option<(Option<String>, Option<String>)> = conn
                .query_row(
                    "SELECT api_key, key_masked FROM endpoint_presets WHERE id = ?1",
                    params![&preset_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            looked_up
                .ok_or_else(|| Error::Config(format!("endpoint preset `{preset_id}` not found")))
        }
        EndpointAuth::HistoryRun { run_id } => {
            resolve_history_run_key_for_host(conn, &run_id, target_base_url)
        }
        EndpointAuth::None => Ok((None, None)),
    }
}

fn row_to_endpoint_preset(row: &Row<'_>) -> rusqlite::Result<EndpointPresetSummary> {
    let raw_url_mode: i64 = row.get(3)?;
    let protocol_hint_raw: Option<String> = row.get(4)?;
    let api_key: Option<String> = row.get(6)?;
    let key_masked: Option<String> = row.get(7)?;
    let created_at: String = row.get(8)?;
    let updated_at: String = row.get(9)?;

    let conv = |e: Error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
    };

    let protocol_hint = protocol_hint_raw
        .as_deref()
        .map(|s| ProtocolKind::from_str(s).map_err(Error::Config))
        .transpose()
        .map_err(conv)?;

    let has_key = api_key.as_deref().is_some_and(|k| !k.is_empty());
    let effective_masked = key_masked.or_else(|| {
        api_key
            .as_deref()
            .filter(|k| !k.is_empty())
            .map(mask_api_key)
    });

    Ok(EndpointPresetSummary {
        id: row.get(0)?,
        label: row.get(1)?,
        base_url: row.get(2)?,
        raw_url_mode: raw_url_mode != 0,
        protocol_hint,
        vendor_hint: row.get(5)?,
        key_masked: effective_masked,
        has_key,
        created_at: decode_ts(&created_at).map_err(conv)?,
        updated_at: decode_ts(&updated_at).map_err(conv)?,
    })
}

fn migrate(conn: &Connection) -> Result<()> {
    let applied: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(applied as usize) {
        // One transaction per migration, version bump included. Several
        // migrations are multi-statement; a crash between two `ALTER TABLE`s
        // used to leave a half-applied schema that the re-run then failed on
        // ("duplicate column"), so the app could never start again.
        // `user_version` is transactional in SQLite.
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let applied = conn
            .execute_batch(sql)
            .and_then(|()| {
                let mut stmt = conn.prepare("PRAGMA foreign_key_check")?;
                let mut rows = stmt.query([])?;
                if rows.next()?.is_some() {
                    return Err(rusqlite::Error::SqliteFailure(
                        rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CONSTRAINT),
                        Some("foreign key check failed after migration".into()),
                    ));
                }
                Ok(())
            })
            // `pragma_update` will not accept a bound parameter here, and `i`
            // is a loop index over a const array, so this is not injectable.
            .and_then(|()| conn.pragma_update(None, "user_version", (i + 1) as i64));
        match applied {
            Ok(()) => conn.execute_batch("COMMIT")?,
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(e.into());
            }
        }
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

    #[cfg(unix)]
    #[test]
    fn the_database_and_its_sidecars_are_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir();
        let path = dir.join("orp.sqlite");
        let store = Store::open(&path).unwrap();
        store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap();
        drop(store);
        Store::open(&path).unwrap();
        for name in ["orp.sqlite", "orp.sqlite-wal", "orp.sqlite-shm"] {
            let p = dir.join(name);
            if p.exists() {
                let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o600, "{name} is {mode:o}");
            }
        }
    }

    #[test]
    fn a_preset_key_is_only_released_for_its_own_host() {
        let store = Store::open_in_memory().unwrap();
        let saved = store
            .save_endpoint_preset(crate::store::SaveEndpointPresetInput {
                id: None,
                label: "relay".into(),
                base_url: "https://relay.example.com/v1".into(),
                raw_url_mode: false,
                protocol_hint: None,
                vendor_hint: None,
                auth: crate::tester::EndpointAuth::Ephemeral {
                    api_key: "sk-preset-secret-123456".into(),
                },
            })
            .unwrap();
        let id = saved.id;
        assert!(store
            .get_endpoint_preset_secret_for(&id, "https://relay.example.com")
            .unwrap()
            .is_some());
        assert!(store
            .get_endpoint_preset_secret_for(&id, "https://RELAY.example.com/v1/chat")
            .unwrap()
            .is_some());
        for foreign in [
            "https://evil.example/v1",
            "https://relay.example.com.evil.example/v1",
            "https://relay.example.com:8443/v1",
            "not a url",
        ] {
            assert!(
                store.get_endpoint_preset_secret_for(&id, foreign).is_err(),
                "{foreign} must not receive the preset key"
            );
        }
    }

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
    fn v12_databases_upgrade_to_v13_preserving_keys_probes_and_per_provider_uniqueness() {
        let dir = tempdir();
        let path = dir.join("orp-v12.sqlite");
        let conn = Connection::open(&path).unwrap();
        conn.pragma_update(None, "foreign_keys", true).unwrap();
        for (index, sql) in MIGRATIONS[..12].iter().enumerate() {
            conn.execute_batch(sql).unwrap();
            conn.pragma_update(None, "user_version", (index + 1) as i64)
                .unwrap();
        }
        let now = encode_ts(Utc::now());
        conn.execute(
            "INSERT INTO keys (
                id, secret, label, status, consecutive_failures,
                total_requests, total_tokens, created_at,
                provider, credits_remaining, credits_currency, credits_by_currency
             ) VALUES (?1, ?2, 'primary', 'active', 0, 3, 120, ?3, 'openRouter', 42.5, 'USD', '{\"USD\":42.5}')",
            rusqlite::params!["k-or", "sk-or-v1-existing1234", &now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO key_model_probes (key_id, model_id, usable, error, latency_ms, checked_at)
             VALUES ('k-or', 'anthropic/claude-haiku-4.5', 1, NULL, 123, ?1)",
            rusqlite::params![&now],
        )
        .unwrap();
        drop(conn);

        let store = Store::open(&path).unwrap();
        let migrated_key = store.key_by_id("k-or").unwrap();
        assert_eq!(migrated_key.provider, crate::types::KeyProvider::OpenRouter);
        assert_eq!(migrated_key.label, "primary");
        assert_eq!(migrated_key.total_requests, 3);
        assert_eq!(migrated_key.total_tokens, 120);
        assert_eq!(migrated_key.credits_remaining, Some(42.5));
        assert_eq!(migrated_key.model_probes.len(), 1);
        assert_eq!(
            migrated_key.model_probes[0].model,
            "anthropic/claude-haiku-4.5"
        );

        // Same placeholder secret must now coexist across two distinct custom pools.
        let pool_a = crate::types::KeyProvider::Custom("ollama-a".into());
        let pool_b = crate::types::KeyProvider::Custom("ollama-b".into());
        let res_a = store.keys_add_bulk_for("ollama", pool_a.clone()).unwrap();
        let res_b = store.keys_add_bulk_for("ollama", pool_b.clone()).unwrap();
        assert_eq!(res_a.added.len(), 1);
        assert_eq!(res_b.added.len(), 1);
        assert_ne!(res_a.added[0], res_b.added[0]);

        // Duplicate within the same custom pool is still rejected.
        let dup_a = store.keys_add_bulk_for("ollama", pool_a).unwrap();
        assert!(dup_a.added.is_empty());
        assert_eq!(dup_a.duplicates_existing, 1);

        // Verify ON DELETE CASCADE from keys -> key_model_probes still works after rebuild.
        store.keys_delete(&["k-or".to_string()]).unwrap();
        let conn = Connection::open(&path).unwrap();
        let probe_rows: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM key_model_probes WHERE key_id = 'k-or'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(probe_rows, 0);
    }

    #[test]
    fn v13_databases_upgrade_to_v14_leaving_legacy_probe_runs_readable_without_key() {
        let dir = tempdir();
        let path = dir.join("orp-v13.sqlite");
        let conn = Connection::open(&path).unwrap();
        conn.pragma_update(None, "foreign_keys", true).unwrap();
        for (index, sql) in MIGRATIONS[..13].iter().enumerate() {
            conn.execute_batch(sql).unwrap();
            conn.pragma_update(None, "user_version", (index + 1) as i64)
                .unwrap();
        }
        let now = encode_ts(Utc::now());
        conn.execute(
            "INSERT INTO probe_runs (
                id, preset_id, host, base_url, protocol, vendor_hint, key_masked,
                models_total, models_passed, models_failed, summary_json, created_at
             ) VALUES ('legacy-run', NULL, 'old.example.com', 'https://old.example.com/v1',
                       'openaiChat', NULL, 'sk-old1...9999', 1, 1, 0, '{\"models\":[\"m\"]}', ?1)",
            rusqlite::params![&now],
        )
        .unwrap();
        drop(conn);

        let store = Store::open(&path).unwrap();
        let legacy = store
            .get_probe_run_detail("legacy-run")
            .unwrap()
            .expect("legacy run should survive v14 migration");
        assert!(!legacy.run.has_key);
        assert_eq!(legacy.run.key_masked.as_deref(), Some("sk-old1...9999"));
        assert!(store.get_probe_run_secret("legacy-run").unwrap().is_none());

        let fresh = store
            .insert_probe_run(crate::store::InsertProbeRunInput {
                api_key: Some(crate::tester::SecretString::new("sk-fresh1234567890abcd")),
                ..crate::store::InsertProbeRunInput::basic(
                    "new.example.com",
                    "https://new.example.com/v1",
                    crate::tester::ProtocolKind::OpenAiChat,
                )
            })
            .unwrap();
        assert!(fresh.has_key);
        assert_eq!(
            store
                .get_probe_run_secret_for(&fresh.id, "https://new.example.com/v1")
                .unwrap()
                .unwrap()
                .expose(),
            "sk-fresh1234567890abcd"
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
