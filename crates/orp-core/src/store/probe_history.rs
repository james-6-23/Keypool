//! Endpoint Lab probe-run history (migrations v10 + v11 + v14).
//!
//! A run is one `probe_runs` row (where, how, when, totals) plus one
//! `probe_run_models` row per tested model carrying the full
//! [`ProbeModelResult`] as JSON. Since v14, `probe_runs` stores the run's
//! `api_key` inside the local 0600 SQLite database (mirroring
//! `endpoint_presets.api_key`) so runs can be re-tested without re-pasting.
//! Plaintext keys are never returned over IPC: summaries only expose
//! `key_masked` and `has_key`, and Rust resolves `EndpointAuth::HistoryRun`
//! with strict host-binding enforcement.
//!
//! Retention: after every insert the oldest *unpinned* runs beyond
//! [`MAX_UNPINNED_PROBE_RUNS`] are deleted (their model rows cascade).
//! Pinned runs are kept until the user deletes them.

use std::collections::BTreeMap;
use std::str::FromStr;

use chrono::{DateTime, Utc};
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, OptionalExtension, Row};
use serde::Deserialize;
use serde::Serialize;
use uuid::Uuid;

use super::{decode_ts, encode_ts, Store};
use crate::tester::{
    BalanceSnapshot, CapabilityKey, ProbeErrorCategory, ProbeHistoryOutcome, ProbeHistoryPage,
    ProbeHistoryQuery, ProbeHistoryStats, ProbeModelResult, ProbeModelStatus, ProbeProfile,
    ProbeRunDetail, ProbeRunSummary, ProtocolKind, SecretString,
};
use crate::{Error, Result};

/// Unpinned runs kept after pruning. Each run is a few KB per model.
pub const MAX_UNPINNED_PROBE_RUNS: usize = 1000;

const DEFAULT_PAGE_SIZE: usize = 50;
const MAX_PAGE_SIZE: usize = 500;

#[derive(Debug, Clone)]
pub struct InsertProbeRunInput {
    pub preset_id: Option<String>,
    pub host: String,
    pub base_url: String,
    pub protocol: ProtocolKind,
    pub vendor_hint: Option<String>,
    /// Stored in local 0600 SQLite (`probe_runs.api_key`); never returned over IPC.
    pub api_key: Option<SecretString>,
    pub key_masked: Option<String>,
    pub models_total: usize,
    pub models_passed: usize,
    pub models_failed: usize,
    pub summary_json: String,
    pub profile: Option<ProbeProfile>,
    pub custom_prompt: Option<String>,
    pub language: Option<String>,
    pub concurrency: Option<usize>,
    pub active_capabilities: Vec<CapabilityKey>,
    pub raw_url_mode: bool,
    pub started_at: Option<DateTime<Utc>>,
    pub duration_ms: Option<u64>,
    pub cancelled: bool,
    pub balance: Option<BalanceSnapshot>,
    /// Full per-model results, in the order they were requested.
    pub results: Vec<ProbeModelResult>,
}

impl InsertProbeRunInput {
    /// A run with only the v10 fields filled in; the rest default to empty.
    pub fn basic(
        host: impl Into<String>,
        base_url: impl Into<String>,
        protocol: ProtocolKind,
    ) -> Self {
        Self {
            preset_id: None,
            host: host.into(),
            base_url: base_url.into(),
            protocol,
            vendor_hint: None,
            api_key: None,
            key_masked: None,
            models_total: 0,
            models_passed: 0,
            models_failed: 0,
            summary_json: "{}".into(),
            profile: None,
            custom_prompt: None,
            language: None,
            concurrency: None,
            active_capabilities: Vec::new(),
            raw_url_mode: false,
            started_at: None,
            duration_ms: None,
            cancelled: false,
            balance: None,
            results: Vec::new(),
        }
    }
}

const RUN_COLUMNS: &str = "id, preset_id, host, base_url, protocol, vendor_hint, key_masked,
    models_total, models_passed, models_failed, summary_json, created_at,
    profile, custom_prompt, language, concurrency, active_capabilities, raw_url_mode,
    started_at, duration_ms, cancelled, models_mismatch, pinned,
    EXISTS (SELECT 1 FROM probe_run_models m WHERE m.run_id = probe_runs.id),
    (api_key IS NOT NULL AND TRIM(api_key) != '')";

