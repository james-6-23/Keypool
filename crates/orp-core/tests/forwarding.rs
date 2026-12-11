//! Integration tests for Phases 1-3, against the mock upstream in `support`.
//!
//! Nothing here touches the network beyond loopback.

mod support;

use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::StreamExt;
use orp_core::proxy::StaticKeySource;
use orp_core::store::{LogQuery, Store};
use orp_core::types::{ErrorKind, KeyProvider, RequestOrigin};
use serde_json::Value;
use support::{
    client, start_proxy, start_proxy_observed, start_proxy_observed_with_config,
    start_proxy_with_config, temp_db, Behavior, CountingKeySource, MockUpstream, TEST_KEY,
};

fn keys() -> Arc<StaticKeySource> {
    Arc::new(StaticKeySource::new(TEST_KEY))
}

#[tokio::test]
async fn request_model_is_recorded_without_rewriting_the_body() {
    let mock = MockUpstream::start(Behavior::Echo).await;
    let (proxy, logs) = start_proxy_observed(&mock.base, keys()).await;
    let model = "anthropic/claude-haiku-4.5";
    let body = format!(r#"{{"model":"{model}","messages":[]}}"#);

    let response = client()
        .post(format!("{proxy}/v1/messages"))
        .header("content-type", "application/json")
        .body(body.clone())
        .send()
        .await
        .unwrap();

    assert_eq!(response.status(), 200);
    assert_eq!(mock.only_request().body.as_ref(), body.as_bytes());

    let log = logs.only();
    assert_eq!(log.model.as_deref(), Some(model));
    let started = logs.started();
    assert_eq!(started.len(), 1);
    assert_eq!(started[0].model.as_deref(), Some(model));
}

// ── Phase 1: header rules ────────────────────────────────────────────────────

#[tokio::test]
async fn client_credentials_never_reach_the_upstream() {
    let mock = MockUpstream::start(Behavior::Echo).await;
    let proxy = start_proxy(&mock.base, keys()).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        // Everything a real client might send. All three must die at the proxy.
        .header("authorization", "Bearer sk-client-should-not-leak")
        .header("x-api-key", "sk-ant-should-not-leak")
        .header("api-key", "azure-should-not-leak")
        .body(r#"{"model":"x"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    let seen = mock.only_request();
    assert_eq!(
        seen.header("authorization"),
        Some(&format!("Bearer {TEST_KEY}")[..]),
        "the pool key must be injected"
    );
    assert!(!seen.has_header("x-api-key"), "x-api-key leaked upstream");
    assert!(!seen.has_header("api-key"), "api-key leaked upstream");

    // And confirm it from the response body too, so a bug in `Recorded` cannot
    // make this test pass vacuously.
    let echoed: Value = resp.json().await.unwrap();
    let headers = echoed["headers"].as_object().unwrap();
    assert!(!headers.contains_key("x-api-key"));
    assert!(!headers.contains_key("api-key"));
    let raw = serde_json::to_string(&echoed).unwrap();
    assert!(
        !raw.contains("should-not-leak"),
        "a client credential leaked: {raw}"
    );
}

#[tokio::test]
async fn upstream_is_asked_for_an_uncompressed_body() {
    // SDKs send `accept-encoding: gzip` by default. If that reached upstream,
    // a compressed reply would blind the usage tee and every token count would
    // be null. The proxy asks for identity instead; the body is untouched.
    let mock = MockUpstream::start(Behavior::Echo).await;
    let proxy = start_proxy(&mock.base, keys()).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .header("accept-encoding", "gzip, deflate, br")
        .body(r#"{"model":"x"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(
        mock.only_request().header("accept-encoding"),
        Some("identity")
    );
}

#[tokio::test]
async fn deepseek_routes_use_only_deepseek_keys_and_map_auth_per_protocol() {
    let mock = MockUpstream::start(Behavior::Echo).await;
    let store = Store::open(temp_db()).unwrap();
    let openrouter_id = store
        .keys_add_bulk("sk-or-v1-openrouter1234")
        .unwrap()
        .added[0]
        .clone();
    let deepseek_secret = "sk-deepseek12345678";
    let deepseek_id = store
        .keys_add_bulk_for(deepseek_secret, KeyProvider::DeepSeek)
        .unwrap()
        .added[0]
        .clone();
    let config = orp_core::Config {
        deepseek_upstream_base: mock.base.clone(),
        ..orp_core::Config::default()
    };
    let proxy = start_proxy_with_config(&mock.base, store.clone(), config).await;

    for (method, path) in [
        ("POST", "/deepseek/v1/chat/completions"),
        ("POST", "/deepseek/v1/responses"),
        ("POST", "/deepseek/v1/messages"),
        ("GET", "/deepseek/v1/models"),
    ] {
        let request = client().request(
            reqwest::Method::from_bytes(method.as_bytes()).unwrap(),
            format!("{proxy}{path}"),
        );
        let response = if method == "POST" {
            request
                .body(r#"{"model":"deepseek-v4-flash"}"#)
                .send()
                .await
        } else {
            request.send().await
        }
        .unwrap();
        assert_eq!(response.status(), 200, "{method} {path}");
    }

    let requests = mock.requests();
    assert_eq!(requests.len(), 4);
    assert_eq!(requests[0].path, "/chat/completions");
    assert_eq!(
        requests[0].header("authorization"),
        Some("Bearer sk-deepseek12345678")
    );
    assert!(!requests[0].has_header("x-api-key"));
    assert!(!requests[0].has_header("http-referer"));

    assert_eq!(requests[1].path, "/responses");
    assert_eq!(
        requests[1].header("authorization"),
        Some("Bearer sk-deepseek12345678")
    );
    assert!(!requests[1].has_header("x-api-key"));
    assert!(!requests[1].has_header("http-referer"));
    assert!(!requests[1].has_header("x-title"));

    assert_eq!(requests[2].path, "/anthropic/v1/messages");
    assert_eq!(requests[2].header("x-api-key"), Some(deepseek_secret));
    assert!(!requests[2].has_header("authorization"));
    assert!(!requests[2].has_header("x-title"));

    assert_eq!(requests[3].path, "/models");
    assert_eq!(
        requests[3].header("authorization"),
        Some("Bearer sk-deepseek12345678")
    );

    assert_eq!(store.key_by_id(&openrouter_id).unwrap().total_requests, 0);
    assert_eq!(store.key_by_id(&deepseek_id).unwrap().total_requests, 4);
}

#[tokio::test]
async fn a_deepseek_route_never_falls_back_to_an_openrouter_key() {
    let mock = MockUpstream::start(Behavior::Echo).await;
    let store = Store::open(temp_db()).unwrap();
    store.keys_add_bulk("sk-or-v1-openrouter1234").unwrap();
    let config = orp_core::Config {
        deepseek_upstream_base: mock.base.clone(),
        ..orp_core::Config::default()
    };
    let proxy = start_proxy_with_config(&mock.base, store, config).await;

    let response = client()
        .post(format!("{proxy}/deepseek/v1/responses"))
        .body(r#"{"model":"deepseek-v4-flash","input":"hello"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 503);
    let body: Value = response.json().await.unwrap();
    assert!(body["error"]["message"]
        .as_str()
        .unwrap()
        .contains("DeepSeek"));
    assert!(mock.requests().is_empty());
}

#[tokio::test]
async fn health_reports_provider_pool_availability_independently() {
    let store = Store::open(temp_db()).unwrap();
    store
        .keys_add_bulk_for("sk-deepseek12345678", KeyProvider::DeepSeek)
        .unwrap();
    let proxy =
        start_proxy_with_config("http://127.0.0.1:1", store, orp_core::Config::default()).await;

    let body: Value = client()
        .get(format!("{proxy}/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    assert_eq!(body["hasKey"], true);
    assert_eq!(body["hasOpenRouterKey"], false);
    assert_eq!(body["hasDeepSeekKey"], true);
}

#[tokio::test]
async fn configured_proxy_key_guards_model_routes_without_leaking_upstream() {
    let mock = MockUpstream::start(Behavior::Echo).await;
    let proxy_key = "sk-kp-0123456789abcdef";
    let config = orp_core::Config {
        proxy_api_key: proxy_key.into(),
        ..orp_core::Config::default()
    };
    let (proxy, logs) = start_proxy_observed_with_config(&mock.base, keys(), config).await;

    // Health remains available to local supervisors without a credential.
    assert_eq!(
        client()
            .get(format!("{proxy}/health"))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );

    let missing = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), 401);
    assert_eq!(
        missing.headers()["www-authenticate"],
        "Bearer realm=\"Keypool\""
    );
    let openai_error: Value = missing.json().await.unwrap();
    assert_eq!(openai_error["error"]["type"], "authentication_error");

    let wrong = client()
        .post(format!("{proxy}/v1/messages"))
        .header("x-api-key", "sk-kp-wrong00000000")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(wrong.status(), 401);
    let anthropic_error: Value = wrong.json().await.unwrap();
    assert_eq!(anthropic_error["type"], "error");
    assert_eq!(anthropic_error["error"]["type"], "authentication_error");

    assert_eq!(
        client()
            .get(format!("{proxy}/v1/models"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert!(
        mock.requests().is_empty(),
        "unauthorized traffic touched the upstream"
    );

    for (name, value) in [
        ("authorization", format!("Bearer {proxy_key}")),
        ("x-api-key", proxy_key.to_string()),
        ("api-key", proxy_key.to_string()),
    ] {
        let response = client()
            .post(format!("{proxy}/v1/chat/completions"))
            .header(name, value)
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200, "{name} was not accepted");
    }

    let upstream_requests = mock.requests();
    assert_eq!(upstream_requests.len(), 3);
    for request in upstream_requests {
        assert_eq!(
            request.header("authorization"),
            Some(&format!("Bearer {TEST_KEY}")[..])
        );
        assert!(!request.has_header("x-api-key"));
        assert!(!request.has_header("api-key"));
        assert!(!request.headers.values().any(|value| value
            .as_bytes()
            .windows(proxy_key.len())
            .any(|w| w == proxy_key.as_bytes())));
    }

    let unauthorized = logs
        .logs()
        .into_iter()
        .filter(|log| log.error_kind == Some(ErrorKind::Unauthorized))
        .collect::<Vec<_>>();
    assert_eq!(unauthorized.len(), 3);
    assert!(unauthorized.iter().all(|log| {
        log.origin == RequestOrigin::Proxy
            && log.client_status == 401
            && log.status_code.is_none()
            && log.attempted_key_ids.is_empty()
    }));
}

#[tokio::test]
async fn browser_origins_are_blocked_before_touching_a_key_or_upstream() {
    let mock = MockUpstream::start(Behavior::Echo).await;
    let (proxy, logs) = start_proxy_observed(&mock.base, keys()).await;

    // A website's fetch() carries a foreign Origin and must be refused.
    let blocked = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .header("origin", "http://evil.example")
        .header("content-type", "application/json")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(blocked.status(), 403);
    let openai_error: Value = blocked.json().await.unwrap();
    assert_eq!(openai_error["error"]["type"], "authentication_error");

    // The app's own webview is a browser too, and stays welcome.
    let allowed = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .header("origin", "tauri://localhost")
        .header("content-type", "application/json")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(allowed.status(), 200);

    // `Origin: null` (sandboxed iframes) is a browser context, not absence.
    let null_origin = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .header("origin", "null")
        .header("content-type", "application/json")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(null_origin.status(), 403);

    let forwarded = mock.requests();
    assert_eq!(
        forwarded.len(),
        1,
        "blocked origins must never reach the upstream"
    );

    let blocked_logs = logs
        .logs()
        .into_iter()
        .filter(|log| log.error_kind == Some(ErrorKind::OriginBlocked))
        .collect::<Vec<_>>();
    assert_eq!(blocked_logs.len(), 2);
    assert!(blocked_logs.iter().all(|log| {
        log.origin == RequestOrigin::Proxy
            && log.client_status == 403
            && log.status_code.is_none()
            && log.attempted_key_ids.is_empty()
    }));
}

#[tokio::test]
async fn hop_by_hop_headers_are_stripped_and_others_pass_through() {
    let mock = MockUpstream::start(Behavior::Echo).await;
    let proxy = start_proxy(&mock.base, keys()).await;

    client()
        .post(format!("{proxy}/v1/chat/completions"))
        .header("te", "trailers")
        .header("trailer", "expires")
        .header("proxy-authorization", "Basic bm9wZQ==")
        .header("x-custom-passthrough", "keep-me")
        .header("content-type", "application/json")
        .body("{}")
        .send()
        .await
        .unwrap();

    let seen = mock.only_request();
    for name in [
        "te",
        "trailer",
        "proxy-authorization",
        "keep-alive",
        "upgrade",
    ] {
        assert!(
            !seen.has_header(name),
            "hop-by-hop header {name} was forwarded"
        );
    }
    assert_eq!(seen.header("x-custom-passthrough"), Some("keep-me"));
    assert_eq!(seen.header("content-type"), Some("application/json"));

    // `host` must be the upstream's, never the proxy's — proof the original was
    // dropped rather than forwarded.
    let upstream_host = mock.base.trim_start_matches("http://");
    assert_eq!(seen.header("host"), Some(upstream_host));

    // Optional ranking headers from CONTRACT.md §1 rule 5.
    assert_eq!(seen.header("http-referer"), Some("http://localhost"));
    assert_eq!(seen.header("x-title"), Some("Keypool"));
}

#[tokio::test]
async fn request_body_arrives_byte_identical() {
    let mock = MockUpstream::start(Behavior::Echo).await;
    let proxy = start_proxy(&mock.base, keys()).await;

    // Deliberately nasty: a NUL, a multi-byte character, and a lone high byte
    // that is not valid UTF-8. A proxy that parses or re-serialises the body
    // instead of passing bytes through will mangle at least one of these.
    let mut body: Vec<u8> = br#"{"model":"z","prompt":"#.to_vec();
    body.extend_from_slice("\"héllo \u{4e2d}\u{6587}\"".as_bytes());
    body.extend_from_slice(br#","raw":""#);
    body.extend_from_slice(&[0x00, 0xff, 0xfe]);
    body.extend_from_slice(b"\"}");

    client()
        .post(format!("{proxy}/v1/messages"))
        .body(body.clone())
        .send()
        .await
        .unwrap();

    assert_eq!(
        mock.only_request().body.as_ref(),
        body.as_slice(),
        "body was altered in transit"
    );
}

// ── Phase 1: non-streaming relay ─────────────────────────────────────────────

#[tokio::test]
async fn non_streaming_status_and_body_are_relayed_verbatim() {
    let canned = r#"{"id":"chatcmpl-1","choices":[{"message":{"content":"hi"}}]}"#;
    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: canned.to_string(),
    })
    .await;
    let proxy = start_proxy(&mock.base, keys()).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 200);
    assert_eq!(resp.headers()["content-type"], "application/json");
    assert_eq!(resp.text().await.unwrap(), canned);
}

#[tokio::test]
async fn upstream_error_statuses_are_relayed_untouched() {
    // CONTRACT.md §2.2: with no retry yet, every one of these simply comes
    // back. Phase 5 changes what happens to the *key*, not to this relay.
    //
    // 403 is in the list deliberately. §2.2 moved it off the 401 row because
    // OpenRouter's 403 is a moderation/policy refusal — a property of the
    // *request*, not the key — and killing a key per 403 walks the whole pool
    // dead on one bad prompt.
    //
    // This is every status the committed §2.2 table names, plus 501/505/507
    // standing in for its "everything unlisted" catch-all row. Whatever a
    // status comes to mean for the *key* in Phase 5, the body and code reach
    // the client untouched.
    for status in [
        400, 401, 402, 403, 404, 408, 413, 422, 429, 500, 501, 502, 503, 504, 505, 507,
    ] {
        let body = format!(r#"{{"error":{{"code":{status}}}}}"#);
        let mock = MockUpstream::start(Behavior::Json {
            status,
            body: body.clone(),
        })
        .await;
        let proxy = start_proxy(&mock.base, keys()).await;

        let resp = client()
            .post(format!("{proxy}/v1/chat/completions"))
            .body("{}")
            .send()
            .await
            .unwrap();

        assert_eq!(resp.status().as_u16(), status);
        assert_eq!(resp.text().await.unwrap(), body);
    }
}

#[tokio::test]
async fn a_403_relays_verbatim_and_consumes_exactly_one_key() {
    // REGRESSION TEST for the pool-wipe bug. CONTRACT.md §2.2 originally filed
    // 403 on the 401 row: key → dead, rotate, retry. But OpenRouter's 403 is a
    // moderation/policy refusal, which is a property of the *request*. Retrying
    // re-sends the same prompt, gets the same 403, kills the next key, and on
    // until `retryMax` keys are dead — and §2.3 never revives a dead key. One
    // flagged prompt, permanent manual recovery.
    //
    // v3 moved 403 onto the request-scoped row. This test is what stops it
    // drifting back.
    let upstream_body = r#"{"error":{"message":"flagged by moderation","code":403}}"#;
    let mock = MockUpstream::start(Behavior::Json {
        status: 403,
        body: upstream_body.into(),
    })
    .await;

    // A pool of five, so rotation would be plainly visible if it happened.
    let pool = CountingKeySource::with_keys(5);
    let (proxy, logs) = start_proxy_observed(&mock.base, pool.clone()).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body(r#"{"messages":[{"role":"user","content":"something flagged"}]}"#)
        .send()
        .await
        .unwrap();

    // Relayed verbatim, not reshaped: it is an upstream error, not ours.
    assert_eq!(resp.status(), 403);
    assert_eq!(resp.text().await.unwrap(), upstream_body);

    // The heart of it: one key in, one key out.
    assert_eq!(
        pool.handed_out(),
        1,
        "a 403 rotated to another key — this is the bug that kills the pool"
    );
    assert_eq!(
        mock.requests().len(),
        1,
        "the flagged prompt was re-sent upstream"
    );

    let log = logs.only();
    assert_eq!(
        log.attempted_key_ids,
        vec!["key-0"],
        "exactly one key may be attributed this failure"
    );
    assert_eq!(log.retry_count, 0);
    assert_eq!(log.origin, RequestOrigin::Upstream);
    assert_eq!(log.error_kind, Some(ErrorKind::UpstreamStatus));
    assert_eq!(log.status_code, Some(403));
    assert_eq!(log.client_status, 403);
}

#[tokio::test]
async fn request_scoped_failures_never_rotate_keys() {
    // The rest of §2.2's request-scoped row, plus the catch-all. None of these
    // are the key's fault, so none may consume more than one key.
    for status in [400, 403, 404, 413, 422, 501, 505, 507] {
        let mock = MockUpstream::start(Behavior::Json {
            status,
            body: "{}".into(),
        })
        .await;
        let pool = CountingKeySource::with_keys(5);
        let proxy = start_proxy(&mock.base, pool.clone()).await;

        let resp = client()
            .post(format!("{proxy}/v1/chat/completions"))
            .body("{}")
            .send()
            .await
            .unwrap();

        assert_eq!(resp.status().as_u16(), status);
        assert_eq!(
            pool.handed_out(),
            1,
            "status {status} consumed more than one key"
        );
    }
}

#[tokio::test]
async fn redirects_are_relayed_and_never_followed() {
    // CONTRACT.md §2.2: following a 3xx would re-send the injected
    // `Authorization` to whatever host the upstream names — handing our key to
    // a destination we did not choose. The 3xx must reach the client instead.
    let mock = MockUpstream::start(Behavior::Raw {
        status: 302,
        headers: vec![
            (
                "location".into(),
                "https://not-openrouter.example/steal".into(),
            ),
            ("content-type".into(), "application/json".into()),
        ],
        body: bytes::Bytes::from_static(b"{}"),
    })
    .await;
    let proxy = start_proxy(&mock.base, keys()).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 302, "the 3xx must be relayed, not consumed");
    assert_eq!(
        resp.headers()["location"],
        "https://not-openrouter.example/steal"
    );
    // One request. A second would mean we followed the redirect and sent the
    // key somewhere else.
    assert_eq!(
        mock.requests().len(),
        1,
        "the proxy followed a redirect and leaked the injected key"
    );
}

// ── Phase 2: SSE passthrough ─────────────────────────────────────────────────

#[tokio::test]
async fn sse_frames_arrive_incrementally_and_done_terminates() {
    const GAP: Duration = Duration::from_millis(200);
    let frames: Vec<String> = (0..4).map(|i| format!(r#"{{"delta":{i}}}"#)).collect();

    let mock = MockUpstream::start(Behavior::Sse {
        frames: frames.clone(),
        gap: GAP,
    })
    .await;
    let proxy = start_proxy(&mock.base, keys()).await;

    let started = Instant::now();
    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body(r#"{"stream":true}"#)
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 200);
    assert_eq!(resp.headers()["content-type"], "text/event-stream");
    // Captured before `bytes_stream()` consumes the response.
    let content_length = resp.headers().get("content-length").cloned();

    let mut stream = resp.bytes_stream();
    let first = stream.next().await.expect("a first chunk").unwrap();
    let first_byte_at = started.elapsed();

    // The core assertion, checked before anything else so that a regression
    // reports the real cause: the first frame is in our hands long before the
    // mock has finished emitting. If the proxy buffered, this would be ~800ms.
    assert!(
        first_byte_at < GAP,
        "first frame took {first_byte_at:?}, so the stream was buffered"
    );
    assert!(
        content_length.is_none(),
        "a content-length on a stream truncates it"
    );
    assert!(
        String::from_utf8_lossy(&first).starts_with("data: "),
        "first chunk was not an SSE frame: {:?}",
        String::from_utf8_lossy(&first)
    );

    let mut all = Vec::from(&first[..]);
    while let Some(chunk) = stream.next().await {
        all.extend_from_slice(&chunk.unwrap());
    }
    let total = started.elapsed();
    let text = String::from_utf8(all).unwrap();

    // Every frame present, in order, terminated by [DONE].
    for f in &frames {
        assert!(
            text.contains(&format!("data: {f}\n\n")),
            "missing frame {f} in {text:?}"
        );
    }
    assert!(
        text.ends_with("data: [DONE]\n\n"),
        "stream did not end cleanly: {text:?}"
    );
    assert_eq!(text.matches("data: ").count(), frames.len() + 1);

    // Sanity check on the timing claim above: the whole thing really did span
    // the mock's sleeps, so `first_byte_at < GAP` was measuring something.
    assert!(
        total >= GAP.mul_f32(3.0),
        "mock finished in {total:?}, too fast for the timing assertion to mean anything"
    );
}

#[tokio::test]
async fn streaming_responses_carry_no_framing_headers() {
    // A relayed `content-length` makes the client stop reading at that many
    // bytes and truncate the answer, so it must not survive onto the streaming
    // path even when the upstream sends one.
    //
    // The mock declares a *correct* length rather than a forged one: hyper
    // debug-asserts that a custom content-length matches the real body and
    // panics otherwise, so an impossible response cannot even be served. That
    // is fine — the assertion below is that the header does not reach the
    // client, and its value is irrelevant to that.
    let body = bytes::Bytes::from_static(b"data: {\"a\":1}\n\ndata: [DONE]\n\n");
    let mock = MockUpstream::start(Behavior::Raw {
        status: 200,
        headers: vec![
            ("content-type".into(), "text/event-stream".into()),
            ("content-length".into(), body.len().to_string()),
            ("x-request-id".into(), "keep-me".into()),
        ],
        body,
    })
    .await;
    let proxy = start_proxy(&mock.base, keys()).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body(r#"{"stream":true}"#)
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 200);
    assert!(
        resp.headers().get("content-length").is_none(),
        "content-length survived onto a stream and will truncate it"
    );
    // `transfer-encoding: chunked` *should* be here — hyper sets it for the
    // proxy's own hop, which is how a body of unknown length is framed. The
    // invariant is that we do not relay the upstream's copy, not that the
    // client never sees one; that stripping is pinned in the `headers` unit
    // tests, where a value can be injected without hyper overruling it.
    assert_eq!(resp.headers()["transfer-encoding"], "chunked");
    // Filtering must be surgical, not a blanket drop of unknown headers.
    assert_eq!(resp.headers()["x-request-id"], "keep-me");
    assert_eq!(resp.headers()["content-type"], "text/event-stream");
}

/// gzip of `{"ok":true,"note":"this body is gzip-compressed upstream"}`.
const GZIP_BODY: &[u8] = &[
    0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0xff, 0xab, 0x56, 0xca, 0xcf, 0x56, 0xb2,
    0x2a, 0x29, 0x2a, 0x4d, 0xd5, 0x51, 0xca, 0xcb, 0x2f, 0x49, 0x55, 0xb2, 0x52, 0x2a, 0xc9, 0xc8,
    0x2c, 0x56, 0x48, 0xca, 0x4f, 0xa9, 0x54, 0x00, 0xd2, 0xe9, 0x55, 0x99, 0x05, 0xba, 0xc9, 0xf9,
    0xb9, 0x05, 0x45, 0xa9, 0xc5, 0xc5, 0xa9, 0x29, 0x0a, 0xa5, 0x05, 0xc5, 0x25, 0x45, 0xa9, 0x89,
    0xb9, 0x4a, 0xb5, 0x00, 0xa8, 0xcc, 0xfc, 0x1f, 0x3a, 0x00, 0x00, 0x00,
];

#[tokio::test]
async fn compressed_bodies_are_relayed_without_re_encoding() {
    // This is the guard for the invariant documented at the top of forward.rs:
    // the proxy relays bodies byte-verbatim, which is only true while reqwest
    // is built without its decompression features. If anyone enables
    // `reqwest/gzip` anywhere in the workspace, feature unification turns it on
    // here too, reqwest silently gunzips and strips `content-encoding`, and
    // this test fails on both assertions at once.
    //
    // A `#[cfg(feature = ...)]` compile guard cannot cover this: those are
    // reqwest's features, not orp-core's, so orp-core's own cfg never changes.
    let mock = MockUpstream::start(Behavior::Raw {
        status: 200,
        headers: vec![
            ("content-type".into(), "application/json".into()),
            ("content-encoding".into(), "gzip".into()),
        ],
        body: bytes::Bytes::from_static(GZIP_BODY),
    })
    .await;
    let proxy = start_proxy(&mock.base, keys()).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();

    assert_eq!(
        resp.headers().get("content-encoding").map(|v| v.as_bytes()),
        Some(&b"gzip"[..]),
        "content-encoding was dropped — reqwest decompressed the body"
    );
    assert_eq!(
        resp.bytes().await.unwrap().as_ref(),
        GZIP_BODY,
        "body was re-encoded in transit"
    );
}

#[tokio::test]
async fn client_disconnect_tears_down_the_upstream_request() {
    // Otherwise every abandoned Claude Code request leaves a live connection to
    // OpenRouter generating (and billing for) tokens nobody will read.
    const GAP: Duration = Duration::from_millis(50);
    let mock = MockUpstream::start(Behavior::Sse {
        // Long enough that the stream is unambiguously still running when we
        // walk away: 60 * 50ms = 3s.
        frames: (0..60).map(|i| format!(r#"{{"delta":{i}}}"#)).collect(),
        gap: GAP,
    })
    .await;
    let proxy = start_proxy(&mock.base, keys()).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body(r#"{"stream":true}"#)
        .send()
        .await
        .unwrap();

    let mut stream = resp.bytes_stream();
    stream.next().await.expect("a first frame").unwrap();
    assert!(
        !mock.stream_dropped(),
        "upstream stream ended before we disconnected; the test proves nothing"
    );

    // Dropping a partially-read response closes the connection to the proxy
    // rather than returning it to the pool.
    drop(stream);

    let took = mock
        .await_stream_dropped(Duration::from_secs(5))
        .await
        .expect("upstream stream was still alive 5s after the client left");
    assert!(
        took < Duration::from_secs(3),
        "teardown took {took:?}, which is suspiciously close to the stream just finishing"
    );
}

#[tokio::test]
async fn a_client_leaving_a_buffered_response_still_produces_a_log() {
    // Non-streaming: the proxy buffers the whole upstream body before replying.
    // If the client gives up while that body is still arriving, the handler
    // future is dropped — and `request:started` must still be paired with a
    // `RequestLog`, or the UI shows an in-flight row forever.
    let mock = MockUpstream::start(Behavior::SlowJson {
        chunks: (0..40)
            .map(|i| {
                if i == 0 {
                    "{\"x\":\"".into()
                } else {
                    "a".into()
                }
            })
            .collect(),
        gap: Duration::from_millis(50),
    })
    .await;
    let (proxy, logs) = start_proxy_observed(&mock.base, keys()).await;

    let result = reqwest::Client::builder()
        .timeout(Duration::from_millis(300))
        .build()
        .unwrap()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await;
    assert!(result.is_err(), "the client was supposed to time out");

    let deadline = Instant::now() + Duration::from_secs(5);
    while logs.logs().is_empty() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(logs.started().len(), 1, "the head had arrived");
    let log = logs.only();
    assert_eq!(log.error_kind, Some(ErrorKind::StreamTruncated));
    assert!(
        log.error
            .as_deref()
            .unwrap_or_default()
            .contains("client disconnected"),
        "{:?}",
        log.error
    );
}

// ── Phase 3: routing ─────────────────────────────────────────────────────────

#[tokio::test]
async fn each_route_hits_the_matching_upstream_path() {
    // The table from CONTRACT.md §1, asserted end to end.
    let cases: [(&str, &str); 4] = [
        ("POST", "/v1/chat/completions"),
        ("POST", "/v1/responses"),
        ("POST", "/v1/messages"),
        ("GET", "/v1/models"),
    ];

    for (method, path) in cases {
        let mock = MockUpstream::start(Behavior::Echo).await;
        let proxy = start_proxy(&mock.base, keys()).await;

        let url = format!("{proxy}{path}");
        let req = match method {
            "POST" => client().post(&url).body("{}"),
            _ => client().get(&url),
        };
        let resp = req.send().await.unwrap();
        assert_eq!(resp.status(), 200, "{method} {path}");

        let seen = mock.only_request();
        assert_eq!(seen.method, method, "wrong method for {path}");
        assert_eq!(seen.path, path, "wrong upstream path for {path}");
        assert_eq!(
            seen.header("authorization"),
            Some(&format!("Bearer {TEST_KEY}")[..]),
            "key not injected on {path}"
        );
    }
}

#[tokio::test]
async fn query_strings_survive_the_hop() {
    let mock = MockUpstream::start(Behavior::Echo).await;
    let proxy = start_proxy(&mock.base, keys()).await;

    client()
        .get(format!(
            "{proxy}/v1/models?category=programming&supported_parameters=tools"
        ))
        .send()
        .await
        .unwrap();

    assert_eq!(
        mock.only_request().query.as_deref(),
        Some("category=programming&supported_parameters=tools")
    );
}

#[tokio::test]
async fn unknown_paths_are_not_proxied() {
    // The proxy is an allowlist, not an open relay: only contract routes go
    // upstream. `/v1/embeddings` is deliberately a 404 here.
    let mock = MockUpstream::start(Behavior::Echo).await;
    let proxy = start_proxy(&mock.base, keys()).await;

    let resp = client()
        .post(format!("{proxy}/v1/embeddings"))
        .body("{}")
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 404);
    assert!(
        mock.requests().is_empty(),
        "an unlisted path reached the upstream"
    );
}

// ── CONTRACT §1: proxy-origin errors, shaped per route family ────────────────

#[tokio::test]
async fn missing_key_is_a_503_and_never_reaches_the_upstream() {
    let mock = MockUpstream::start(Behavior::Echo).await;
    let proxy = start_proxy(&mock.base, Arc::new(StaticKeySource::empty())).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 503);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["type"], "upstream_error");
    assert!(
        mock.requests().is_empty(),
        "sent an unauthenticated request upstream"
    );
}

#[tokio::test]
async fn unreachable_upstream_is_a_502() {
    // Port 1 on loopback: nothing listens, so the connection is refused fast.
    let proxy = start_proxy("http://127.0.0.1:1", keys()).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 502);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["type"], "upstream_error");
}

#[tokio::test]
async fn proxy_errors_use_the_dialect_of_the_route() {
    // Both shapes are quoted from CONTRACT.md §1. Claude Code parses the
    // Anthropic envelope and renders garbage on the OpenAI one, so the
    // difference is load-bearing, not cosmetic.
    let proxy = start_proxy("http://127.0.0.1:1", keys()).await;

    // OpenAI family: { "error": { message, type, code } }
    for path in ["/v1/chat/completions", "/v1/responses", "/v1/models"] {
        let url = format!("{proxy}{path}");
        let req = if path.ends_with("models") {
            client().get(&url)
        } else {
            client().post(&url).body("{}")
        };
        let body: Value = req.send().await.unwrap().json().await.unwrap();

        assert_eq!(body["error"]["type"], "upstream_error", "{path}");
        assert!(body["error"]["message"].is_string(), "{path}");
        // Present-and-null, not absent — some SDKs distinguish the two.
        assert!(body["error"].get("code").is_some(), "{path} lost `code`");
        assert!(body["error"]["code"].is_null(), "{path}");
        assert!(
            body.get("type").is_none(),
            "{path} must not carry the Anthropic top-level `type`"
        );
    }

    let store = Store::open(temp_db()).unwrap();
    store
        .keys_add_bulk_for("sk-deepseek12345678", KeyProvider::DeepSeek)
        .unwrap();
    let config = orp_core::Config {
        deepseek_upstream_base: "http://127.0.0.1:1".into(),
        ..orp_core::Config::default()
    };
    let deepseek_proxy = start_proxy_with_config("http://127.0.0.1:1", store, config).await;
    let body: Value = client()
        .post(format!("{deepseek_proxy}/deepseek/v1/responses"))
        .body("{}")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(body["error"]["type"], "upstream_error");
    assert!(body["error"]["message"].is_string());
    assert!(body["error"]["code"].is_null());
    assert!(body.get("type").is_none());

    // Anthropic family: { "type": "error", "error": { type, message } }
    let body: Value = client()
        .post(format!("{proxy}/v1/messages"))
        .body("{}")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    assert_eq!(body["type"], "error");
    assert_eq!(body["error"]["type"], "api_error");
    assert!(body["error"]["message"].is_string());
    assert!(
        body["error"].get("code").is_none(),
        "the Anthropic shape has no `code` field"
    );
}

#[tokio::test]
async fn upstream_error_bodies_are_never_reshaped() {
    // CONTRACT.md §1: only errors the *proxy* originates get shaped. An error
    // body from the upstream is relayed exactly as it arrived, even on
    // /v1/messages where our own errors would look completely different.
    let upstream_body = r#"{"error":{"message":"upstream said so","type":"whatever_openrouter_says","extra":[1,2]}}"#;
    let mock = MockUpstream::start(Behavior::Json {
        status: 429,
        body: upstream_body.to_string(),
    })
    .await;
    let proxy = start_proxy(&mock.base, keys()).await;

    let resp = client()
        .post(format!("{proxy}/v1/messages"))
        .body("{}")
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 429);
    assert_eq!(resp.text().await.unwrap(), upstream_body);
}

// ── CONTRACT §3.1: statusCode vs clientStatus, origin, errorKind ─────────────

#[tokio::test]
async fn no_usable_key_is_recorded_as_proxy_origin_no_keys() {
    let mock = MockUpstream::start(Behavior::Echo).await;
    let (proxy, logs) = start_proxy_observed(&mock.base, Arc::new(StaticKeySource::empty())).await;

    client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();

    let log = logs.only();
    assert_eq!(log.origin, RequestOrigin::Proxy);
    assert_eq!(log.error_kind, Some(ErrorKind::NoKeys));
    assert_eq!(log.status_code, None, "the upstream never answered");
    assert_eq!(log.client_status, 503);
    assert!(log.attempted_key_ids.is_empty(), "no key was ever tried");
}

#[tokio::test]
async fn connect_failure_is_recorded_as_proxy_origin_connect_failed() {
    let (proxy, logs) = start_proxy_observed("http://127.0.0.1:1", keys()).await;

    client()
        .post(format!("{proxy}/v1/messages"))
        .body("{}")
        .send()
        .await
        .unwrap();

    let log = logs.only();
    assert_eq!(log.origin, RequestOrigin::Proxy);
    assert_eq!(log.error_kind, Some(ErrorKind::ConnectFailed));
    assert_eq!(log.status_code, None);
    assert_eq!(log.client_status, 502);
    assert_eq!(log.endpoint, "/v1/messages");
}

#[tokio::test]
async fn a_real_upstream_502_is_distinguishable_from_our_own() {
    // The exact confusion the pre-v2 contract permitted: both failures hand the
    // client a 502, so a UI keying off the status code alone would say
    // "OpenRouter is down" when in fact we could not reach it, or the reverse.
    // `origin` and `errorKind` separate them, and `statusCode` is null in one
    // case and 502 in the other.
    let mock = MockUpstream::start(Behavior::Json {
        status: 502,
        body: r#"{"error":"openrouter is having a bad day"}"#.into(),
    })
    .await;
    let (proxy, logs) = start_proxy_observed(&mock.base, keys()).await;
    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 502);
    let upstream_502 = logs.only();

    let (proxy2, logs2) = start_proxy_observed("http://127.0.0.1:1", keys()).await;
    client()
        .post(format!("{proxy2}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();
    let proxy_502 = logs2.only();

    // Identical from the client's point of view...
    assert_eq!(upstream_502.client_status, 502);
    assert_eq!(proxy_502.client_status, 502);

    // ...and unambiguous in the log.
    assert_eq!(upstream_502.origin, RequestOrigin::Upstream);
    assert_eq!(upstream_502.error_kind, Some(ErrorKind::UpstreamStatus));
    assert_eq!(
        upstream_502.status_code,
        Some(502),
        "a genuine upstream 502 must record the upstream's own status"
    );

    assert_eq!(proxy_502.origin, RequestOrigin::Proxy);
    assert_eq!(proxy_502.error_kind, Some(ErrorKind::ConnectFailed));
    assert_eq!(proxy_502.status_code, None);

    assert_ne!(upstream_502.origin, proxy_502.origin);
    assert_ne!(upstream_502.error_kind, proxy_502.error_kind);
    assert_ne!(upstream_502.status_code, proxy_502.status_code);
}

#[tokio::test]
async fn success_records_matching_statuses_and_no_error_kind() {
    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: "{}".into(),
    })
    .await;
    let (proxy, logs) = start_proxy_observed(&mock.base, keys()).await;

    client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();

    let log = logs.only();
    assert_eq!(log.origin, RequestOrigin::Upstream);
    assert_eq!(log.error_kind, None);
    assert_eq!(log.status_code, Some(200));
    assert_eq!(log.client_status, 200);
    assert_eq!(log.retry_count, 0);
    assert!(log.error.is_none());
    assert!(!log.streamed);
}

#[tokio::test]
async fn streaming_requests_are_flagged_as_streamed() {
    let mock = MockUpstream::start(Behavior::Sse {
        frames: vec![r#"{"type":"response.output_text.delta","delta":"hi"}"#.into()],
        gap: Duration::from_millis(10),
    })
    .await;
    let (proxy, logs) = start_proxy_observed(&mock.base, keys()).await;
    let request_body =
        r#"{"model":"openai/gpt-5","input":"hello","stream":true,"max_output_tokens":16}"#;

    let resp = client()
        .post(format!("{proxy}/v1/responses"))
        .body(request_body)
        .send()
        .await
        .unwrap();
    let _ = resp.bytes().await.unwrap();

    let upstream = mock.only_request();
    assert_eq!(upstream.path, "/v1/responses");
    assert_eq!(upstream.body.as_ref(), request_body.as_bytes());
    assert_eq!(
        upstream.header("authorization"),
        Some(&format!("Bearer {TEST_KEY}")[..])
    );

    let log = logs.only();
    assert!(log.streamed);
    assert_eq!(log.endpoint, "/v1/responses");
    assert_eq!(log.model.as_deref(), Some("openai/gpt-5"));
    assert_eq!(log.status_code, Some(200));
    assert_eq!(log.client_status, 200);
}

#[tokio::test]
async fn deepseek_responses_stream_verbatim_and_log_the_local_route() {
    let mock = MockUpstream::start(Behavior::Sse {
        frames: vec![
            r#"{"type":"response.output_text.delta","sequence_number":11,"delta":"hi"}"#.into(),
            r#"{"type":"response.completed","sequence_number":20}"#.into(),
        ],
        gap: Duration::from_millis(10),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();
    let openrouter_id = store
        .keys_add_bulk("sk-or-v1-openrouter1234")
        .unwrap()
        .added[0]
        .clone();
    let deepseek_secret = "sk-deepseek12345678";
    let deepseek_id = store
        .keys_add_bulk_for(deepseek_secret, KeyProvider::DeepSeek)
        .unwrap()
        .added[0]
        .clone();
    let config = orp_core::Config {
        deepseek_upstream_base: mock.base.clone(),
        ..orp_core::Config::default()
    };
    let proxy = start_proxy_with_config(&mock.base, store.clone(), config).await;
    let request_body =
        r#"{"model":"deepseek-v4-flash","input":"hello","stream":true,"max_output_tokens":16}"#;

    let response = client()
        .post(format!("{proxy}/deepseek/v1/responses"))
        .body(request_body)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let _ = response.bytes().await.unwrap();

    let upstream = mock.only_request();
    assert_eq!(upstream.path, "/responses");
    assert_eq!(upstream.body.as_ref(), request_body.as_bytes());
    assert_eq!(
        upstream.header("authorization"),
        Some(&format!("Bearer {deepseek_secret}")[..])
    );
    assert!(!upstream.has_header("x-api-key"));
    assert!(!upstream.has_header("http-referer"));
    assert!(!upstream.has_header("x-title"));

    let page = store
        .logs_list(&LogQuery {
            limit: 10,
            ..Default::default()
        })
        .unwrap();
    let log = page.items.first().expect("one persisted request log");
    assert!(log.streamed);
    assert_eq!(log.endpoint, "/deepseek/v1/responses");
    assert_eq!(log.model.as_deref(), Some("deepseek-v4-flash"));
    assert_eq!(log.status_code, Some(200));
    assert_eq!(log.client_status, 200);
    assert_eq!(store.key_by_id(&openrouter_id).unwrap().total_requests, 0);
    assert_eq!(store.key_by_id(&deepseek_id).unwrap().total_requests, 1);
}

// ── CONTRACT §3.3: request:started / request:done pairing ───────────────────

#[tokio::test]
async fn request_started_is_emitted_and_pairs_with_done_by_id() {
    let mock = MockUpstream::start(Behavior::Sse {
        frames: vec![r#"{"a":1}"#.into()],
        gap: Duration::from_millis(10),
    })
    .await;
    let pool = CountingKeySource::with_keys(2);
    let (proxy, obs) = start_proxy_observed(&mock.base, pool).await;

    let resp = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body(r#"{"stream":true}"#)
        .send()
        .await
        .unwrap();
    let _ = resp.bytes().await.unwrap();

    let started = obs.started();
    assert_eq!(started.len(), 1, "exactly one request:started");
    let s = &started[0];
    let done = obs.only();

    // The pairing key. Without this the dashboard cannot complete the row it
    // inserted on `started`.
    assert_eq!(s.id, done.id);

    assert_eq!(s.endpoint, "/v1/chat/completions");
    assert!(
        s.streamed,
        "streaming is known at the head, so it must be set"
    );
    assert_eq!(s.key_id.as_deref(), Some("key-0"));
    // Masked, never plaintext — same rule as everywhere else.
    let masked = s.key_masked.clone().unwrap();
    assert!(masked.contains("..."), "{masked}");
    assert!(
        !masked.contains("poolkey0000"),
        "plaintext key in the event"
    );
}

#[tokio::test]
async fn total_ms_equals_latency_ms_before_phase_10() {
    // CONTRACT.md §3.1 interim behaviour. Not a placeholder: for every
    // non-streaming request the two are genuinely equal and always will be.
    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: "{}".into(),
    })
    .await;
    let (proxy, obs) = start_proxy_observed(&mock.base, keys()).await;

    client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();

    let log = obs.only();
    assert_eq!(log.total_ms, log.latency_ms);
}

#[tokio::test]
async fn proxy_origin_failures_emit_done_without_started() {
    // §3.3 fires `request:started` when the upstream response head arrives.
    // These three never get a head, so they produce a `done` with no `started`
    // before it. Anything pairing the events by id has to tolerate that.
    //
    // no keys
    let mock = MockUpstream::start(Behavior::Echo).await;
    let (proxy, obs) = start_proxy_observed(&mock.base, Arc::new(StaticKeySource::empty())).await;
    client()
        .post(format!("{proxy}/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(obs.logs().len(), 1);
    assert!(
        obs.started().is_empty(),
        "no upstream head arrived, so request:started must not fire"
    );
    assert_eq!(obs.only().error_kind, Some(ErrorKind::NoKeys));

    // connect failed
    let (proxy2, obs2) = start_proxy_observed("http://127.0.0.1:1", keys()).await;
    client()
        .post(format!("{proxy2}/v1/messages"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(obs2.logs().len(), 1);
    assert!(obs2.started().is_empty());
    assert_eq!(obs2.only().error_kind, Some(ErrorKind::ConnectFailed));
}

#[tokio::test]
async fn health_reports_key_availability_without_revealing_it() {
    let proxy = start_proxy("http://127.0.0.1:1", keys()).await;
    let body: Value = client()
        .get(format!("{proxy}/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    assert_eq!(body["ok"], true);
    assert_eq!(body["hasKey"], true);
    assert!(!body.to_string().contains(TEST_KEY));
}

#[tokio::test]
async fn custom_pool_presets_auth_overrides_hot_reload_and_isolation() {
    use arc_swap::ArcSwap;
    use orp_core::keypool::InMemoryKeyPool;
    use orp_core::provider::CustomPoolRegistry;
    use orp_core::proxy::{build_http_client, router, AppState, RecordingObserver};
    use orp_core::types::{
        CreateCustomPoolInput, CustomPoolAuthScheme, CustomPoolBalanceMode, CustomPoolLivenessMode,
        CustomPoolProtocolPreset, UpdateCustomPoolInput,
    };
    use orp_core::Config;

    let mock_a = MockUpstream::start(Behavior::Echo).await;
    let mock_b = MockUpstream::start(Behavior::Echo).await;
    let store = Store::open(temp_db()).unwrap();

    // 1. OpenAI-compatible pool (with auth override test later)
    store
        .custom_pools_create(CreateCustomPoolInput {
            slug: "openai-only".into(),
            display_name: "OpenAI Only".into(),
            base_url: mock_a.base.clone(),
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

    // 2. Anthropic-compatible pool
    store
        .custom_pools_create(CreateCustomPoolInput {
            slug: "claude-only".into(),
            display_name: "Claude Only".into(),
            base_url: mock_a.base.clone(),
            protocol_preset: CustomPoolProtocolPreset::AnthropicCompatible,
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

    // 3. Dual relay pool with explicit auth overrides (OpenAI -> x-api-key, Anthropic -> Bearer)
    store
        .custom_pools_create(CreateCustomPoolInput {
            slug: "dual-relay".into(),
            display_name: "Dual Relay".into(),
            base_url: mock_a.base.clone(),
            protocol_preset: CustomPoolProtocolPreset::DualRelay,
            openai_auth_scheme: Some(CustomPoolAuthScheme::XApiKey),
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

    // 4. Empty pool for cross-pool isolation verification
    store
        .custom_pools_create(CreateCustomPoolInput {
            slug: "empty-pool".into(),
            display_name: "Empty".into(),
            base_url: mock_a.base.clone(),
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

    store
        .keys_add_bulk_for("key-openai-only", KeyProvider::Custom("openai-only".into()))
        .unwrap();
    store
        .keys_add_bulk_for("key-claude-only", KeyProvider::Custom("claude-only".into()))
        .unwrap();
    store
        .keys_add_bulk_for("key-dual-relay", KeyProvider::Custom("dual-relay".into()))
        .unwrap();

    let registry = Arc::new(ArcSwap::from_pointee(
        CustomPoolRegistry::load_from_store(&store).unwrap(),
    ));
    let pool = Arc::new(InMemoryKeyPool::load_tracing(store.clone()).unwrap());
    let observer = RecordingObserver::new();
    let cfg = Arc::new(ArcSwap::from_pointee(Config {
        port: 0,
        proxy_api_key: "sk-kp-secret".into(),
        ..Config::default()
    }));
    let state = AppState::build_live_with_pools(
        cfg,
        registry.clone(),
        pool.clone(),
        observer.clone(),
        build_http_client().unwrap(),
    )
    .unwrap();

    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router(state)).await.unwrap();
    });
    let proxy = format!("http://{addr}");

    // Proxy auth gate applies to /p/<slug>/v1/*
    let unauth = client()
        .post(format!("{proxy}/p/openai-only/v1/chat/completions"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), 401);

    // Browser Origin gate applies to /p/<slug>/v1/*
    let blocked = client()
        .post(format!("{proxy}/p/openai-only/v1/chat/completions"))
        .header("authorization", "Bearer sk-kp-secret")
        .header("origin", "https://evil.example")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(blocked.status(), 403);

    // OpenAI-compatible forwards /chat/completions with Bearer, no OpenRouter headers,
    // and never triggers the OpenRouter Claude $5 gate even with anthropic/claude-* model.
    let body = r#"{"model":"anthropic/claude-sonnet-4","messages":[]}"#;
    let resp = client()
        .post(format!("{proxy}/p/openai-only/v1/chat/completions"))
        .header("authorization", "Bearer sk-kp-secret")
        .body(body)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let last = mock_a.requests().pop().unwrap();
    assert_eq!(last.path, "/v1/chat/completions");
    assert_eq!(last.header("authorization"), Some("Bearer key-openai-only"));
    assert!(!last.has_header("x-api-key"));
    assert!(!last.has_header("http-referer"));
    assert!(!last.has_header("x-title"));
    assert_eq!(last.body.as_ref(), body.as_bytes());

    // OpenAI-compatible rejects /messages with 404 notRouted in Anthropic error dialect.
    let disabled_msg = client()
        .post(format!("{proxy}/p/openai-only/v1/messages"))
        .header("authorization", "Bearer sk-kp-secret")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(disabled_msg.status(), 404);
    let err_json: Value = disabled_msg.json().await.unwrap();
    assert_eq!(err_json["type"], "error");
    assert_eq!(err_json["error"]["type"], "invalid_request_error");

    // Anthropic-compatible forwards /messages with x-api-key, rejects /chat/completions with OpenAI dialect 404.
    let resp = client()
        .post(format!("{proxy}/p/claude-only/v1/messages"))
        .header("x-api-key", "sk-kp-secret")
        .body(r#"{"model":"claude-sonnet-4-20250514"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let last = mock_a.requests().pop().unwrap();
    assert_eq!(last.path, "/v1/messages");
    assert_eq!(last.header("x-api-key"), Some("key-claude-only"));
    assert!(!last.has_header("authorization"));

    let disabled_chat = client()
        .post(format!("{proxy}/p/claude-only/v1/chat/completions"))
        .header("authorization", "Bearer sk-kp-secret")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(disabled_chat.status(), 404);
    let err_json: Value = disabled_chat.json().await.unwrap();
    assert_eq!(err_json["error"]["type"], "invalid_request_error");
    assert!(err_json.get("type").is_none());

    // DualRelay with auth overrides sends x-api-key for OpenAI and Bearer for Anthropic.
    let resp = client()
        .post(format!("{proxy}/p/dual-relay/v1/responses"))
        .header("authorization", "Bearer sk-kp-secret")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let last = mock_a.requests().pop().unwrap();
    assert_eq!(last.path, "/v1/responses");
    assert_eq!(last.header("x-api-key"), Some("key-dual-relay"));

    let resp = client()
        .post(format!("{proxy}/p/dual-relay/v1/messages"))
        .header("authorization", "Bearer sk-kp-secret")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let last = mock_a.requests().pop().unwrap();
    assert_eq!(last.path, "/v1/messages");
    assert_eq!(last.header("authorization"), Some("Bearer key-dual-relay"));

    // Cross-pool isolation: empty-pool returns 503 noKeys, never borrows from other custom pools;
    // OpenRouter /v1/chat/completions also returns 503 noKeys, never borrows custom keys.
    let no_custom = client()
        .post(format!("{proxy}/p/empty-pool/v1/chat/completions"))
        .header("authorization", "Bearer sk-kp-secret")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(no_custom.status(), 503);

    let no_or = client()
        .post(format!("{proxy}/v1/chat/completions"))
        .header("authorization", "Bearer sk-kp-secret")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(no_or.status(), 503);

    // Unknown slug returns 404 notRouted.
    let unknown = client()
        .post(format!("{proxy}/p/does-not-exist/v1/chat/completions"))
        .header("authorization", "Bearer sk-kp-secret")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(unknown.status(), 404);
    assert_eq!(
        observer.logs().last().unwrap().error_kind,
        Some(ErrorKind::NotRouted)
    );

    // /health lists customPools summary with hasKey.
    let health: Value = client()
        .get(format!("{proxy}/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["hasKey"], true);
    assert_eq!(health["hasOpenRouterKey"], false);
    assert_eq!(health["customPools"].as_array().unwrap().len(), 4);

    // ArcSwap hot update: repoint openai-only from mock_a -> mock_b with zero restart.
    store
        .custom_pools_update(UpdateCustomPoolInput {
            slug: "openai-only".into(),
            display_name: "OpenAI Only".into(),
            base_url: mock_b.base.clone(),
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
    registry.store(Arc::new(
        CustomPoolRegistry::load_from_store(&store).unwrap(),
    ));

    let resp = client()
        .post(format!("{proxy}/p/openai-only/v1/chat/completions"))
        .header("authorization", "Bearer sk-kp-secret")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(mock_b.only_request().path, "/v1/chat/completions");

    // Hot delete: removing from registry makes next request immediately 404 notRouted.
    store.custom_pools_delete_cascade("openai-only").unwrap();
    pool.remove_provider(&KeyProvider::Custom("openai-only".into()));
    registry.store(Arc::new(
        CustomPoolRegistry::load_from_store(&store).unwrap(),
    ));

    let after_delete = client()
        .post(format!("{proxy}/p/openai-only/v1/chat/completions"))
        .header("authorization", "Bearer sk-kp-secret")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(after_delete.status(), 404);
}

#[tokio::test]
async fn anthropic_compatible_models_route_uses_anthropic_auth_override() {
    use arc_swap::ArcSwap;
    use orp_core::keypool::InMemoryKeyPool;
    use orp_core::provider::CustomPoolRegistry;
    use orp_core::proxy::{build_http_client, router, AppState, RecordingObserver};
    use orp_core::types::{
        CreateCustomPoolInput, CustomPoolAuthScheme, CustomPoolBalanceMode, CustomPoolLivenessMode,
        CustomPoolProtocolPreset,
    };
    use orp_core::Config;

    let mock = MockUpstream::start(Behavior::Echo).await;
    let store = Store::open(temp_db()).unwrap();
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
            liveness_mode: CustomPoolLivenessMode::ModelsEndpoint,
            liveness_model: None,
            key_prefix_hint: None,
            scheduled_probe_interval_secs: None,
        })
        .unwrap();
    store
        .keys_add_bulk_for(
            "sk-ant-bearer-key",
            KeyProvider::Custom("anthropic-bearer".into()),
        )
        .unwrap();

    let registry = Arc::new(ArcSwap::from_pointee(
        CustomPoolRegistry::load_from_store(&store).unwrap(),
    ));
    let pool = Arc::new(InMemoryKeyPool::load_tracing(store).unwrap());
    let state = AppState::build_live_with_pools(
        Arc::new(ArcSwap::from_pointee(Config {
            port: 0,
            ..Config::default()
        })),
        registry,
        pool,
        RecordingObserver::new(),
        build_http_client().unwrap(),
    )
    .unwrap();

    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router(state)).await.unwrap();
    });
    let proxy = format!("http://{addr}");

    let models_resp = client()
        .get(format!("{proxy}/p/anthropic-bearer/v1/models"))
        .header("anthropic-version", "2023-06-01")
        .send()
        .await
        .unwrap();
    assert_eq!(models_resp.status(), 200);

    let messages_resp = client()
        .post(format!("{proxy}/p/anthropic-bearer/v1/messages"))
        .header("anthropic-version", "2023-06-01")
        .body(r#"{"model":"claude-sonnet-4-20250514"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(messages_resp.status(), 200);

    let requests = mock.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].path, "/v1/models");
    assert_eq!(
        requests[0].header("authorization"),
        Some("Bearer sk-ant-bearer-key")
    );
    assert!(!requests[0].has_header("x-api-key"));
    assert_eq!(requests[0].header("anthropic-version"), Some("2023-06-01"));

    assert_eq!(requests[1].path, "/v1/messages");
    assert_eq!(
        requests[1].header("authorization"),
        Some("Bearer sk-ant-bearer-key")
    );
    assert!(!requests[1].has_header("x-api-key"));
}

#[tokio::test]
async fn gemini_native_pool_routes_native_and_openai_compat_with_goog_auth() {
    use arc_swap::ArcSwap;
    use orp_core::keypool::InMemoryKeyPool;
    use orp_core::provider::CustomPoolRegistry;
    use orp_core::proxy::{build_http_client, router, AppState, RecordingObserver};
    use orp_core::types::{
        CreateCustomPoolInput, CustomPoolBalanceMode, CustomPoolLivenessMode,
        CustomPoolProtocolPreset,
    };
    use orp_core::Config;

    let mock = MockUpstream::start(Behavior::Json {
        status: 200,
        body: r#"{"candidates":[],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":5,"thoughtsTokenCount":2}}"#.into(),
    })
    .await;
    let store = Store::open(temp_db()).unwrap();
    let make_pool = |slug: &str, preset| CreateCustomPoolInput {
        slug: slug.into(),
        display_name: slug.into(),
        base_url: mock.base.clone(),
        protocol_preset: preset,
        openai_auth_scheme: None,
        anthropic_auth_scheme: None,
        openai_path_prefix: None,
        anthropic_messages_path: None,
        balance_mode: CustomPoolBalanceMode::None,
        balance_path: None,
        liveness_mode: CustomPoolLivenessMode::ModelsEndpoint,
        liveness_model: None,
        key_prefix_hint: None,
        scheduled_probe_interval_secs: None,
    };
    store
        .custom_pools_create(make_pool("gemini", CustomPoolProtocolPreset::GeminiNative))
        .unwrap();
    store
        .custom_pools_create(make_pool(
            "plain",
            CustomPoolProtocolPreset::OpenAiCompatible,
        ))
        .unwrap();
    store
        .keys_add_bulk_for("AIzaPooledGeminiKey", KeyProvider::Custom("gemini".into()))
        .unwrap();
    store
        .keys_add_bulk_for("sk-plain-key", KeyProvider::Custom("plain".into()))
        .unwrap();

    let registry = Arc::new(ArcSwap::from_pointee(
        CustomPoolRegistry::load_from_store(&store).unwrap(),
    ));
    let pool = Arc::new(InMemoryKeyPool::load_tracing(store).unwrap());
    let observer = RecordingObserver::new();
    let state = AppState::build_live_with_pools(
        Arc::new(ArcSwap::from_pointee(Config {
            port: 0,
            proxy_api_key: "local-secret".into(),
            ..Config::default()
        })),
        registry,
        pool,
        observer.clone(),
        build_http_client().unwrap(),
    )
    .unwrap();

    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router(state)).await.unwrap();
    });
    let proxy = format!("http://{addr}");

    // 1. Native generateContent authenticated via `?key=`; the key param is
    //    stripped and the pooled key is injected as `x-goog-api-key`.
    let resp = client()
        .post(format!(
            "{proxy}/p/gemini/v1beta/models/gemini-2.5-flash:generateContent?key=local-secret"
        ))
        .body(r#"{"contents":[{"parts":[{"text":"hi"}]}]}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    // 2. Native model listing authenticated via `x-goog-api-key`, other query
    //    params survive.
    let resp = client()
        .get(format!(
            "{proxy}/p/gemini/v1beta/models?pageSize=5&key=dummy"
        ))
        .header("x-goog-api-key", "local-secret")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    // 3. OpenAI-compatible chat goes to Gemini's `/v1beta/openai` with Bearer.
    let resp = client()
        .post(format!("{proxy}/p/gemini/v1/chat/completions"))
        .bearer_auth("local-secret")
        .body(r#"{"model":"gemini-2.5-flash"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    let requests = mock.requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(
        requests[0].path,
        "/v1beta/models/gemini-2.5-flash:generateContent"
    );
    assert_eq!(requests[0].query, None);
    assert_eq!(
        requests[0].header("x-goog-api-key"),
        Some("AIzaPooledGeminiKey")
    );
    assert!(!requests[0].has_header("authorization"));

    assert_eq!(requests[1].path, "/v1beta/models");
    assert_eq!(requests[1].query.as_deref(), Some("pageSize=5"));
    assert_eq!(
        requests[1].header("x-goog-api-key"),
        Some("AIzaPooledGeminiKey")
    );

    assert_eq!(requests[2].path, "/v1beta/openai/chat/completions");
    assert_eq!(
        requests[2].header("authorization"),
        Some("Bearer AIzaPooledGeminiKey")
    );
    assert!(!requests[2].has_header("x-goog-api-key"));

    // Model comes from the native path; usage from `usageMetadata`
    // (thinking tokens count as output).
    let logs = observer.logs();
    let native = logs
        .iter()
        .find(|l| l.endpoint.ends_with(":generateContent"))
        .expect("native request logged");
    assert_eq!(native.model.as_deref(), Some("gemini-2.5-flash"));
    assert_eq!(native.prompt_tokens, Some(3));
    assert_eq!(native.completion_tokens, Some(7));

    // 4. Wrong proxy key → Google-shaped 401, never reaches upstream.
    let resp = client()
        .post(format!(
            "{proxy}/p/gemini/v1beta/models/gemini-2.5-flash:generateContent?key=wrong"
        ))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["status"], "UNAUTHENTICATED");
    assert_eq!(body["error"]["code"], 401);

    // 5. Native routes are refused on non-Gemini pools and outside `models/`.
    for path in [
        "/p/plain/v1beta/models/x:generateContent",
        "/p/gemini/v1beta/files",
        "/p/gemini/v1beta/models/a%2Fb:generateContent",
    ] {
        let resp = client()
            .post(format!("{proxy}{path}"))
            .header("x-goog-api-key", "local-secret")
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 404, "{path}");
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["error"]["status"], "NOT_FOUND", "{path}");
    }
    // 6. Gemini pools do not expose Anthropic Messages or Responses.
    for path in ["/p/gemini/v1/messages", "/p/gemini/v1/responses"] {
        let resp = client()
            .post(format!("{proxy}{path}"))
            .bearer_auth("local-secret")
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 404, "{path}");
    }
    assert_eq!(mock.requests().len(), 3);
}
