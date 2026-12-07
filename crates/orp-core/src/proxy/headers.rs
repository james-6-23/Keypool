//! Header rewriting for both directions of the proxy.
//!
//! The rules are CONTRACT.md §1. They live here, in one place, so they can be
//! unit-tested without opening a socket and so there is no second copy to
//! drift when a new route is added.

use http::header::{HeaderMap, HeaderName, HeaderValue, ACCEPT_ENCODING, AUTHORIZATION};

use crate::provider::AuthScheme;

/// Hop-by-hop headers — CONTRACT.md §1 rule 3. These describe the single
/// connection between two peers rather than the message being carried, so
/// forwarding them to a *different* peer is a protocol error.
///
/// `content-length` is in the list on purpose: the outgoing client recomputes
/// it from the body we hand over, and on the SSE path there is no length to
/// state at all. `proxy-*` is handled separately as a prefix.
const HOP_BY_HOP: &[&str] = &[
    "host",
    "connection",
    "content-length",
    "transfer-encoding",
    "upgrade",
    "keep-alive",
    "te",
    "trailer",
];

/// Credentials the client sends to *us*. They are meaningless upstream and
/// must never leak there — CONTRACT.md §1 rule 1. Clients are told to send a
/// dummy value (`ANTHROPIC_AUTH_TOKEN="dummy"`), so passing it on would at
/// best fail the request and at worst forward a real key from another service.
const CLIENT_AUTH: &[&str] = &["authorization", "x-api-key", "api-key", "x-goog-api-key"];

/// OpenRouter attribution headers — CONTRACT.md §1 rule 5, marked optional.
/// Injected only when the client did not set its own, so a caller that wants
/// its own attribution keeps it.
const REFERER: HeaderName = HeaderName::from_static("http-referer");
const TITLE: HeaderName = HeaderName::from_static("x-title");
const X_API_KEY: HeaderName = HeaderName::from_static("x-api-key");
const X_GOOG_API_KEY: HeaderName = HeaderName::from_static("x-goog-api-key");

/// Policy for rewriting outbound request headers for a specific route.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UpstreamHeaderPolicy {
    pub auth_scheme: AuthScheme,
    pub send_openrouter_attribution: bool,
}

impl UpstreamHeaderPolicy {
    pub const fn new(auth_scheme: AuthScheme, send_openrouter_attribution: bool) -> Self {
        Self {
            auth_scheme,
            send_openrouter_attribution,
        }
    }
}

fn is_hop_by_hop(name: &str) -> bool {
    HOP_BY_HOP.contains(&name) || name.starts_with("proxy-")
}

/// Validate the optional credential clients use to access this local proxy.
///
/// OpenAI clients normally send `Authorization: Bearer ...`; Anthropic and
/// Azure-compatible clients commonly use `x-api-key` or `api-key`, and Google
/// Gemini SDKs use `x-goog-api-key`. Supporting all of them makes the setting work with the same clients whose credentials we
/// already strip before forwarding.
pub(crate) fn client_is_authorized(headers: &HeaderMap, configured: &str) -> bool {
    if configured.is_empty() {
        return true;
    }
    let expected = configured.as_bytes();

    let bearer_matches = headers.get_all(AUTHORIZATION).iter().any(|value| {
        let Ok(raw) = value.to_str() else {
            return false;
        };
        let Some((scheme, token)) = raw.trim().split_once(' ') else {
            return false;
        };
        scheme.eq_ignore_ascii_case("bearer") && constant_time_eq(token.trim().as_bytes(), expected)
    });
    if bearer_matches {
        return true;
    }

    ["x-api-key", "api-key", "x-goog-api-key"]
        .iter()
        .any(|name| {
            headers.get_all(*name).iter().any(|value| {
                value
                    .to_str()
                    .is_ok_and(|raw| constant_time_eq(raw.trim().as_bytes(), expected))
            })
        })
}

/// Gemini-style clients may authenticate with a `?key=<token>` query
/// parameter instead of a header. Only consulted on Gemini native routes.
pub(crate) fn client_query_key_is_authorized(query: Option<&str>, configured: &str) -> bool {
    if configured.is_empty() {
        return true;
    }
    let Some(query) = query else {
        return false;
    };
    query.split('&').any(|pair| {
        pair.strip_prefix("key=")
            .is_some_and(|value| constant_time_eq(value.as_bytes(), configured.as_bytes()))
    })
}