/// Serialise a unit enum to its serde wire string (`"identity"`, `"vision"`).
fn wire_str<T: Serialize>(value: &T) -> Option<String> {
    serde_json::to_value(value)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
}

fn from_wire_str<T: for<'de> Deserialize<'de>>(raw: &str) -> Option<T> {
    serde_json::from_value(serde_json::Value::String(raw.to_owned())).ok()
}

impl Store {
    /// List recent Endpoint Lab probe runs, newest first.
    pub fn list_probe_runs(&self, limit: Option<usize>) -> Result<Vec<ProbeRunSummary>> {
        Ok(self
            .query_probe_runs(&ProbeHistoryQuery {
                limit: Some(limit.unwrap_or(DEFAULT_PAGE_SIZE)),
                ..ProbeHistoryQuery::default()
            })?
            .items)
    }

    /// Filtered, paged history plus aggregate totals for the whole filter.
    pub fn query_probe_runs(&self, query: &ProbeHistoryQuery) -> Result<ProbeHistoryPage> {
        let mut clauses: Vec<&'static str> = Vec::new();
        let mut args: Vec<SqlValue> = Vec::new();

        if let Some(term) = query
            .search
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let pattern = format!("%{}%", escape_like(term));
            clauses.push(
                "(host LIKE ? ESCAPE '\\' OR base_url LIKE ? ESCAPE '\\'
                  OR IFNULL(vendor_hint, '') LIKE ? ESCAPE '\\'
                  OR IFNULL(key_masked, '') LIKE ? ESCAPE '\\'
                  OR EXISTS (SELECT 1 FROM probe_run_models m
                             WHERE m.run_id = probe_runs.id AND m.model_id LIKE ? ESCAPE '\\')
                  OR (NOT EXISTS (SELECT 1 FROM probe_run_models m WHERE m.run_id = probe_runs.id)
                      AND summary_json LIKE ? ESCAPE '\\'))",
            );
            for _ in 0..6 {
                args.push(SqlValue::Text(pattern.clone()));
            }
        }
        match query.outcome {
            ProbeHistoryOutcome::All => {}
            ProbeHistoryOutcome::AllPassed => {
                clauses.push("(models_failed = 0 AND models_passed > 0)")
            }
            ProbeHistoryOutcome::HasFailed => clauses.push("models_failed > 0"),
            ProbeHistoryOutcome::HasMismatch => clauses.push("models_mismatch > 0"),
        }
        if let Some(protocol) = query.protocol {
            clauses.push("protocol = ?");
            args.push(SqlValue::Text(protocol.as_wire_str().to_owned()));
        }
        if let Some(since) = query.since {
            clauses.push("created_at >= ?");
            args.push(SqlValue::Text(encode_ts(since)));
        }
        if query.pinned_only {
            clauses.push("pinned = 1");
        }

        let where_sql = if clauses.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", clauses.join(" AND "))
        };
        let limit = query
            .limit
            .unwrap_or(DEFAULT_PAGE_SIZE)
            .clamp(1, MAX_PAGE_SIZE);
        let offset = query.offset.unwrap_or(0);

        let conn = self.reader();
        let stats = conn.query_row(
            &format!(
                "SELECT COUNT(*), IFNULL(SUM(models_total), 0), IFNULL(SUM(models_passed), 0),
                        IFNULL(SUM(models_failed), 0), IFNULL(SUM(models_mismatch), 0)
                 FROM probe_runs {where_sql}"
            ),
            params_from_iter(args.iter()),
            |r| {
                let n = |i: usize| r.get::<_, i64>(i).map(|v| v.max(0) as usize);
                Ok(ProbeHistoryStats {
                    runs: n(0)?,
                    models_total: n(1)?,
                    models_passed: n(2)?,
                    models_failed: n(3)?,
                    models_mismatch: n(4)?,
                })
            },
        )?;

        let mut page_args = args.clone();
        page_args.push(SqlValue::Integer(limit as i64));
        page_args.push(SqlValue::Integer(offset as i64));
        let mut stmt = conn.prepare(&format!(
            "SELECT {RUN_COLUMNS} FROM probe_runs {where_sql}
             ORDER BY created_at DESC, id DESC
             LIMIT ? OFFSET ?"
        ))?;
        let items = stmt
            .query_map(params_from_iter(page_args.iter()), row_to_probe_run)?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        Ok(ProbeHistoryPage {
            items,
            total: stats.runs,
            stats,
        })
    }

    /// One run with every recorded per-model result. Pre-v11 runs fall back
    /// to the compact `summary_json` (no reply text, headers or probes).
    pub fn get_probe_run_detail(&self, id: &str) -> Result<Option<ProbeRunDetail>> {
        let conn = self.reader();
        let found: Option<(ProbeRunSummary, Option<String>)> = conn
            .query_row(
                &format!("SELECT {RUN_COLUMNS}, balance_json FROM probe_runs WHERE id = ?1"),
                params![id],
                |r| Ok((row_to_probe_run(r)?, r.get::<_, Option<String>>(25)?)),
            )
            .optional()?;
        let Some((run, balance_json)) = found else {
            return Ok(None);
        };

        let mut stmt = conn.prepare(
            "SELECT result_json FROM probe_run_models WHERE run_id = ?1 ORDER BY position",
        )?;
        let mut results = Vec::new();
        for raw in stmt.query_map(params![id], |r| r.get::<_, String>(0))? {
            let raw = raw?;
            match serde_json::from_str::<ProbeModelResult>(&raw) {
                Ok(result) => results.push(result),
                Err(e) => tracing::warn!(run = id, error = %e, "unreadable probe result row"),
            }
        }
        if results.is_empty() {
            results = legacy_results_from_summary(&run.summary_json);
        }
        let balance = balance_json
            .as_deref()
            .and_then(|raw| serde_json::from_str::<BalanceSnapshot>(raw).ok());

        Ok(Some(ProbeRunDetail {
            run,
            results,
            balance,
        }))
    }

    /// Persist a run and its per-model results atomically, then prune.
    pub fn insert_probe_run(&self, input: InsertProbeRunInput) -> Result<ProbeRunSummary> {
        let id = Uuid::new_v4().to_string();
        let now = Utc::now();
        let models_mismatch = input.results.iter().filter(|r| r.model_mismatch).count();
        let profile = input.profile.as_ref().and_then(wire_str);
        let active_capabilities =
            serde_json::to_string(&input.active_capabilities).unwrap_or_else(|_| "[]".into());
        let balance_json = input
            .balance
            .as_ref()
            .and_then(|b| serde_json::to_string(b).ok());

        let stored_api_key = input
            .api_key
            .as_ref()
            .map(|s| s.expose().trim().to_string())
            .filter(|s| !s.is_empty());
        let has_key = stored_api_key.is_some();
        let effective_key_masked = input
            .key_masked
            .or_else(|| stored_api_key.as_deref().map(crate::tester::mask_api_key));

        let mut conn = self.lock();
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO probe_runs (
                id, preset_id, host, base_url, protocol, vendor_hint, api_key, key_masked,
                models_total, models_passed, models_failed, summary_json, created_at,
                profile, custom_prompt, language, concurrency, active_capabilities,
                raw_url_mode, started_at, duration_ms, cancelled, models_mismatch,
                pinned, balance_json
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
                       ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, 0, ?24)",
            params![
                &id,
                &input.preset_id,
                &input.host,
                &input.base_url,
                input.protocol.as_wire_str(),
                &input.vendor_hint,
                &stored_api_key,
                &effective_key_masked,
                input.models_total as i64,
                input.models_passed as i64,
                input.models_failed as i64,
                &input.summary_json,
                encode_ts(now),
                &profile,
                &input.custom_prompt,
                &input.language,
                input.concurrency.map(|c| c as i64),
                &active_capabilities,
                input.raw_url_mode,
                input.started_at.map(encode_ts),
                input.duration_ms.map(|d| d.min(i64::MAX as u64) as i64),
                input.cancelled,
                models_mismatch as i64,
                &balance_json,
            ],
        )?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO probe_run_models (
                    run_id, position, model_id, status, model_mismatch, result_json
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )?;
            for (position, result) in input.results.iter().enumerate() {
                let json =
                    serde_json::to_string(result).map_err(|e| Error::Other(anyhow::anyhow!(e)))?;
                stmt.execute(params![
                    &id,
                    position as i64,
                    &result.model_id,
                    wire_str(&result.status).unwrap_or_default(),
                    result.model_mismatch,
                    &json,
                ])?;
            }
        }
        prune_unpinned(&tx, MAX_UNPINNED_PROBE_RUNS)?;
        tx.commit()?;

        Ok(ProbeRunSummary {
            id,
            preset_id: input.preset_id,
            host: input.host,
            base_url: input.base_url,
            protocol: input.protocol,
            vendor_hint: input.vendor_hint,
            key_masked: effective_key_masked,
            has_key,
            models_total: input.models_total,
            models_passed: input.models_passed,
            models_failed: input.models_failed,
            summary_json: input.summary_json,
            created_at: now,
            profile: input.profile,
            custom_prompt: input.custom_prompt,
            language: input.language,
            concurrency: input.concurrency,
            active_capabilities: input.active_capabilities,
            raw_url_mode: input.raw_url_mode,
            started_at: input.started_at,
            duration_ms: input.duration_ms,
            cancelled: input.cancelled,
            models_mismatch,
            pinned: false,
            has_details: !input.results.is_empty(),
        })
    }

    /// Delete a probe run history record by ID. Returns `true` if removed.
    pub fn delete_probe_run(&self, id: &str) -> Result<bool> {
        let conn = self.lock();
        let affected = conn.execute("DELETE FROM probe_runs WHERE id = ?1", params![id])?;
        Ok(affected > 0)
    }

    /// Pin or unpin a run. Returns `true` if the run exists.
    pub fn set_probe_run_pinned(&self, id: &str, pinned: bool) -> Result<bool> {
        let conn = self.lock();
        let affected = conn.execute(
            "UPDATE probe_runs SET pinned = ?2 WHERE id = ?1",
            params![id, pinned],
        )?;
        Ok(affected > 0)
    }

    /// Resolve a recorded history run's plaintext secret by ID for Rust-side
    /// HTTP calls or clipboard report assembly. Never expose this across IPC.
    ///
    /// Returns `Err` if `id` does not exist, `Ok(None)` if the run has no saved
    /// key (e.g. keyless endpoint or pre-v14 legacy run), and `Ok(Some(_))`
    /// otherwise.
    pub fn get_probe_run_secret(&self, id: &str) -> Result<Option<SecretString>> {
        let conn = self.reader();
        let row: Option<Option<String>> = conn
            .query_row(
                "SELECT api_key FROM probe_runs WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()?;
        match row {
            None => Err(Error::Config(format!("probe history run `{id}` not found"))),
            Some(None) => Ok(None),
            Some(Some(raw)) if raw.trim().is_empty() => Ok(None),
            Some(Some(raw)) => Ok(Some(SecretString::new(raw))),
        }
    }

    /// [`Self::get_probe_run_secret`], bound to the history run's own host.
    ///
    /// Mirrors [`Self::get_endpoint_preset_secret_for`]: prevents any webview
    /// code from attaching a stored history run key to a request for a
    /// different host.
    pub fn get_probe_run_secret_for(
        &self,
        id: &str,
        target_base_url: &str,
    ) -> Result<Option<SecretString>> {
        let stored: Option<String> = self
            .reader()
            .query_row(
                "SELECT base_url FROM probe_runs WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(stored) = stored else {
            return Err(Error::Config(format!("probe history run `{id}` not found")));
        };
        let host = |url: &str| crate::tester::parser::extract_host(url.trim());
        match (host(&stored), host(target_base_url)) {
            (Some(a), Some(b)) if a.eq_ignore_ascii_case(&b) => {}
            _ => {
                return Err(Error::Config(
                    "the saved history run's key can only be sent to the run's own host; \
                     re-enter the key to test a different endpoint"
                        .into(),
                ));
            }
        }
        self.get_probe_run_secret(id)
    }

    /// Delete every run (pinned ones only when `include_pinned`). Returns the
    /// number of runs removed.
    pub fn clear_probe_runs(&self, include_pinned: bool) -> Result<usize> {
        let conn = self.lock();
        let affected = if include_pinned {
            conn.execute("DELETE FROM probe_runs", [])?
        } else {
            conn.execute("DELETE FROM probe_runs WHERE pinned = 0", [])?
        };
        Ok(affected)
    }
}

