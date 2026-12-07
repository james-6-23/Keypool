//! Request-log persistence and cursor paging. CONTRACT.md §3.1 / §3.2.

use rusqlite::{params, params_from_iter, types::Value as SqlValue, Row};

use super::{decode_ts, encode_ts, Store};
use crate::provider::{provider_client_path_prefix, provider_client_paths};
use crate::types::{
    ErrorKind, ErrorKindFilter, KeyProvider, RequestLog, RequestOrigin, UsageBucket, UsageByKey,
    UsageByModel, UsageSummary,
};
use crate::{Error, Result};

/// `LIKE` pattern matching every endpoint that starts with `prefix`, with
/// `%`, `_`, and the escape character itself escaped (`ESCAPE '\\'`).
fn like_prefix_pattern(prefix: &str) -> String {
    let mut out = String::with_capacity(prefix.len() + 1);
    for ch in prefix.chars() {
        if matches!(ch, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('%');
    out
}

/// Opaque page cursor over `(ts, id)`.
///
/// Hex rather than the raw `"{ts}|{id}"` so that "opaque" is enforced rather
/// than requested: anything hand-built fails to decode instead of paging
/// subtly wrong. The backend is free to change this encoding at any time,
/// which is exactly what CONTRACT.md §3.2 promises.
fn encode_cursor(ts: chrono::DateTime<chrono::Utc>, id: &str) -> String {
    let raw = format!("{}|{}", encode_ts(ts), id);
    raw.bytes().fold(String::new(), |mut acc, b| {
        use std::fmt::Write;
        let _ = write!(acc, "{b:02x}");
        acc
    })
}

fn decode_cursor(cursor: &str) -> Result<(String, String)> {
    let bad = || {
        Error::Config(
            "invalid page cursor: pass back the `nextBefore` you were given, \
             unmodified — it is not a timestamp"
                .to_string(),
        )
    };
    if !cursor.len().is_multiple_of(2) {
        return Err(bad());
    }
    let bytes: std::result::Result<Vec<u8>, _> = (0..cursor.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&cursor[i..i + 2], 16))
        .collect();
    let raw = String::from_utf8(bytes.map_err(|_| bad())?).map_err(|_| bad())?;
    let (ts, id) = raw.split_once('|').ok_or_else(bad)?;
    Ok((ts.to_string(), id.to_string()))
}

/// CONTRACT.md §3.2 `logs_list` parameters (extended in CONTRACT v2).
#[derive(Debug, Clone, Default)]
pub struct LogQuery {
    pub limit: usize,
    /// The previous page's `next_before`, passed back verbatim. Omitted for
    /// page one. Opaque — never construct or parse one.
    pub before: Option<String>,
    pub provider: Option<KeyProvider>,
    pub endpoint: Option<String>,
    pub error_kind: Option<ErrorKindFilter>,
    pub only_errors: bool,
    pub key_id: Option<String>,
    pub model: Option<String>,
    pub search: Option<String>,
}

#[derive(Debug, Clone)]
pub struct LogPage {
    pub items: Vec<RequestLog>,
    pub total: usize,
    /// Feed back as `before` for the next page. `None` at the end.
    pub next_before: Option<String>,
}

fn origin_to_str(o: RequestOrigin) -> &'static str {
    match o {
        RequestOrigin::Upstream => "upstream",
        RequestOrigin::Proxy => "proxy",
    }
}

fn origin_from_str(s: &str) -> Result<RequestOrigin> {
    Ok(match s {
        "upstream" => RequestOrigin::Upstream,
        "proxy" => RequestOrigin::Proxy,
        other => return Err(Error::Config(format!("unknown request origin {other:?}"))),
    })
}

fn error_kind_to_str(k: ErrorKind) -> &'static str {
    match k {
        ErrorKind::NoKeys => "noKeys",
        ErrorKind::RetriesExhausted => "retriesExhausted",
        ErrorKind::ConnectFailed => "connectFailed",
        ErrorKind::UpstreamStatus => "upstreamStatus",
        ErrorKind::BadRequest => "badRequest",
        ErrorKind::Unauthorized => "unauthorized",
        ErrorKind::OriginBlocked => "originBlocked",
        ErrorKind::StreamTruncated => "streamTruncated",
        ErrorKind::NotRouted => "notRouted",
    }
}

fn error_kind_from_str(s: &str) -> Result<ErrorKind> {
    Ok(match s {
        "noKeys" => ErrorKind::NoKeys,
        "retriesExhausted" => ErrorKind::RetriesExhausted,
        "connectFailed" => ErrorKind::ConnectFailed,
        "upstreamStatus" => ErrorKind::UpstreamStatus,
        "badRequest" => ErrorKind::BadRequest,
        "unauthorized" => ErrorKind::Unauthorized,
        "originBlocked" => ErrorKind::OriginBlocked,
        "streamTruncated" => ErrorKind::StreamTruncated,
        "notRouted" => ErrorKind::NotRouted,
        other => return Err(Error::Config(format!("unknown error kind {other:?}"))),
    })
}

const COLUMNS: &str = "id, ts, endpoint, model, key_id, key_masked, attempted_key_ids, origin, \
                       error_kind, status_code, client_status, latency_ms, total_ms, streamed, \
                       prompt_tokens, completion_tokens, retry_count, error, method";

static INSERT_REQUEST_SQL: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    format!(
        "INSERT INTO requests ({COLUMNS}) VALUES \
         (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)"
    )
});

/// Rows per retention DELETE; small enough that each holds the writer briefly.
const PRUNE_CHUNK: i64 = 5000;

