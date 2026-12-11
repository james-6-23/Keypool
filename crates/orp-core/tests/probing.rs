//! Phase 6-7: cooldown recovery and probing. CONTRACT.md §2.3.

mod support;

use std::sync::Arc;
use std::time::Duration;

use orp_core::keypool::Prober;
use orp_core::proxy::{KeySource, RecordingKeyObserver};
use orp_core::store::{DbKeySource, Store};
use orp_core::types::{KeyProvider, KeyStatus};
use orp_core::Config;
use support::{temp_db, Behavior, MockUpstream};

fn prober(mock_base: &str, store: Store, config: Config) -> (Prober, Arc<RecordingKeyObserver>) {
    let obs = RecordingKeyObserver::new();
    let config = Config {
        upstream_base: mock_base.to_string(),
        ..config
    };
    let p = Prober::new(store, reqwest::Client::new(), Arc::new(config), obs.clone());
    (p, obs)
}

#[tokio::test]
async fn a_background_sweep_refreshes_credits_for_active_keys() {
    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: r#"{"data":{"total_credits":"117.39","total_usage":101.09}}"#.into(),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();
    let id = store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap().added[0].clone();

    let (p, obs) = prober(&mock.base, store.clone(), Config::default());
    assert_eq!(
        p.sweep().await.unwrap(),
        0,
        "an active key needs a credits refresh, not a liveness probe"
    );

    let request = mock.only_request();
    assert_eq!(request.method, "GET");
    assert_eq!(request.path, "/v1/credits");
    assert_eq!(
        request.header("authorization"),
        Some("Bearer sk-or-v1-aaaaaaaa")
    );

    let key = store.key_by_id(&id).unwrap();
    assert_eq!(key.credits_total, Some(117.39));
    assert_eq!(key.credits_used, Some(101.09));
    assert!((key.credits_remaining.unwrap() - 16.30).abs() < 1e-9);
    assert!(key.credits_checked_at.is_some());
    assert_eq!(
        key.claude_usable, None,
        "periodic balance refreshes must not spend money on model probes"
    );

    let updates = obs.updates();
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0].id, id);
    assert_eq!(updates[0].credits_remaining, key.credits_remaining);
}

#[tokio::test]
async fn a_deepseek_probe_uses_models_and_balance_without_a_claude_charge() {
    let mock = MockUpstream::start(Behavior::Sequence(vec![
        Behavior::Json {
            status: 200,
            body: r#"{"object":"list","data":[{"id":"deepseek-v4-pro","object":"model","owned_by":"deepseek"}]}"#
                .into(),
        },
        Behavior::Json {
            status: 200,
            body: r#"{
                "is_available": true,
                "balance_infos": [
                    {"currency":"CNY","total_balance":"88.50","granted_balance":"0","topped_up_balance":"88.50"},
                    {"currency":"USD","total_balance":"12.34","granted_balance":"0","topped_up_balance":"12.34"}
                ]
            }"#
            .into(),
        },
    ]))
    .await;
    let store = Store::open(temp_db()).unwrap();
    let id = store
        .keys_add_bulk_for("sk-deepseek12345678", KeyProvider::DeepSeek)
        .unwrap()
        .added[0]
        .clone();
    let config = Config {
        deepseek_upstream_base: mock.base.clone(),
        ..Config::default()
    };
    let (p, obs) = prober(&mock.base, store.clone(), config);

    let updated = p.probe(Some(std::slice::from_ref(&id))).await.unwrap();
    assert_eq!(updated.len(), 1);
    assert_eq!(updated[0].provider, KeyProvider::DeepSeek);
    assert_eq!(updated[0].credits_total, None);
    assert_eq!(updated[0].credits_used, None);
    assert_eq!(updated[0].credits_remaining, Some(12.34));
    assert_eq!(updated[0].credits_currency.as_deref(), Some("USD"));
    assert_eq!(updated[0].credits_by_currency.get("CNY"), Some(&88.5));
    assert_eq!(updated[0].credits_by_currency.get("USD"), Some(&12.34));
    assert_eq!(updated[0].claude_usable, None);

    let requests = mock.requests();
    assert_eq!(
        requests
            .iter()
            .map(|request| request.path.as_str())
            .collect::<Vec<_>>(),
        vec!["/models", "/user/balance"]
    );
    assert!(requests
        .iter()
        .all(|request| { request.header("authorization") == Some("Bearer sk-deepseek12345678") }));
    assert_eq!(
        obs.updates().len(),
        2,
        "liveness and balance each emit one update; Claude is not probed"
    );
}

#[tokio::test]
async fn a_failed_credits_refresh_keeps_the_last_good_balance_and_reports_error() {
    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: r#"{"data":{"total_credits":50,"total_usage":12}}"#.into(),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();
    let id = store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap().added[0].clone();
    let (p, obs) = prober(&mock.base, store.clone(), Config::default());

    p.refresh_credits(Some(std::slice::from_ref(&id)))
        .await
        .unwrap();
    let good = store.key_by_id(&id).unwrap();
    assert_eq!(good.credits_remaining, Some(38.0));
    assert!(good.credits_error.is_none());
    assert!(good.credits_attempted_at.is_some());

    mock.set_behavior(Behavior::Json {
        status: 502,
        body: r#"{"error":{"message":"balance service unavailable"}}"#.into(),
    });
    p.refresh_credits(Some(std::slice::from_ref(&id)))
        .await
        .unwrap();

    let failed = store.key_by_id(&id).unwrap();
    assert_eq!(failed.credits_total, good.credits_total);
    assert_eq!(failed.credits_used, good.credits_used);
    assert_eq!(failed.credits_remaining, good.credits_remaining);
    assert_eq!(failed.credits_checked_at, good.credits_checked_at);
    assert_eq!(
        failed.credits_error.as_deref(),
        Some("HTTP 502: balance service unavailable")
    );
    assert!(failed.credits_attempted_at.is_some());
    assert_eq!(obs.updates().len(), 2, "failure must emit key:updated");

    mock.set_behavior(Behavior::Json {
        status: 200,
        body: r#"{"data":{"total_credits":50,"total_usage":13}}"#.into(),
    });
    p.refresh_credits(Some(std::slice::from_ref(&id)))
        .await
        .unwrap();
    let recovered = store.key_by_id(&id).unwrap();
    assert_eq!(recovered.credits_remaining, Some(37.0));
    assert!(recovered.credits_error.is_none());
}

