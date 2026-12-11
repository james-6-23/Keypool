//! Key CRUD and bulk import. CONTRACT.md §3.2 / §3.2.1.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::str::FromStr;
use std::time::Duration;

use chrono::{DateTime, Utc};
use rusqlite::{params, Row};
use uuid::Uuid;

use super::{decode_ts, encode_ts, Store};
use crate::config::is_claude_model_id;
use crate::keyparse::parse_bulk_for;
use crate::proxy::keysource::{KeyCapability, KeyLease, KeySelection, KeySource, SelectionQuery};
use crate::proxy::KeyAction;
use crate::types::{mask_key, ApiKey, BulkImportResult, KeyModelProbe, KeyProvider, KeyStatus};
use crate::{Error, Result};

/// §2.3's ceiling. A key that has been failing for half an hour is not going to
/// be rescued by probing it every 30 seconds, and the interval must not grow
/// without bound or a recovered key would wait days to be noticed.
pub const MAX_PROBE_BACKOFF: Duration = Duration::from_secs(30 * 60);
const CLAUDE_MIN_REMAINING_CREDITS: f64 = 5.0;

/// `base * 2^(failures - 1)`, capped. Saturating throughout: `failures` is
/// unbounded in principle and a naive shift overflows at 64.
pub fn probe_backoff(base: Duration, failures: u32) -> Duration {
    let exp = failures.saturating_sub(1).min(32);
    let secs = base
        .as_secs()
        .saturating_mul(1u64.checked_shl(exp).unwrap_or(u64::MAX));
    Duration::from_secs(secs).min(MAX_PROBE_BACKOFF)
}

const SELECT_COLUMNS: &str = "id, label, secret, status, cooldown_until, consecutive_failures, \
                              last_error, last_used_at, total_requests, total_tokens, \
                              credits_total, credits_used, credits_remaining, credits_checked_at, \
                              claude_usable, claude_error, claude_checked_at, claude_model, \
                              created_at, credits_error, credits_attempted_at, provider, \
                              credits_currency, credits_by_currency";

fn status_to_str(s: KeyStatus) -> &'static str {
    match s {
        KeyStatus::Active => "active",
        KeyStatus::Cooling => "cooling",
        KeyStatus::Dead => "dead",
        KeyStatus::Disabled => "disabled",
    }
}

fn status_from_str(s: &str) -> Result<KeyStatus> {
    Ok(match s {
        "active" => KeyStatus::Active,
        "cooling" => KeyStatus::Cooling,
        "dead" => KeyStatus::Dead,
        "disabled" => KeyStatus::Disabled,
        other => return Err(Error::Config(format!("unknown key status {other:?}"))),
    })
}

fn provider_from_str(provider: &str) -> Result<KeyProvider> {
    KeyProvider::from_str(provider).map_err(Error::Config)
}

/// Maps a row to the wire type. Note `secret` is read but only ever masked —
/// plaintext stops here, per CONTRACT.md §3.1.
fn row_to_api_key(row: &Row<'_>) -> rusqlite::Result<ApiKey> {
    let secret: String = row.get(2)?;
    let status: String = row.get(3)?;
    let cooldown_until: Option<String> = row.get(4)?;
    let last_used_at: Option<String> = row.get(7)?;
    let credits_checked_at: Option<String> = row.get(13)?;
    let claude_usable: Option<i64> = row.get(14)?;
    let claude_checked_at: Option<String> = row.get(16)?;
    let created_at: String = row.get(18)?;
    let credits_attempted_at: Option<String> = row.get(20)?;
    let provider: String = row.get(21)?;
    let credits_remaining: Option<f64> = row.get(12)?;
    let credits_currency: Option<String> = row.get(22)?;
    let credits_by_currency_raw: String = row.get(23)?;
    let mut credits_by_currency: BTreeMap<String, f64> =
        serde_json::from_str(&credits_by_currency_raw).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                23,
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })?;
    if credits_by_currency.is_empty() {
        if let (Some(currency), Some(remaining)) = (credits_currency.as_deref(), credits_remaining)
        {
            credits_by_currency.insert(currency.to_string(), remaining);
        }
    }

    let conv = |e: Error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
    };

    Ok(ApiKey {
        id: row.get(0)?,
        provider: provider_from_str(&provider).map_err(conv)?,
        label: row.get(1)?,
        key_masked: mask_key(&secret),
        status: status_from_str(&status).map_err(conv)?,
        cooldown_until: cooldown_until
            .map(|s| decode_ts(&s))
            .transpose()
            .map_err(conv)?,
        consecutive_failures: row.get(5)?,
        last_error: row.get(6)?,
        last_used_at: last_used_at
            .map(|s| decode_ts(&s))
            .transpose()
            .map_err(conv)?,
        total_requests: row.get(8)?,
        total_tokens: row.get(9)?,
        credits_total: row.get(10)?,
        credits_used: row.get(11)?,
        credits_remaining,
        credits_currency,
        credits_by_currency,
        credits_checked_at: credits_checked_at
            .map(|s| decode_ts(&s))
            .transpose()
            .map_err(conv)?,
        credits_error: row.get(19)?,
        credits_attempted_at: credits_attempted_at
            .map(|s| decode_ts(&s))
            .transpose()
            .map_err(conv)?,
        claude_usable: claude_usable.map(|usable| usable != 0),
        claude_error: row.get(15)?,
        claude_checked_at: claude_checked_at
            .map(|s| decode_ts(&s))
            .transpose()
            .map_err(conv)?,
        claude_model: row.get(17)?,
        model_probes: Vec::new(),
        created_at: decode_ts(&created_at).map_err(conv)?,
    })
}

fn row_to_model_probe(row: &Row<'_>) -> rusqlite::Result<(String, KeyModelProbe)> {
    let key_id: String = row.get(0)?;
    let model: String = row.get(1)?;
    let usable: i64 = row.get(2)?;
    let error: Option<String> = row.get(3)?;
    let latency_ms: Option<i64> = row.get(4)?;
    let checked_at: String = row.get(5)?;
    let conv = |e: Error| {
        rusqlite::Error::FromSqlConversionFailure(5, rusqlite::types::Type::Text, Box::new(e))
    };
    Ok((
        key_id,
        KeyModelProbe {
            model,
            usable: usable != 0,
            error,
            latency_ms: latency_ms.and_then(|ms| u64::try_from(ms).ok()),
            checked_at: decode_ts(&checked_at).map_err(conv)?,
        },
    ))
}

fn load_all_model_probes(
    conn: &rusqlite::Connection,
) -> Result<HashMap<String, Vec<KeyModelProbe>>> {
    let mut stmt = conn.prepare(
        "SELECT key_id, model_id, usable, error, latency_ms, checked_at \
         FROM key_model_probes ORDER BY checked_at DESC, model_id ASC",
    )?;
    let rows = stmt.query_map([], row_to_model_probe)?;
    let mut map: HashMap<String, Vec<KeyModelProbe>> = HashMap::new();
    for item in rows {
        let (key_id, probe) = item?;
        map.entry(key_id).or_default().push(probe);
    }
    Ok(map)
}

