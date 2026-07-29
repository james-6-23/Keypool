//! Request-log persistence and cursor paging. CONTRACT.md §3.1 / §3.2.

use rusqlite::{params_from_iter, types::Value as SqlValue, Row};

use super::{decode_ts, encode_ts, Store};
use crate::types::{ErrorKind, RequestLog, RequestOrigin};
use crate::{Error, Result};

/// CONTRACT.md §3.2 `logs_list` parameters.
#[derive(Debug, Clone, Default)]
pub struct LogQuery {
    pub limit: usize,
    /// The `ts` of the last row of the previous page; omitted for page one.
    pub before: Option<String>,
    pub endpoint: Option<String>,
    pub only_errors: bool,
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
        ErrorKind::StreamTruncated => "streamTruncated",
    }
}

fn error_kind_from_str(s: &str) -> Result<ErrorKind> {
    Ok(match s {
        "noKeys" => ErrorKind::NoKeys,
        "retriesExhausted" => ErrorKind::RetriesExhausted,
        "connectFailed" => ErrorKind::ConnectFailed,
        "upstreamStatus" => ErrorKind::UpstreamStatus,
        "badRequest" => ErrorKind::BadRequest,
        "streamTruncated" => ErrorKind::StreamTruncated,
        other => return Err(Error::Config(format!("unknown error kind {other:?}"))),
    })
}

const COLUMNS: &str = "id, ts, endpoint, model, key_id, key_masked, attempted_key_ids, origin, \
                       error_kind, status_code, client_status, latency_ms, total_ms, streamed, \
                       prompt_tokens, completion_tokens, retry_count, error";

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
    })
}

impl Store {
    /// Persist one finished request, and roll its token usage into the key.
    pub fn log_request(&self, log: &RequestLog) -> Result<()> {
        let tokens = log.prompt_tokens.unwrap_or(0) + log.completion_tokens.unwrap_or(0);
        {
            let conn = self.lock();
            conn.execute(
                &format!(
                    "INSERT INTO requests ({COLUMNS}) VALUES \
                     (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)"
                ),
                rusqlite::params![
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
                ],
            )?;
        }

        // Counters only — never status. Key state transitions are Phase 5-7.
        if let Some(key_id) = &log.key_id {
            self.record_key_usage(key_id, tokens)?;
        }
        Ok(())
    }

    /// Newest first, paged by cursor rather than offset.
    ///
    /// `before` is compared as a **string** against the stored `ts`, which is
    /// only correct because [`encode_ts`] emits fixed-width RFC3339. The
    /// comparison is strict (`<`), so two rows sharing a timestamp to the
    /// nanosecond would straddle a page boundary and the second would be
    /// skipped. With nanosecond precision on a personal proxy that is not
    /// reachable in practice — but it is why the timestamp format is not free
    /// to change, and why a truncated `ts` would silently start losing rows.
    pub fn logs_list(&self, q: &LogQuery) -> Result<LogPage> {
        let mut filters = Vec::new();
        let mut args: Vec<SqlValue> = Vec::new();

        if let Some(endpoint) = &q.endpoint {
            filters.push(format!("endpoint = ?{}", args.len() + 1));
            args.push(SqlValue::Text(endpoint.clone()));
        }
        if q.only_errors {
            // "Not a success" is `errorKind IS NOT NULL` — that is precisely
            // what the discriminator is for, and it is why `badRequest` had to
            // exist rather than being left as a null kind.
            filters.push("error_kind IS NOT NULL".to_string());
        }

        let total_where = if filters.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", filters.join(" AND "))
        };

        // `total` counts everything matching the filters, ignoring the cursor,
        // so the UI can show "showing 20 of 4,312" while paging.
        let total: i64 = {
            let conn = self.lock();
            conn.query_row(
                &format!("SELECT COUNT(*) FROM requests {total_where}"),
                params_from_iter(args.iter()),
                |r| r.get(0),
            )?
        };

        let mut page_filters = filters;
        if let Some(before) = &q.before {
            page_filters.push(format!("ts < ?{}", args.len() + 1));
            args.push(SqlValue::Text(before.clone()));
        }
        let page_where = if page_filters.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", page_filters.join(" AND "))
        };

        let limit_pos = args.len() + 1;
        args.push(SqlValue::Integer(q.limit as i64));

        let items: Vec<RequestLog> = {
            let conn = self.lock();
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
            items.last().map(|l| encode_ts(l.ts))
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

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{TimeZone, Utc};

    fn log_at(secs: i64, endpoint: &str, kind: Option<ErrorKind>) -> RequestLog {
        RequestLog {
            id: uuid::Uuid::new_v4().to_string(),
            ts: Utc.timestamp_opt(secs, 0).unwrap(),
            endpoint: endpoint.to_string(),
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
        assert_eq!(page.items.len(), 6);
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
}