fn prune_unpinned(conn: &rusqlite::Connection, keep: usize) -> Result<()> {
    conn.execute(
        "DELETE FROM probe_runs
         WHERE pinned = 0 AND id NOT IN (
             SELECT id FROM probe_runs WHERE pinned = 0
             ORDER BY created_at DESC, id DESC LIMIT ?1
         )",
        params![keep as i64],
    )?;
    Ok(())
}

fn escape_like(term: &str) -> String {
    let mut out = String::with_capacity(term.len());
    for c in term.chars() {
        if matches!(c, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// The compact per-model shape written to `summary_json` since v10.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyModelSummary {
    model_id: String,
    protocol: ProtocolKind,
    status: ProbeModelStatus,
    #[serde(default)]
    ttft_ms: Option<u64>,
    #[serde(default)]
    total_ms: u64,
    #[serde(default)]
    tokens_per_sec: Option<f64>,
    #[serde(default)]
    http_status: Option<u16>,
    #[serde(default)]
    error_category: Option<ProbeErrorCategory>,
}

#[derive(Deserialize)]
struct LegacySummaryDoc {
    #[serde(default)]
    results: Vec<LegacyModelSummary>,
}

fn legacy_results_from_summary(summary_json: &str) -> Vec<ProbeModelResult> {
    let Ok(doc) = serde_json::from_str::<LegacySummaryDoc>(summary_json) else {
        return Vec::new();
    };
    doc.results
        .into_iter()
        .map(|m| ProbeModelResult {
            model_id: m.model_id,
            protocol: m.protocol,
            status: m.status,
            ttft_ms: m.ttft_ms,
            total_ms: m.total_ms,
            output_tokens: None,
            input_tokens: None,
            tokens_per_sec: m.tokens_per_sec,
            reply_preview: None,
            full_reply: None,
            returned_model: None,
            model_mismatch: false,
            repetition_warning: false,
            http_status: m.http_status,
            error_category: m.error_category,
            error_detail: None,
            suggested_protocol: None,
            active_probes: Vec::new(),
            response_headers: BTreeMap::new(),
            request_url: None,
            request_headers: BTreeMap::new(),
            request_body: None,
            response_body: None,
        })
        .collect()
}

fn row_to_probe_run(row: &Row<'_>) -> rusqlite::Result<ProbeRunSummary> {
    let protocol_raw: String = row.get(4)?;
    let count = |i: usize| -> rusqlite::Result<usize> { Ok(row.get::<_, i64>(i)?.max(0) as usize) };
    let created_at: String = row.get(11)?;
    let profile_raw: Option<String> = row.get(12)?;
    let concurrency: Option<i64> = row.get(15)?;
    let caps_raw: String = row.get(16)?;
    let started_at: Option<String> = row.get(18)?;
    let duration_ms: Option<i64> = row.get(19)?;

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
        has_key: row.get(24)?,
        models_total: count(7)?,
        models_passed: count(8)?,
        models_failed: count(9)?,
        summary_json: row.get(10)?,
        created_at: decode_ts(&created_at).map_err(conv)?,
        profile: profile_raw.as_deref().and_then(from_wire_str),
        custom_prompt: row.get(13)?,
        language: row.get(14)?,
        concurrency: concurrency.map(|c| c.max(0) as usize),
        // Unknown capability names (from a newer build) are dropped, not fatal.
        active_capabilities: serde_json::from_str::<Vec<serde_json::Value>>(&caps_raw)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|v| serde_json::from_value::<CapabilityKey>(v).ok())
            .collect(),
        raw_url_mode: row.get(17)?,
        started_at: started_at
            .as_deref()
            .map(decode_ts)
            .transpose()
            .map_err(conv)?,
        duration_ms: duration_ms.map(|d| d.max(0) as u64),
        cancelled: row.get(20)?,
        models_mismatch: count(21)?,
        pinned: row.get(22)?,
        has_details: row.get(23)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tester::ActiveProbeOutcome;

    fn result(model: &str, passed: bool, returned: Option<&str>) -> ProbeModelResult {
        ProbeModelResult {
            model_id: model.into(),
            protocol: ProtocolKind::OpenAiChat,
            status: if passed {
                ProbeModelStatus::Passed
            } else {
                ProbeModelStatus::Failed
            },
            ttft_ms: Some(120),
            total_ms: 900,
            output_tokens: Some(20),
            input_tokens: Some(12),
            tokens_per_sec: Some(25.0),
            reply_preview: Some("I am a model".into()),
            full_reply: Some("I am a model made by someone.".into()),
            returned_model: returned.map(str::to_owned),
            model_mismatch: returned.is_some_and(|r| r != model),
            repetition_warning: false,
            http_status: Some(if passed { 200 } else { 401 }),
            error_category: (!passed).then_some(ProbeErrorCategory::AuthInvalid),
            error_detail: (!passed).then(|| "invalid key".into()),
            suggested_protocol: None,
            active_probes: vec![ActiveProbeOutcome {
                capability: CapabilityKey::Tools,
                passed,
                latency_ms: 300,
                detail: None,
            }],
            response_headers: BTreeMap::from([("x-request-id".into(), "abc".into())]),
            request_url: Some("POST https://api.example.com/v1/chat/completions".into()),
            request_headers: BTreeMap::from([("content-type".into(), "application/json".into())]),
            request_body: Some(format!("{{\"model\":\"{model}\"}}")),
            response_body: Some(format!("{{\"id\":\"chatcmpl-1\",\"model\":\"{model}\"}}")),
        }
    }

    fn run_input(host: &str, results: Vec<ProbeModelResult>) -> InsertProbeRunInput {
        let passed = results
            .iter()
            .filter(|r| r.status == ProbeModelStatus::Passed)
            .count();
        InsertProbeRunInput {
            key_masked: Some("sk-abcd...wxyz".into()),
            models_total: results.len(),
            models_passed: passed,
            models_failed: results.len() - passed,
            profile: Some(ProbeProfile::Deep),
            custom_prompt: None,
            language: Some("zh-CN".into()),
            concurrency: Some(3),
            active_capabilities: vec![CapabilityKey::Tools, CapabilityKey::Vision],
            started_at: Some(Utc::now()),
            duration_ms: Some(1500),
            balance: Some(BalanceSnapshot {
                source: "newApi".into(),
                total_usd: Some(10.0),
                used_usd: Some(2.5),
                remaining_usd: Some(7.5),
                currency: "USD".into(),
                raw_text: None,
            }),
            results,
            ..InsertProbeRunInput::basic(
                host,
                format!("https://{host}/v1"),
                ProtocolKind::OpenAiChat,
            )
        }
    }

    #[test]
    fn detail_round_trips_every_field() {
        let store = Store::open_in_memory().unwrap();
        let saved = store
            .insert_probe_run(run_input(
                "relay.example.com",
                vec![
                    result("gpt-4o", true, Some("gpt-4o-mini")),
                    result("claude-sonnet-4-5", false, None),
                ],
            ))
            .unwrap();
        assert_eq!(saved.models_mismatch, 1);
        assert!(saved.has_details);

        let detail = store.get_probe_run_detail(&saved.id).unwrap().unwrap();
        assert_eq!(detail.run, saved);
        assert_eq!(detail.results.len(), 2);
        assert_eq!(detail.results[0].model_id, "gpt-4o");
        assert_eq!(
            detail.results[0].returned_model.as_deref(),
            Some("gpt-4o-mini")
        );
        assert_eq!(
            detail.results[0].full_reply.as_deref(),
            Some("I am a model made by someone.")
        );
        assert_eq!(detail.results[0].active_probes.len(), 1);
        assert_eq!(
            detail.results[1].error_detail.as_deref(),
            Some("invalid key")
        );
        assert_eq!(detail.balance.unwrap().remaining_usd, Some(7.5));
        assert_eq!(detail.run.profile, Some(ProbeProfile::Deep));
        assert_eq!(
            detail.run.active_capabilities,
            vec![CapabilityKey::Tools, CapabilityKey::Vision]
        );
        assert!(store.get_probe_run_detail("missing").unwrap().is_none());
    }

    #[test]
    fn query_filters_and_totals() {
        let store = Store::open_in_memory().unwrap();
        let a = store
            .insert_probe_run(run_input(
                "a.example.com",
                vec![result("gpt-4o", true, Some("gpt-4o-mini"))],
            ))
            .unwrap();
        let b = store
            .insert_probe_run(run_input(
                "b.example.com",
                vec![
                    result("deepseek-chat", true, None),
                    result("x_y", false, None),
                ],
            ))
            .unwrap();

        let all = store
            .query_probe_runs(&ProbeHistoryQuery::default())
            .unwrap();
        assert_eq!(all.total, 2);
        assert_eq!(all.items[0].id, b.id, "newest first");
        assert_eq!(all.stats.models_total, 3);
        assert_eq!(all.stats.models_mismatch, 1);

        let by_model = store
            .query_probe_runs(&ProbeHistoryQuery {
                search: Some("DEEPSEEK".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(by_model.items.len(), 1);
        assert_eq!(by_model.items[0].id, b.id);

        // `_` is a literal, not a LIKE wildcard.
        let literal = store
            .query_probe_runs(&ProbeHistoryQuery {
                search: Some("x_y".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(literal.total, 1);

        let mismatched = store
            .query_probe_runs(&ProbeHistoryQuery {
                outcome: ProbeHistoryOutcome::HasMismatch,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(mismatched.items[0].id, a.id);
        assert_eq!(mismatched.total, 1);

        let failed = store
            .query_probe_runs(&ProbeHistoryQuery {
                outcome: ProbeHistoryOutcome::HasFailed,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(failed.items[0].id, b.id);

        let passed = store
            .query_probe_runs(&ProbeHistoryQuery {
                outcome: ProbeHistoryOutcome::AllPassed,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(passed.items[0].id, a.id);

        let future = store
            .query_probe_runs(&ProbeHistoryQuery {
                since: Some(Utc::now() + chrono::Duration::hours(1)),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(future.total, 0);
        assert_eq!(future.stats, ProbeHistoryStats::default());

        let paged = store
            .query_probe_runs(&ProbeHistoryQuery {
                limit: Some(1),
                offset: Some(1),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(paged.total, 2);
        assert_eq!(paged.items.len(), 1);
        assert_eq!(paged.items[0].id, a.id);
    }

    #[test]
    fn pinning_survives_clear_and_delete_cascades() {
        let store = Store::open_in_memory().unwrap();
        let keep = store
            .insert_probe_run(run_input("a.example.com", vec![result("m", true, None)]))
            .unwrap();
        let gone = store
            .insert_probe_run(run_input("b.example.com", vec![result("m", true, None)]))
            .unwrap();
        assert!(store.set_probe_run_pinned(&keep.id, true).unwrap());
        assert!(!store.set_probe_run_pinned("missing", true).unwrap());

        let pinned = store
            .query_probe_runs(&ProbeHistoryQuery {
                pinned_only: true,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(pinned.items.len(), 1);
        assert!(pinned.items[0].pinned);

        assert_eq!(store.clear_probe_runs(false).unwrap(), 1);
        assert!(store.get_probe_run_detail(&gone.id).unwrap().is_none());
        let orphans: i64 = store
            .lock()
            .query_row(
                "SELECT COUNT(*) FROM probe_run_models WHERE run_id = ?1",
                params![&gone.id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(orphans, 0, "model rows must cascade with their run");

        assert!(store.delete_probe_run(&keep.id).unwrap());
        assert_eq!(store.list_probe_runs(None).unwrap().len(), 0);
    }

    #[test]
    fn retention_keeps_pinned_runs_and_the_newest_unpinned() {
        let store = Store::open_in_memory().unwrap();
        let pinned = store
            .insert_probe_run(run_input("pinned.example.com", vec![]))
            .unwrap();
        store.set_probe_run_pinned(&pinned.id, true).unwrap();
        for i in 0..5 {
            store
                .insert_probe_run(run_input(&format!("h{i}.example.com"), vec![]))
                .unwrap();
        }
        {
            let conn = store.lock();
            prune_unpinned(&conn, 2).unwrap();
        }
        let left = store.list_probe_runs(Some(50)).unwrap();
        let hosts: Vec<&str> = left.iter().map(|r| r.host.as_str()).collect();
        assert_eq!(left.len(), 3);
        assert!(hosts.contains(&"pinned.example.com"));
        assert!(hosts.contains(&"h4.example.com"));
        assert!(hosts.contains(&"h3.example.com"));
    }

    #[test]
    fn legacy_rows_fall_back_to_compact_summary() {
        let store = Store::open_in_memory().unwrap();
        let summary = serde_json::json!({
            "models": ["gpt-4o"],
            "results": [{
                "modelId": "gpt-4o", "protocol": "openaiChat", "status": "failed",
                "ttftMs": null, "totalMs": 50, "tokensPerSec": null,
                "httpStatus": 429, "errorCategory": "rateLimited"
            }]
        })
        .to_string();
        let saved = store
            .insert_probe_run(InsertProbeRunInput {
                models_total: 1,
                models_failed: 1,
                summary_json: summary,
                ..InsertProbeRunInput::basic(
                    "old.example.com",
                    "https://old.example.com",
                    ProtocolKind::OpenAiChat,
                )
            })
            .unwrap();
        assert!(!saved.has_details);
        let detail = store.get_probe_run_detail(&saved.id).unwrap().unwrap();
        assert_eq!(detail.results.len(), 1);
        assert_eq!(
            detail.results[0].error_category,
            Some(ProbeErrorCategory::RateLimited)
        );
        assert_eq!(detail.run.profile, None);
    }

    #[test]
    fn history_run_secret_persists_with_host_binding_and_never_leaks_in_summary() {
        let store = Store::open_in_memory().unwrap();
        let raw_key = "sk-f009historyTESTkey00000000000000000000b6bb";
        let mut input = run_input("tunnel.example.com", vec![result("qwen4", true, None)]);
        input.api_key = Some(SecretString::new(raw_key));
        input.key_masked = None; // should be auto-derived from api_key

        let saved = store.insert_probe_run(input).unwrap();
        assert!(saved.has_key);
        assert_eq!(saved.key_masked.as_deref(), Some("sk-f009...b6bb"));

        // Plaintext key must never appear in serialized summary or detail.
        let summary_json = serde_json::to_string(&saved).unwrap();
        assert!(!summary_json.contains(raw_key));
        let detail = store.get_probe_run_detail(&saved.id).unwrap().unwrap();
        assert!(detail.run.has_key);
        let detail_json = serde_json::to_string(&detail).unwrap();
        assert!(!detail_json.contains(raw_key));

        // Same host (any path / case) resolves secret; foreign hosts are rejected.
        assert_eq!(
            store
                .get_probe_run_secret_for(&saved.id, "https://TUNNEL.example.com/v1/chat")
                .unwrap()
                .unwrap()
                .expose(),
            raw_key
        );
        for foreign in [
            "https://evil.example.com/v1",
            "https://tunnel.example.com.evil.example/v1",
            "https://tunnel.example.com:8443/v1",
            "not a url",
        ] {
            assert!(
                store.get_probe_run_secret_for(&saved.id, foreign).is_err(),
                "{foreign} must not receive the history run's key"
            );
        }

        // Saving a preset from EndpointAuth::HistoryRun preserves key & enforces host binding.
        let preset_err = store.save_endpoint_preset(crate::store::SaveEndpointPresetInput {
            id: None,
            label: "Stolen".into(),
            base_url: "https://evil.example.com/v1".into(),
            raw_url_mode: false,
            protocol_hint: Some(ProtocolKind::OpenAiChat),
            vendor_hint: None,
            auth: crate::tester::EndpointAuth::HistoryRun {
                run_id: saved.id.clone(),
            },
        });
        assert!(preset_err.is_err());

        let preset = store
            .save_endpoint_preset(crate::store::SaveEndpointPresetInput {
                id: None,
                label: "Saved Tunnel".into(),
                base_url: "https://tunnel.example.com/v1".into(),
                raw_url_mode: false,
                protocol_hint: Some(ProtocolKind::OpenAiChat),
                vendor_hint: None,
                auth: crate::tester::EndpointAuth::HistoryRun {
                    run_id: saved.id.clone(),
                },
            })
            .unwrap();
        assert!(preset.has_key);
        assert_eq!(preset.key_masked.as_deref(), Some("sk-f009...b6bb"));
        assert_eq!(
            store
                .get_endpoint_preset_secret(&preset.id)
                .unwrap()
                .unwrap()
                .expose(),
            raw_key
        );

        // Promoting to a custom pool from EndpointAuth::HistoryRun imports key & enforces host binding.
        let pool_input = |base_url: &str, slug: &str| crate::types::PromotePresetToPoolInput {
            pool: crate::types::CreateCustomPoolInput {
                slug: slug.into(),
                display_name: "Tunnel Pool".into(),
                base_url: base_url.into(),
                protocol_preset: crate::types::CustomPoolProtocolPreset::OpenAiCompatible,
                openai_auth_scheme: None,
                anthropic_auth_scheme: None,
                openai_path_prefix: None,
                anthropic_messages_path: None,
                balance_mode: crate::types::CustomPoolBalanceMode::None,
                balance_path: None,
                liveness_mode: crate::types::CustomPoolLivenessMode::TrafficOnly,
                liveness_model: None,
                key_prefix_hint: None,
                scheduled_probe_interval_secs: None,
            },
            auth: crate::tester::EndpointAuth::HistoryRun {
                run_id: saved.id.clone(),
            },
            extra_api_keys: Vec::new(),
            key_label: None,
        };
        assert!(store
            .custom_pools_promote_from_preset(pool_input("https://evil.example.com", "evil-pool"))
            .is_err());
        let promoted = store
            .custom_pools_promote_from_preset(pool_input(
                "https://tunnel.example.com",
                "tunnel-pool",
            ))
            .unwrap();
        assert_eq!(promoted.imported_keys, 1);
    }
}