fn load_model_probes_for_key(
    conn: &rusqlite::Connection,
    key_id: &str,
) -> Result<Vec<KeyModelProbe>> {
    let mut stmt = conn.prepare(
        "SELECT key_id, model_id, usable, error, latency_ms, checked_at \
         FROM key_model_probes WHERE key_id = ?1 ORDER BY checked_at DESC, model_id ASC",
    )?;
    let rows = stmt.query_map(params![key_id], row_to_model_probe)?;
    let mut probes = Vec::new();
    for item in rows {
        probes.push(item?.1);
    }
    Ok(probes)
}

/// Internal full record (including plaintext secret and SQLite rowid) used to
/// hydrate [`crate::keypool::InMemoryKeyPool`]. Never leaves `orp-core`.
#[derive(Clone)]
pub struct StoredKeyRecord {
    pub key: ApiKey,
    pub secret: String,
    pub rowid: i64,
}

impl Store {
    /// Insertion order, which is what the UI shows and what `DbKeySource`
    /// selects from. `rowid` gives it for free and survives restarts.
    pub fn keys_list(&self) -> Result<Vec<ApiKey>> {
        let conn = self.reader();
        let mut stmt =
            conn.prepare(&format!("SELECT {SELECT_COLUMNS} FROM keys ORDER BY rowid"))?;
        let rows = stmt.query_map([], row_to_api_key)?;
        let mut keys = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        let mut probes = load_all_model_probes(&conn)?;
        for key in &mut keys {
            if let Some(list) = probes.remove(&key.id) {
                key.model_probes = list;
            }
        }
        Ok(keys)
    }

    /// Load all keys with their secrets and rowids for in-memory pool hydration.
    pub fn keys_list_with_secrets(&self) -> Result<Vec<StoredKeyRecord>> {
        let conn = self.reader();
        let mut stmt = conn.prepare(&format!(
            "SELECT {SELECT_COLUMNS}, rowid FROM keys ORDER BY rowid"
        ))?;
        let rows = stmt.query_map([], |row| {
            let key = row_to_api_key(row)?;
            let secret: String = row.get("secret")?;
            let rowid: i64 = row.get("rowid")?;
            Ok(StoredKeyRecord { key, secret, rowid })
        })?;
        let mut records = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        let mut probes = load_all_model_probes(&conn)?;
        for record in &mut records {
            if let Some(list) = probes.remove(&record.key.id) {
                record.key.model_probes = list;
            }
        }
        Ok(records)
    }