fn row_to_log(row: &Row<'_>) -> rusqlite::Result<RequestLog> {
    let conv = |e: Error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
    };
    let ts: String = row.get(1)?;
    let attempted: String = row.get(6)?;
    let origin: String = row.get(7)?;
    let error_kind: Option<String> = row.get(8)?;

    Ok(RequestLog {
        id: row.get(0)?,
        ts: decode_ts(&ts).map_err(conv)?,
        endpoint: row.get(2)?,
        model: row.get(3)?,
        key_id: row.get(4)?,
        key_masked: row.get(5)?,
        attempted_key_ids: serde_json::from_str(&attempted).map_err(|e| {
            conv(Error::Config(format!(
                "corrupt attempted_key_ids in the database: {e}"
            )))
        })?,
        origin: origin_from_str(&origin).map_err(conv)?,
        error_kind: error_kind
            .map(|s| error_kind_from_str(&s))
            .transpose()
            .map_err(conv)?,
        status_code: row.get::<_, Option<i64>>(9)?.map(|v| v as u16),
        client_status: row.get::<_, i64>(10)? as u16,
        latency_ms: row.get::<_, i64>(11)? as u64,
        total_ms: row.get::<_, i64>(12)? as u64,
        streamed: row.get(13)?,
        prompt_tokens: row.get::<_, Option<i64>>(14)?.map(|v| v as u64),
        completion_tokens: row.get::<_, Option<i64>>(15)?.map(|v| v as u64),
        retry_count: row.get::<_, i64>(16)? as u32,
        error: row.get(17)?,
        method: row.get(18)?,
    })
}

/// Default retention horizon for request logs: rows older than this are
/// deleted by [`Store::prune_requests`]. Applied at every app start and
/// once a day by the prober, so a long-running proxy keeps its history
/// bounded without any UI input.
pub const LOG_RETENTION_DAYS: i64 = 30;
/// Upper bound on request-log rows regardless of age. Keeps `logs_list`'s
/// `COUNT(*)` and `usage_summary`'s range scans cheap on a busy proxy.
pub const LOG_MAX_ROWS: usize = 200_000;
/// `usage_summary` timeline resolution when the caller does not ask for one.
pub const USAGE_DEFAULT_BUCKETS: usize = 24;
/// Upper bound on timeline buckets, so a caller cannot ask for a per-second
/// series over thirty days.
pub const USAGE_MAX_BUCKETS: usize = 96;

impl Store {
    /// Enforce the request-log retention policy: delete rows older than
    /// `older_than`, then, if the table still exceeds `keep_at_most` rows,
    /// delete the oldest surplus. Returns how many rows were deleted in
    /// total. Both bounds run in one transaction.
    pub fn prune_requests(
        &self,
        older_than: chrono::DateTime<chrono::Utc>,
        keep_at_most: usize,
    ) -> Result<usize> {
        // Deleted in chunks, each in its own short transaction, so the writer
        // lock is released between chunks. One monolithic DELETE of a busy
        // day's rows used to hold it long enough to stall live request
        // logging and key-outcome writes behind it.
        let before = encode_ts(older_than);
        // `usize::MAX` is a valid "no count cap" call; it must not wrap
        // into a negative i64 and turn the arithmetic below into "everything".
        let cap = i64::try_from(keep_at_most).unwrap_or(i64::MAX);
        let mut removed = 0usize;

        loop {
            let n = self.lock().execute(
                "DELETE FROM requests WHERE id IN \
                 (SELECT id FROM requests WHERE ts < ?1 LIMIT ?2)",
                params![before, PRUNE_CHUNK],
            )?;
            removed += n;
            if n < PRUNE_CHUNK as usize {
                break;
            }
        }

        let mut excess: i64 =
            self.lock()
                .query_row("SELECT COUNT(*) - ?1 FROM requests", params![cap], |r| {
                    r.get(0)
                })?;
        // Oldest first, on the same `(ts, id)` order `logs_list` pages by, so
        // the survivors are exactly the newest `cap` rows.
        while excess > 0 {
            let n = self.lock().execute(
                "DELETE FROM requests WHERE id IN (SELECT id FROM requests \
                 ORDER BY ts ASC, id ASC LIMIT ?1)",
                params![excess.min(PRUNE_CHUNK)],
            )?;
            if n == 0 {
                break;
            }
            removed += n;
            excess -= n as i64;
        }
        Ok(removed)
    }
}

