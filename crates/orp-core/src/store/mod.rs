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
use std::str::FromStr;
use std::sync::{Arc, Mutex};

use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension, Row};
use uuid::Uuid;

use crate::tester::{
    mask_api_key, EndpointAuth, EndpointPresetSummary, ProbeRunSummary, ProtocolKind, SecretString,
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
                    let (new_key, new_masked) = resolve_new_preset_key(&conn, input.auth)?;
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
        let (api_key, key_masked) = resolve_new_preset_key(&conn, input.auth)?;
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

    /// List recent Endpoint Lab probe runs, newest first.
    pub fn list_probe_runs(&self, limit: Option<usize>) -> Result<Vec<ProbeRunSummary>> {
        let lim = limit.unwrap_or(50).clamp(1, 500) as i64;
        let conn = self.reader();
        let mut stmt = conn.prepare(
            "SELECT id, preset_id, host, base_url, protocol, vendor_hint, key_masked,
                    models_total, models_passed, models_failed, summary_json, created_at
             FROM probe_runs
             ORDER BY created_at DESC, id DESC
             LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![lim], row_to_probe_run)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Persist a new Endpoint Lab probe run summary (contains only masked key).
    pub fn insert_probe_run(&self, input: InsertProbeRunInput) -> Result<ProbeRunSummary> {
        let id = Uuid::new_v4().to_string();
        let now = Utc::now();
        let now_str = encode_ts(now);
        let conn = self.lock();
        conn.execute(
            "INSERT INTO probe_runs (
                id, preset_id, host, base_url, protocol, vendor_hint, key_masked,
                models_total, models_passed, models_failed, summary_json, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                &id,
                &input.preset_id,
                &input.host,
                &input.base_url,
                input.protocol.as_wire_str(),
                &input.vendor_hint,
                &input.key_masked,
                input.models_total as i64,
                input.models_passed as i64,
                input.models_failed as i64,
                &input.summary_json,
                &now_str,
            ],
        )?;
        Ok(ProbeRunSummary {
            id,
            preset_id: input.preset_id,
            host: input.host,
            base_url: input.base_url,
            protocol: input.protocol,
            vendor_hint: input.vendor_hint,
            key_masked: input.key_masked,
            models_total: input.models_total,
            models_passed: input.models_passed,
            models_failed: input.models_failed,
            summary_json: input.summary_json,
            created_at: now,
        })
    }

    /// Delete a probe run history record by ID. Returns `true` if removed.
    pub fn delete_probe_run(&self, id: &str) -> Result<bool> {
        let conn = self.lock();
        let affected = conn.execute("DELETE FROM probe_runs WHERE id = ?1", params![id])?;
        Ok(affected > 0)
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

#[derive(Debug, Clone)]
pub struct InsertProbeRunInput {
    pub preset_id: Option<String>,
    pub host: String,
    pub base_url: String,
    pub protocol: ProtocolKind,
    pub vendor_hint: Option<String>,
    pub key_masked: Option<String>,
    pub models_total: usize,
    pub models_passed: usize,
    pub models_failed: usize,
    pub summary_json: String,
}

fn resolve_new_preset_key(
    conn: &Connection,
    auth: EndpointAuth,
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

fn row_to_probe_run(row: &Row<'_>) -> rusqlite::Result<ProbeRunSummary> {
    let protocol_raw: String = row.get(4)?;
    let models_total: i64 = row.get(7)?;
    let models_passed: i64 = row.get(8)?;
    let models_failed: i64 = row.get(9)?;
    let created_at: String = row.get(11)?;

    let conv = |e: Error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
    };

    let protocol = ProtocolKind::from_str(&protocol_raw)
        .map_err(Error::Config)
        .map_err(conv)?;

    Ok(ProbeRunSummary {
        id: row.get(0)?,
        preset_id: row.get(1)?,
        host: row.get(2)?,
        base_url: row.get(3)?,
        protocol,
        vendor_hint: row.get(5)?,
        key_masked: row.get(6)?,
        models_total: models_total.max(0) as usize,
        models_passed: models_passed.max(0) as usize,
        models_failed: models_failed.max(0) as usize,
        summary_json: row.get(10)?,
        created_at: decode_ts(&created_at).map_err(conv)?,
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