    /// O(1) SQLite count of `(total_keys, active_keys)` on the read connection.
    pub fn keys_pool_counts(&self) -> Result<(usize, usize)> {
        let conn = self.reader();
        let (total, active): (i64, i64) = conn.query_row(
            "SELECT COUNT(*), COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) FROM keys",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        Ok((total as usize, active as usize))
    }

    pub fn keys_count(&self) -> Result<usize> {
        let conn = self.reader();
        let n: i64 = conn.query_row("SELECT COUNT(*) FROM keys", [], |r| r.get(0))?;
        Ok(n as usize)
    }

    pub fn keys_count_for(&self, provider: KeyProvider) -> Result<usize> {
        let conn = self.reader();
        let provider_wire = provider.as_wire_str();
        let n: i64 = conn.query_row(
            "SELECT COUNT(*) FROM keys WHERE provider = ?1",
            params![provider_wire.as_ref()],
            |r| r.get(0),
        )?;
        Ok(n as usize)
    }

    /// CONTRACT.md §3.2.1. Parsing is [`parse_bulk`]; this adds only the last
    /// stage of clause 6, "already in the pool", which needs the database.
    pub fn keys_add_bulk(&self, raw: &str) -> Result<BulkImportResult> {
        // Kept as the OpenRouter-compatible library default for callers written
        // before the provider field existed.
        self.keys_add_bulk_for(raw, KeyProvider::OpenRouter)
    }

    pub fn keys_add_bulk_for(&self, raw: &str, provider: KeyProvider) -> Result<BulkImportResult> {
        let parsed = parse_bulk_for(raw, &provider);
        let provider_wire = provider.as_wire_str();

        let mut conn = self.lock();
        // One transaction: a paste of 300 keys is 300 inserts, and committing
        // each separately is both slow and half-appliable if something fails.
        let tx = conn.transaction()?;

        let existing: HashSet<String> = {
            let mut stmt = tx.prepare("SELECT secret FROM keys WHERE provider = ?1")?;
            let rows =
                stmt.query_map(params![provider_wire.as_ref()], |r| r.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<HashSet<_>>>()?
        };

        let now = encode_ts(Utc::now());
        let mut added = Vec::new();
        let mut duplicates_existing = 0usize;

        for candidate in &parsed.candidates {
            if existing.contains(&candidate.secret) {
                duplicates_existing += 1;
                continue;
            }
            let id = Uuid::new_v4().to_string();
            tx.execute(
                "INSERT INTO keys (id, secret, provider, label, status, consecutive_failures, \
                 total_requests, total_tokens, created_at) \
                 VALUES (?1, ?2, ?3, '', 'active', 0, 0, 0, ?4)",
                params![&id, &candidate.secret, provider_wire.as_ref(), &now],
            )?;
            added.push(id);
        }

        tx.commit()?;

        Ok(BulkImportResult {
            added,
            unauthorized_removed: 0,
            duplicates_in_paste: parsed.duplicates_in_paste,
            duplicates_existing,
            invalid: parsed.invalid,
        })
    }

    pub fn keys_delete(&self, ids: &[String]) -> Result<usize> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let mut n = 0;
        for id in ids {
            n += tx.execute("DELETE FROM keys WHERE id = ?1", params![id])?;
        }
        tx.commit()?;
        Ok(n)
    }

    /// `enabled: false` parks a key at `disabled`; `true` returns it to
    /// `active`. Deliberately does **not** touch `cooling` or `dead` — those
    /// are Phase 5-7 transitions and a user toggle must not launder a dead key
    /// back into rotation.
    pub fn keys_set_enabled(&self, id: &str, enabled: bool) -> Result<ApiKey> {
        {
            let conn = self.lock();
            let current = self.status_of(&conn, id)?;
            let next = match (enabled, current) {
                (false, _) => KeyStatus::Disabled,
                (true, KeyStatus::Disabled) => KeyStatus::Active,
                // Leave cooling/dead/active exactly as they are.
                (true, other) => other,
            };
            conn.execute(
                "UPDATE keys SET status = ?1 WHERE id = ?2",
                params![status_to_str(next), id],
            )?;
        }
        self.key_by_id(id)
    }

    pub fn keys_set_label(&self, id: &str, label: &str) -> Result<ApiKey> {
        {
            let conn = self.lock();
            let n = conn.execute(
                "UPDATE keys SET label = ?1 WHERE id = ?2",
                params![label, id],
            )?;
            if n == 0 {
                return Err(Error::Config(format!("no key with id {id}")));
            }
        }
        self.key_by_id(id)
    }

    /// Persist OpenRouter credits snapshot (`GET /v1/credits`).
    /// `remaining` is expected to already be `total - used`.
    pub fn keys_set_credits(
        &self,
        id: &str,
        total: f64,
        used: f64,
        remaining: f64,
    ) -> Result<ApiKey> {
        let balances = BTreeMap::from([("USD".to_string(), remaining)]);
        self.keys_set_balance(id, Some(total), Some(used), remaining, "USD", &balances)
    }

    /// Persist the provider's balance snapshot and every currency it returned.
    /// DeepSeek reports only available amounts, so `total` and `used`
    /// deliberately remain nullable.
    pub fn keys_set_balance(
        &self,
        id: &str,
        total: Option<f64>,
        used: Option<f64>,
        remaining: f64,
        currency: &str,
        balances: &BTreeMap<String, f64>,
    ) -> Result<ApiKey> {
        let checked = encode_ts(Utc::now());
        let balances_json = serde_json::to_string(balances).map_err(|error| {
            Error::Config(format!("could not serialize currency balances: {error}"))
        })?;
        {
            let conn = self.lock();
            let n = conn.execute(
                "UPDATE keys SET credits_total = ?1, credits_used = ?2, \
                 credits_remaining = ?3, credits_checked_at = ?4, \
                 credits_error = NULL, credits_attempted_at = ?4, \
                 credits_currency = ?5, credits_by_currency = ?6 WHERE id = ?7",
                params![
                    total,
                    used,
                    remaining,
                    &checked,
                    currency,
                    balances_json,
                    id
                ],
            )?;
            if n == 0 {
                return Err(Error::Config(format!("no key with id {id}")));
            }
        }
        self.key_by_id(id)
    }

    /// Record a failed credits refresh without erasing the last good balance.
    pub fn keys_set_credits_error(&self, id: &str, error: &str) -> Result<ApiKey> {
        let attempted = encode_ts(Utc::now());
        {
            let conn = self.lock();
            let n = conn.execute(
                "UPDATE keys SET credits_error = ?1, credits_attempted_at = ?2 \
                 WHERE id = ?3",
                params![error, &attempted, id],
            )?;
            if n == 0 {
                return Err(Error::Config(format!("no key with id {id}")));
            }
        }
        self.key_by_id(id)
    }

    /// Persist the result of the dedicated Claude model probe.
    /// Record a per-model availability probe result without touching the key's
    /// pool `status`, `last_error`, or failure counters.
    ///
    /// Always upserts into `key_model_probes`. Syncs the legacy `claude_*`
    /// routing-gate columns **only** when `model` is a standard Claude model
    /// (`anthropic/claude-*`), so probing a non-Claude model (e.g. GPT or
    /// Gemini) never pollutes Claude Code routing eligibility.
    pub fn keys_set_model_probe_status(
        &self,
        id: &str,
        model: &str,
        usable: bool,
        error: Option<&str>,
        latency_ms: Option<u64>,
    ) -> Result<ApiKey> {
        let checked = encode_ts(Utc::now());
        let latency_i64 = latency_ms.and_then(|ms| i64::try_from(ms).ok());
        {
            let mut conn = self.lock();
            let tx = conn.transaction()?;
            let exists: i64 = tx.query_row(
                "SELECT COUNT(*) FROM keys WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )?;
            if exists == 0 {
                return Err(Error::Config(format!("no key with id {id}")));
            }
            tx.execute(
                "INSERT INTO key_model_probes (key_id, model_id, usable, error, latency_ms, checked_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
                 ON CONFLICT(key_id, model_id) DO UPDATE SET \
                     usable = excluded.usable, \
                     error = excluded.error, \
                     latency_ms = excluded.latency_ms, \
                     checked_at = excluded.checked_at",
                params![id, model, usable, error, latency_i64, &checked],
            )?;
            if is_claude_model_id(model) {
                tx.execute(
                    "UPDATE keys SET claude_usable = ?1, claude_error = ?2, \
                     claude_checked_at = ?3, claude_model = ?4 WHERE id = ?5",
                    params![usable, error, &checked, model, id],
                )?;
            }
            tx.commit()?;
        }
        self.key_by_id(id)
    }

    /// Backwards-compatible helper for recording a Claude probe result.
    pub fn keys_set_claude_status(
        &self,
        id: &str,
        model: &str,
        usable: bool,
        error: Option<&str>,
    ) -> Result<ApiKey> {
        self.keys_set_model_probe_status(id, model, usable, error, None)
    }

    /// Plaintext secret for local-only use (clipboard). Never put this on the
    /// wire type — CONTRACT.md §3.1 keeps `ApiKey` masked.
    pub fn key_secret(&self, id: &str) -> Result<String> {
        let conn = self.lock();
        conn.query_row("SELECT secret FROM keys WHERE id = ?1", params![id], |r| {
            r.get(0)
        })
        .map_err(|_| Error::Config(format!("no key with id {id}")))
    }

    /// Plaintext secrets for a single backend-only clipboard write. The
    /// returned order exactly matches `ids`; callers must never serialize it.
    pub fn key_secrets(&self, ids: &[String]) -> Result<Vec<String>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT secret FROM keys WHERE id = ?1")?;
        let mut secrets = Vec::with_capacity(ids.len());
        for id in ids {
            let secret = stmt
                .query_row(params![id], |row| row.get(0))
                .map_err(|_| Error::Config(format!("no key with id {id}")))?;
            secrets.push(secret);
        }
        Ok(secrets)
    }

    pub fn key_by_id(&self, id: &str) -> Result<ApiKey> {
        let conn = self.reader();
        let mut stmt = conn.prepare(&format!("SELECT {SELECT_COLUMNS} FROM keys WHERE id = ?1"))?;
        let mut key = stmt
            .query_row(params![id], row_to_api_key)
            .map_err(|e| match e {
                rusqlite::Error::QueryReturnedNoRows => {
                    Error::Config(format!("no key with id {id}"))
                }
                other => Error::from(other),
            })?;
        key.model_probes = load_model_probes_for_key(&conn, &key.id)?;
        Ok(key)
    }

    fn status_of(&self, conn: &rusqlite::Connection, id: &str) -> Result<KeyStatus> {
        let s: String = conn
            .query_row("SELECT status FROM keys WHERE id = ?1", params![id], |r| {
                r.get(0)
            })
            .map_err(|e| match e {
                rusqlite::Error::QueryReturnedNoRows => {
                    Error::Config(format!("no key with id {id}"))
                }
                other => Error::from(other),
            })?;
        status_from_str(&s)
    }

    /// Apply CONTRACT.md §2.2's verdict for one attempt.
    ///
    /// The only place a key's `status` changes as a result of traffic. A user
    /// toggle goes through `keys_set_enabled`, and §2.3's prober through
    /// `mark_probe_result` — keeping the three apart is what stops one of them
    /// quietly undoing another.
    pub(crate) fn apply_key_action(&self, id: &str, action: KeyAction) -> Result<()> {
        self.apply_key_action_with_reason(id, action, None)?;
        Ok(())
    }

    pub(crate) fn apply_key_action_with_reason(
        &self,
        id: &str,
        action: KeyAction,
        reason: Option<&str>,
    ) -> Result<Option<ApiKey>> {
        {
            let conn = self.lock();
            match action {
                KeyAction::Untouched => return Ok(None),
                KeyAction::Succeeded => {
                    // A cooling key whose cooldown is still in the *future*
                    // cannot have been leased since it cooled — so this success
                    // belongs to a request leased *before* a concurrent 429/5xx
                    // benched it. Wiping that fresh cooldown would put a
                    // rate-limited key straight back into rotation.
                    conn.execute(
                        "UPDATE keys SET consecutive_failures = 0, auth_failures = 0, last_error = NULL, \
                         status = CASE WHEN status = 'cooling' THEN 'active' ELSE status END, \
                         cooldown_until = CASE WHEN status = 'cooling' THEN NULL ELSE cooldown_until END \
                         WHERE id = ?1 AND NOT (status = 'cooling' AND cooldown_until > ?2)",
                        params![id, encode_ts(Utc::now())],
                    )?;
                }
                KeyAction::Cool(d) => {
                    let until = Utc::now() + chrono::Duration::from_std(d).unwrap_or_default();
                    // A dead or disabled key must not be promoted to cooling or
                    // receive a cooldown_until timestamp (CONTRACT.md §3.1).
                    conn.execute(
                        "UPDATE keys SET \
                         status = CASE WHEN status IN ('dead','disabled') THEN status ELSE 'cooling' END, \
                         cooldown_until = CASE WHEN status IN ('dead','disabled') THEN NULL ELSE ?1 END, \
                         consecutive_failures = consecutive_failures + 1, \
                         last_error = COALESCE(?2, last_error) \
                         WHERE id = ?3",
                        params![encode_ts(until), reason, id],
                    )?;
                }
                KeyAction::Kill => {
                    conn.execute(
                        "UPDATE keys SET status = 'dead', cooldown_until = NULL, \
                         consecutive_failures = consecutive_failures + 1, \
                         auth_failures = auth_failures + 1, \
                         last_error = COALESCE(?1, last_error) \
                         WHERE id = ?2",
                        params![reason, id],
                    )?;
                }
                KeyAction::Strike {
                    threshold,
                    cooldown,
                } => {
                    let until =
                        Utc::now() + chrono::Duration::from_std(cooldown).unwrap_or_default();
                    // This failure is strike number `auth_failures + 1`.
                    // Reaching the threshold kills; anything earlier cools like
                    // a `Cool` (and, like it, leaves dead/disabled keys alone).
                    conn.execute(
                        "UPDATE keys SET \
                         status = CASE \
                           WHEN status IN ('dead','disabled') THEN status \
                           WHEN auth_failures + 1 >= ?1 THEN 'dead' \
                           ELSE 'cooling' END, \
                         cooldown_until = CASE \
                           WHEN status IN ('dead','disabled') OR auth_failures + 1 >= ?1 THEN NULL \
                           ELSE ?2 END, \
                         consecutive_failures = consecutive_failures + 1, \
                         auth_failures = auth_failures + 1, \
                         last_error = COALESCE(?3, last_error) \
                         WHERE id = ?4",
                        params![threshold, encode_ts(until), reason, id],
                    )?;
                }
            }
        }
        match self.key_by_id(id) {
            Ok(key) => Ok(Some(key)),
            Err(_) => Ok(None),
        }
    }

    /// Cooling keys whose cooldown has elapsed, as `(id, secret, provider)`.
    ///
    /// `dead` is excluded deliberately — §2.3 says a dead key is never probed
    /// automatically, only by an explicit user re-check. `disabled` is excluded
    /// too: the user parked it, and quietly probing it would be the first step
    /// towards quietly un-parking it.
    pub fn keys_due_for_probe(&self) -> Result<Vec<(String, String, KeyProvider)>> {
        let now = encode_ts(Utc::now());
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT id, secret, provider FROM keys \
             WHERE status = 'cooling' AND cooldown_until IS NOT NULL AND cooldown_until <= ?1 \
             ORDER BY cooldown_until",
        )?;
        let rows = stmt.query_map(params![now], |r| {
            let provider: String = r.get(2)?;
            let provider = provider_from_str(&provider).map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(
                    2,
                    rusqlite::types::Type::Text,
                    Box::new(error),
                )
            })?;
            Ok((r.get(0)?, r.get(1)?, provider))
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// `(id, secret, provider)` for a pool's scheduled health check.
    ///
    /// Includes `active` and `cooling` keys, deliberately excluding `dead`
    /// (§2.3: only explicit manual re-check rescues dead keys) and `disabled`
    /// (user-parked keys must never be quietly touched).
    pub fn keys_for_scheduled_probe(
        &self,
        provider: &KeyProvider,
    ) -> Result<Vec<(String, String, KeyProvider)>> {
        let provider_wire = provider.as_wire_str();
        let conn = self.reader();
        let mut stmt = conn.prepare(
            "SELECT id, secret, provider FROM keys \
             WHERE provider = ?1 AND status IN ('active', 'cooling') \
             ORDER BY rowid",
        )?;
        let rows = stmt.query_map(params![provider_wire.as_ref()], |r| {
            let provider: String = r.get(2)?;
            let provider = provider_from_str(&provider).map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(
                    2,
                    rusqlite::types::Type::Text,
                    Box::new(error),
                )
            })?;
            Ok((r.get(0)?, r.get(1)?, provider))
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Up to `limit` plaintext secrets for a provider, ordered with `active`
    /// keys first so backend-only model discovery prefers healthy credentials.
    /// Never leaves Rust.
    pub fn keys_secrets_for_provider(
        &self,
        provider: &KeyProvider,
        limit: usize,
    ) -> Result<Vec<String>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let provider_wire = provider.as_wire_str();
        let conn = self.reader();
        let mut stmt = conn.prepare(
            "SELECT secret FROM keys WHERE provider = ?1 \
             ORDER BY CASE status \
               WHEN 'active' THEN 0 \
               WHEN 'cooling' THEN 1 \
               WHEN 'disabled' THEN 2 \
               ELSE 3 END, rowid ASC \
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![provider_wire.as_ref(), limit as i64], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// `(id, secret, provider)` for an explicit probe. Includes `dead` and
    /// `disabled`, because a manual re-check is exactly how a user rescues those.
    pub fn keys_for_manual_probe(
        &self,
        ids: Option<&[String]>,
    ) -> Result<Vec<(String, String, KeyProvider)>> {
        let conn = self.lock();
        let map = |r: &Row<'_>| -> rusqlite::Result<(String, String, KeyProvider)> {
            let provider: String = r.get(2)?;
            let provider = provider_from_str(&provider).map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(
                    2,
                    rusqlite::types::Type::Text,
                    Box::new(error),
                )
            })?;
            Ok((r.get(0)?, r.get(1)?, provider))
        };
        match ids {
            None => {
                let mut stmt =
                    conn.prepare("SELECT id, secret, provider FROM keys ORDER BY rowid")?;
                let rows = stmt.query_map([], map)?;
                Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
            }
            Some(ids) => {
                let mut out = Vec::new();
                let mut stmt =
                    conn.prepare("SELECT id, secret, provider FROM keys WHERE id = ?1")?;
                for id in ids {
                    if let Ok(row) = stmt.query_row(params![id], map) {
                        out.push(row);
                    }
                }
                Ok(out)
            }
        }
    }