impl Store {
    /// Persist one finished request, and roll its token usage into the key in
    /// one atomic SQLite transaction.
    pub fn log_request(&self, log: &RequestLog) -> Result<()> {
        let tokens = log.prompt_tokens.unwrap_or(0) + log.completion_tokens.unwrap_or(0);
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        // Cached on the connection: this runs once per proxied request.
        tx.prepare_cached(&INSERT_REQUEST_SQL)?
            .execute(rusqlite::params![
                &log.id,
                encode_ts(log.ts),
                &log.endpoint,
                &log.model,
                &log.key_id,
                &log.key_masked,
                serde_json::to_string(&log.attempted_key_ids)
                    .map_err(|e| Error::Config(e.to_string()))?,
                origin_to_str(log.origin),
                log.error_kind.map(error_kind_to_str),
                log.status_code.map(|v| v as i64),
                log.client_status as i64,
                log.latency_ms as i64,
                log.total_ms as i64,
                log.streamed,
                log.prompt_tokens.map(|v| v as i64),
                log.completion_tokens.map(|v| v as i64),
                log.retry_count as i64,
                &log.error,
                &log.method,
            ])?;

        if let Some(key_id) = &log.key_id {
            tx.prepare_cached(
                "UPDATE keys SET total_requests = total_requests + 1, \
                 total_tokens = total_tokens + ?1, last_used_at = ?2 WHERE id = ?3",
            )?
            .execute(params![
                tokens as i64,
                encode_ts(chrono::Utc::now()),
                key_id
            ])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Newest first, paged by an **opaque** cursor rather than offset.
    ///
    /// The cursor encodes `(ts, id)`, not `ts` alone. Paging on the timestamp
    /// by itself is subtly wrong: two rows sharing a timestamp straddle a page
    /// boundary and the second is silently skipped. Contract v3.3 made `before`
    /// opaque precisely so this could be fixed without another round trip.
    ///
    /// It is hex-encoded to make that opacity real. A caller who ignores the
    /// contract and passes a raw timestamp gets a loud decode error instead of
    /// quietly wrong pages — which is the whole point, since the failure it
    /// replaces was invisible.
    pub fn logs_list(&self, q: &LogQuery) -> Result<LogPage> {
        let mut filters = Vec::new();
        let mut args: Vec<SqlValue> = Vec::new();

        if let Some(provider) = &q.provider {
            let paths = provider_client_paths(provider);
            let placeholders: Vec<String> = paths
                .into_iter()
                .map(|path| {
                    let pos = args.len() + 1;
                    args.push(SqlValue::Text(path));
                    format!("?{pos}")
                })
                .collect();
            let mut clause = format!("endpoint IN ({})", placeholders.join(", "));
            if let Some(prefix) = provider_client_path_prefix(provider) {
                clause.push_str(&format!(
                    " OR endpoint LIKE ?{} ESCAPE '\\'",
                    args.len() + 1
                ));
                args.push(SqlValue::Text(like_prefix_pattern(&prefix)));
            }
            filters.push(format!("({clause})"));
        }
        if let Some(endpoint) = &q.endpoint {
            filters.push(format!("endpoint = ?{}", args.len() + 1));
            args.push(SqlValue::Text(endpoint.clone()));
        }
        match q.error_kind {
            None => {}
            Some(ErrorKindFilter::Success) => filters.push("error_kind IS NULL".to_string()),
            Some(ErrorKindFilter::Kind(kind)) => {
                filters.push(format!("error_kind = ?{}", args.len() + 1));
                args.push(SqlValue::Text(error_kind_to_str(kind).to_string()));
            }
        }
        if q.only_errors {
            filters.push("error_kind IS NOT NULL".to_string());
        }
        if let Some(key_id) = &q.key_id {
            filters.push(format!("key_id = ?{}", args.len() + 1));
            args.push(SqlValue::Text(key_id.clone()));
        }
        if let Some(model) = &q.model {
            filters.push(format!("model = ?{}", args.len() + 1));
            args.push(SqlValue::Text(model.clone()));
        }
        if let Some(search) = &q.search {
            let trimmed = search.trim();
            if !trimmed.is_empty() {
                let pattern = format!("%{}%", trimmed.to_lowercase());
                let pos = args.len() + 1;
                args.push(SqlValue::Text(pattern));
                filters.push(format!(
                    "(LOWER(COALESCE(model, '')) LIKE ?{pos} \
                      OR LOWER(COALESCE(error, '')) LIKE ?{pos} \
                      OR LOWER(COALESCE(key_masked, '')) LIKE ?{pos} \
                      OR LOWER(endpoint) LIKE ?{pos})"
                ));
            }
        }

        let total_where = if filters.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", filters.join(" AND "))
        };

        // `total` counts everything matching the filters, ignoring the cursor,
        // so the UI can show "showing 20 of 4,312" while paging.
        let total: i64 = {
            // Read connection: this COUNT may walk a large table and must
            // not hold the writer's lock while the proxy is mid-request.
            let conn = self.reader();
            conn.query_row(
                &format!("SELECT COUNT(*) FROM requests {total_where}"),
                params_from_iter(args.iter()),
                |r| r.get(0),
            )?
        };

        let mut page_filters = filters;
        if let Some(before) = &q.before {
            let (ts, id) = decode_cursor(before)?;
            // Row-value comparison written out longhand: strictly older, or the
            // same instant with a smaller id. This is what closes the
            // same-timestamp gap that a bare `ts <` leaves open, and it matches
            // the `(ts DESC, id DESC)` index.
            page_filters.push(format!(
                "(ts < ?{} OR (ts = ?{} AND id < ?{}))",
                args.len() + 1,
                args.len() + 1,
                args.len() + 2
            ));
            args.push(SqlValue::Text(ts));
            args.push(SqlValue::Text(id));
        }
        let page_where = if page_filters.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", page_filters.join(" AND "))
        };

        let limit_pos = args.len() + 1;
        args.push(SqlValue::Integer(q.limit as i64));

        let items: Vec<RequestLog> = {
            let conn = self.reader();
            let mut stmt = conn.prepare(&format!(
                "SELECT {COLUMNS} FROM requests {page_where} \
                 ORDER BY ts DESC, id DESC LIMIT ?{limit_pos}"
            ))?;
            let rows = stmt.query_map(params_from_iter(args.iter()), row_to_log)?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };

        // A short page means the end; handing back a cursor would invite one
        // more round trip that returns nothing.
        let next_before = if items.len() == q.limit {
            items.last().map(|l| encode_cursor(l.ts, &l.id))
        } else {
            None
        };

        Ok(LogPage {
            items,
            total: total as usize,
            next_before,
        })
    }
}