/// Remove any client-supplied `key=` parameter from a query string so a
/// dummy or proxy-only credential never reaches the upstream (CONTRACT.md §1
/// rule 1, applied to Gemini's query-string auth). Returns `None` when
/// nothing else remains.
pub(crate) fn strip_query_key(query: Option<&str>) -> Option<String> {
    let kept: Vec<&str> = query?
        .split('&')
        .filter(|pair| !pair.is_empty() && *pair != "key" && !pair.starts_with("key="))
        .collect();
    (!kept.is_empty()).then(|| kept.join("&"))
}

/// Origins a browser may call the proxy from.
///
/// Loopback alone does not stop a browser: any website can fetch a loopback
/// address without CORS preflight (simple requests), and the proxy is a
/// paid-key spigot. Native clients — curl, Claude Code, the OpenAI and
/// Anthropic SDKs — never send an `Origin` header, so its absence is the
/// native-client signal and its presence is the browser signal. A browser
/// request is allowed only when it came from the Keypool app itself (Tauri's
/// custom protocol) or from the Vite dev server.
///
/// `Origin: null` (sandboxed iframes, privacy contexts, some file:// pages)
/// is blocked like any other foreign origin rather than treated as absent:
/// it costs nothing to be strict here and a sandboxed attacker page is a
/// real browser context.
const ALLOWED_ORIGINS: &[&str] = &[
    "tauri://localhost",      // production webview (macOS)
    "http://tauri.localhost", // production webview (Windows/Linux)
    "https://tauri.localhost",
];

/// The Vite dev server. Only a debug build trusts it: 1420 is Tauri's default
/// dev port, so in a release build it would admit any *other* local dev app.
const DEV_ORIGINS: &[&str] = &["http://localhost:1420", "http://127.0.0.1:1420"];

pub(crate) fn client_origin_is_allowed(headers: &HeaderMap) -> bool {
    if !host_is_loopback(headers) {
        return false;
    }
    let Some(origin) = headers.get("origin") else {
        // Native clients do not send Origin at all.
        return true;
    };
    let Ok(origin) = origin.to_str() else {
        return false;
    };
    ALLOWED_ORIGINS.contains(&origin) || (cfg!(debug_assertions) && DEV_ORIGINS.contains(&origin))
}

/// DNS-rebinding guard. An attacker page on `evil.example` can re-point its
/// own hostname at 127.0.0.1; its requests are then *same-origin* (no
/// `Origin` header on a GET) but still carry `Host: evil.example:3100`. Every
/// legitimate client addresses the proxy by a loopback name, so anything else
/// is refused. A request without `Host` (HTTP/1.0 tooling) is allowed — a
/// browser always sends one.
fn host_is_loopback(headers: &HeaderMap) -> bool {
    let Some(host) = headers.get(http::header::HOST) else {
        return true;
    };
    let Ok(host) = host.to_str() else {
        return false;
    };
    let host = host.trim().to_ascii_lowercase();
    // Strip the port, minding bracketed IPv6 literals.
    let name = if let Some(rest) = host.strip_prefix('[') {
        rest.split(']').next().unwrap_or_default()
    } else {
        host.rsplit_once(':')
            .map_or(host.as_str(), |(name, _)| name)
    };
    matches!(name, "127.0.0.1" | "localhost" | "::1") || name.ends_with(".localhost")
}

/// Avoid making a valid credential distinguishable byte-by-byte. This proxy is
/// loopback-only, but the comparison is cheap and keeps authentication safe if
/// the bind policy ever becomes configurable.
fn constant_time_eq(candidate: &[u8], expected: &[u8]) -> bool {
    let mut difference = candidate.len() ^ expected.len();
    let width = candidate.len().max(expected.len());
    for index in 0..width {
        let candidate_byte = candidate.get(index).copied().unwrap_or(0);
        let expected_byte = expected.get(index).copied().unwrap_or(0);
        difference |= usize::from(candidate_byte ^ expected_byte);
    }
    difference == 0
}