    /// §2.3: a successful probe returns the key to service.
    /// Background-sweep variant of [`Self::mark_probe_success`]: only revives
    /// a key that is *still* the cooling-and-due key the sweep picked. If live
    /// traffic re-cooled it while the probe was in flight, or the user
    /// disabled or deleted it meanwhile, the probe result is stale and dropped.
    pub fn mark_probe_success_if_still_due(&self, id: &str) -> Result<ApiKey> {
        {
            let conn = self.lock();
            conn.execute(
                "UPDATE keys SET status = 'active', cooldown_until = NULL, \
                 consecutive_failures = 0, auth_failures = 0, last_error = NULL \
                 WHERE id = ?1 AND status = 'cooling' \
                 AND (cooldown_until IS NULL OR cooldown_until <= ?2)",
                params![id, encode_ts(Utc::now())],
            )?;
        }
        self.key_by_id(id)
    }

    /// Scheduled-probe variant of [`Self::mark_probe_success`]: marks an
    /// `active` or `cooling` key healthy without ever reviving a key the user
    /// disabled or that was killed while the probe was in flight.
    pub fn mark_scheduled_probe_success(&self, id: &str) -> Result<ApiKey> {
        {
            let conn = self.lock();
            conn.execute(
                "UPDATE keys SET status = 'active', cooldown_until = NULL, \
                 consecutive_failures = 0, auth_failures = 0, last_error = NULL \
                 WHERE id = ?1 AND status IN ('active', 'cooling')",
                params![id],
            )?;
        }
        self.key_by_id(id)
    }