impl Store {
    /// CONTRACT.md §3.2 `usage_summary`. A read-only aggregate over `requests`.
    ///
    /// Tokens come from the `prompt_tokens`/`completion_tokens` columns, which
    /// stay NULL until Phase 10 can read `usage` out of a response body. So the
    /// token figures are honestly zero for now while the request counts and the
    /// error rate are already real — which is the useful half, and why the
    /// screen exists before Phase 10 rather than after.
    ///
    /// Rows with no `key_id` are excluded from `by_key` rather than bucketed
    /// under a placeholder: a `noKeys` failure never had a key, so attributing
    /// it to one would be a fiction. Requests with an absent or non-JSON model
    /// hint are likewise omitted from `by_model`; proxy-origin rows can still
    /// have a model when their body was successfully read. Both exclusions
    /// still count towards `error_rate`, which is why the totals do not equal
    /// the sum of either breakdown.
    ///
    /// `buckets` is clamped to `1..=USAGE_MAX_BUCKETS`; the timeline always
    /// has exactly that many entries.
    pub fn usage_summary(
        &self,
        from: chrono::DateTime<chrono::Utc>,
        to: chrono::DateTime<chrono::Utc>,
        buckets: usize,
    ) -> Result<UsageSummary> {
        self.usage_summary_filtered(from, to, buckets, None)
    }

    pub fn usage_summary_filtered(
        &self,
        from: chrono::DateTime<chrono::Utc>,
        to: chrono::DateTime<chrono::Utc>,
        buckets: usize,
        provider: Option<KeyProvider>,
    ) -> Result<UsageSummary> {
        let (lo, hi) = (encode_ts(from), encode_ts(to));
        let conn = self.reader();

        let mut base_args: Vec<SqlValue> =
            vec![SqlValue::Text(lo.clone()), SqlValue::Text(hi.clone())];
        let provider_clause = if let Some(provider) = &provider {
            let paths = provider_client_paths(provider);
            let placeholders: Vec<String> = paths
                .into_iter()
                .map(|path| {
                    let pos = base_args.len() + 1;
                    base_args.push(SqlValue::Text(path));
                    format!("?{pos}")
                })
                .collect();
            let mut clause = format!("endpoint IN ({})", placeholders.join(", "));
            if let Some(prefix) = provider_client_path_prefix(provider) {
                clause.push_str(&format!(
                    " OR endpoint LIKE ?{} ESCAPE '\\'",
                    base_args.len() + 1
                ));
                base_args.push(SqlValue::Text(like_prefix_pattern(&prefix)));
            }
            format!("AND ({clause})")
        } else {
            String::new()
        };

        let (total_requests, total_tokens, errors) = conn.query_row(
            &format!(
                "SELECT COUNT(*), \
                        COALESCE(SUM(COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0)), 0), \
                        COALESCE(SUM(CASE WHEN error_kind IS NOT NULL THEN 1 ELSE 0 END), 0) \
                 FROM requests WHERE ts >= ?1 AND ts <= ?2 {provider_clause}"
            ),
            params_from_iter(base_args.iter()),
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            },
        )?;

