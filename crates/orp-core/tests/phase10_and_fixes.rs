//! Integration tests covering Phase 10 (streaming & buffered token accounting,
//! stream truncation) and regression guards for the architecture refactor.

mod support;

use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::post;
use axum::Router;
use bytes::Bytes;
use chrono::Utc;
use orp_core::proxy::{router, AppState, StaticKeySource};
use orp_core::store::{LogQuery, Store};
use orp_core::types::{ErrorKind, KeyProvider, KeyStatus};
use orp_core::Config;
use serde_json::json;
use tokio::net::TcpListener;

use support::{client, start_proxy_observed};

async fn spawn_custom_upstream(app: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{addr}")
}

#[tokio::test]
async fn phase10_extracts_tokens_from_openai_chat_sse_stream() {
    let upstream = spawn_custom_upstream(Router::new().route(
        "/v1/chat/completions",
        post(|| async {
            let stream = async_stream::stream! {
                yield Ok::<Bytes, std::io::Error>(Bytes::from_static(
                    b"data: {\"id\":\"1\",\"choices\":[{\"delta\":{\"content\":\"hel\"}}]}\n\n",
                ));
                tokio::time::sleep(Duration::from_millis(25)).await;
                yield Ok(Bytes::from_static(
                    b"data: {\"id\":\"1\",\"choices\":[],\"usage\":{\"prompt_tokens\":42,\"completion_tokens\":19}}\n\n",
                ));
                yield Ok(Bytes::from_static(b"data: [DONE]\n\n"));
            };
            let mut resp = Response::new(Body::from_stream(stream));
            resp.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/event-stream"),
            );
            resp
        }),
    ))
    .await;

    let (proxy, obs) = start_proxy_observed(
        &upstream,
        Arc::new(StaticKeySource::new("sk-or-v1-test1234")),
    )
    .await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .header("content-type", "application/json")
        .body(json!({ "model": "openai/gpt-4o", "stream": true }).to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = resp.text().await.unwrap();
    assert!(body.contains("[DONE]"));

    assert_eq!(obs.started().len(), 1);
    let log = obs.only();
    assert!(log.streamed);
    assert_eq!(log.prompt_tokens, Some(42));
    assert_eq!(log.completion_tokens, Some(19));
    assert!(log.total_ms >= log.latency_ms);
    assert_eq!(log.error_kind, None);
}

#[tokio::test]
async fn phase10_extracts_tokens_from_buffered_anthropic_messages() {
    let upstream = spawn_custom_upstream(Router::new().route(
        "/v1/messages",
        post(|| async {
            let mut resp = Response::new(Body::from(
                "\n  \n{\"id\":\"msg_1\",\"usage\":{\"input_tokens\":100,\"cache_read_input_tokens\":25,\"output_tokens\":60}}",
            ));
            resp.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            );
            resp
        }),
    ))
    .await;

    let (proxy, obs) = start_proxy_observed(
        &upstream,
        Arc::new(StaticKeySource::new("sk-or-v1-test1234")),
    )
    .await;

    let resp = client()
        .post(format!("{proxy}/v1/messages"))
        .header("content-type", "application/json")
        .body(json!({ "model": "anthropic/claude-sonnet-4" }).to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let _ = resp.text().await.unwrap();

    let log = obs.only();
    assert!(!log.streamed);
    assert_eq!(log.prompt_tokens, Some(125));
    assert_eq!(log.completion_tokens, Some(60));
    assert_eq!(log.error_kind, None);
}

#[tokio::test]
async fn dead_key_stays_dead_after_failed_manual_probe() {
    let store = Store::open_in_memory().unwrap();
    let imported = store.keys_add_bulk("sk-or-v1-deadkey1234").unwrap();
    let id = &imported.added[0];
    store.mark_dead_for_test(id).unwrap();

    let after = store
        .mark_probe_failure(id, Duration::from_secs(15), "probe returned 401")
        .unwrap();
    assert_eq!(after.status, KeyStatus::Dead);
    assert!(
        after.cooldown_until.is_none(),
        "dead key must never gain cooldown_until"
    );
    assert_eq!(after.last_error.as_deref(), Some("probe returned 401"));
    assert!(store.keys_due_for_probe().unwrap().is_empty());
}