    pub fn mark_probe_success(&self, id: &str) -> Result<ApiKey> {
        {
            let conn = self.lock();
            conn.execute(
                "UPDATE keys SET status = 'active', cooldown_until = NULL, \
                 consecutive_failures = 0, auth_failures = 0, last_error = NULL WHERE id = ?1",
                params![id],
            )?;
        }
        self.key_by_id(id)
    }

    /// §2.3: a probe that could not reach a verdict — transport error,
    /// timeout, 408/429/5xx. Says nothing about the key, so it re-cools at the
    /// key's *current* backoff step without counting as another failure: an
    /// upstream outage must not ratchet every cooling key's backoff (or, with
    /// [`KeyAction::Strike`], walk them towards `dead`).
    pub fn mark_probe_inconclusive(&self, id: &str, base: Duration, error: &str) -> Result<ApiKey> {
        {
            let conn = self.lock();
            let failures: u32 = conn.query_row(
                "SELECT consecutive_failures FROM keys WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )?;
            let backoff = probe_backoff(base, failures.max(1));
            let until = Utc::now() + chrono::Duration::from_std(backoff).unwrap_or_default();
            conn.execute(
                "UPDATE keys SET \
                 status = CASE WHEN status IN ('disabled', 'dead') THEN status ELSE 'cooling' END, \
                 cooldown_until = CASE WHEN status IN ('disabled', 'dead') THEN NULL ELSE ?1 END, \
                 last_error = ?2 WHERE id = ?3",
                params![encode_ts(until), error, id],
            )?;
        }
        self.key_by_id(id)
    }

    /// §2.3: a probe the upstream rejected as unauthenticated. Counts as a
    /// strike towards `threshold` (see [`KeyAction::Strike`]); short of it,
    /// behaves like [`Self::mark_probe_failure`].
    pub fn mark_probe_auth_failure(
        &self,
        id: &str,
        base: Duration,
        threshold: u32,
        error: &str,
    ) -> Result<ApiKey> {
        let (auth_failures, status): (u32, String) = {
            let conn = self.lock();
            conn.query_row(
                "SELECT auth_failures, status FROM keys WHERE id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?
        };
        // A parked key stays parked: the user's toggle outranks any probe.
        if status != "disabled" && auth_failures + 1 >= threshold.max(1) {
            self.apply_key_action_with_reason(id, KeyAction::Kill, Some(error))?;
            return self.key_by_id(id);
        }
        {
            let conn = self.lock();
            conn.execute(
                "UPDATE keys SET auth_failures = auth_failures + 1 WHERE id = ?1",
                params![id],
            )?;
        }
        self.mark_probe_failure(id, base, error)
    }

    /// §2.3: a failed probe re-cools with the interval doubled, capped at 30
    /// minutes. `dead` and `disabled` keys remain in their existing state and
    /// never receive a `cooldown_until` timestamp (so a failed manual probe of
    /// a `dead` key never resurrects it into automatic background probing).
    pub fn mark_probe_failure(&self, id: &str, base: Duration, error: &str) -> Result<ApiKey> {
        {
            let conn = self.lock();
            let failures: u32 = conn.query_row(
                "SELECT consecutive_failures FROM keys WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )?;
            let backoff = probe_backoff(base, failures + 1);
            let until = Utc::now() + chrono::Duration::from_std(backoff).unwrap_or_default();
            conn.execute(
                "UPDATE keys SET \
                 status = CASE WHEN status IN ('disabled', 'dead') THEN status ELSE 'cooling' END, \
                 cooldown_until = CASE WHEN status IN ('disabled', 'dead') THEN NULL ELSE ?1 END, \
                 consecutive_failures = ?2, last_error = ?3 WHERE id = ?4",
                params![encode_ts(until), failures + 1, error, id],
            )?;
        }
        self.key_by_id(id)
    }

    /// Mark a key dead directly. Test-only; production reaches this through
    /// §2.2's 401/402 rows.
    pub fn mark_dead_for_test(&self, id: &str) -> Result<()> {
        self.apply_key_action(id, KeyAction::Kill)
    }

    /// Park a key in `cooling` directly. Test-only: production code reaches
    /// this state through [`Store::apply_key_action`] under §2.2's verdicts.
    pub fn apply_key_action_for_test(&self, id: &str, cooldown: std::time::Duration) -> Result<()> {
        self.apply_key_action(id, KeyAction::Cool(cooldown))
    }

    #[cfg(test)]
    pub(crate) fn record_key_usage(&self, key_id: &str, tokens: u64) -> Result<()> {
        let conn = self.lock();
        conn.execute(
            "UPDATE keys SET total_requests = total_requests + 1, \
             total_tokens = total_tokens + ?1, last_used_at = ?2 WHERE id = ?3",
            params![tokens as i64, encode_ts(Utc::now()), key_id],
        )?;
        Ok(())
    }
}

/// The database-backed [`KeySource`]: LRU rotation over the live pool, with a
/// highest-balance override for Claude requests and CONTRACT.md §2.2's
/// verdicts written back through [`KeySource::report`].
///
/// Rotation is least-recently-used rather than a counter: `ORDER BY
/// last_used_at NULLS FIRST` spreads load without keeping any state in memory,
/// so it survives a restart and behaves correctly with several requests in
/// flight. A never-used key always goes first, which also means a freshly
/// imported batch gets exercised straight away.
///
/// Claude requests add two hard gates from the persisted probe snapshot:
/// `claude_usable = true` and `credits_remaining > 5`. Eligible keys are
/// ordered by remaining credits descending; equal balances retain the normal
/// LRU/row-order tie-breaker. Unknown, failed, and exactly-five-dollar rows do
/// not fall back into a Claude request.
pub struct DbKeySource {
    store: Store,
    /// Model-scoped benches (`key id → model → until`). In-memory only, like
    /// [`crate::keypool::InMemoryKeyPool`]'s.
    model_cooldowns: std::sync::Mutex<HashMap<String, HashMap<String, DateTime<Utc>>>>,
}

impl DbKeySource {
    pub fn new(store: Store) -> Self {
        Self {
            store,
            model_cooldowns: std::sync::Mutex::default(),
        }
    }

    /// Ids of keys whose access to `model` is benched right now.
    fn benched_for(&self, model: &str) -> Vec<String> {
        let now = Utc::now();
        let guard = self
            .model_cooldowns
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard
            .iter()
            .filter(|(_, models)| models.get(model).is_some_and(|until| *until > now))
            .map(|(id, _)| id.clone())
            .collect()
    }

    fn select(&self, exclude: &[String], query: SelectionQuery) -> Option<KeyLease> {
        self.select_only(exclude, query, None)
    }

    /// [`Self::select`], optionally restricted to one key id (session
    /// affinity's preferred key) under the same eligibility rules.
    fn select_only(
        &self,
        exclude: &[String],
        query: SelectionQuery,
        only: Option<&str>,
    ) -> Option<KeyLease> {
        let now = encode_ts(Utc::now());
        let conn = self.store.reader();

        let is_claude = query.provider == KeyProvider::OpenRouter
            && query.capability == Some(KeyCapability::Claude);
        let (capability_clause, exclude_param_start) = if is_claude {
            ("AND claude_usable = 1 AND credits_remaining > ?3", 4)
        } else {
            ("", 3)
        };

        let placeholders = if exclude.is_empty() {
            String::new()
        } else {
            let list = (0..exclude.len())
                .map(|i| format!("?{}", i + exclude_param_start))
                .collect::<Vec<_>>()
                .join(",");
            format!("AND id NOT IN ({list})")
        };
        let only_clause = if only.is_some() {
            format!("AND id = ?{}", exclude_param_start + exclude.len())
        } else {
            String::new()
        };

        let order_clause = if is_claude {
            "credits_remaining DESC, last_used_at IS NOT NULL, last_used_at, rowid"
        } else {
            "last_used_at IS NOT NULL, last_used_at, rowid"
        };

        let sql = format!(
            "SELECT id, secret FROM keys \
             WHERE (status = 'active' OR (status = 'cooling' AND cooldown_until <= ?1)) \
             AND provider = ?2 \
             {capability_clause} {placeholders} {only_clause} \
             ORDER BY {order_clause} LIMIT 1"
        );

        let minimum_credits = CLAUDE_MIN_REMAINING_CREDITS;
        let provider_wire = query.provider.as_wire_str();
        let provider_ref: &str = provider_wire.as_ref();
        let mut params: Vec<&dyn rusqlite::ToSql> = vec![&now, &provider_ref];
        if is_claude {
            params.push(&minimum_credits);
        }
        for id in exclude {
            params.push(id);
        }
        let only_owned = only.map(str::to_string);
        if let Some(only) = &only_owned {
            params.push(only);
        }

        conn.query_row(&sql, params.as_slice(), |r| {
            Ok(KeyLease {
                id: Some(r.get(0)?),
                secret: r.get(1)?,
            })
        })
        .ok()
    }
}

impl KeySource for DbKeySource {
    fn next(&self, exclude: &[String]) -> Option<KeyLease> {
        self.select(exclude, SelectionQuery::provider(KeyProvider::OpenRouter))
    }

    fn next_for(&self, exclude: &[String], selection: KeySelection) -> Option<KeyLease> {
        self.select(exclude, selection.into())
    }

    fn next_query(&self, exclude: &[String], query: SelectionQuery) -> Option<KeyLease> {
        self.select(exclude, query)
    }

    fn next_for_model(
        &self,
        exclude: &[String],
        query: SelectionQuery,
        model: Option<&str>,
    ) -> Option<KeyLease> {
        let Some(model) = model.map(str::trim).filter(|m| !m.is_empty()) else {
            return self.select(exclude, query);
        };
        let benched = self.benched_for(model);
        if benched.is_empty() {
            return self.select(exclude, query);
        }
        let mut widened = exclude.to_vec();
        widened.extend(benched);
        self.select(&widened, query.clone())
            .or_else(|| self.select(exclude, query))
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
        if let Some(model) = model.map(str::trim).filter(|m| !m.is_empty()) {
            if self.benched_for(model).iter().any(|id| id == preferred) {
                return None;
            }
        }
        self.select_only(exclude, query, Some(preferred))
    }

    fn cool_model(&self, lease: &KeyLease, model: &str, duration: std::time::Duration) {
        let Some(id) = &lease.id else { return };
        let model = model.trim();
        if model.is_empty() {
            return;
        }
        let now = Utc::now();
        let until = now + chrono::Duration::from_std(duration).unwrap_or_default();
        let mut guard = self
            .model_cooldowns
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let models = guard.entry(id.clone()).or_default();
        models.retain(|_, at| *at > now);
        let slot = models.entry(model.to_string()).or_insert(until);
        if *slot < until {
            *slot = until;
        }
    }

    fn model_succeeded(&self, lease: &KeyLease, model: &str) {
        let Some(id) = &lease.id else { return };
        let mut guard = self
            .model_cooldowns
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(models) = guard.get_mut(id) {
            models.remove(model.trim());
        }
    }

    fn has_usable_key(&self, query: SelectionQuery) -> bool {
        self.select(&[], query).is_some()
    }

    fn report(&self, lease: &KeyLease, action: KeyAction) {
        self.report_with_reason(lease, action, None);
    }

    fn report_with_reason(&self, lease: &KeyLease, action: KeyAction, reason: Option<&str>) {
        let Some(id) = &lease.id else { return };
        if let Err(e) = self.store.apply_key_action_with_reason(id, action, reason) {
            tracing::error!(key = %lease.masked(), error = %e, "could not record key outcome");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::InvalidKeyReason;

    fn store() -> Store {
        Store::open_in_memory().unwrap()
    }

    #[test]
    fn a_late_success_does_not_wipe_a_fresh_cooldown() {
        // Request 1 leased the key, then request 2 got a 429 and cooled it.
        // Request 1's success arriving afterwards must not undo that.
        let s = store();
        let id = s.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap().added[0].clone();
        s.apply_key_action(&id, KeyAction::Cool(std::time::Duration::from_secs(60)))
            .unwrap();
        s.apply_key_action(&id, KeyAction::Succeeded).unwrap();
        let key = s.key_by_id(&id).unwrap();
        assert_eq!(key.status, KeyStatus::Cooling);
        assert!(key.cooldown_until.is_some());

        // Whereas a success on a cooling key whose cooldown has *elapsed*
        // (i.e. it was legitimately leased again) does restore it.
        s.apply_key_action(&id, KeyAction::Cool(std::time::Duration::ZERO))
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        s.apply_key_action(&id, KeyAction::Succeeded).unwrap();
        assert_eq!(s.key_by_id(&id).unwrap().status, KeyStatus::Active);
    }

    #[test]
    fn a_sweep_probe_result_is_dropped_if_the_key_changed_meanwhile() {
        let s = store();
        let id = s.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap().added[0].clone();

        // Traffic re-cooled the key while its probe was in flight.
        s.apply_key_action(&id, KeyAction::Cool(std::time::Duration::from_secs(60)))
            .unwrap();
        assert_eq!(
            s.mark_probe_success_if_still_due(&id).unwrap().status,
            KeyStatus::Cooling
        );

        // The user disabled it meanwhile: a background probe must not re-enable it.
        s.keys_set_enabled(&id, false).unwrap();
        assert_eq!(
            s.mark_probe_success_if_still_due(&id).unwrap().status,
            KeyStatus::Disabled
        );

        // A due cooling key is revived as before.
        s.keys_set_enabled(&id, true).unwrap();
        s.apply_key_action(&id, KeyAction::Cool(std::time::Duration::ZERO))
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        assert_eq!(
            s.mark_probe_success_if_still_due(&id).unwrap().status,
            KeyStatus::Active
        );
    }

    #[test]
    fn imports_and_lists_keys() {
        let s = store();
        let r = s
            .keys_add_bulk("sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb")
            .unwrap();
        assert_eq!(r.added.len(), 2);
        assert_eq!(r.duplicates_in_paste, 0);
        assert_eq!(r.duplicates_existing, 0);
        assert!(r.invalid.is_empty());

        let keys = s.keys_list().unwrap();
        assert_eq!(keys.len(), 2);
        assert_eq!(keys[0].status, KeyStatus::Active);
        assert_eq!(keys[0].label, "");
        assert_eq!(keys[0].total_requests, 0);
        assert_eq!(keys[0].provider, KeyProvider::OpenRouter);
    }

    #[test]
    fn deepseek_keys_live_in_a_separate_selection_pool() {
        let s = store();
        let openrouter = s.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap().added[0].clone();
        let deepseek = s
            .keys_add_bulk_for("sk-deepseek1234", KeyProvider::DeepSeek)
            .unwrap()
            .added[0]
            .clone();

        let src = DbKeySource::new(s.clone());
        assert_eq!(
            src.next_for(&[], KeySelection::General)
                .unwrap()
                .id
                .as_deref(),
            Some(openrouter.as_str())
        );
        assert_eq!(
            src.next_for(&[], KeySelection::DeepSeek)
                .unwrap()
                .id
                .as_deref(),
            Some(deepseek.as_str())
        );
        assert_eq!(s.keys_count_for(KeyProvider::OpenRouter).unwrap(), 1);
        assert_eq!(s.keys_count_for(KeyProvider::DeepSeek).unwrap(), 1);
    }

    #[test]
    fn keys_list_never_exposes_plaintext() {
        let s = store();
        s.keys_add_bulk("sk-or-v1-SECRETTAIL9999").unwrap();
        let rendered = format!("{:?}", s.keys_list().unwrap());
        assert!(!rendered.contains("SECRETTAIL9999"), "{rendered}");
        assert!(rendered.contains("sk-or-v1-SEC..."), "{rendered}");
    }

    #[test]
    fn bulk_clipboard_lookup_preserves_requested_order() {
        let s = store();
        let imported = s
            .keys_add_bulk("sk-or-v1-first1234\nsk-or-v1-second1234")
            .unwrap();
        let requested = vec![imported.added[1].clone(), imported.added[0].clone()];

        assert_eq!(
            s.key_secrets(&requested).unwrap(),
            vec!["sk-or-v1-second1234", "sk-or-v1-first1234"]
        );
    }

    #[test]
    fn separates_in_paste_duplicates_from_existing_ones() {
        let s = store();
        s.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap();

        // One already in the pool, one repeated within this paste, one new.
        let r = s
            .keys_add_bulk(
                "sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb\nsk-or-v1-bbbbbbbb\nsk-or-v1-cccccccc",
            )
            .unwrap();

        assert_eq!(r.duplicates_existing, 1, "the pre-existing key");
        assert_eq!(r.duplicates_in_paste, 1, "the repeat inside this paste");
        assert_eq!(r.added.len(), 2);
        assert_eq!(s.keys_list().unwrap().len(), 3);
    }

    #[test]
    fn re_importing_the_same_file_adds_nothing() {
        let s = store();
        let raw = "sk-or-v1-aaaaaaaa,sk-or-v1-bbbbbbbb\nsk-or-v1-cccccccc";
        s.keys_add_bulk(raw).unwrap();
        let again = s.keys_add_bulk(raw).unwrap();

        assert!(again.added.is_empty());
        assert_eq!(again.duplicates_existing, 3);
        assert_eq!(s.keys_list().unwrap().len(), 3);
    }

    #[test]
    fn invalid_entries_carry_a_line_and_no_content() {
        let s = store();
        let r = s
            .keys_add_bulk("sk-or-v1-aaaaaaaa\n\nTRUNCATED-REAL-KEY\nsk-or-v1-x")
            .unwrap();

        assert_eq!(r.added.len(), 1);
        assert_eq!(r.invalid.len(), 2);
        assert_eq!(r.invalid[0].line, 2);
        assert_eq!(r.invalid[0].reason, InvalidKeyReason::BadPrefix);
        assert_eq!(r.invalid[1].line, 3);
        assert_eq!(r.invalid[1].reason, InvalidKeyReason::TooShort);

        let rendered = serde_json::to_string(&r).unwrap();
        assert!(
            !rendered.contains("TRUNCATED"),
            "leaked key material: {rendered}"
        );
    }

    #[test]
    fn delete_removes_only_the_named_keys() {
        let s = store();
        let r = s
            .keys_add_bulk("sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb")
            .unwrap();
        assert_eq!(s.keys_delete(&[r.added[0].clone()]).unwrap(), 1);
        let left = s.keys_list().unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].id, r.added[1]);
    }

    #[test]
    fn set_enabled_parks_and_restores_but_never_revives_dead_keys() {
        let s = store();
        let r = s.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap();
        let id = &r.added[0];

        assert_eq!(
            s.keys_set_enabled(id, false).unwrap().status,
            KeyStatus::Disabled
        );
        assert_eq!(
            s.keys_set_enabled(id, true).unwrap().status,
            KeyStatus::Active
        );

        // A dead key must not be launderable back into rotation by toggling.
        // Phase 5-7 owns that transition; §2.3 says only an explicit re-probe.
        s.lock()
            .execute("UPDATE keys SET status = 'dead'", [])
            .unwrap();
        assert_eq!(
            s.keys_set_enabled(id, true).unwrap().status,
            KeyStatus::Dead
        );
    }

    #[test]
    fn set_label_round_trips() {
        let s = store();
        let r = s.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap();
        let k = s.keys_set_label(&r.added[0], "laptop").unwrap();
        assert_eq!(k.label, "laptop");
        assert_eq!(s.keys_list().unwrap()[0].label, "laptop");
    }

    #[test]
    fn claude_status_round_trips_without_changing_pool_health() {
        let s = store();
        let r = s.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap();
        let id = &r.added[0];

        let before = s.key_by_id(id).unwrap();
        assert_eq!(before.claude_usable, None);
        assert!(before.claude_error.is_none());
        assert!(before.claude_checked_at.is_none());
        assert!(before.claude_model.is_none());

        let checked = s
            .keys_set_claude_status(
                id,
                "anthropic/claude-sonnet-4",
                false,
                Some("HTTP 403: model denied"),
            )
            .unwrap();
        assert_eq!(checked.status, KeyStatus::Active);
        assert_eq!(checked.consecutive_failures, 0);
        assert!(checked.last_error.is_none());
        assert_eq!(checked.claude_usable, Some(false));
        assert_eq!(
            checked.claude_error.as_deref(),
            Some("HTTP 403: model denied")
        );
        assert!(checked.claude_checked_at.is_some());
        assert_eq!(
            checked.claude_model.as_deref(),
            Some("anthropic/claude-sonnet-4")
        );
    }

    #[test]
    fn unknown_ids_produce_a_readable_error() {
        let s = store();
        let e = s.keys_set_label("nope", "x").unwrap_err().to_string();
        assert!(e.contains("no key with id nope"), "{e}");
    }

    #[test]
    fn db_key_source_yields_only_active_keys() {
        let s = store();
        let r = s
            .keys_add_bulk("sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb")
            .unwrap();
        let src = DbKeySource::new(s.clone());

        assert_eq!(
            src.next(&[]).unwrap().id.as_deref(),
            Some(r.added[0].as_str())
        );

        // Park the first: selection moves on rather than failing.
        s.keys_set_enabled(&r.added[0], false).unwrap();
        assert_eq!(
            src.next(&[]).unwrap().id.as_deref(),
            Some(r.added[1].as_str())
        );

        // Nothing active at all is `None`, which the proxy turns into a 503.
        s.keys_set_enabled(&r.added[1], false).unwrap();
        assert!(src.next(&[]).is_none());
    }

    #[test]
    fn claude_selection_requires_a_usable_probe_and_more_than_five_credits() {
        let s = store();
        let r = s
            .keys_add_bulk(
                "sk-or-v1-general-high\n\
                 sk-or-v1-claude-five\n\
                 sk-or-v1-claude-six\n\
                 sk-or-v1-unknown-high",
            )
            .unwrap();
        let model = "anthropic/claude-haiku-4.5";

        s.keys_set_credits(&r.added[0], 100.0, 0.0, 100.0).unwrap();
        s.keys_set_claude_status(&r.added[0], model, false, Some("denied"))
            .unwrap();

        s.keys_set_credits(&r.added[1], 10.0, 5.0, 5.0).unwrap();
        s.keys_set_claude_status(&r.added[1], model, true, None)
            .unwrap();

        s.keys_set_credits(&r.added[2], 10.0, 4.0, 6.0).unwrap();
        s.keys_set_claude_status(&r.added[2], model, true, None)
            .unwrap();

        // The last key has ample credits but no Claude probe result.
        s.keys_set_credits(&r.added[3], 100.0, 0.0, 100.0).unwrap();

        let src = DbKeySource::new(s);
        assert_eq!(
            src.next(&[]).unwrap().id.as_deref(),
            Some(r.added[0].as_str()),
            "ordinary requests must retain the original LRU pool"
        );
        assert_eq!(
            src.next_for(&[], KeySelection::Claude)
                .unwrap()
                .id
                .as_deref(),
            Some(r.added[2].as_str())
        );
        assert!(
            src.next_for(&[r.added[2].clone()], KeySelection::Claude)
                .is_none(),
            "exactly $5, unavailable, and untested keys must not be fallback candidates"
        );
    }

    #[test]
    fn claude_selection_prioritizes_balance_and_uses_lru_only_for_ties() {
        let s = store();
        let r = s
            .keys_add_bulk(
                "sk-or-v1-claude-first\n\
                 sk-or-v1-claude-second\n\
                 sk-or-v1-claude-highest",
            )
            .unwrap();
        let model = "anthropic/claude-haiku-4.5";

        for id in &r.added {
            s.keys_set_credits(id, 100.0, 50.0, 50.0).unwrap();
            s.keys_set_claude_status(id, model, true, None).unwrap();
        }
        s.keys_set_credits(&r.added[2], 100.0, 40.0, 60.0).unwrap();
        s.record_key_usage(&r.added[2], 0).unwrap();

        let src = DbKeySource::new(s.clone());
        assert_eq!(
            src.next_for(&[], KeySelection::Claude)
                .unwrap()
                .id
                .as_deref(),
            Some(r.added[2].as_str()),
            "a higher balance must beat a never-used lower-balance key"
        );
        assert_eq!(
            src.next_for(&[r.added[2].clone()], KeySelection::Claude)
                .unwrap()
                .id
                .as_deref(),
            Some(r.added[0].as_str()),
            "equal balances retain the existing row/LRU tie-breaker"
        );

        s.record_key_usage(&r.added[0], 0).unwrap();
        assert_eq!(
            src.next_for(&[r.added[2].clone()], KeySelection::Claude)
                .unwrap()
                .id
                .as_deref(),
            Some(r.added[1].as_str()),
            "the never-used equal-balance key should win the LRU tie"
        );
    }

    #[test]
    fn key_state_survives_a_reopen() {
        // The point of Phase 4: a restart must not resurrect a parked key.
        let dir = super::super::tests::tempdir();
        let path = dir.join("orp.sqlite");

        let id = {
            let s = Store::open(&path).unwrap();
            let r = s.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap();
            s.keys_set_label(&r.added[0], "kept").unwrap();
            s.keys_set_enabled(&r.added[0], false).unwrap();
            s.record_key_usage(&r.added[0], 42).unwrap();
            r.added[0].clone()
        };

        let reopened = Store::open(&path).unwrap();
        let k = reopened.key_by_id(&id).unwrap();
        assert_eq!(
            k.status,
            KeyStatus::Disabled,
            "a parked key came back active"
        );
        assert_eq!(k.label, "kept");
        assert_eq!(k.total_requests, 1);
        assert_eq!(k.total_tokens, 42);
        assert!(k.last_used_at.is_some());

        // And it stays out of selection after the restart.
        assert!(DbKeySource::new(reopened).next(&[]).is_none());
    }

    #[test]
    fn strikes_count_only_consecutive_auth_failures() {
        let s = Store::open_in_memory().unwrap();
        let id = s.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap().added[0].clone();
        let strike = KeyAction::Strike {
            threshold: 2,
            cooldown: std::time::Duration::from_secs(60),
        };
        // A rate-limit cooldown in between is not an auth strike.
        s.apply_key_action(&id, KeyAction::Cool(std::time::Duration::ZERO))
            .unwrap();
        s.apply_key_action(&id, strike).unwrap();
        assert_eq!(s.key_by_id(&id).unwrap().status, KeyStatus::Cooling);

        // A success in between resets the count.
        s.mark_probe_success(&id).unwrap();
        s.apply_key_action(&id, strike).unwrap();
        assert_eq!(s.key_by_id(&id).unwrap().status, KeyStatus::Cooling);
        s.apply_key_action(&id, strike).unwrap();
        let dead = s.key_by_id(&id).unwrap();
        assert_eq!(dead.status, KeyStatus::Dead);
        assert_eq!(dead.cooldown_until, None);

        // A disabled key is never promoted by a strike.
        let parked = s.keys_add_bulk("sk-or-v1-bbbbbbbb").unwrap().added[0].clone();
        s.keys_set_enabled(&parked, false).unwrap();
        for _ in 0..3 {
            s.apply_key_action(&parked, strike).unwrap();
        }
        assert_eq!(s.key_by_id(&parked).unwrap().status, KeyStatus::Disabled);
    }
}