#[tokio::test]
async fn a_credits_refresh_exposes_an_explicit_http_401_structurally() {
    let mock = MockUpstream::start(Behavior::Json {
        status: 401,
        body: r#"{"error":{"message":"Authentication Fails"}}"#.into(),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();
    let id = store
        .keys_add_bulk_for("sk-deepseek12345678", KeyProvider::DeepSeek)
        .unwrap()
        .added[0]
        .clone();
    let config = Config {
        deepseek_upstream_base: mock.base.clone(),
        ..Config::default()
    };
    let (p, _obs) = prober(&mock.base, store, config);

    let outcomes = p
        .refresh_credits_detailed(Some(std::slice::from_ref(&id)))
        .await
        .unwrap();

    assert_eq!(outcomes.len(), 1);
    assert_eq!(outcomes[0].http_status, Some(401));
    assert_eq!(
        outcomes[0].key.credits_error.as_deref(),
        Some("HTTP 401: Authentication Fails")
    );
}

#[tokio::test]
async fn a_sweep_returns_a_recovered_key_to_service() {
    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: r#"{"data":[]}"#.into(),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();
    let id = store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap().added[0].clone();

    // Cool it, then let the cooldown lapse.
    store
        .apply_key_action_for_test(&id, Duration::from_millis(1))
        .unwrap();
    assert_eq!(store.key_by_id(&id).unwrap().status, KeyStatus::Cooling);
    tokio::time::sleep(Duration::from_millis(20)).await;

    let (p, obs) = prober(&mock.base, store.clone(), Config::default());
    assert_eq!(p.sweep().await.unwrap(), 1);

    let key = store.key_by_id(&id).unwrap();
    assert_eq!(key.status, KeyStatus::Active);
    assert!(key.cooldown_until.is_none());
    assert_eq!(key.consecutive_failures, 0);
    assert!(key.last_error.is_none());
    assert_eq!(key.claude_usable, Some(true));

    let requests = mock.requests();
    assert_eq!(
        requests
            .iter()
            .map(|request| request.path.as_str())
            .collect::<Vec<_>>(),
        // Liveness hits the authenticated `/v1/credits`, not the public
        // `/v1/models` catalogue — then the balance refresh, then Claude.
        vec!["/v1/credits", "/v1/credits", "/v1/messages"]
    );

    // §3.3: recovery, the failed credits attempt, and the independent Claude
    // result are all announced.
    assert_eq!(obs.updates().len(), 3);
    assert_eq!(obs.updates()[0].status, KeyStatus::Active);
}

#[tokio::test]
async fn a_key_still_cooling_is_left_alone() {
    let mock = MockUpstream::start(Behavior::Echo).await;
    let store = Store::open(temp_db()).unwrap();
    let id = store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap().added[0].clone();
    store
        .apply_key_action_for_test(&id, Duration::from_secs(300))
        .unwrap();

    let (p, obs) = prober(&mock.base, store.clone(), Config::default());
    assert_eq!(p.sweep().await.unwrap(), 0, "probed a key before its time");
    assert!(mock.requests().is_empty());
    assert!(obs.updates().is_empty());
    assert_eq!(store.key_by_id(&id).unwrap().status, KeyStatus::Cooling);
}

#[tokio::test]
async fn a_failed_probe_doubles_the_cooldown() {
    let mock = MockUpstream::start(Behavior::Json {
        status: 403,
        body: "{}".into(),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();
    let id = store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap().added[0].clone();
    store
        .apply_key_action_for_test(&id, Duration::from_millis(1))
        .unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;

    let config = Config {
        cooldown_server_error_secs: 10,
        ..Config::default()
    };
    let (p, _) = prober(&mock.base, store.clone(), config);

    p.sweep().await.unwrap();
    let after_first = store.key_by_id(&id).unwrap();
    assert_eq!(after_first.status, KeyStatus::Cooling);
    assert_eq!(
        after_first.consecutive_failures, 2,
        "one prior + this probe"
    );
    assert!(after_first.last_error.is_some());

    // The interval grew, so the next attempt is further out than the last.
    let first_until = after_first.cooldown_until.unwrap();
    assert!(first_until > chrono::Utc::now() + chrono::Duration::seconds(9));
}

#[tokio::test]
async fn dead_keys_are_never_probed_automatically() {
    // §2.3 is explicit. It is also the safety net under the 403 fix: if a bug
    // ever kills keys wrongly, the pool must not silently keep hammering
    // OpenRouter with credentials it has already judged invalid.
    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: r#"{"data":[]}"#.into(),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();
    let ids = store
        .keys_add_bulk("sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb")
        .unwrap()
        .added;

    // One dead, one disabled — neither may be touched by a sweep.
    store.mark_dead_for_test(&ids[0]).unwrap();
    store.keys_set_enabled(&ids[1], false).unwrap();

    let (p, obs) = prober(&mock.base, store.clone(), Config::default());
    assert_eq!(p.sweep().await.unwrap(), 0);
    assert!(mock.requests().is_empty(), "a sweep contacted the upstream");
    assert!(obs.updates().is_empty());

    assert_eq!(store.key_by_id(&ids[0]).unwrap().status, KeyStatus::Dead);
    assert_eq!(
        store.key_by_id(&ids[1]).unwrap().status,
        KeyStatus::Disabled
    );
}

#[tokio::test]
async fn a_manual_probe_can_rescue_a_dead_key() {
    // The only route back from `dead`, and the reason the button exists.
    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: r#"{"data":[]}"#.into(),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();
    let id = store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap().added[0].clone();
    store.mark_dead_for_test(&id).unwrap();

    let (p, obs) = prober(&mock.base, store.clone(), Config::default());
    let probed = p.probe(Some(std::slice::from_ref(&id))).await.unwrap();

    assert_eq!(probed.len(), 1);
    assert_eq!(probed[0].status, KeyStatus::Active);
    assert_eq!(probed[0].claude_usable, Some(true));
    assert_eq!(store.key_by_id(&id).unwrap().status, KeyStatus::Active);
    assert_eq!(obs.updates().len(), 3);
}

#[tokio::test]
async fn a_manual_probe_emits_progress_per_key_not_only_at_the_end() {
    // §3.3 makes this a hard guarantee: `keys_probe` resolves once, at the end,
    // and 300 keys can take minutes. Without per-key emission the UI can only
    // show an opaque spinner for the whole run.
    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: r#"{"data":[]}"#.into(),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();
    let raw: String = (0..5)
        .map(|i| format!("sk-or-v1-key{i:05}000"))
        .collect::<Vec<_>>()
        .join("\n");
    store.keys_add_bulk(&raw).unwrap();

    let (p, obs) = prober(&mock.base, store.clone(), Config::default());
    let probed = p.probe(None).await.unwrap();

    assert_eq!(probed.len(), 5);
    assert_eq!(
        obs.updates().len(),
        15,
        "liveness, credits attempts, and Claude results must stream per key"
    );
    // Every emission carries a masked key, never plaintext.
    for u in obs.updates() {
        assert!(u.key_masked.contains("..."), "{}", u.key_masked);
        assert!(!u.key_masked.contains("00000"), "{}", u.key_masked);
    }
}

#[tokio::test]
async fn a_manual_probe_pipelines_finished_keys_before_all_liveness_checks_end() {
    let mock = MockUpstream::start(Behavior::DelayedJson {
        status: 200,
        body: r#"{"data":[]}"#.into(),
        delay: Duration::from_millis(40),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();
    let raw = [
        "sk-or-v1-key00001000",
        "sk-or-v1-key00002000",
        "sk-or-v1-key00003000",
        "sk-or-v1-key00004000",
    ]
    .join("\n");
    store.keys_add_bulk(&raw).unwrap();

    let config = Config {
        credits_concurrency: 2,
        ..Config::default()
    };
    let (p, _) = prober(&mock.base, store, config);
    assert_eq!(p.probe(None).await.unwrap().len(), 4);

    let requests = mock.requests();
    // Liveness and the balance refresh share `/v1/credits`, so tell the stages
    // apart per key: its first request is liveness, its second is credits.
    let per_key_index = |nth: usize| -> Vec<usize> {
        raw.lines()
            .map(|secret| {
                let authorization = format!("Bearer {secret}");
                requests
                    .iter()
                    .enumerate()
                    .filter(|(_, r)| r.header("authorization") == Some(authorization.as_str()))
                    .nth(nth)
                    .map(|(i, _)| i)
                    .unwrap()
            })
            .collect()
    };
    let first_post = *per_key_index(1).iter().min().unwrap();
    let last_liveness = *per_key_index(0).iter().max().unwrap();
    assert!(
        first_post < last_liveness,
        "credits/Claude work started only after every liveness request: {:?}",
        requests
            .iter()
            .map(|request| request.path.as_str())
            .collect::<Vec<_>>()
    );

    for secret in raw.lines() {
        let authorization = format!("Bearer {secret}");
        let paths: Vec<&str> = requests
            .iter()
            .filter(|request| request.header("authorization") == Some(authorization.as_str()))
            .map(|request| request.path.as_str())
            .collect();
        assert_eq!(
            paths,
            vec!["/v1/credits", "/v1/credits", "/v1/messages"],
            "per-key stage order changed for {secret}"
        );
    }
}

#[tokio::test]
async fn a_claude_probe_sends_the_requested_minimal_message() {
    let mock = MockUpstream::start(Behavior::Sequence(vec![
        Behavior::Json {
            status: 200,
            body: r#"{"data":[]}"#.into(),
        },
        Behavior::Json {
            status: 200,
            body: r#"{"data":{"total_credits":10,"total_usage":1}}"#.into(),
        },
        Behavior::Json {
            status: 200,
            body: r#"{"type":"message","content":[{"type":"text","text":"Hi"}]}"#.into(),
        },
    ]))
    .await;
    let store = Store::open(temp_db()).unwrap();
    let id = store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap().added[0].clone();

    let config = Config {
        claude_probe_model: "anthropic/claude-sonnet-4".into(),
        ..Config::default()
    };
    let (p, _) = prober(&mock.base, store.clone(), config);
    let updated = p.probe(Some(std::slice::from_ref(&id))).await.unwrap();

    assert_eq!(updated[0].claude_usable, Some(true));
    assert!(updated[0].claude_error.is_none());
    assert!(updated[0].claude_checked_at.is_some());
    assert_eq!(
        updated[0].claude_model.as_deref(),
        Some("anthropic/claude-sonnet-4")
    );

    let requests = mock.requests();
    let request = &requests[2];
    assert_eq!(request.method, "POST");
    assert_eq!(request.path, "/v1/messages");
    assert_eq!(
        request.header("authorization"),
        Some("Bearer sk-or-v1-aaaaaaaa")
    );
    let body: serde_json::Value = serde_json::from_slice(&request.body).unwrap();
    assert_eq!(body["model"], "anthropic/claude-sonnet-4");
    assert_eq!(body["max_tokens"], 1);
    assert_eq!(body["messages"][0]["role"], "user");
    assert_eq!(body["messages"][0]["content"], "hi");
}

#[tokio::test]
async fn model_catalogue_is_fetched_without_exposing_a_key() {
    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: r#"{"data":[
            {"id":"openai/gpt-4o","name":"GPT-4o"},
            {"id":"anthropic/claude-sonnet-4","name":"Claude Sonnet 4"}
        ]}"#
        .into(),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();
    store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap();

    let (p, _) = prober(&mock.base, store, Config::default());
    let models = p.list_models().await.unwrap();

    assert_eq!(models.len(), 2);
    assert_eq!(models[0].id, "openai/gpt-4o");
    assert_eq!(models[1].id, "anthropic/claude-sonnet-4");
    let request = mock.only_request();
    assert_eq!(request.method, "GET");
    assert_eq!(request.path, "/v1/models");
    assert!(
        !request.has_header("authorization"),
        "the catalogue request must not attach a pool secret"
    );
}

#[tokio::test]
async fn a_claude_denial_does_not_mark_the_whole_key_dead() {
    let mock = MockUpstream::start(Behavior::Sequence(vec![
        Behavior::Json {
            status: 200,
            body: r#"{"data":[]}"#.into(),
        },
        Behavior::Json {
            status: 200,
            body: r#"{"data":{"total_credits":10,"total_usage":1}}"#.into(),
        },
        Behavior::Json {
            status: 403,
            body: r#"{"error":{"message":"This model is not available for your account"}}"#.into(),
        },
    ]))
    .await;
    let store = Store::open(temp_db()).unwrap();
    let id = store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap().added[0].clone();

    let (p, _) = prober(&mock.base, store.clone(), Config::default());
    p.probe(Some(std::slice::from_ref(&id))).await.unwrap();
    let key = store.key_by_id(&id).unwrap();

    assert_eq!(key.status, KeyStatus::Active);
    assert_eq!(key.consecutive_failures, 0);
    assert!(key.last_error.is_none());
    assert_eq!(key.claude_usable, Some(false));
    assert_eq!(
        key.claude_error.as_deref(),
        Some("HTTP 403: This model is not available for your account")
    );
    assert!(key.claude_checked_at.is_some());
}

#[tokio::test]
async fn a_recovered_key_is_selectable_again_end_to_end() {
    // The whole point of §2.3: cooling without probing is a slow leak that
    // empties the pool.
    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: r#"{"data":[]}"#.into(),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();
    let id = store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap().added[0].clone();

    store
        .apply_key_action_for_test(&id, Duration::from_secs(600))
        .unwrap();
    let src = DbKeySource::new(store.clone());
    assert!(
        src.next(&[]).is_none(),
        "a cooling key must not be selectable"
    );

    // Simulate the cooldown expiring, then let the prober confirm.
    store
        .apply_key_action_for_test(&id, Duration::from_millis(1))
        .unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;

    let (p, _) = prober(&mock.base, store.clone(), Config::default());
    p.sweep().await.unwrap();

    assert_eq!(store.key_by_id(&id).unwrap().status, KeyStatus::Active);
    assert_eq!(src.next(&[]).unwrap().id.as_deref(), Some(id.as_str()));
}

/// CONTRACT.md §3.7: `keys_probe` with `[]` probes **nothing**.
///
/// The failure this guards is concrete and embarrassing rather than theoretical:
/// a user selects zero rows, clicks "probe selected", and a generous reading of
/// the empty slice probes their entire pool. `None` and `Some(&[])` are already
/// distinguishable in serde, so this is a semantics rule — and the only thing
/// keeping the two apart is that nothing "helpfully" collapses them.
#[tokio::test]
async fn probing_an_empty_selection_probes_nothing() {
    let store = Store::open_in_memory().unwrap();
    store
        .keys_add_bulk("sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb\nsk-or-v1-cccccccc")
        .unwrap();

    let selected = store.keys_for_manual_probe(Some(&[])).unwrap();
    assert!(
        selected.is_empty(),
        "an empty selection must probe nothing, got {} keys",
        selected.len()
    );

    // The contrast that makes the assertion meaningful: omitted still means all.
    let everything = store.keys_for_manual_probe(None).unwrap();
    assert_eq!(
        everything.len(),
        3,
        "omitting `ids` must still mean all keys"
    );
}

#[tokio::test]
async fn probing_non_claude_model_uses_chat_completions_and_preserves_claude_gate() {
    let mock = MockUpstream::start(Behavior::Sequence(vec![
        // 1st probe: Claude denied (403)
        Behavior::Json {
            status: 200,
            body: r#"{"data":[]}"#.into(),
        },
        Behavior::Json {
            status: 200,
            body: r#"{"data":{"total_credits":20,"total_usage":2}}"#.into(),
        },
        Behavior::Json {
            status: 403,
            body: r#"{"error":{"message":"Anthropic access denied"}}"#.into(),
        },
        // 2nd probe: openai/gpt-4o-mini succeeds via /v1/chat/completions
        Behavior::Json {
            status: 200,
            body: r#"{"data":[]}"#.into(),
        },
        Behavior::Json {
            status: 200,
            body: r#"{"data":{"total_credits":20,"total_usage":2}}"#.into(),
        },
        Behavior::Json {
            status: 200,
            body: r#"{"choices":[{"message":{"role":"assistant","content":"Hi"}}]}"#.into(),
        },
    ]))
    .await;
    let store = Store::open(temp_db()).unwrap();
    let id = store.keys_add_bulk("sk-or-v1-bbbbbbbb").unwrap().added[0].clone();

    let (p, _) = prober(&mock.base, store.clone(), Config::default());

    // 1. Default Claude probe fails -> claude_usable = false
    let after_claude = p.probe(Some(std::slice::from_ref(&id))).await.unwrap();
    assert_eq!(after_claude[0].claude_usable, Some(false));
    assert_eq!(after_claude[0].model_probes.len(), 1);
    assert_eq!(
        after_claude[0].model_probes[0].model,
        orp_core::DEFAULT_CLAUDE_PROBE_MODEL
    );
    assert!(!after_claude[0].model_probes[0].usable);

    // 2. Non-Claude probe succeeds -> stored in model_probes, claude_usable stays false!
    let after_gpt = p
        .probe_with_model(Some(std::slice::from_ref(&id)), Some("openai/gpt-4o-mini"))
        .await
        .unwrap();
    assert_eq!(
        after_gpt[0].claude_usable,
        Some(false),
        "non-Claude probe must never pollute the Claude routing gate"
    );
    assert_eq!(after_gpt[0].model_probes.len(), 2);
    assert_eq!(after_gpt[0].model_probes[0].model, "openai/gpt-4o-mini");
    assert!(after_gpt[0].model_probes[0].usable);
    assert!(after_gpt[0].model_probes[0].latency_ms.is_some());

    // Verify wire path & payload for non-Claude model
    let requests = mock.requests();
    let gpt_req = &requests[5];
    assert_eq!(gpt_req.method, "POST");
    assert_eq!(gpt_req.path, "/v1/chat/completions");
    let body: serde_json::Value = serde_json::from_slice(&gpt_req.body).unwrap();
    assert_eq!(body["model"], "openai/gpt-4o-mini");
    assert_eq!(body["max_tokens"], 16);

    // Verify persistence via keys_list
    let persisted = store.keys_list().unwrap();
    assert_eq!(persisted[0].model_probes.len(), 2);
}

#[tokio::test]
async fn default_probe_tests_both_claude_and_configured_openrouter_general_model() {
    let mock = MockUpstream::start(Behavior::Sequence(vec![
        // Liveness + credits + Claude (403) + general OpenRouter model (200)
        Behavior::Json {
            status: 200,
            body: r#"{"data":[]}"#.into(),
        },
        Behavior::Json {
            status: 200,
            body: r#"{"data":{"total_credits":15,"total_usage":1}}"#.into(),
        },
        Behavior::Json {
            status: 403,
            body: r#"{"error":{"message":"Claude unavailable"}}"#.into(),
        },
        Behavior::Json {
            status: 200,
            body: r#"{"choices":[{"message":{"role":"assistant","content":"Hi"}}]}"#.into(),
        },
    ]))
    .await;
    let store = Store::open(temp_db()).unwrap();
    let id = store.keys_add_bulk("sk-or-v1-cccccccc").unwrap().added[0].clone();

    let cfg = Config {
        claude_probe_model: "anthropic/claude-haiku-4.5".into(),
        openrouter_probe_model: "google/gemini-2.5-flash".into(),
        ..Config::default()
    };
    let (p, _) = prober(&mock.base, store.clone(), cfg);

    let updated = p.probe(Some(std::slice::from_ref(&id))).await.unwrap();
    assert_eq!(updated[0].claude_usable, Some(false));
    assert_eq!(
        updated[0].claude_model.as_deref(),
        Some("anthropic/claude-haiku-4.5")
    );
    assert_eq!(updated[0].model_probes.len(), 2);
    assert!(updated[0]
        .model_probes
        .iter()
        .any(|m| m.model == "anthropic/claude-haiku-4.5" && !m.usable));
    assert!(updated[0]
        .model_probes
        .iter()
        .any(|m| m.model == "google/gemini-2.5-flash" && m.usable));

    let requests = mock.requests();
    assert_eq!(requests[2].path, "/v1/messages");
    assert_eq!(requests[3].path, "/v1/chat/completions");
}

#[tokio::test]
async fn custom_pool_none_balance_and_traffic_only_liveness() {
    use orp_core::types::{
        CreateCustomPoolInput, CustomPoolBalanceMode, CustomPoolLivenessMode,
        CustomPoolProtocolPreset,
    };

    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: r#"{"data":[{"id":"llama3"}]}"#.into(),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();
    store
        .custom_pools_create(CreateCustomPoolInput {
            slug: "local-ollama".into(),
            display_name: "Local Ollama".into(),
            base_url: mock.base.clone(),
            protocol_preset: CustomPoolProtocolPreset::OpenAiCompatible,
            openai_auth_scheme: None,
            anthropic_auth_scheme: None,
            openai_path_prefix: None,
            anthropic_messages_path: None,
            balance_mode: CustomPoolBalanceMode::None,
            balance_path: None,
            liveness_mode: CustomPoolLivenessMode::TrafficOnly,
            liveness_model: None,
            key_prefix_hint: None,
            scheduled_probe_interval_secs: None,
        })
        .unwrap();

    let (p, _) = prober(&mock.base, store.clone(), Config::default());

    // import_and_verify skips balance HTTP calls for balanceMode = none.
    let imported = p
        .import_and_verify("ollama", KeyProvider::Custom("local-ollama".into()))
        .await
        .unwrap();
    assert_eq!(imported.added.len(), 1);
    assert!(
        mock.requests().is_empty(),
        "balanceMode=none must not hit the upstream on import"
    );
    let key_id = imported.added[0].clone();

    // Cooldown expiry under trafficOnly recovers to Active with ZERO HTTP calls.
    store
        .apply_key_action_for_test(&key_id, Duration::ZERO)
        .unwrap();
    tokio::time::sleep(Duration::from_millis(5)).await;
    assert_eq!(p.sweep().await.unwrap(), 1);
    assert_eq!(store.key_by_id(&key_id).unwrap().status, KeyStatus::Active);
    assert!(
        mock.requests().is_empty(),
        "trafficOnly sweep must recover without hitting upstream"
    );

    // Manual probe falls back to 0-token GET /v1/models and still skips balance.
    let manual = p.probe(Some(std::slice::from_ref(&key_id))).await.unwrap();
    assert_eq!(manual.len(), 1);
    assert_eq!(manual[0].status, KeyStatus::Active);
    assert_eq!(manual[0].credits_error, None);
    let req = mock.only_request();
    assert_eq!(req.method, "GET");
    assert_eq!(req.path, "/v1/models");
    assert_eq!(req.header("authorization"), Some("Bearer ollama"));
    assert!(!req.has_header("anthropic-version"));
}

#[tokio::test]
async fn custom_pool_new_api_balance_and_one_token_liveness() {
    use orp_core::types::{
        CreateCustomPoolInput, CustomPoolBalanceMode, CustomPoolLivenessMode,
        CustomPoolProtocolPreset,
    };

    let mock = MockUpstream::start(Behavior::Sequence(vec![
        // 1. Background sweep one-token probe fails with 401 -> must stay cooling
        Behavior::Json {
            status: 401,
            body: r#"{"error":{"message":"invalid token"}}"#.into(),
        },
        // 2. Manual one-token probe succeeds -> returns Active
        Behavior::Json {
            status: 200,
            body: r#"{"choices":[{"message":{"role":"assistant","content":"hi"}}]}"#.into(),
        },
        // 3. New API subscription balance
        Behavior::Json {
            status: 200,
            body: r#"{"hard_limit_usd": 50.0}"#.into(),
        },
        // 4. New API usage in cents (1250 = $12.50)
        Behavior::Json {
            status: 200,
            body: r#"{"total_usage": 1250.0}"#.into(),
        },
    ]))
    .await;

    let store = Store::open(temp_db()).unwrap();
    store
        .custom_pools_create(CreateCustomPoolInput {
            slug: "newapi-relay".into(),
            display_name: "New API Relay".into(),
            base_url: mock.base.clone(),
            protocol_preset: CustomPoolProtocolPreset::DualRelay,
            openai_auth_scheme: None,
            anthropic_auth_scheme: None,
            openai_path_prefix: None,
            anthropic_messages_path: None,
            balance_mode: CustomPoolBalanceMode::NewApi,
            balance_path: None,
            liveness_mode: CustomPoolLivenessMode::OneTokenModel,
            liveness_model: Some("gpt-4o-mini".into()),
            key_prefix_hint: None,
            scheduled_probe_interval_secs: None,
        })
        .unwrap();
    let key_id = store
        .keys_add_bulk_for("sk-newapi-key", KeyProvider::Custom("newapi-relay".into()))
        .unwrap()
        .added[0]
        .clone();

    let (p, _) = prober(&mock.base, store.clone(), Config::default());

    // Step 1: cooling key due -> sweep sends 1-token chat completion -> 401 keeps it cooling.
    store
        .apply_key_action_for_test(&key_id, Duration::ZERO)
        .unwrap();
    tokio::time::sleep(Duration::from_millis(5)).await;
    assert_eq!(p.sweep().await.unwrap(), 1);
    assert_eq!(store.key_by_id(&key_id).unwrap().status, KeyStatus::Cooling);

    // Step 2: manual probe runs 1-token chat completion (200) + New API balance -> Active + $37.50 remaining.
    let updated = p.probe(Some(std::slice::from_ref(&key_id))).await.unwrap();
    assert_eq!(updated.len(), 1);
    assert_eq!(updated[0].status, KeyStatus::Active);
    assert_eq!(updated[0].credits_total, Some(50.0));
    assert_eq!(updated[0].credits_used, Some(12.5));
    assert_eq!(updated[0].credits_remaining, Some(37.5));
    assert_eq!(updated[0].credits_currency.as_deref(), Some("USD"));
    assert_eq!(updated[0].claude_usable, None);

    let requests = mock.requests();
    assert_eq!(requests.len(), 4);
    assert_eq!(requests[0].path, "/v1/chat/completions");
    assert_eq!(requests[1].path, "/v1/chat/completions");
    assert_eq!(requests[2].path, "/v1/dashboard/billing/subscription");
    assert_eq!(requests[3].path, "/v1/dashboard/billing/usage");
}

#[tokio::test]
async fn anthropic_compatible_models_liveness_probe_sends_version_and_anthropic_auth() {
    use orp_core::types::{
        CreateCustomPoolInput, CustomPoolAuthScheme, CustomPoolBalanceMode, CustomPoolLivenessMode,
        CustomPoolProtocolPreset,
    };

    // 1. ModelsEndpoint liveness (automatic sweep + default x-api-key auth):
    // Official Anthropic `/v1/models` requires `anthropic-version: 2023-06-01`
    // alongside `x-api-key`.
    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: r#"{"data":[{"id":"claude-sonnet-4-20250514"}]}"#.into(),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();
    store
        .custom_pools_create(CreateCustomPoolInput {
            slug: "anthropic-official".into(),
            display_name: "Anthropic".into(),
            base_url: mock.base.clone(),
            protocol_preset: CustomPoolProtocolPreset::AnthropicCompatible,
            openai_auth_scheme: None,
            anthropic_auth_scheme: None,
            openai_path_prefix: None,
            anthropic_messages_path: None,
            balance_mode: CustomPoolBalanceMode::None,
            balance_path: None,
            liveness_mode: CustomPoolLivenessMode::ModelsEndpoint,
            liveness_model: None,
            key_prefix_hint: Some("sk-ant-".into()),
            scheduled_probe_interval_secs: None,
        })
        .unwrap();

    // 2. TrafficOnly manual liveness with `anthropic_auth_scheme: Bearer`
    // (`openai_auth_scheme: None`): manual probe hits `/v1/models` with
    // `authorization: Bearer ...` and `anthropic-version: 2023-06-01`.
    store
        .custom_pools_create(CreateCustomPoolInput {
            slug: "anthropic-bearer".into(),
            display_name: "Anthropic Bearer".into(),
            base_url: mock.base.clone(),
            protocol_preset: CustomPoolProtocolPreset::AnthropicCompatible,
            openai_auth_scheme: None,
            anthropic_auth_scheme: Some(CustomPoolAuthScheme::Bearer),
            openai_path_prefix: None,
            anthropic_messages_path: None,
            balance_mode: CustomPoolBalanceMode::None,
            balance_path: None,
            liveness_mode: CustomPoolLivenessMode::TrafficOnly,
            liveness_model: None,
            key_prefix_hint: None,
            scheduled_probe_interval_secs: None,
        })
        .unwrap();

    let official_key_id = store
        .keys_add_bulk_for(
            "sk-ant-api03-officialkey",
            KeyProvider::Custom("anthropic-official".into()),
        )
        .unwrap()
        .added[0]
        .clone();
    let bearer_key_id = store
        .keys_add_bulk_for(
            "sk-ant-bearer-override",
            KeyProvider::Custom("anthropic-bearer".into()),
        )
        .unwrap()
        .added[0]
        .clone();

    let (p, _) = prober(&mock.base, store.clone(), Config::default());

    // Automatic sweep on cooling ModelsEndpoint key sends x-api-key + anthropic-version.
    store
        .apply_key_action_for_test(&official_key_id, Duration::ZERO)
        .unwrap();
    tokio::time::sleep(Duration::from_millis(5)).await;
    assert_eq!(p.sweep().await.unwrap(), 1);
    assert_eq!(
        store.key_by_id(&official_key_id).unwrap().status,
        KeyStatus::Active
    );

    // Manual probe on TrafficOnly pool with Bearer override sends Bearer + anthropic-version.
    let probed = p
        .probe(Some(std::slice::from_ref(&bearer_key_id)))
        .await
        .unwrap();
    assert_eq!(probed.len(), 1);
    assert_eq!(probed[0].status, KeyStatus::Active);

    let requests = mock.requests();
    assert_eq!(requests.len(), 2);

    assert_eq!(requests[0].method, "GET");
    assert_eq!(requests[0].path, "/v1/models");
    assert_eq!(
        requests[0].header("x-api-key"),
        Some("sk-ant-api03-officialkey")
    );
    assert!(!requests[0].has_header("authorization"));
    assert_eq!(requests[0].header("anthropic-version"), Some("2023-06-01"));

    assert_eq!(requests[1].method, "GET");
    assert_eq!(requests[1].path, "/v1/models");
    assert_eq!(
        requests[1].header("authorization"),
        Some("Bearer sk-ant-bearer-override")
    );
    assert!(!requests[1].has_header("x-api-key"));
    assert_eq!(requests[1].header("anthropic-version"), Some("2023-06-01"));
}

#[tokio::test]
async fn an_inconclusive_probe_recools_without_escalating() {
    // 429/5xx/unreachable say nothing about the key: no new failure, no
    // doubled backoff — an upstream outage must not ratchet the whole pool.
    for status in [429u16, 503] {
        let mock = MockUpstream::start(Behavior::Json {
            status,
            body: "{}".into(),
        })
        .await;
        let store = Store::open(temp_db()).unwrap();
        let id = store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap().added[0].clone();
        store
            .apply_key_action_for_test(&id, Duration::from_millis(1))
            .unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        let config = Config {
            cooldown_server_error_secs: 10,
            ..Config::default()
        };
        let (p, _) = prober(&mock.base, store.clone(), config);

        p.sweep().await.unwrap();
        let after = store.key_by_id(&id).unwrap();
        assert_eq!(after.status, KeyStatus::Cooling, "{status}");
        assert_eq!(
            after.consecutive_failures, 1,
            "{status} counted as a failure"
        );
        let until = after.cooldown_until.unwrap();
        assert!(
            until < chrono::Utc::now() + chrono::Duration::seconds(11),
            "{status} escalated the backoff"
        );
    }
}

#[tokio::test]
async fn repeated_auth_failures_on_probe_kill_at_the_threshold() {
    let mock = MockUpstream::start(Behavior::Json {
        status: 401,
        body: r#"{"error":{"message":"User not found."}}"#.into(),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();
    let id = store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap().added[0].clone();
    // A rate-limit cooldown is not an auth strike.
    store
        .apply_key_action_for_test(&id, Duration::from_millis(1))
        .unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    let (p, _) = prober(&mock.base, store.clone(), Config::default());

    p.probe(Some(std::slice::from_ref(&id))).await.unwrap();
    assert_eq!(
        store.key_by_id(&id).unwrap().status,
        KeyStatus::Cooling,
        "first auth strike only cools"
    );
    p.probe(Some(std::slice::from_ref(&id))).await.unwrap();
    assert_eq!(
        store.key_by_id(&id).unwrap().status,
        KeyStatus::Dead,
        "second consecutive auth strike kills"
    );
}

#[tokio::test]
async fn openai_one_token_probe_adapts_reasoning_output_limits_and_responses_api() {
    use orp_core::types::{
        CreateCustomPoolInput, CustomPoolBalanceMode, CustomPoolLivenessMode,
        CustomPoolProtocolPreset,
    };

    // 1. Reasoning model hitting the exact OpenAI 400 error:
    //    "Could not finish the message because max_tokens or model output limit
    //     was reached. Please try again with higher max_tokens."
    //    Should retry with higher token limit (512), then omit limit and pass!
    let mock_reasoning = MockUpstream::start(Behavior::Sequence(vec![
        Behavior::Json {
            status: 400,
            body: r#"{"error":{"message":"Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."}}"#.into(),
        },
        Behavior::Json {
            status: 400,
            body: r#"{"error":{"message":"Could not finish the message because max_tokens or model output limit was reached. Please try again with higher max_tokens."}}"#.into(),
        },
        Behavior::Json {
            status: 200,
            body: r#"{"choices":[{"message":{"role":"assistant","content":"OK"}}]}"#.into(),
        },
    ]))
    .await;

    let store = Store::open(temp_db()).unwrap();
    store
        .custom_pools_create(CreateCustomPoolInput {
            slug: "openai-reasoning".into(),
            display_name: "OpenAI".into(),
            base_url: mock_reasoning.base.clone(),
            protocol_preset: CustomPoolProtocolPreset::OpenAiCompatible,
            openai_auth_scheme: None,
            anthropic_auth_scheme: None,
            openai_path_prefix: None,
            anthropic_messages_path: None,
            balance_mode: CustomPoolBalanceMode::None,
            balance_path: None,
            liveness_mode: CustomPoolLivenessMode::OneTokenModel,
            liveness_model: Some("gpt-6-luna".into()),
            key_prefix_hint: Some("sk-".into()),
            scheduled_probe_interval_secs: None,
        })
        .unwrap();
    let key_id = store
        .keys_add_bulk_for(
            "sk-proj-officialkey123456",
            KeyProvider::Custom("openai-reasoning".into()),
        )
        .unwrap()
        .added[0]
        .clone();

    let (p, _) = prober(&mock_reasoning.base, store.clone(), Config::default());
    let updated = p.probe(Some(std::slice::from_ref(&key_id))).await.unwrap();
    assert_eq!(updated[0].status, KeyStatus::Active);
    assert!(updated[0].last_error.is_none());

    let reqs = mock_reasoning.requests();
    assert_eq!(reqs.len(), 3);
    let body0: serde_json::Value = serde_json::from_slice(&reqs[0].body).unwrap();
    let body1: serde_json::Value = serde_json::from_slice(&reqs[1].body).unwrap();
    let body2: serde_json::Value = serde_json::from_slice(&reqs[2].body).unwrap();
    assert_eq!(body0["max_tokens"], 16);
    assert!(body1.get("max_tokens").is_none());
    assert_eq!(body1["max_completion_tokens"], 256);
    assert_eq!(body2["max_completion_tokens"], 512);

    // 2. Responses-only model falls back automatically to `/v1/responses`.
    let mock_responses = MockUpstream::start(Behavior::Sequence(vec![
        Behavior::Json {
            status: 404,
            body: r#"{"error":{"message":"This model is only supported in v1/responses and not in v1/chat/completions."}}"#.into(),
        },
        Behavior::Json {
            status: 400,
            body: r#"{"error":{"message":"Could not finish the message because max_tokens or model output limit was reached. Please try again with higher max_output_tokens."}}"#.into(),
        },
        Behavior::Json {
            status: 200,
            body: r#"{"id":"resp_1","output_text":"OK"}"#.into(),
        },
    ]))
    .await;

    let store2 = Store::open(temp_db()).unwrap();
    store2
        .custom_pools_create(CreateCustomPoolInput {
            slug: "openai-resp".into(),
            display_name: "OpenAI Resp".into(),
            base_url: mock_responses.base.clone(),
            protocol_preset: CustomPoolProtocolPreset::OpenAiCompatible,
            openai_auth_scheme: None,
            anthropic_auth_scheme: None,
            openai_path_prefix: None,
            anthropic_messages_path: None,
            balance_mode: CustomPoolBalanceMode::None,
            balance_path: None,
            liveness_mode: CustomPoolLivenessMode::OneTokenModel,
            liveness_model: Some("gpt-5-pro".into()),
            key_prefix_hint: Some("sk-".into()),
            scheduled_probe_interval_secs: None,
        })
        .unwrap();
    let key_id2 = store2
        .keys_add_bulk_for(
            "sk-proj-responseskey12345",
            KeyProvider::Custom("openai-resp".into()),
        )
        .unwrap()
        .added[0]
        .clone();

    let (p2, _) = prober(&mock_responses.base, store2.clone(), Config::default());
    let updated2 = p2
        .probe(Some(std::slice::from_ref(&key_id2)))
        .await
        .unwrap();
    assert_eq!(updated2[0].status, KeyStatus::Active);
    let reqs2 = mock_responses.requests();
    assert_eq!(reqs2.len(), 3);
    assert_eq!(reqs2[0].path, "/v1/chat/completions");
    assert_eq!(reqs2[1].path, "/v1/responses");
    assert_eq!(reqs2[2].path, "/v1/responses");
    let rbody1: serde_json::Value = serde_json::from_slice(&reqs2[1].body).unwrap();
    let rbody2: serde_json::Value = serde_json::from_slice(&reqs2[2].body).unwrap();
    assert_eq!(rbody1["max_output_tokens"], 64);
    assert_eq!(rbody2["max_output_tokens"], 512);

    // 3. OpenAI 429 `insufficient_quota` is treated as Rejected (escalates failures),
    //    not Inconclusive rate-limit.
    let mock_quota = MockUpstream::start(Behavior::Json {
        status: 429,
        body: r#"{"error":{"message":"You exceeded your current quota.","type":"insufficient_quota","code":"insufficient_quota"}}"#.into(),
    })
    .await;
    let store3 = Store::open(temp_db()).unwrap();
    store3
        .custom_pools_create(CreateCustomPoolInput {
            slug: "openai-quota".into(),
            display_name: "OpenAI Quota".into(),
            base_url: mock_quota.base.clone(),
            protocol_preset: CustomPoolProtocolPreset::OpenAiCompatible,
            openai_auth_scheme: None,
            anthropic_auth_scheme: None,
            openai_path_prefix: None,
            anthropic_messages_path: None,
            balance_mode: CustomPoolBalanceMode::None,
            balance_path: None,
            liveness_mode: CustomPoolLivenessMode::OneTokenModel,
            liveness_model: Some("gpt-4o-mini".into()),
            key_prefix_hint: Some("sk-".into()),
            scheduled_probe_interval_secs: None,
        })
        .unwrap();
    let key_id3 = store3
        .keys_add_bulk_for(
            "sk-proj-noquotakey123456",
            KeyProvider::Custom("openai-quota".into()),
        )
        .unwrap()
        .added[0]
        .clone();
    let (p3, _) = prober(&mock_quota.base, store3.clone(), Config::default());
    p3.probe(Some(std::slice::from_ref(&key_id3)))
        .await
        .unwrap();
    let after1 = store3.key_by_id(&key_id3).unwrap();
    assert_eq!(after1.status, KeyStatus::Cooling);
    assert_eq!(after1.consecutive_failures, 1);
    p3.probe(Some(std::slice::from_ref(&key_id3)))
        .await
        .unwrap();
    let after2 = store3.key_by_id(&key_id3).unwrap();
    assert_eq!(after2.status, KeyStatus::Cooling);
    assert_eq!(
        after2.consecutive_failures, 2,
        "insufficient_quota must escalate failures instead of staying inconclusive"
    );
}

#[tokio::test]
async fn custom_pool_list_models_sorts_chat_first_and_falls_back_across_keys() {
    use orp_core::keypool::list_custom_pool_models;
    use orp_core::types::{
        CreateCustomPoolInput, CustomPoolBalanceMode, CustomPoolLivenessMode,
        CustomPoolProtocolPreset,
    };

    let mock = MockUpstream::start(Behavior::Sequence(vec![
        // First key fails with 401 -> should fall back to second key
        Behavior::Json {
            status: 401,
            body: r#"{"error":{"message":"Incorrect API key"}}"#.into(),
        },
        Behavior::Json {
            status: 200,
            body: r#"{"data":[
                {"id":"text-embedding-3-small","owned_by":"system"},
                {"id":"gpt-5-mini","owned_by":"openai"},
                {"id":"dall-e-3","owned_by":"openai"},
                {"id":"gpt-4o-mini","owned_by":"openai"}
            ]}"#
            .into(),
        },
    ]))
    .await;

    let store = Store::open(temp_db()).unwrap();
    let pool = store
        .custom_pools_create(CreateCustomPoolInput {
            slug: "openai".into(),
            display_name: "OpenAI".into(),
            base_url: mock.base.clone(),
            protocol_preset: CustomPoolProtocolPreset::OpenAiCompatible,
            openai_auth_scheme: None,
            anthropic_auth_scheme: None,
            openai_path_prefix: None,
            anthropic_messages_path: None,
            balance_mode: CustomPoolBalanceMode::None,
            balance_path: None,
            liveness_mode: CustomPoolLivenessMode::OneTokenModel,
            liveness_model: Some("gpt-4o-mini".into()),
            key_prefix_hint: Some("sk-".into()),
            scheduled_probe_interval_secs: None,
        })
        .unwrap();

    let models = list_custom_pool_models(
        &reqwest::Client::new(),
        &pool,
        &["sk-bad-key".to_string(), "sk-good-key".to_string()],
    )
    .await
    .unwrap();

    let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
    // Chat models sorted first alphabetically, non-chat models after.
    assert_eq!(
        ids,
        vec![
            "gpt-4o-mini",
            "gpt-5-mini",
            "dall-e-3",
            "text-embedding-3-small"
        ]
    );
    assert!(!models[0].skip_by_default);
    assert!(!models[1].skip_by_default);
    assert!(models[2].skip_by_default);
    assert!(models[3].skip_by_default);

    let reqs = mock.requests();
    assert_eq!(reqs.len(), 2);
    assert_eq!(reqs[0].header("authorization"), Some("Bearer sk-bad-key"));
    assert_eq!(reqs[1].header("authorization"), Some("Bearer sk-good-key"));
}

#[tokio::test]
async fn scheduled_pool_probe_checks_active_and_cooling_skips_dead_and_disabled() {
    use orp_core::types::{
        CreateCustomPoolInput, CustomPoolBalanceMode, CustomPoolLivenessMode,
        CustomPoolProtocolPreset,
    };

    let mock = MockUpstream::start(Behavior::Sequence(vec![
        // Active key fails with 401 -> moves to cooling (auth strike 1)
        Behavior::Json {
            status: 401,
            body: r#"{"error":{"message":"Incorrect API key"}}"#.into(),
        },
        // Cooling key succeeds -> recovers to active
        Behavior::Json {
            status: 200,
            body: r#"{"choices":[{"message":{"role":"assistant","content":"OK"}}]}"#.into(),
        },
    ]))
    .await;

    let store = Store::open(temp_db()).unwrap();
    store
        .custom_pools_create(CreateCustomPoolInput {
            slug: "openai-sched".into(),
            display_name: "OpenAI Scheduled".into(),
            base_url: mock.base.clone(),
            protocol_preset: CustomPoolProtocolPreset::OpenAiCompatible,
            openai_auth_scheme: None,
            anthropic_auth_scheme: None,
            openai_path_prefix: None,
            anthropic_messages_path: None,
            balance_mode: CustomPoolBalanceMode::None,
            balance_path: None,
            liveness_mode: CustomPoolLivenessMode::OneTokenModel,
            liveness_model: Some("gpt-4o-mini".into()),
            key_prefix_hint: Some("sk-".into()),
            scheduled_probe_interval_secs: Some(300),
        })
        .unwrap();

    let provider = KeyProvider::Custom("openai-sched".into());
    let ids = store
        .keys_add_bulk_for(
            "sk-active-key-1111\nsk-cooling-key-2222\nsk-disabled-key-3333\nsk-dead-key-4444",
            provider,
        )
        .unwrap()
        .added;
    // ids[0]: active
    // ids[1]: cooling (far in future so normal sweep wouldn't touch it)
    store
        .apply_key_action_for_test(&ids[1], Duration::from_secs(3600))
        .unwrap();
    // ids[2]: disabled
    store.keys_set_enabled(&ids[2], false).unwrap();
    // ids[3]: dead
    store.mark_dead_for_test(&ids[3]).unwrap();

    let (p, _) = prober(
        &mock.base,
        store.clone(),
        Config {
            credits_concurrency: 1,
            ..Config::default()
        },
    );

    // Just created -> not due yet!
    let ran_early = p.run_due_scheduled_probes().await.unwrap();
    assert!(ran_early.is_empty());
    assert!(mock.requests().is_empty());

    // Backdate `last_scheduled_probe_at` by 10 minutes -> now due!
    store
        .custom_pools_mark_scheduled_probe_at(
            "openai-sched",
            chrono::Utc::now() - chrono::TimeDelta::minutes(10),
        )
        .unwrap();

    let ran = p.run_due_scheduled_probes().await.unwrap();
    assert_eq!(ran.len(), 1);
    assert_eq!(ran[0].slug, "openai-sched");
    assert!(ran[0].last_scheduled_probe_at.is_some());

    // Only the active & cooling keys were probed (disabled & dead untouched).
    assert_eq!(mock.requests().len(), 2);
    assert_eq!(store.key_by_id(&ids[0]).unwrap().status, KeyStatus::Cooling);
    assert_eq!(store.key_by_id(&ids[1]).unwrap().status, KeyStatus::Active);
    assert_eq!(
        store.key_by_id(&ids[2]).unwrap().status,
        KeyStatus::Disabled
    );
    assert_eq!(store.key_by_id(&ids[3]).unwrap().status, KeyStatus::Dead);

    // Calling again immediately must NOT re-run since `last_scheduled_probe_at` was stamped.
    let ran_again = p.run_due_scheduled_probes().await.unwrap();
    assert!(ran_again.is_empty());
    assert_eq!(mock.requests().len(), 2);
}
