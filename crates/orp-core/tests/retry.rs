//! Phase 5: the retry loop and CONTRACT.md §2.2's verdicts, end to end.
//!
//! `policy.rs`'s unit tests cover the table. These cover what the loop does
//! with it — how many keys get burned, which ones change status, and what the
//! client ends up seeing.

mod support;

use std::time::{Duration, Instant};

use orp_core::store::{LogQuery, Store};
use orp_core::types::{mask_key, ErrorKind, KeyStatus, RequestOrigin};
use orp_core::Config;
use support::{client, start_proxy_with_config, temp_db, Behavior, MockUpstream};

fn logs(store: &Store) -> Vec<orp_core::types::RequestLog> {
    store
        .logs_list(&LogQuery {
            limit: 50,
            ..Default::default()
        })
        .unwrap()
        .items
}

fn json(status: u16) -> Behavior {
    Behavior::Json {
        status,
        body: format!(r#"{{"code":{status}}}"#),
    }
}

// ── rotation ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_429_rotates_to_the_next_key_and_succeeds() {
    let mock = MockUpstream::start(Behavior::Sequence(vec![
        json(429),
        Behavior::Json {
            status: 200,
            body: r#"{"ok":true}"#.into(),
        },
    ]))
    .await;

    let store = Store::open(temp_db()).unwrap();
    let ids = store
        .keys_add_bulk("sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb")
        .unwrap()
        .added;
    let proxy = start_proxy_with_config(&mock.base, store.clone(), Config::default()).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 200, "the retry should have succeeded");
    assert_eq!(mock.requests().len(), 2, "both keys should have been tried");

    let log = &logs(&store)[0];
    assert_eq!(log.attempted_key_ids.len(), 2);
    assert_eq!(log.attempted_key_ids[0], ids[0]);
    assert_eq!(log.attempted_key_ids[1], ids[1]);
    assert_eq!(log.retry_count, 1, "one attempt beyond the first");
    assert_eq!(log.key_id.as_deref(), Some(ids[1].as_str()), "the winner");
    assert_eq!(log.error_kind, None);

    // §2.2: the rate-limited key cools, the successful one stays active.
    assert_eq!(store.key_by_id(&ids[0]).unwrap().status, KeyStatus::Cooling);
    assert!(store.key_by_id(&ids[0]).unwrap().cooldown_until.is_some());
    assert_eq!(store.key_by_id(&ids[1]).unwrap().status, KeyStatus::Active);
}