#[tokio::test]
async fn logs_and_usage_support_provider_key_model_and_search_filters() {
    let store = Store::open_in_memory().unwrap();
    let now = Utc::now();

    let mut or_log = orp_core::types::RequestLog {
        id: "or-1".into(),
        ts: now,
        endpoint: "/v1/chat/completions".into(),
        method: "POST".into(),
        model: Some("openai/gpt-4o".into()),
        key_id: Some("k-or".into()),
        key_masked: Some("sk-or-v1-aaa...1111".into()),
        attempted_key_ids: vec!["k-or".into()],
        origin: orp_core::types::RequestOrigin::Upstream,
        error_kind: None,
        status_code: Some(200),
        client_status: 200,
        latency_ms: 100,
        total_ms: 150,
        streamed: true,
        prompt_tokens: Some(10),
        completion_tokens: Some(20),
        retry_count: 0,
        error: None,
    };
    let ds_log = orp_core::types::RequestLog {
        id: "ds-1".into(),
        ts: now,
        endpoint: "/deepseek/v1/chat/completions".into(),
        method: "POST".into(),
        model: Some("deepseek-chat".into()),
        key_id: Some("k-ds".into()),
        key_masked: Some("sk-ds...2222".into()),
        attempted_key_ids: vec!["k-ds".into()],
        origin: orp_core::types::RequestOrigin::Upstream,
        error_kind: Some(ErrorKind::UpstreamStatus),
        status_code: Some(429),
        client_status: 429,
        latency_ms: 80,
        total_ms: 80,
        streamed: false,
        prompt_tokens: None,
        completion_tokens: None,
        retry_count: 1,
        error: Some("rate limit exceeded".into()),
    };
    store.log_request(&or_log).unwrap();
    store.log_request(&ds_log).unwrap();

    let or_page = store
        .logs_list(&LogQuery {
            limit: 10,
            provider: Some(KeyProvider::OpenRouter),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(or_page.total, 1);
    assert_eq!(or_page.items[0].id, "or-1");

    let search_page = store
        .logs_list(&LogQuery {
            limit: 10,
            search: Some("rate limit".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(search_page.total, 1);
    assert_eq!(search_page.items[0].id, "ds-1");

    let ds_usage = store
        .usage_summary_filtered(
            now - chrono::Duration::minutes(5),
            now + chrono::Duration::minutes(5),
            6,
            Some(KeyProvider::DeepSeek),
        )
        .unwrap();
    assert_eq!(ds_usage.total_requests, 1);
    assert_eq!(ds_usage.total_tokens, 0);

    let or_usage = store
        .usage_summary_filtered(
            now - chrono::Duration::minutes(5),
            now + chrono::Duration::minutes(5),
            6,
            Some(KeyProvider::OpenRouter),
        )
        .unwrap();
    assert_eq!(or_usage.total_requests, 1);
    assert_eq!(or_usage.total_tokens, 30);

    // Silence unused mut warning if we ever extend `or_log`.
    or_log.retry_count = 0;
    assert_eq!(or_log.retry_count, 0);
}

#[tokio::test]
async fn live_config_swap_updates_proxy_api_key_without_restart() {
    let upstream = spawn_custom_upstream(Router::new().route(
        "/v1/models",
        axum::routing::get(|| async {
            Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"data":[]}"#))
                .unwrap()
        }),
    ))
    .await;

    let cfg = Config {
        upstream_base: upstream,
        proxy_api_key: "sk-kp-first".into(),
        ..Config::default()
    };
    let state = AppState::with_key_source(cfg, Arc::new(StaticKeySource::new("sk-or-v1-test1234")))
        .unwrap();
    let shared_cfg = state.config.clone();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router(state)).await.unwrap();
    });

    let ok1 = client()
        .get(format!("http://{addr}/v1/models"))
        .header("authorization", "Bearer sk-kp-first")
        .send()
        .await
        .unwrap();
    assert_eq!(ok1.status(), StatusCode::OK);

    // Hot-swap config without restarting the listener.
    let mut updated = (*shared_cfg.load_full()).clone();
    updated.proxy_api_key = "sk-kp-second".into();
    shared_cfg.store(Arc::new(updated));

    let rejected = client()
        .get(format!("http://{addr}/v1/models"))
        .header("authorization", "Bearer sk-kp-first")
        .send()
        .await
        .unwrap();
    assert_eq!(rejected.status(), StatusCode::UNAUTHORIZED);

    let ok2 = client()
        .get(format!("http://{addr}/v1/models"))
        .header("authorization", "Bearer sk-kp-second")
        .send()
        .await
        .unwrap();
    assert_eq!(ok2.status(), StatusCode::OK);
}
