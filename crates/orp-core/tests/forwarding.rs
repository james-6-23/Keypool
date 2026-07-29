//! Integration tests for Phases 1-3, against the mock upstream in `support`.
//!
//! Nothing here touches the network beyond loopback.

mod support;

use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::StreamExt;
use orp_core::proxy::StaticKeySource;
use serde_json::Value;
use support::{client, start_proxy, Behavior, MockUpstream, TEST_KEY};

fn keys() -> Arc<StaticKeySource> {
    Arc::new(StaticKeySource::new(TEST_KEY))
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
    assert_eq!(seen.header("x-title"), Some("or-proxy"));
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
    for status in [400, 401, 402, 404, 413, 422, 429, 500, 502, 503] {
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

// ── Phase 3: routing ─────────────────────────────────────────────────────────

#[tokio::test]
async fn each_route_hits_the_matching_upstream_path() {
    // The table from CONTRACT.md §1, asserted end to end.
    let cases: [(&str, &str); 3] = [
        ("POST", "/v1/chat/completions"),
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
    // The proxy is an allowlist, not an open relay: only the three contract
    // routes go upstream. `/v1/embeddings` is deliberately a 404 here.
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

// ── Failure paths the contract does not spell out ────────────────────────────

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
    assert_eq!(body["error"]["type"], "no_api_key");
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