#[tokio::test]
async fn claude_requests_try_verified_keys_from_highest_to_lowest_balance() {
    let mock = MockUpstream::start(Behavior::Sequence(vec![
        json(429),
        json(429),
        Behavior::Json {
            status: 200,
            body: r#"{"should":"not be reached"}"#.into(),
        },
    ]))
    .await;

    let secrets = [
        "sk-or-v1-general-high",
        "sk-or-v1-claude-five",
        "sk-or-v1-claude-six",
        "sk-or-v1-claude-seven",
    ];
    let store = Store::open(temp_db()).unwrap();
    let ids = store.keys_add_bulk(&secrets.join("\n")).unwrap().added;
    let model = "anthropic/claude-sonnet-4";

    store.keys_set_credits(&ids[0], 100.0, 0.0, 100.0).unwrap();
    store
        .keys_set_claude_status(&ids[0], model, false, Some("denied"))
        .unwrap();
    store.keys_set_credits(&ids[1], 10.0, 5.0, 5.0).unwrap();
    store
        .keys_set_claude_status(&ids[1], model, true, None)
        .unwrap();
    store.keys_set_credits(&ids[2], 10.0, 4.0, 6.0).unwrap();
    store
        .keys_set_claude_status(&ids[2], model, true, None)
        .unwrap();
    store.keys_set_credits(&ids[3], 10.0, 3.0, 7.0).unwrap();
    store
        .keys_set_claude_status(&ids[3], model, true, None)
        .unwrap();

    let proxy = start_proxy_with_config(&mock.base, store.clone(), Config::default()).await;
    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body(format!(r#"{{"model":"{model}","messages":[]}}"#))
        .send()
        .await
        .unwrap();

    assert_eq!(
        resp.status(),
        429,
        "the real response from the last eligible Claude key must be relayed"
    );
    let requests = mock.requests();
    assert_eq!(
        requests.len(),
        2,
        "low-credit and Claude-unavailable keys must not become fallbacks"
    );
    assert_eq!(
        requests[0].header("authorization"),
        Some(format!("Bearer {}", secrets[3]).as_str()),
        "the highest-balance eligible Claude key must be tried first"
    );
    assert_eq!(
        requests[1].header("authorization"),
        Some(format!("Bearer {}", secrets[2]).as_str()),
        "retry must continue with the next-highest eligible balance"
    );

    let log = &logs(&store)[0];
    assert_eq!(log.attempted_key_ids, vec![ids[3].clone(), ids[2].clone()]);
}

#[tokio::test]
async fn a_401_kills_only_the_key_that_produced_it() {
    let mock = MockUpstream::start(Behavior::Sequence(vec![
        json(401),
        Behavior::Json {
            status: 200,
            body: "{}".into(),
        },
    ]))
    .await;

    let store = Store::open(temp_db()).unwrap();
    let ids = store
        .keys_add_bulk("sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb")
        .unwrap()
        .added;
    let proxy = start_proxy_with_config(&mock.base, store.clone(), Config::default()).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    // A revoked key is genuinely dead, and §2.3 never auto-revives it.
    assert_eq!(store.key_by_id(&ids[0]).unwrap().status, KeyStatus::Dead);
    assert_eq!(store.key_by_id(&ids[1]).unwrap().status, KeyStatus::Active);
}

#[tokio::test]
async fn a_cooling_key_is_skipped_then_reused_once_it_expires() {
    let mock = MockUpstream::start(Behavior::Sequence(vec![
        json(429),
        Behavior::Json {
            status: 200,
            body: "{}".into(),
        },
    ]))
    .await;

    let store = Store::open(temp_db()).unwrap();
    let ids = store
        .keys_add_bulk("sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb")
        .unwrap()
        .added;

    // A one-second cooldown so expiry is observable without a slow test.
    let config = Config {
        cooldown_rate_limit_secs: 1,
        ..Config::default()
    };
    let proxy = start_proxy_with_config(&mock.base, store.clone(), config).await;

    client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(store.key_by_id(&ids[0]).unwrap().status, KeyStatus::Cooling);

    // While cooling it must not be selected at all.
    let src = orp_core::store::DbKeySource::new(store.clone());
    let picked = orp_core::proxy::KeySource::next(&src, &[]).unwrap();
    assert_eq!(picked.id.as_deref(), Some(ids[1].as_str()));

    // Once the cooldown lapses the key is eligible again, without waiting for
    // §2.3's prober — selection reads the expiry directly.
    tokio::time::sleep(Duration::from_millis(1_100)).await;
    let after = orp_core::proxy::KeySource::next(&src, &[ids[1].clone()]).unwrap();
    assert_eq!(after.id.as_deref(), Some(ids[0].as_str()));
}

// ── limits ───────────────────────────────────────────────────────────────────

#[tokio::test]
async fn retry_max_is_total_attempts_not_extra_retries() {
    // §1 is explicit: retryMax = 3 means three requests, not four. This is the
    // off-by-one that costs real money.
    let mock = MockUpstream::start(Behavior::Sequence(vec![json(429)])).await;

    let store = Store::open(temp_db()).unwrap();
    store
        .keys_add_bulk("sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb\nsk-or-v1-cccccccc\nsk-or-v1-dddddddd\nsk-or-v1-eeeeeeee")
        .unwrap();
    let config = Config {
        retry_max: 3,
        ..Config::default()
    };
    let proxy = start_proxy_with_config(&mock.base, store.clone(), config).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();

    assert_eq!(
        mock.requests().len(),
        3,
        "retryMax=3 must mean three upstream requests, not four"
    );
    // Every attempt was a real 429, so the client gets the real 429 rather than
    // a synthesised 502 that would hide why it failed.
    assert_eq!(resp.status(), 429);

    let log = &logs(&store)[0];
    assert_eq!(log.attempted_key_ids.len(), 3);
    assert_eq!(log.retry_count, 2);
    assert_eq!(log.status_code, Some(429));
    assert_eq!(log.origin, RequestOrigin::Upstream);
}

#[tokio::test]
async fn the_wall_clock_budget_stops_retrying_early() {
    // Without this, retryMax x connect-timeout can outlast the client's own
    // patience and Claude Code times out before hearing anything.
    let store = Store::open(temp_db()).unwrap();
    store
        .keys_add_bulk("sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb\nsk-or-v1-cccccccc")
        .unwrap();

    let config = Config {
        retry_max: 3,
        retry_budget_secs: 0, // already spent before the first attempt returns
        ..Config::default()
    };
    // Port 1: connection refused fast, so the loop is limited by budget rather
    // than by how long a timeout takes.
    let proxy = start_proxy_with_config("http://127.0.0.1:1", store.clone(), config).await;

    let started = Instant::now();
    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 502);
    assert!(started.elapsed() < Duration::from_secs(5));

    let log = &logs(&store)[0];
    assert_eq!(
        log.attempted_key_ids.len(),
        1,
        "an exhausted budget must stop after the first attempt"
    );
    assert_eq!(log.error_kind, Some(ErrorKind::ConnectFailed));
    assert_eq!(log.status_code, None);
}

#[tokio::test]
async fn burning_several_keys_on_transport_failures_is_retries_exhausted() {
    // Distinct from `connectFailed`, which is the one-attempt case. Here the
    // pool really was walked.
    let store = Store::open(temp_db()).unwrap();
    store
        .keys_add_bulk("sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb\nsk-or-v1-cccccccc")
        .unwrap();
    let config = Config {
        retry_max: 3,
        ..Config::default()
    };
    let proxy = start_proxy_with_config("http://127.0.0.1:1", store.clone(), config).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 502);

    let log = &logs(&store)[0];
    assert_eq!(log.attempted_key_ids.len(), 3);
    assert_eq!(log.error_kind, Some(ErrorKind::RetriesExhausted));
    assert_eq!(log.origin, RequestOrigin::Proxy);
    assert_eq!(log.status_code, None, "no head ever arrived");
    assert_eq!(log.client_status, 502);

    // All three cooled, none killed: a connection failure is not evidence the
    // key is bad.
    for id in store.keys_list().unwrap() {
        assert_eq!(id.status, KeyStatus::Cooling, "{}", id.key_masked);
    }
}