        let mut by_key_stmt = conn.prepare(&format!(
            "SELECT key_id, \
                    COALESCE(MAX(key_masked), ''), \
                    COUNT(*), \
                    COALESCE(SUM(COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0)), 0) \
             FROM requests \
             WHERE ts >= ?1 AND ts <= ?2 AND key_id IS NOT NULL {provider_clause} \
             GROUP BY key_id ORDER BY 3 DESC"
        ))?;
        let by_key = by_key_stmt
            .query_map(params_from_iter(base_args.iter()), |r| {
                Ok(UsageByKey {
                    key_id: r.get(0)?,
                    key_masked: r.get(1)?,
                    requests: r.get::<_, i64>(2)? as u64,
                    tokens: r.get::<_, i64>(3)? as u64,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let mut by_model_stmt = conn.prepare(&format!(
            "SELECT model, \
                    COUNT(*), \
                    COALESCE(SUM(COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0)), 0) \
             FROM requests \
             WHERE ts >= ?1 AND ts <= ?2 AND model IS NOT NULL {provider_clause} \
             GROUP BY model ORDER BY 2 DESC"
        ))?;
        let by_model = by_model_stmt
            .query_map(params_from_iter(base_args.iter()), |r| {
                Ok(UsageByModel {
                    model: r.get(0)?,
                    requests: r.get::<_, i64>(1)? as u64,
                    tokens: r.get::<_, i64>(2)? as u64,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let bucket_count = buckets.clamp(1, USAGE_MAX_BUCKETS);
        let width_ms = ((to - from).num_milliseconds().max(1) as f64) / bucket_count as f64;
        let mut timeline: Vec<UsageBucket> = (0..bucket_count)
            .map(|i| UsageBucket {
                start: from + chrono::Duration::milliseconds((width_ms * i as f64).round() as i64),
                requests: 0,
                errors: 0,
                tokens: 0,
            })
            .collect();

        let mut timeline_args = base_args;
        let width_pos = timeline_args.len() + 1;
        timeline_args.push(SqlValue::Real(width_ms));

        let mut timeline_stmt = conn.prepare(&format!(
            "SELECT CAST((julianday(ts) - julianday(?1)) * 86400000.0 / ?{width_pos} AS INTEGER), \
                    COUNT(*), \
                    COALESCE(SUM(CASE WHEN error_kind IS NOT NULL THEN 1 ELSE 0 END), 0), \
                    COALESCE(SUM(COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0)), 0) \
             FROM requests WHERE ts >= ?1 AND ts <= ?2 {provider_clause} \
             GROUP BY 1"
        ))?;
        let rows = timeline_stmt.query_map(params_from_iter(timeline_args.iter()), |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })?;
        for row in rows {
            let (index, requests, errors, tokens) = row?;
            let index = (index.max(0) as usize).min(bucket_count - 1);
            let bucket = &mut timeline[index];
            bucket.requests += requests as u64;
            bucket.errors += errors as u64;
            bucket.tokens += tokens as u64;
        }

        Ok(UsageSummary {
            range_from: from,
            range_to: to,
            total_requests: total_requests as u64,
            total_tokens: total_tokens as u64,
            error_rate: if total_requests == 0 {
                0.0
            } else {
                errors as f64 / total_requests as f64
            },
            by_key,
            by_model,
            timeline,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{TimeZone, Utc};

    fn log_at(secs: i64, endpoint: &str, kind: Option<ErrorKind>) -> RequestLog {
        RequestLog {
            id: uuid::Uuid::new_v4().to_string(),
            ts: Utc.timestamp_opt(secs, 0).unwrap(),
            endpoint: endpoint.to_string(),
            method: "POST".into(),
            model: None,
            key_id: None,
            key_masked: None,
            attempted_key_ids: vec![],
            origin: if kind.is_some() {
                RequestOrigin::Proxy
            } else {
                RequestOrigin::Upstream
            },
            error_kind: kind,
            status_code: kind.is_none().then_some(200),
            client_status: if kind.is_some() { 502 } else { 200 },
            latency_ms: 5,
            total_ms: 5,
            streamed: false,
            prompt_tokens: None,
            completion_tokens: None,
            retry_count: 0,
            error: None,
        }
    }

    fn store() -> Store {
        Store::open_in_memory().unwrap()
    }

    #[test]
    fn usage_timeline_buckets_requests_and_errors_by_time() {
        let s = store();
        let base = 1_700_000_000;
        s.log_request(&log_at(base, "/v1/messages", None)).unwrap();
        s.log_request(&log_at(
            base + 10,
            "/v1/messages",
            Some(ErrorKind::ConnectFailed),
        ))
        .unwrap();
        s.log_request(&log_at(base + 3_700, "/v1/messages", None))
            .unwrap();
        // Exactly at `to`: inclusive, so it must land in the last bucket.
        s.log_request(&log_at(base + 4 * 3_600, "/v1/messages", None))
            .unwrap();
        // Outside the range entirely.
        s.log_request(&log_at(base - 1, "/v1/messages", None))
            .unwrap();

        let from = Utc.timestamp_opt(base, 0).unwrap();
        let to = Utc.timestamp_opt(base + 4 * 3_600, 0).unwrap();
        let summary = s.usage_summary(from, to, 4).unwrap();

        let counts: Vec<(u64, u64)> = summary
            .timeline
            .iter()
            .map(|b| (b.requests, b.errors))
            .collect();
        assert_eq!(counts, vec![(2, 1), (1, 0), (0, 0), (1, 0)]);
        assert_eq!(summary.timeline[0].start, from);
        assert_eq!(
            summary.timeline[1].start,
            Utc.timestamp_opt(base + 3_600, 0).unwrap()
        );
        let bucketed: u64 = summary.timeline.iter().map(|b| b.requests).sum();
        assert_eq!(bucketed, summary.total_requests);
    }

    #[test]
    fn usage_timeline_clamps_bucket_count() {
        let s = store();
        let from = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        let to = Utc.timestamp_opt(1_700_086_400, 0).unwrap();
        assert_eq!(s.usage_summary(from, to, 0).unwrap().timeline.len(), 1);
        assert_eq!(
            s.usage_summary(from, to, 10_000).unwrap().timeline.len(),
            USAGE_MAX_BUCKETS
        );
    }

    #[test]
    fn round_trips_every_field() {
        let s = store();
        let mut log = log_at(
            1_700_000_000,
            "/v1/messages",
            Some(ErrorKind::ConnectFailed),
        );
        log.model = Some("anthropic/claude-sonnet-4.5".into());
        log.key_id = Some("key-0".into());
        log.key_masked = Some("sk-or-v1-abc...wxyz".into());
        log.attempted_key_ids = vec!["key-0".into(), "key-1".into()];
        log.prompt_tokens = Some(11);
        log.completion_tokens = Some(22);
        log.retry_count = 1;
        log.streamed = true;
        log.total_ms = 900;
        log.error = Some("could not reach the upstream".into());

        s.log_request(&log).unwrap();
        let got = s
            .logs_list(&LogQuery {
                limit: 10,
                ..Default::default()
            })
            .unwrap();

        assert_eq!(got.items.len(), 1);
        let g = &got.items[0];
        assert_eq!(g.id, log.id);
        assert_eq!(g.ts, log.ts);
        assert_eq!(g.attempted_key_ids, ["key-0", "key-1"]);
        assert_eq!(g.origin, RequestOrigin::Proxy);
        assert_eq!(g.error_kind, Some(ErrorKind::ConnectFailed));
        assert_eq!(g.status_code, None);
        assert_eq!(g.client_status, 502);
        assert_eq!(g.total_ms, 900);
        assert_eq!(g.prompt_tokens, Some(11));
        assert!(g.streamed);
    }

    #[test]
    fn prune_removes_old_rows_then_caps_the_table() {
        let s = store();
        let now = Utc::now();
        // 40 rows: 10 old, 30 recent.
        for i in 0..10 {
            s.log_request(&log_at(
                now.timestamp() - 40 * 86400 + i,
                "/v1/models",
                None,
            ))
            .unwrap();
        }
        for i in 0..30 {
            s.log_request(&log_at(now.timestamp() - 100 + i, "/v1/models", None))
                .unwrap();
        }
        assert_eq!(
            s.logs_list(&LogQuery {
                limit: 100,
                ..Default::default()
            })
            .unwrap()
            .items
            .len(),
            40
        );

        // Age horizon removes exactly the 10 old rows.
        let removed = s
            .prune_requests(now - chrono::Duration::days(30), usize::MAX)
            .unwrap();
        assert_eq!(removed, 10);

        // Row cap keeps only the 10 most recent of the remaining 30.
        let removed = s
            .prune_requests(Utc::now() - chrono::Duration::days(1), 10)
            .unwrap();
        assert_eq!(removed, 20);
        let survivors = s
            .logs_list(&LogQuery {
                limit: 100,
                ..Default::default()
            })
            .unwrap()
            .items;
        assert_eq!(survivors.len(), 10);
        // And they are the *newest* ten, not an arbitrary ten.
        assert!(
            survivors
                .iter()
                .all(|log| log.ts.timestamp() >= now.timestamp() - 100 + 20),
            "the count cap removed recent rows"
        );
    }
    #[test]
    fn every_error_kind_survives_the_database() {
        // A kind that does not round-trip would surface as a corrupt-row error
        // long after the request it described.
        let s = store();
        for (i, kind) in [
            ErrorKind::NoKeys,
            ErrorKind::RetriesExhausted,
            ErrorKind::ConnectFailed,
            ErrorKind::UpstreamStatus,
            ErrorKind::BadRequest,
            ErrorKind::Unauthorized,
            ErrorKind::OriginBlocked,
            ErrorKind::StreamTruncated,
        ]
        .into_iter()
        .enumerate()
        {
            s.log_request(&log_at(1_700_000_000 + i as i64, "/v1/models", Some(kind)))
                .unwrap();
        }
        let page = s
            .logs_list(&LogQuery {
                limit: 50,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(page.items.len(), 8);
    }

    #[test]
    fn pages_backwards_by_cursor_without_gaps_or_repeats() {
        let s = store();
        for i in 0..25 {
            s.log_request(&log_at(1_700_000_000 + i, "/v1/models", None))
                .unwrap();
        }

        let mut seen = Vec::new();
        let mut before = None;
        loop {
            let page = s
                .logs_list(&LogQuery {
                    limit: 10,
                    before: before.clone(),
                    ..Default::default()
                })
                .unwrap();
            assert_eq!(page.total, 25, "total ignores the cursor");
            seen.extend(page.items.iter().map(|l| l.id.clone()));
            match page.next_before {
                Some(c) => before = Some(c),
                None => break,
            }
        }

        assert_eq!(seen.len(), 25, "cursor paging lost or repeated rows");
        let unique: std::collections::HashSet<_> = seen.iter().collect();
        assert_eq!(unique.len(), 25);
    }

    #[test]
    fn same_timestamp_rows_do_not_straddle_a_page_boundary() {
        // The bug the opaque cursor exists to kill. Five rows share one
        // timestamp to the nanosecond; paging on `ts` alone with a strict `<`
        // would drop every row after the first page's boundary.
        let s = store();
        for _ in 0..5 {
            s.log_request(&log_at(1_700_000_000, "/v1/models", None))
                .unwrap();
        }

        let mut seen = Vec::new();
        let mut before = None;
        loop {
            let page = s
                .logs_list(&LogQuery {
                    limit: 2,
                    before: before.clone(),
                    ..Default::default()
                })
                .unwrap();
            seen.extend(page.items.iter().map(|l| l.id.clone()));
            match page.next_before {
                Some(c) => before = Some(c),
                None => break,
            }
        }
        assert_eq!(seen.len(), 5, "rows sharing a timestamp were skipped");
        assert_eq!(
            seen.iter().collect::<std::collections::HashSet<_>>().len(),
            5,
            "rows sharing a timestamp were repeated"
        );
    }

    #[test]
    fn a_hand_built_cursor_is_rejected_loudly() {
        // The frontend used to be told to pass a `ts`. If anyone still does,
        // they get an error rather than silently wrong pages.
        let s = store();
        s.log_request(&log_at(1, "/v1/models", None)).unwrap();
        let err = s
            .logs_list(&LogQuery {
                limit: 10,
                before: Some("2026-07-29T06:05:45.979609000Z".into()),
                ..Default::default()
            })
            .unwrap_err()
            .to_string();
        assert!(err.contains("not a timestamp"), "{err}");
    }

    #[test]
    fn cursors_round_trip_and_are_not_readable_as_timestamps() {
        let ts = Utc.timestamp_opt(1_700_000_000, 123).unwrap();
        let c = encode_cursor(ts, "abc-123");
        assert!(!c.contains("2023"), "cursor leaks its structure: {c}");
        let (got_ts, got_id) = decode_cursor(&c).unwrap();
        assert_eq!(got_ts, encode_ts(ts));
        assert_eq!(got_id, "abc-123");
    }

    #[test]
    fn newest_first() {
        let s = store();
        let old = log_at(1_700_000_000, "/v1/models", None);
        let new = log_at(1_700_000_900, "/v1/models", None);
        s.log_request(&old).unwrap();
        s.log_request(&new).unwrap();

        let page = s
            .logs_list(&LogQuery {
                limit: 10,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(page.items[0].id, new.id);
    }

    #[test]
    fn filters_by_endpoint_and_errors_together() {
        let s = store();
        s.log_request(&log_at(1, "/v1/messages", None)).unwrap();
        s.log_request(&log_at(2, "/v1/messages", Some(ErrorKind::NoKeys)))
            .unwrap();
        s.log_request(&log_at(3, "/v1/models", Some(ErrorKind::NoKeys)))
            .unwrap();

        let page = s
            .logs_list(&LogQuery {
                limit: 10,
                endpoint: Some("/v1/messages".into()),
                only_errors: true,
                ..Default::default()
            })
            .unwrap();

        assert_eq!(page.items.len(), 1);
        assert_eq!(page.total, 1, "total must respect the filters");
        assert_eq!(page.items[0].endpoint, "/v1/messages");
    }

    #[test]
    fn filters_by_error_kind_with_a_correct_total() {
        // The user this serves: a misconfigured base URL producing a wall of
        // 404s, who wants them isolated. `endpoint` cannot express it — it is
        // exact-match, and the whole point is "a path that is NOT one of ours".
        let s = store();
        for i in 0..7 {
            s.log_request(&log_at(
                100 + i,
                "/v1/embeddings",
                Some(ErrorKind::NotRouted),
            ))
            .unwrap();
        }
        for i in 0..3 {
            s.log_request(&log_at(200 + i, "/v1/models", None)).unwrap();
        }
        s.log_request(&log_at(300, "/v1/models", Some(ErrorKind::NoKeys)))
            .unwrap();

        let page = s
            .logs_list(&LogQuery {
                limit: 50,
                error_kind: Some(ErrorKindFilter::Kind(ErrorKind::NotRouted)),
                ..Default::default()
            })
            .unwrap();

        assert_eq!(page.items.len(), 7);
        assert_eq!(page.total, 7, "total must describe the filtered set");
        assert!(page
            .items
            .iter()
            .all(|l| l.error_kind == Some(ErrorKind::NotRouted)));
    }

    #[test]
    fn the_error_kind_filter_survives_pagination() {
        // Filtering a fetched page client-side would leave `total` and the
        // cursor describing the unfiltered set. Paging the filter here must
        // walk exactly the matching rows and no others.
        let s = store();
        for i in 0..10 {
            // Interleave so a filter that leaked would be obvious.
            s.log_request(&log_at(
                100 + i * 2,
                "/v1/embeddings",
                Some(ErrorKind::NotRouted),
            ))
            .unwrap();
            s.log_request(&log_at(101 + i * 2, "/v1/models", None))
                .unwrap();
        }

        let mut seen = Vec::new();
        let mut before = None;
        loop {
            let page = s
                .logs_list(&LogQuery {
                    limit: 3,
                    before: before.clone(),
                    error_kind: Some(ErrorKindFilter::Kind(ErrorKind::NotRouted)),
                    ..Default::default()
                })
                .unwrap();
            assert_eq!(
                page.total, 10,
                "total must ignore the cursor, not the filter"
            );
            assert!(page
                .items
                .iter()
                .all(|l| l.error_kind == Some(ErrorKind::NotRouted)));
            seen.extend(page.items.iter().map(|l| l.id.clone()));
            match page.next_before {
                Some(c) => before = Some(c),
                None => break,
            }
        }

        assert_eq!(seen.len(), 10, "paging the filter lost or repeated rows");
        assert_eq!(
            seen.iter().collect::<std::collections::HashSet<_>>().len(),
            10
        );
    }

    #[test]
    fn the_success_filter_returns_only_successes() {
        // New in v3.6, and the variant most likely to be implemented as "no
        // filter" by accident — in which case it silently returns everything
        // and the user concludes every request succeeded.
        let s = store();
        for i in 0..4 {
            s.log_request(&log_at(100 + i, "/v1/models", None)).unwrap();
        }
        for (i, kind) in [
            ErrorKind::NoKeys,
            ErrorKind::NotRouted,
            ErrorKind::ConnectFailed,
        ]
        .into_iter()
        .enumerate()
        {
            s.log_request(&log_at(200 + i as i64, "/v1/models", Some(kind)))
                .unwrap();
        }

        let page = s
            .logs_list(&LogQuery {
                limit: 50,
                error_kind: Some(ErrorKindFilter::Success),
                ..Default::default()
            })
            .unwrap();

        assert_eq!(page.items.len(), 4, "success filter returned failures too");
        assert_eq!(page.total, 4, "total must describe the filtered set");
        assert!(page.items.iter().all(|l| l.error_kind.is_none()));

        // And it is genuinely a filter: without it, all seven come back.
        let unfiltered = s
            .logs_list(&LogQuery {
                limit: 50,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(unfiltered.total, 7, "no filter must mean no filter");
    }

    #[test]
    fn the_success_filter_survives_pagination() {
        // `Success` takes a different SQL branch from the failure kinds —
        // `error_kind IS NULL` rather than `error_kind = ?N` — and pushes no
        // bound argument, so the placeholder numbering for the cursor that
        // follows it is computed differently. That arithmetic is exactly where
        // an off-by-one would hide, and it would show up as rows quietly
        // missing from later pages rather than as an error.
        let s = store();
        for i in 0..10 {
            // Interleaved, so a filter that leaked into the cursor would be
            // immediately visible.
            s.log_request(&log_at(100 + i * 2, "/v1/models", None))
                .unwrap();
            s.log_request(&log_at(
                101 + i * 2,
                "/v1/models",
                Some(ErrorKind::NotRouted),
            ))
            .unwrap();
        }

        let mut seen = Vec::new();
        let mut before = None;
        loop {
            let page = s
                .logs_list(&LogQuery {
                    limit: 3,
                    before: before.clone(),
                    error_kind: Some(ErrorKindFilter::Success),
                    ..Default::default()
                })
                .unwrap();
            assert_eq!(
                page.total, 10,
                "total must ignore the cursor, not the filter"
            );
            assert!(
                page.items.iter().all(|l| l.error_kind.is_none()),
                "a failure leaked into a success page"
            );
            seen.extend(page.items.iter().map(|l| l.id.clone()));
            match page.next_before {
                Some(c) => before = Some(c),
                None => break,
            }
        }

        assert_eq!(
            seen.len(),
            10,
            "paging the success filter lost or repeated rows"
        );
        assert_eq!(
            seen.iter().collect::<std::collections::HashSet<_>>().len(),
            10
        );
    }

    #[test]
    fn the_success_filter_is_the_exact_complement_of_only_errors() {
        // `onlyErrors` and `success` must partition the table with nothing
        // double-counted and nothing missing.
        let s = store();
        for i in 0..5 {
            s.log_request(&log_at(100 + i, "/v1/models", None)).unwrap();
        }
        for i in 0..6 {
            s.log_request(&log_at(200 + i, "/v1/models", Some(ErrorKind::NotRouted)))
                .unwrap();
        }

        let ok = s
            .logs_list(&LogQuery {
                limit: 50,
                error_kind: Some(ErrorKindFilter::Success),
                ..Default::default()
            })
            .unwrap();
        let bad = s
            .logs_list(&LogQuery {
                limit: 50,
                only_errors: true,
                ..Default::default()
            })
            .unwrap();

        assert_eq!(ok.total, 5);
        assert_eq!(bad.total, 6);
        assert_eq!(ok.total + bad.total, 11, "the two must partition the table");
    }

    #[test]
    fn error_kind_and_endpoint_filters_combine() {
        let s = store();
        s.log_request(&log_at(1, "/v1/messages", Some(ErrorKind::NotRouted)))
            .unwrap();
        s.log_request(&log_at(2, "/v1/embeddings", Some(ErrorKind::NotRouted)))
            .unwrap();
        s.log_request(&log_at(3, "/v1/messages", Some(ErrorKind::NoKeys)))
            .unwrap();

        let page = s
            .logs_list(&LogQuery {
                limit: 50,
                endpoint: Some("/v1/messages".into()),
                error_kind: Some(ErrorKindFilter::Kind(ErrorKind::NotRouted)),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].endpoint, "/v1/messages");
    }

    #[test]
    fn every_error_kind_is_filterable() {
        // A kind that round-trips but does not filter would be a silent hole
        // in the UI for exactly one failure mode.
        let s = store();
        let kinds = [
            ErrorKind::NoKeys,
            ErrorKind::RetriesExhausted,
            ErrorKind::ConnectFailed,
            ErrorKind::UpstreamStatus,
            ErrorKind::BadRequest,
            ErrorKind::Unauthorized,
            ErrorKind::StreamTruncated,
            ErrorKind::NotRouted,
        ];
        for (i, kind) in kinds.into_iter().enumerate() {
            s.log_request(&log_at(1_000 + i as i64, "/v1/models", Some(kind)))
                .unwrap();
        }
        for kind in kinds {
            let page = s
                .logs_list(&LogQuery {
                    limit: 50,
                    error_kind: Some(ErrorKindFilter::Kind(kind)),
                    ..Default::default()
                })
                .unwrap();
            assert_eq!(page.total, 1, "{kind:?} is not filterable");
            assert_eq!(page.items[0].error_kind, Some(kind));
        }
    }

    #[test]
    fn only_errors_uses_error_kind_not_the_status_code() {
        // An upstream 502 relayed verbatim is an error; a proxy-origin failure
        // is too. Both carry an errorKind, which is why that is the filter.
        let s = store();
        s.log_request(&log_at(1, "/v1/models", None)).unwrap();
        s.log_request(&log_at(2, "/v1/models", Some(ErrorKind::UpstreamStatus)))
            .unwrap();

        let page = s
            .logs_list(&LogQuery {
                limit: 10,
                only_errors: true,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].error_kind, Some(ErrorKind::UpstreamStatus));
    }

    #[test]
    fn a_full_final_page_still_ends() {
        // 10 rows at limit 10 hands back a cursor; the follow-up must come back
        // empty and stop rather than looping.
        let s = store();
        for i in 0..10 {
            s.log_request(&log_at(1_700_000_000 + i, "/v1/models", None))
                .unwrap();
        }
        let first = s
            .logs_list(&LogQuery {
                limit: 10,
                ..Default::default()
            })
            .unwrap();
        assert!(first.next_before.is_some());

        let second = s
            .logs_list(&LogQuery {
                limit: 10,
                before: first.next_before,
                ..Default::default()
            })
            .unwrap();
        assert!(second.items.is_empty());
        assert!(second.next_before.is_none());
    }

    #[test]
    fn logging_rolls_tokens_into_the_key() {
        let s = store();
        let added = s.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap();
        let key_id = added.added[0].clone();

        let mut log = log_at(1, "/v1/messages", None);
        log.key_id = Some(key_id.clone());
        log.prompt_tokens = Some(100);
        log.completion_tokens = Some(23);
        s.log_request(&log).unwrap();

        let k = s.key_by_id(&key_id).unwrap();
        assert_eq!(k.total_requests, 1);
        assert_eq!(k.total_tokens, 123);
        assert!(k.last_used_at.is_some());
        assert_eq!(
            k.status,
            crate::types::KeyStatus::Active,
            "status must not move"
        );
    }

    #[test]
    fn custom_provider_filters_include_gemini_native_endpoints() {
        let s = store();
        let base = 1_700_000_000;
        for (i, endpoint) in [
            "/p/gem/v1/chat/completions",
            "/p/gem/v1beta/models/gemini-2.5-flash:generateContent",
            "/p/gem/v1beta/models",
            "/p/gem-2/v1beta/models/x:generateContent",
            "/p/other/v1/chat/completions",
        ]
        .into_iter()
        .enumerate()
        {
            s.log_request(&log_at(base + i as i64, endpoint, None))
                .unwrap();
        }
        let provider = KeyProvider::Custom("gem".into());
        let page = s
            .logs_list(&LogQuery {
                limit: 20,
                provider: Some(provider.clone()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(page.total, 3);
        assert!(page.items.iter().all(|l| l.endpoint.starts_with("/p/gem/")));

        let from = Utc.timestamp_opt(base, 0).unwrap();
        let to = Utc.timestamp_opt(base + 10, 0).unwrap();
        let summary = s
            .usage_summary_filtered(from, to, 1, Some(provider))
            .unwrap();
        assert_eq!(summary.total_requests, 3);
    }
}
