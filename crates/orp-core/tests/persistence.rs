//! Phase 4 end to end: a request through the proxy lands in SQLite, and the
//! pool it drew from survives a restart.
//!
//! The unit tests in `store::` cover the SQL. These cover the wiring — that
//! `AppState::with_store` actually connects `DbKeySource` and `SqliteObserver`
//! to the forwarding core, which no unit test can show.

mod support;

use std::time::Duration;

use orp_core::store::{LogQuery, Store};
use orp_core::types::{ErrorKind, KeyStatus, RequestOrigin};
use support::{client, start_proxy_with_store, temp_db, Behavior, MockUpstream};

fn page(store: &Store) -> Vec<orp_core::types::RequestLog> {
    store
        .logs_list(&LogQuery {
            limit: 50,
            ..Default::default()
        })
        .unwrap()
        .items
}

#[tokio::test]
async fn a_successful_request_is_persisted_and_charged_to_its_key() {
    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: r#"{"ok":true}"#.into(),
    })
    .await;

    let store = Store::open(temp_db()).unwrap();
    let key_id = store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap().added[0].clone();
    let proxy = start_proxy_with_store(&mock.base, store.clone()).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    let logs = page(&store);
    assert_eq!(logs.len(), 1);
    let log = &logs[0];
    assert_eq!(log.endpoint, "/v1/chat/completions");
    assert_eq!(log.origin, RequestOrigin::Upstream);
    assert_eq!(log.error_kind, None);
    assert_eq!(log.status_code, Some(200));
    assert_eq!(log.client_status, 200);
    assert_eq!(log.key_id.as_deref(), Some(key_id.as_str()));
    assert_eq!(log.attempted_key_ids, vec![key_id.clone()]);

    // The key the request actually used must be the one that gets charged.
    let key = store.key_by_id(&key_id).unwrap();
    assert_eq!(key.total_requests, 1);
    assert!(key.last_used_at.is_some());
    assert_eq!(
        key.status,
        KeyStatus::Active,
        "a success must not move status"
    );

    // And the plaintext never reached the log.
    let masked = log.key_masked.clone().unwrap();
    assert!(masked.contains("..."), "{masked}");
    assert!(
        !masked.contains("aaaaaaaa"),
        "plaintext key in the log: {masked}"
    );
}

#[tokio::test]
async fn an_empty_pool_persists_a_no_keys_failure() {
    // The failure a user most needs to see, and the one that never reaches the
    // upstream — so it exercises the observer independently of any response.
    let mock = MockUpstream::start(Behavior::Echo).await;
    let store = Store::open(temp_db()).unwrap();
    let proxy = start_proxy_with_store(&mock.base, store.clone()).await;

    let resp = client()
        .post(format!("{proxy}/v1/messages"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 503);

    let logs = page(&store);
    assert_eq!(logs.len(), 1);
    assert_eq!(logs[0].origin, RequestOrigin::Proxy);
    assert_eq!(logs[0].error_kind, Some(ErrorKind::NoKeys));
    assert_eq!(logs[0].status_code, None);
    assert_eq!(logs[0].client_status, 503);
    assert!(logs[0].attempted_key_ids.is_empty());
    assert!(
        mock.requests().is_empty(),
        "nothing should have gone upstream"
    );
}

#[tokio::test]
async fn a_streaming_request_is_persisted_as_streamed() {
    let mock = MockUpstream::start(Behavior::Sse {
        frames: vec![r#"{"a":1}"#.into(), r#"{"a":2}"#.into()],
        gap: Duration::from_millis(10),
    })
    .await;

    let store = Store::open(temp_db()).unwrap();
    store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap();
    let proxy = start_proxy_with_store(&mock.base, store.clone()).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body(r#"{"stream":true}"#)
        .send()
        .await
        .unwrap();
    let body = resp.text().await.unwrap();
    assert!(body.ends_with("data: [DONE]\n\n"));

    let logs = page(&store);
    assert_eq!(logs.len(), 1);
    assert!(logs[0].streamed);
    // Interim behaviour until Phase 10 can observe the end of a stream.
    assert_eq!(logs[0].total_ms, logs[0].latency_ms);
}

#[tokio::test]
async fn a_relayed_upstream_error_is_persisted_as_upstream_origin() {
    // Same client-facing 502 as a connect failure, and the log must still tell
    // them apart — the whole point of the v2 split, now through real SQL.
    let mock = MockUpstream::start(Behavior::Json {
        status: 502,
        body: r#"{"error":"upstream is unwell"}"#.into(),
    })
    .await;

    let store = Store::open(temp_db()).unwrap();
    store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap();
    let proxy = start_proxy_with_store(&mock.base, store.clone()).await;

    client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();

    let logs = page(&store);
    assert_eq!(logs[0].origin, RequestOrigin::Upstream);
    assert_eq!(logs[0].error_kind, Some(ErrorKind::UpstreamStatus));
    assert_eq!(logs[0].status_code, Some(502));
    assert_eq!(logs[0].client_status, 502);
}

#[tokio::test]
async fn a_parked_key_stays_parked_across_a_restart() {
    // The reason Phase 4 exists: a restart must not resurrect a key the user
    // disabled, and must not silently start serving from it again.
    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: "{}".into(),
    })
    .await;
    let path = temp_db();

    let key_id = {
        let store = Store::open(&path).unwrap();
        let id = store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap().added[0].clone();
        store.keys_set_enabled(&id, false).unwrap();
        id
    };

    // Fresh Store over the same file — as if the process had restarted.
    let reopened = Store::open(&path).unwrap();
    assert_eq!(
        reopened.key_by_id(&key_id).unwrap().status,
        KeyStatus::Disabled
    );

    let proxy = start_proxy_with_store(&mock.base, reopened.clone()).await;
    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 503, "a disabled key was used after restart");
    assert!(mock.requests().is_empty());
    assert_eq!(page(&reopened)[0].error_kind, Some(ErrorKind::NoKeys));
}

