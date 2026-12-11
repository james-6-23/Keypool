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
    let model = "openai/gpt-4o";

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body(format!(r#"{{"model":"{model}"}}"#))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    let logs = page(&store);
    assert_eq!(logs.len(), 1);
    let log = &logs[0];
    assert_eq!(log.endpoint, "/v1/chat/completions");
    assert_eq!(log.model.as_deref(), Some(model));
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
    // Phase 10 observes the true end-of-stream duration, so total_ms >= latency_ms.
    assert!(logs[0].total_ms >= logs[0].latency_ms);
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
async fn router_rejections_are_logged_as_not_routed() {
    // CONTRACT.md §3.1 `notRouted`. This inverts the Phase 4 behaviour, and the
    // reason is the user it affects: base-URL confusion (`/api` vs `/api/v1`,
    // or a client that appends its own `/v1`) produces a stream of 404s that
    // the router rejects before any forwarding. Unlogged, the dashboard reads
    // as "no traffic" when the truth is "traffic is arriving and bouncing" —
    // and those two send a user in opposite directions.
    let mock = MockUpstream::start(Behavior::Echo).await;
    let store = Store::open(temp_db()).unwrap();
    store.keys_add_bulk("sk-or-v1-aaaaaaaa").unwrap();
    let proxy = start_proxy_with_store(&mock.base, store.clone()).await;

    // Wrong path — the classic "forgot /v1" or "doubled /v1" mistake.
    let unknown = client()
        .post(format!("{proxy}/v1/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(unknown.status(), 404);

    // Right path, wrong verb. The nastier one: the URL looks correct.
    let wrong_verb = client()
        .post(format!("{proxy}/v1/models"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_verb.status(), 405);

    let logs = page(&store);
    assert_eq!(logs.len(), 2, "router rejections must be logged");

    // Newest first.
    let m405 = &logs[0];
    let m404 = &logs[1];

    assert_eq!(m404.endpoint, "/v1/completions");
    assert_eq!(m404.method, "POST");
    assert_eq!(m404.client_status, 404);
    assert_eq!(m405.endpoint, "/v1/models");
    assert_eq!(m405.method, "POST");
    assert_eq!(m405.client_status, 405);

    for log in [m404, m405] {
        assert_eq!(log.error_kind, Some(ErrorKind::NotRouted));
        assert_eq!(log.origin, RequestOrigin::Proxy);
        assert_eq!(log.status_code, None, "the upstream was never asked");
        assert!(log.attempted_key_ids.is_empty(), "no key may be consumed");
    }

    // Nothing went upstream and no key was charged.
    assert!(mock.requests().is_empty());
    assert_eq!(store.keys_list().unwrap()[0].total_requests, 0);
}

#[tokio::test]
async fn a_not_routed_error_body_matches_the_route_family() {
    // A 405 on /v1/messages must still be Anthropic-shaped, or Claude Code
    // renders garbage over the top of an already-confusing misconfiguration.
    let mock = MockUpstream::start(Behavior::Echo).await;
    let store = Store::open(temp_db()).unwrap();
    let proxy = start_proxy_with_store(&mock.base, store).await;

    let anthropic: serde_json::Value = client()
        .get(format!("{proxy}/v1/messages"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(anthropic["type"], "error");
    assert_eq!(anthropic["error"]["type"], "invalid_request_error");

    let openai: serde_json::Value = client()
        .post(format!("{proxy}/v1/embeddings"))
        .body("{}")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(openai["error"]["type"], "invalid_request_error");
    assert!(openai.get("type").is_none());
}

#[tokio::test]
async fn a_routed_request_produces_exactly_one_log() {
    // The fallback must not double-count anything the router did match.
    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: "{}".into(),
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
    client()
        .get(format!("{proxy}/health"))
        .send()
        .await
        .unwrap();

    let logs = page(&store);
    assert_eq!(logs.len(), 1, "/health must not be logged as a request");
    assert_eq!(logs[0].error_kind, None);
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

#[tokio::test]
async fn custom_pool_crud_promote_and_cascade_delete_preserves_requests() {
    use orp_core::store::SaveEndpointPresetInput;
    use orp_core::tester::EndpointAuth;
    use orp_core::types::{
        CreateCustomPoolInput, CustomPoolBalanceMode, CustomPoolLivenessMode,
        CustomPoolProtocolPreset, KeyProvider, PromotePresetToPoolInput, UpdateCustomPoolInput,
    };

    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: r#"{"id":"cmpl-1","choices":[]}"#.into(),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();

    // Save an Endpoint Lab preset with a secret.
    let preset = store
        .save_endpoint_preset(SaveEndpointPresetInput {
            id: None,
            label: "My New API".into(),
            base_url: mock.base.clone(),
            raw_url_mode: false,
            protocol_hint: None,
            vendor_hint: Some("New API".into()),
            auth: EndpointAuth::Ephemeral {
                api_key: "sk-preset-promoted-secret".into(),
            },
        })
        .unwrap();

    // Host-mismatch promotion with a saved preset must be rejected.
    let mismatch = store.custom_pools_promote_from_preset(PromotePresetToPoolInput {
        pool: CreateCustomPoolInput {
            slug: "evil-pool".into(),
            display_name: "Evil".into(),
            base_url: "https://attacker.example.com".into(),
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
        },
        auth: EndpointAuth::Preset {
            preset_id: preset.id.clone(),
        },
        extra_api_keys: vec![],
        key_label: None,
    });
    assert!(mismatch.is_err());
    assert!(store.custom_pools_get("evil-pool").unwrap().is_none());

    // Valid promotion reads the saved preset key purely in Rust and creates the pool.
    let promoted = store
        .custom_pools_promote_from_preset(PromotePresetToPoolInput {
            pool: CreateCustomPoolInput {
                slug: "relay-1".into(),
                display_name: "Relay One".into(),
                base_url: mock.base.clone(),
                protocol_preset: CustomPoolProtocolPreset::DualRelay,
                openai_auth_scheme: None,
                anthropic_auth_scheme: None,
                openai_path_prefix: None,
                anthropic_messages_path: None,
                balance_mode: CustomPoolBalanceMode::NewApi,
                balance_path: None,
                liveness_mode: CustomPoolLivenessMode::ModelsEndpoint,
                liveness_model: None,
                key_prefix_hint: Some("sk-".into()),
                scheduled_probe_interval_secs: None,
            },
            auth: EndpointAuth::Preset {
                preset_id: preset.id.clone(),
            },
            extra_api_keys: vec!["ollama".into()],
            key_label: Some("from-lab".into()),
        })
        .unwrap();
    assert_eq!(promoted.pool.slug, "relay-1");
    assert_eq!(promoted.imported_keys, 2);
    assert_eq!(
        store
            .keys_count_for(KeyProvider::Custom("relay-1".into()))
            .unwrap(),
        2
    );

    // Update pool metadata in place.
    let updated = store
        .custom_pools_update(UpdateCustomPoolInput {
            slug: "relay-1".into(),
            display_name: "Relay One Updated".into(),
            base_url: mock.base.clone(),
            protocol_preset: CustomPoolProtocolPreset::DualRelay,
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
    assert_eq!(updated.display_name, "Relay One Updated");

    // Send a request through `/p/relay-1/v1/chat/completions` so it is logged.
    let proxy = start_proxy_with_store(&mock.base, store.clone()).await;
    let resp = client()
        .post(format!("{proxy}/p/relay-1/v1/chat/completions"))
        .body(r#"{"model":"gpt-4o-mini"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(
        mock.only_request().header("authorization"),
        Some("Bearer sk-preset-promoted-secret")
    );

    // Provider-filtered logs find the custom pool request.
    let filtered = store
        .logs_list(&LogQuery {
            limit: 20,
            provider: Some(KeyProvider::Custom("relay-1".into())),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(filtered.total, 1);
    assert_eq!(filtered.items[0].endpoint, "/p/relay-1/v1/chat/completions");

    // Cascade delete removes the pool and all its keys, while preserving requests!
    let deleted = store.custom_pools_delete_cascade("relay-1").unwrap();
    assert_eq!(deleted.slug, "relay-1");
    assert_eq!(deleted.deleted_keys, 2);
    assert!(store.custom_pools_get("relay-1").unwrap().is_none());
    assert_eq!(
        store
            .keys_count_for(KeyProvider::Custom("relay-1".into()))
            .unwrap(),
        0
    );

    let logs_after = store
        .logs_list(&LogQuery {
            limit: 20,
            provider: Some(KeyProvider::Custom("relay-1".into())),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(
        logs_after.total, 1,
        "request logs must survive custom pool cascade deletion"
    );
}