/// `Connection: close, x-internal-thing` marks `x-internal-thing` as
/// hop-by-hop for this hop too (RFC 9110 §7.6.1). Rare in practice, but a
/// proxy that ignores it forwards headers the sender explicitly scoped to the
/// local connection.
fn connection_tokens(headers: &HeaderMap) -> Vec<String> {
    headers
        .get_all(http::header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(|t| t.trim().to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect()
}

/// Client request headers → upstream request headers.
///
/// Strip auth, strip hop-by-hop, pass everything else through untouched
/// (CONTRACT.md §1 rules 1-3), then inject the provider credential.
pub fn upstream_request_headers(
    client: &HeaderMap,
    secret: &str,
    policy: UpstreamHeaderPolicy,
) -> HeaderMap {
    let extra = connection_tokens(client);
    let mut out = HeaderMap::with_capacity(client.len() + 3);

    for (name, value) in client.iter() {
        let n = name.as_str();
        if is_hop_by_hop(n) || CLIENT_AUTH.contains(&n) || extra.iter().any(|t| t == n) {
            continue;
        }
        // `append`, not `insert`: a client may legitimately send the same
        // header twice (`accept`, `cookie`) and collapsing them would change
        // the request.
        out.append(name.clone(), value.clone());
    }

    // A key with a stray newline would be rejected by `HeaderValue`; treat that
    // as "no auth injected" rather than panicking on a malformed key.
    let credential = match policy.auth_scheme {
        AuthScheme::Bearer => HeaderValue::from_str(&format!("Bearer {secret}"))
            .ok()
            .map(|value| (AUTHORIZATION, value)),
        AuthScheme::XApiKey => HeaderValue::from_str(secret)
            .ok()
            .map(|value| (X_API_KEY, value)),
        AuthScheme::GoogApiKey => HeaderValue::from_str(secret)
            .ok()
            .map(|value| (X_GOOG_API_KEY, value)),
    };
    if let Some((name, mut value)) = credential {
        value.set_sensitive(true); // keeps it out of hyper/tracing debug output
        out.insert(name, value);
    }

    // Ask for an uncompressed body. Clients (undici, httpx, curl
    // --compressed) send `accept-encoding: gzip` by default; if upstream
    // honours it, the SSE/JSON usage tee sees opaque bytes and every token
    // count is silently recorded as null. Compression buys nothing on the
    // loopback leg back to the client, and only the transport encoding is
    // changed — the request body is still forwarded byte for byte.
    out.insert(ACCEPT_ENCODING, HeaderValue::from_static("identity"));

    if policy.send_openrouter_attribution {
        out.entry(REFERER)
            .or_insert_with(|| HeaderValue::from_static("http://localhost"));
        out.entry(TITLE)
            .or_insert_with(|| HeaderValue::from_static("Keypool"));
    }

    out
}

/// Upstream response headers → client response headers.
///
/// Same hop-by-hop filter. Note this drops `content-length`: hyper recomputes
/// it for the buffered path, and on the SSE path relaying a length the client
/// would then wait for is how a stream ends up truncated.
///
/// Content coding is *not* touched. `reqwest` is built here without the `gzip`
/// or `brotli` features, so it hands us the body exactly as it came off the
/// wire and a relayed `content-encoding` stays true. If anyone ever adds a
/// compression feature to the workspace manifest, this relay starts lying.
pub fn client_response_headers(upstream: &HeaderMap) -> HeaderMap {
    let extra = connection_tokens(upstream);
    let mut out = HeaderMap::with_capacity(upstream.len());

    for (name, value) in upstream.iter() {
        let n = name.as_str();
        if is_hop_by_hop(n) || extra.iter().any(|t| t == n) {
            continue;
        }
        // `append` matters more here than on the request side: `set-cookie` is
        // routinely repeated and `insert` would keep only the last one.
        out.append(name.clone(), value.clone());
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hm(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut m = HeaderMap::new();
        for (k, v) in pairs {
            m.append(
                HeaderName::from_bytes(k.as_bytes()).unwrap(),
                HeaderValue::from_str(v).unwrap(),
            );
        }
        m
    }

    const OPENROUTER_POLICY: UpstreamHeaderPolicy =
        UpstreamHeaderPolicy::new(AuthScheme::Bearer, true);
    const DEEPSEEK_OPENAI_POLICY: UpstreamHeaderPolicy =
        UpstreamHeaderPolicy::new(AuthScheme::Bearer, false);
    const DEEPSEEK_ANTHROPIC_POLICY: UpstreamHeaderPolicy =
        UpstreamHeaderPolicy::new(AuthScheme::XApiKey, false);

    #[test]
    fn strips_every_client_credential() {
        let out = upstream_request_headers(
            &hm(&[
                ("authorization", "Bearer leaked"),
                ("x-api-key", "sk-ant-leaked"),
                ("api-key", "azure-leaked"),
            ]),
            "sk-or-v1-real",
            OPENROUTER_POLICY,
        );
        assert_eq!(out.get(AUTHORIZATION).unwrap(), "Bearer sk-or-v1-real");
        assert!(out.get("x-api-key").is_none());
        assert!(out.get("api-key").is_none());
    }

    #[test]
    fn optional_client_auth_accepts_all_supported_header_shapes() {
        assert!(client_is_authorized(&hm(&[]), ""));

        for headers in [
            hm(&[("authorization", "Bearer sk-kp-0123456789abcdef")]),
            hm(&[("authorization", "bearer sk-kp-0123456789abcdef")]),
            hm(&[("x-api-key", "sk-kp-0123456789abcdef")]),
            hm(&[("api-key", "sk-kp-0123456789abcdef")]),
        ] {
            assert!(client_is_authorized(&headers, "sk-kp-0123456789abcdef"));
        }
    }

    #[test]
    fn client_auth_rejects_missing_wrong_and_non_bearer_credentials() {
        for headers in [
            hm(&[]),
            hm(&[("authorization", "Bearer wrong-key")]),
            hm(&[("authorization", "Basic sk-kp-0123456789abcdef")]),
            hm(&[("x-api-key", "sk-kp-0123456789abcdeg")]),
        ] {
            assert!(!client_is_authorized(&headers, "sk-kp-0123456789abcdef"));
        }
    }

    #[test]
    fn strips_hop_by_hop_and_proxy_prefix() {
        let out = upstream_request_headers(
            &hm(&[
                ("host", "127.0.0.1:3100"),
                ("connection", "keep-alive"),
                ("content-length", "42"),
                ("transfer-encoding", "chunked"),
                ("upgrade", "h2c"),
                ("keep-alive", "timeout=5"),
                ("te", "trailers"),
                ("trailer", "expires"),
                ("proxy-authorization", "Basic xxx"),
                ("proxy-connection", "keep-alive"),
            ]),
            "k",
            OPENROUTER_POLICY,
        );
        for name in [
            "host",
            "connection",
            "content-length",
            "transfer-encoding",
            "upgrade",
            "keep-alive",
            "te",
            "trailer",
            "proxy-authorization",
            "proxy-connection",
        ] {
            assert!(out.get(name).is_none(), "{name} survived");
        }
    }

    #[test]
    fn passes_ordinary_headers_through_unchanged() {
        let out = upstream_request_headers(
            &hm(&[
                ("content-type", "application/json"),
                ("accept", "text/event-stream"),
                ("x-custom", "keep me"),
            ]),
            "k",
            OPENROUTER_POLICY,
        );
        assert_eq!(out.get("content-type").unwrap(), "application/json");
        assert_eq!(out.get("accept").unwrap(), "text/event-stream");
        assert_eq!(out.get("x-custom").unwrap(), "keep me");
    }

    #[test]
    fn honours_connection_listed_tokens() {
        let out = upstream_request_headers(
            &hm(&[("connection", "close, x-hop-scoped"), ("x-hop-scoped", "n")]),
            "k",
            OPENROUTER_POLICY,
        );
        assert!(out.get("x-hop-scoped").is_none());
    }

    #[test]
    fn injects_ranking_headers_but_does_not_override_the_client() {
        let injected = upstream_request_headers(&hm(&[]), "k", OPENROUTER_POLICY);
        assert_eq!(injected.get("http-referer").unwrap(), "http://localhost");
        assert_eq!(injected.get("x-title").unwrap(), "Keypool");

        let kept = upstream_request_headers(&hm(&[("x-title", "my-app")]), "k", OPENROUTER_POLICY);
        assert_eq!(kept.get("x-title").unwrap(), "my-app");
    }
    #[test]
    fn native_clients_without_an_origin_header_are_allowed() {
        assert!(client_origin_is_allowed(&hm(&[])));
        assert!(client_origin_is_allowed(&hm(&[("user-agent", "curl/8")])));
    }

    #[test]
    fn the_apps_own_webview_and_dev_server_are_allowed() {
        for origin in [
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
            "http://localhost:1420",
            "http://127.0.0.1:1420",
        ] {
            assert!(
                client_origin_is_allowed(&hm(&[("origin", origin)])),
                "{origin} should be allowed"
            );
        }
    }

    #[test]
    fn any_other_browser_origin_is_blocked() {
        for origin in [
            "http://evil.example",
            "https://evil.example",
            "null",
            "http://localhost:9999",
            "tauri://localhost.evil.example",
        ] {
            assert!(
                !client_origin_is_allowed(&hm(&[("origin", origin)])),
                "{origin} must be blocked"
            );
        }
    }

    #[test]
    fn only_loopback_host_names_are_accepted() {
        for host in [
            "127.0.0.1:3100",
            "localhost:3100",
            "LOCALHOST",
            "[::1]:3100",
            "keypool.localhost:3100",
        ] {
            assert!(
                client_origin_is_allowed(&hm(&[("host", host)])),
                "{host} should be allowed"
            );
        }
        // DNS rebinding: same-origin, no Origin header, but a foreign Host.
        for host in [
            "evil.example:3100",
            "evil.example",
            "192.168.1.5:3100",
            "localhost.evil.example",
        ] {
            assert!(
                !client_origin_is_allowed(&hm(&[("host", host)])),
                "{host} must be blocked"
            );
        }
    }

    #[test]
    fn deepseek_auth_is_route_specific_and_has_no_openrouter_attribution() {
        let openai = upstream_request_headers(
            &hm(&[("authorization", "Bearer client"), ("x-title", "client")]),
            "sk-deepseek",
            DEEPSEEK_OPENAI_POLICY,
        );
        assert_eq!(openai.get(AUTHORIZATION).unwrap(), "Bearer sk-deepseek");
        assert!(openai.get("x-api-key").is_none());
        assert!(openai.get("http-referer").is_none());
        assert_eq!(openai.get("x-title").unwrap(), "client");

        let anthropic = upstream_request_headers(
            &hm(&[("authorization", "Bearer client"), ("x-api-key", "client")]),
            "sk-deepseek",
            DEEPSEEK_ANTHROPIC_POLICY,
        );
        assert!(anthropic.get(AUTHORIZATION).is_none());
        assert_eq!(anthropic.get("x-api-key").unwrap(), "sk-deepseek");
        assert!(anthropic.get("http-referer").is_none());
        assert!(anthropic.get("x-title").is_none());
    }

    #[test]
    fn response_keeps_repeated_set_cookie() {
        let out = client_response_headers(&hm(&[
            ("set-cookie", "a=1"),
            ("set-cookie", "b=2"),
            ("content-length", "10"),
        ]));
        assert_eq!(out.get_all("set-cookie").iter().count(), 2);
        assert!(out.get("content-length").is_none());
    }

    #[test]
    fn response_drops_framing_headers_but_keeps_content_encoding() {
        // The integration test can only cover `content-length` here: hyper owns
        // framing and will not let a mock forge a `transfer-encoding` onto a
        // response, so response-side stripping of it is pinned at this level.
        //
        // `content-encoding` must survive. The body is relayed byte-verbatim,
        // so dropping the header would hand the client compressed bytes it has
        // been told are plaintext.
        let out = client_response_headers(&hm(&[
            ("transfer-encoding", "chunked"),
            ("content-length", "10"),
            ("connection", "keep-alive"),
            ("content-encoding", "gzip"),
            ("content-type", "text/event-stream"),
        ]));
        assert!(out.get("transfer-encoding").is_none());
        assert!(out.get("content-length").is_none());
        assert!(out.get("connection").is_none());
        assert_eq!(out.get("content-encoding").unwrap(), "gzip");
        assert_eq!(out.get("content-type").unwrap(), "text/event-stream");
    }

    #[test]
    fn gemini_query_key_is_checked_and_stripped() {
        assert!(client_query_key_is_authorized(
            Some("alt=sse&key=s3cret"),
            "s3cret"
        ));
        assert!(!client_query_key_is_authorized(Some("key=wrong"), "s3cret"));
        assert!(!client_query_key_is_authorized(None, "s3cret"));
        assert!(client_query_key_is_authorized(None, ""));

        assert_eq!(strip_query_key(Some("key=abc")), None);
        assert_eq!(
            strip_query_key(Some("alt=sse&key=abc&pageSize=2")).as_deref(),
            Some("alt=sse&pageSize=2")
        );
        assert_eq!(
            strip_query_key(Some("keyword=x")).as_deref(),
            Some("keyword=x")
        );
        assert_eq!(strip_query_key(None), None);

        let out = upstream_request_headers(
            &hm(&[
                ("x-goog-api-key", "client-dummy"),
                ("content-type", "application/json"),
            ]),
            "AIzaPooled",
            UpstreamHeaderPolicy::new(AuthScheme::GoogApiKey, false),
        );
        assert_eq!(out.get("x-goog-api-key").unwrap(), "AIzaPooled");
        assert_eq!(out.get_all("x-goog-api-key").iter().count(), 1);
        assert!(out.get("authorization").is_none());
        assert!(client_is_authorized(
            &hm(&[("x-goog-api-key", "s3cret")]),
            "s3cret"
        ));
    }
}