#[tokio::test]
async fn an_exhausted_pool_still_relays_the_real_upstream_status() {
    // Two keys, both rate-limited, retryMax high enough not to bind. Running
    // out of *keys* must behave like running out of *attempts*: relay the 429
    // rather than invent a 502.
    let mock = MockUpstream::start(Behavior::Sequence(vec![json(429)])).await;
    let store = Store::open(temp_db()).unwrap();
    store
        .keys_add_bulk("sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb")
        .unwrap();
    let config = Config {
        retry_max: 10,
        ..Config::default()
    };
    let proxy = start_proxy_with_config(&mock.base, store.clone(), config).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 429, "the real status, not a synthesised 502");
    assert_eq!(resp.text().await.unwrap(), r#"{"code":429}"#);
    assert_eq!(mock.requests().len(), 2, "both keys, then stop");

    let log = &logs(&store)[0];
    assert_eq!(log.attempted_key_ids.len(), 2);
    assert_eq!(log.status_code, Some(429));
    assert_eq!(log.error_kind, Some(ErrorKind::UpstreamStatus));
}

#[tokio::test]
async fn an_earlier_real_response_wins_over_a_later_transport_failure() {
    // CONTRACT.md §3.4's mixed case, and the one an obvious implementation
    // gets wrong: key 1 is rate limited, key 2's connection dies. The client
    // must still be told 429 — which it knows how to act on — rather than a
    // 502 that reads as "the gateway is broken".
    //
    // Getting this wrong is invisible in the happy path and only shows up when
    // a pool is both rate limited and flaky, which is exactly when a user is
    // already confused.
    let mock = MockUpstream::start(Behavior::Sequence(vec![json(429), Behavior::Abort])).await;

    let store = Store::open(temp_db()).unwrap();
    store
        .keys_add_bulk("sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb")
        .unwrap();
    let config = Config {
        retry_max: 2,
        ..Config::default()
    };
    let proxy = start_proxy_with_config(&mock.base, store.clone(), config).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();

    assert_eq!(
        resp.status(),
        429,
        "an earlier real response must beat a later transport failure"
    );
    assert_eq!(resp.text().await.unwrap(), r#"{"code":429}"#);

    let log = &logs(&store)[0];
    assert_eq!(log.attempted_key_ids.len(), 2, "both keys were burned");
    assert_eq!(log.status_code, Some(429), "statusCode must not be null");
    assert_eq!(log.client_status, 429);
    assert_eq!(log.origin, RequestOrigin::Upstream);
    assert_eq!(log.error_kind, Some(ErrorKind::UpstreamStatus));

    // The relayed 429 came from the *first* key, so the row must name it —
    // not the second key whose connection died.
    let first_secret = mock.requests()[0]
        .header("authorization")
        .unwrap()
        .trim_start_matches("Bearer ")
        .to_string();
    assert_eq!(
        log.key_masked.as_deref(),
        Some(mask_key(&first_secret).as_str()),
        "relayed response attributed to the wrong key"
    );
    assert_eq!(log.key_id.as_ref(), Some(&log.attempted_key_ids[0]));
}

#[tokio::test]
async fn a_402_benches_the_key_without_killing_it_and_retries_elsewhere() {
    // OpenRouter's 402 can mean "this request wants more max_tokens than this
    // balance covers". The key must survive (cooling, not dead) and another
    // key must get the chance to serve the same request.
    let mock = MockUpstream::start(Behavior::Sequence(vec![
        json(402),
        Behavior::Json {
            status: 200,
            body: r#"{"ok":true}"#.into(),
        },
    ]))
    .await;
    let store = Store::open(temp_db()).unwrap();
    store
        .keys_add_bulk("sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb")
        .unwrap();
    let proxy = start_proxy_with_config(&mock.base, store.clone(), Config::default()).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    let statuses: Vec<KeyStatus> = store
        .keys_list()
        .unwrap()
        .iter()
        .map(|k| k.status)
        .collect();
    assert!(
        !statuses.contains(&KeyStatus::Dead),
        "a 402 must not kill a key: {statuses:?}"
    );
    assert!(statuses.contains(&KeyStatus::Cooling), "{statuses:?}");
}

#[tokio::test]
async fn an_empty_pool_is_503_no_keys_and_never_retried() {
    let mock = MockUpstream::start(Behavior::Echo).await;
    let store = Store::open(temp_db()).unwrap();
    let proxy = start_proxy_with_config(&mock.base, store.clone(), Config::default()).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 503);
    assert!(mock.requests().is_empty());

    let log = &logs(&store)[0];
    assert_eq!(log.error_kind, Some(ErrorKind::NoKeys));
    assert!(log.attempted_key_ids.is_empty());
}