#[tokio::test]
async fn router_rejections_are_not_logged() {
    // Documents a real observability gap rather than asserting it is desirable.
    //
    // A 404 (unknown path) or 405 (right path, wrong method) is produced by
    // axum's router before `forward` runs, so no `RequestLog` exists and
    // nothing appears in the dashboard. A misconfigured client hammering
    // `POST /v1/models` would look, from the UI, like no traffic at all.
    //
    // Defensible for now — these never touch a key or the upstream, and Phase
    // 4's job is proxied requests. Flagged because "the log is empty" is a
    // confusing thing for a user to debug.
    let mock = MockUpstream::start(Behavior::Echo).await;
    let store = Store::open(temp_db()).unwrap();
    store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap();
    let proxy = start_proxy_with_store(&mock.base, store.clone()).await;

    let wrong_method = client()
        .post(format!("{proxy}/v1/models"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_method.status(), 405);

    let unknown_path = client()
        .post(format!("{proxy}/v1/embeddings"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(unknown_path.status(), 404);

    assert!(page(&store).is_empty(), "router rejections produced a log");
    assert!(mock.requests().is_empty());
}

#[tokio::test]
async fn logs_accumulate_across_requests_and_page_newest_first() {
    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: "{}".into(),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();
    store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap();
    let proxy = start_proxy_with_store(&mock.base, store.clone()).await;

    // GET, not POST: `/v1/models` is registered as a GET route, and a POST is
    // rejected by the router with a 405 that never reaches `forward` — so it
    // produces no RequestLog at all. See `router_rejections_are_not_logged`.
    for _ in 0..5 {
        client()
            .get(format!("{proxy}/v1/models"))
            .send()
            .await
            .unwrap();
    }

    let first = store
        .logs_list(&LogQuery {
            limit: 2,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(first.items.len(), 2);
    assert_eq!(first.total, 5);
    assert!(first.next_before.is_some());

    // Newest first, so paging forward walks strictly backwards in time.
    assert!(first.items[0].ts >= first.items[1].ts);

    let second = store
        .logs_list(&LogQuery {
            limit: 2,
            before: first.next_before,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(second.items.len(), 2);
    assert!(second.items[0].ts <= first.items[1].ts);

    // The five requests all charged the one key in the pool.
    assert_eq!(store.keys_list().unwrap()[0].total_requests, 5);
}