// ── the row that must never rotate ───────────────────────────────────────────

#[tokio::test]
async fn request_scoped_statuses_burn_exactly_one_key_with_a_full_pool() {
    // The live version of the pool-burn guard. A five-key pool and a retryMax
    // that would happily walk all of it: each of these must still stop dead
    // after one attempt and leave every key untouched.
    for status in [400, 403, 404, 413, 422] {
        let mock = MockUpstream::start(Behavior::Sequence(vec![json(status)])).await;
        let store = Store::open(temp_db()).unwrap();
        store
            .keys_add_bulk(
                "sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb\nsk-or-v1-cccccccc\nsk-or-v1-dddddddd\nsk-or-v1-eeeeeeee",
            )
            .unwrap();
        let config = Config {
            retry_max: 5,
            ..Config::default()
        };
        let proxy = start_proxy_with_config(&mock.base, store.clone(), config).await;

        let resp = client()
            .post(format!("{proxy}/v1/chat/completions"))
            .body("{}")
            .send()
            .await
            .unwrap();

        assert_eq!(resp.status().as_u16(), status);
        assert_eq!(
            mock.requests().len(),
            1,
            "status {status} rotated keys — this is how the pool dies"
        );

        for key in store.keys_list().unwrap() {
            assert_eq!(
                key.status,
                KeyStatus::Active,
                "status {status} changed a key's state"
            );
            assert_eq!(key.consecutive_failures, 0, "status {status}");
        }

        let log = &logs(&store)[0];
        assert_eq!(log.attempted_key_ids.len(), 1, "status {status}");
        assert_eq!(log.retry_count, 0, "status {status}");
    }
}

#[tokio::test]
async fn a_success_clears_a_cooling_key() {
    // §2.2's 2xx row. Without this a key that hit one 429 would stay marked
    // cooling in the UI long after it recovered.
    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: "{}".into(),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();
    let ids = store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap().added;

    store
        .apply_key_action_for_test(&ids[0], Duration::from_millis(1))
        .unwrap();
    assert_eq!(store.key_by_id(&ids[0]).unwrap().status, KeyStatus::Cooling);
    tokio::time::sleep(Duration::from_millis(20)).await;

    let proxy = start_proxy_with_config(&mock.base, store.clone(), Config::default()).await;
    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    let key = store.key_by_id(&ids[0]).unwrap();
    assert_eq!(
        key.status,
        KeyStatus::Active,
        "a success must clear cooling"
    );
    assert!(key.cooldown_until.is_none());
    assert_eq!(key.consecutive_failures, 0);
}
