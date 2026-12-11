//! CONTRACT.md §2.2's table, plus what the error body and rate-limit headers
//! add to it.
//!
//! It lives alone, takes no I/O and returns a plain value, because this table
//! is where the expensive mistakes are. The 403 row previously said "kill the
//! key", and since a 403 is a moderation refusal — a property of the *request*
//! — retrying re-sent the same prompt and killed the next key, and the next,
//! until the pool was gone and §2.3 would never revive any of it.
//!
//! Every verdict carries a [`FaultScope`]: whose fault the failure is decides
//! who pays for it. A key-scoped fault (invalid key, exhausted quota, rate
//! limit) benches that key and tries another. A model-scoped fault benches
//! only that key's access to that model. An upstream-scoped fault (5xx,
//! timeouts, connection failures) is shared by every key behind the same
//! upstream, so it never touches the key and is retried at most once.
//!
//! Anything that decides "is this the key's fault?" belongs here and nowhere
//! else.

use std::time::Duration;

use chrono::{DateTime, Utc};
use http::{HeaderMap, StatusCode};

use crate::Config;

/// How long a `402` / exhausted quota benches a key. Long enough that a
/// depleted key is not hammered every minute, short enough that a top-up is
/// noticed the same session. After it elapses §2.3's liveness probe decides.
pub const COOLDOWN_PAYMENT: Duration = Duration::from_secs(30 * 60);

/// How long one key's access to one model stays benched after the upstream
/// reports that model unavailable for that key.
pub const COOLDOWN_MODEL_UNAVAILABLE: Duration = Duration::from_secs(10 * 60);

/// Ceiling on an upstream-supplied reset time (`Retry-After`, rate-limit reset
/// headers, Gemini `retryDelay`), so one hostile or buggy header cannot bench
/// a key for a week.
const MAX_RETRY_AFTER: Duration = Duration::from_secs(60 * 60);

/// Total attempts a request may spend on upstream-scoped faults (5xx,
/// timeouts, connection failures). Every key shares the upstream, so walking
/// the pool cannot help; one extra attempt covers a transient blip.
pub const MAX_UPSTREAM_FAULT_ATTEMPTS: u32 = 2;

/// Bytes of an error response body read before classifying it. Error bodies
/// are small; the bytes read are relayed to the client unchanged.
pub const ERROR_BODY_PEEK_LIMIT: usize = 32 * 1024;

/// What a response implies about the key that produced it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyAction {
    /// Clear the consecutive-failure count.
    Succeeded,
    /// Bench the key for a while, then let §2.3's probe decide.
    Cool(Duration),
    /// Permanently out. Only a user-initiated re-probe brings it back.
    Kill,
    /// An authentication failure that kills only once it is the
    /// `threshold`-th consecutive failure; until then the key cools for
    /// `cooldown` and §2.3's probe gets to confirm or clear the verdict.
    /// Relays occasionally answer a single 401 for a perfectly good key.
    Strike { threshold: u32, cooldown: Duration },
    /// **Not the key's fault.** The request would fail identically on every
    /// other key, so touching this one would burn the pool for nothing.
    Untouched,
}

/// Whose fault a failed attempt is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FaultScope {
    /// Not a failure.
    Success,
    /// The key itself: invalid, out of quota, or rate limited.
    Key,
    /// This key cannot serve this model right now; other keys may.
    Model,
    /// The upstream as a whole; every key behind it shares the fault.
    Upstream,
    /// The request itself; it fails identically on every key.
    Request,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Disposition {
    pub key_action: KeyAction,
    /// Whether trying a different key could plausibly change the outcome.
    pub retry: bool,
    pub scope: FaultScope,
    /// Per-(key, model) cooldown for [`FaultScope::Model`].
    pub model_cooldown: Option<Duration>,
    /// Short diagnostic recorded as the key's `last_error`.
    pub reason: Option<&'static str>,
}

impl Disposition {
    const fn new(
        key_action: KeyAction,
        retry: bool,
        scope: FaultScope,
        reason: Option<&'static str>,
    ) -> Self {
        Self {
            key_action,
            retry,
            scope,
            model_cooldown: None,
            reason,
        }
    }
}

const REASON_INVALID_KEY: &str = "invalid or revoked API key";

/// How long a key sits out after an authentication failure that has not yet
/// reached [`Config::auth_failure_threshold`]. Short on purpose: the probe
/// re-checks it as soon as this elapses.
pub const COOLDOWN_AUTH_STRIKE: Duration = Duration::from_secs(60);

/// The key action for an authentication failure under `config`.
pub fn auth_failure_action(config: &Config) -> KeyAction {
    match config.auth_failure_threshold {
        0 | 1 => KeyAction::Kill,
        threshold => KeyAction::Strike {
            threshold,
            cooldown: COOLDOWN_AUTH_STRIKE,
        },
    }
}
const REASON_PAYMENT: &str = "quota or balance exhausted";
const REASON_RATE_LIMIT: &str = "rate limited";
const REASON_UPSTREAM: &str = "upstream error";
const REASON_MODEL_UNAVAILABLE: &str = "model unavailable for this key";
const REASON_MODEL_UNAVAILABLE_UPSTREAM: &str = "model unavailable upstream";

/// §2.2, row for row, from the status code alone.
pub fn classify(status: StatusCode, config: &Config) -> Disposition {
    let cool_rate_limit = Duration::from_secs(config.cooldown_rate_limit_secs);

    match status.as_u16() {
        // The key itself is invalid or broke — another key genuinely helps.
        401 => Disposition::new(
            auth_failure_action(config),
            true,
            FaultScope::Key,
            Some(REASON_INVALID_KEY),
        ),
        // `402` is *not* proof the key is spent. OpenRouter also answers 402
        // with "requires more credits, or fewer max_tokens" — a property of
        // this request against this balance. Claude Code sends large
        // `max_tokens`, so killing here would walk every low-balance key into
        // `dead` for good, and a later top-up would never bring one back.
        // A long cooldown keeps the key out of rotation without making the
        // verdict permanent; another key with more headroom may succeed.
        402 => Disposition::new(
            KeyAction::Cool(COOLDOWN_PAYMENT),
            true,
            FaultScope::Key,
            Some(REASON_PAYMENT),
        ),
        429 => Disposition::new(
            KeyAction::Cool(cool_rate_limit),
            true,
            FaultScope::Key,
            Some(REASON_RATE_LIMIT),
        ),
        // The upstream itself is failing (529 is Anthropic's "overloaded").
        // Every key behind it shares the fault, so the key is not blamed and
        // the retry loop allows at most one more attempt.
        408 | 500 | 502 | 503 | 504 | 529 => Disposition::new(
            KeyAction::Untouched,
            true,
            FaultScope::Upstream,
            Some(REASON_UPSTREAM),
        ),

        // The request is the problem. Rotating keys re-sends the same request
        // and gets the same answer — which is exactly how 403 used to eat the
        // pool. Error bodies that name a key problem are handled by
        // [`classify_response`].
        400 | 403 | 404 | 413 | 422 => {
            Disposition::new(KeyAction::Untouched, false, FaultScope::Request, None)
        }

        s if (200..300).contains(&s) => {
            Disposition::new(KeyAction::Succeeded, false, FaultScope::Success, None)
        }
        // Everything else the table does not name — 3xx, 501, 505, 507.
        // Relayed untouched rather than guessed at.
        _ => Disposition::new(KeyAction::Untouched, false, FaultScope::Request, None),
    }
}

/// What an error body says, independent of its status code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BodyVerdict {
    InvalidKey,
    QuotaExhausted,
    RateLimited,
    ModelUnavailable,
}

/// Markers that name a dead credential. Gemini answers an invalid key with
/// `400 API key not valid`, relays (New API / One API) with their own
/// wording, and suspended accounts with `403 … has been suspended`.
const INVALID_KEY_MARKERS: &[&str] = &[
    "invalid_api_key",
    "invalid api key",
    "incorrect api key",
    "api key not valid",
    "api_key_invalid",
    "invalid x-api-key",
    "invalid_authentication",
    "invalid authentication",
    "authentication_error",
    "api key expired",
    "has been suspended",
    "account_deactivated",
    "account has been deactivated",
    "organization has been disabled",
    "无效的令牌",
    "令牌已过期",
    "令牌已被禁用",
    "令牌状态不可用",
];

/// Markers that name an exhausted balance or quota (not a transient limit).
const QUOTA_MARKERS: &[&str] = &[
    "insufficient_quota",
    "insufficient_user_quota",
    "quota is not enough",
    "credit balance is too low",
    "billing_hard_limit_reached",
    "billing_not_active",
    "额度不足",
    "余额不足",
    "额度已用尽",
];

/// Markers that name a transient rate limit.
const RATE_LIMIT_MARKERS: &[&str] = &[
    "rate_limit",
    "rate limit",
    "ratelimit",
    "too many requests",
    "too_many_requests",
    "resource_exhausted",
    "throttl",
    "concurrency limit",
    "请求过于频繁",
];

/// Markers that name a model this key (or this upstream) cannot serve.
const MODEL_UNAVAILABLE_MARKERS: &[&str] = &[
    "model_not_found",
    "model not found",
    "model_not_available",
    "model unavailable",
    "unsupported_model",
    "unsupported model",
    "is not found for api version",
    "no available channel",
    "无可用渠道",
];

fn contains_any(haystack: &str, markers: &[&str]) -> bool {
    markers.iter().any(|m| haystack.contains(m))
}

/// Whether an error body names a dead credential (any case).
pub(crate) fn body_names_invalid_key(body: &[u8]) -> bool {
    let lower =
        String::from_utf8_lossy(&body[..body.len().min(ERROR_BODY_PEEK_LIMIT)]).to_lowercase();
    matches!(body_verdict(&lower), Some(BodyVerdict::InvalidKey))
}

/// Whether an error body names an exhausted balance or quota (such as OpenAI's
/// `429 insufficient_quota` or Anthropic's `400 credit balance is too low`).
pub(crate) fn body_names_quota_exhausted(body: &[u8]) -> bool {
    let lower =
        String::from_utf8_lossy(&body[..body.len().min(ERROR_BODY_PEEK_LIMIT)]).to_lowercase();
    matches!(body_verdict(&lower), Some(BodyVerdict::QuotaExhausted))
}

fn body_verdict(body_lower: &str) -> Option<BodyVerdict> {
    if body_lower.is_empty() {
        return None;
    }
    // Order matters: OpenAI's `insufficient_quota` and Gemini's
    // `RESOURCE_EXHAUSTED` share the "You exceeded your current quota" text,
    // so explicit quota codes are checked before generic rate-limit words.
    if contains_any(body_lower, INVALID_KEY_MARKERS) {
        return Some(BodyVerdict::InvalidKey);
    }
    if contains_any(body_lower, QUOTA_MARKERS) {
        return Some(BodyVerdict::QuotaExhausted);
    }
    if contains_any(body_lower, RATE_LIMIT_MARKERS) {
        return Some(BodyVerdict::RateLimited);
    }
    if contains_any(body_lower, MODEL_UNAVAILABLE_MARKERS)
        || (body_lower.contains("model") && body_lower.contains("does not exist"))
    {
        return Some(BodyVerdict::ModelUnavailable);
    }
    None
}

/// [`classify`], refined by the response headers and the (possibly
/// truncated) error body.
///
/// - The body can name a key problem behind a status the table would treat as
///   request-scoped (Gemini's `400 API key not valid`, a relay's
///   `403 额度不足`), or a model this key cannot serve.
/// - A rate-limited response cools for exactly as long as the upstream says
///   (`Retry-After`, `anthropic-ratelimit-*-reset`, `x-ratelimit-reset-*`,
///   Gemini's `retryDelay`), clamped to `1s..=1h`, instead of the configured
///   flat duration.
pub fn classify_response(
    status: StatusCode,
    headers: &HeaderMap,
    body: &[u8],
    config: &Config,
) -> Disposition {
    let base = classify(status, config);
    if !status.is_client_error() && !status.is_server_error() {
        return base;
    }
    let body_lower =
        String::from_utf8_lossy(&body[..body.len().min(ERROR_BODY_PEEK_LIMIT)]).to_lowercase();

    let rate_limited = || {
        let wait = rate_limit_wait(headers, &body_lower, Utc::now())
            .map(|w| w.clamp(Duration::from_secs(1), MAX_RETRY_AFTER))
            .unwrap_or(Duration::from_secs(config.cooldown_rate_limit_secs));
        Disposition::new(
            KeyAction::Cool(wait),
            true,
            FaultScope::Key,
            Some(REASON_RATE_LIMIT),
        )
    };

    match body_verdict(&body_lower) {
        Some(BodyVerdict::InvalidKey) => Disposition::new(
            auth_failure_action(config),
            true,
            FaultScope::Key,
            Some(REASON_INVALID_KEY),
        ),
        Some(BodyVerdict::QuotaExhausted) => Disposition::new(
            KeyAction::Cool(COOLDOWN_PAYMENT),
            true,
            FaultScope::Key,
            Some(REASON_PAYMENT),
        ),
        Some(BodyVerdict::RateLimited) => rate_limited(),
        // A 5xx "model unavailable" (New API: no channel serves this model)
        // means the whole upstream cannot serve it; other keys would get the
        // same answer.
        Some(BodyVerdict::ModelUnavailable) if status.is_server_error() => Disposition::new(
            KeyAction::Untouched,
            false,
            FaultScope::Upstream,
            Some(REASON_MODEL_UNAVAILABLE_UPSTREAM),
        ),
        Some(BodyVerdict::ModelUnavailable) => Disposition {
            model_cooldown: Some(COOLDOWN_MODEL_UNAVAILABLE),
            ..Disposition::new(
                KeyAction::Untouched,
                true,
                FaultScope::Model,
                Some(REASON_MODEL_UNAVAILABLE),
            )
        },
        None if status == StatusCode::TOO_MANY_REQUESTS => rate_limited(),
        None => base,
    }
}

/// Parse `Retry-After` as delta-seconds or an HTTP-date.
pub fn retry_after(headers: &HeaderMap) -> Option<Duration> {
    let raw = headers
        .get(http::header::RETRY_AFTER)?
        .to_str()
        .ok()?
        .trim();
    if let Ok(secs) = raw.parse::<u64>() {
        return Some(Duration::from_secs(secs));
    }
    let when = chrono::DateTime::parse_from_rfc2822(raw).ok()?;
    let delta = when.with_timezone(&chrono::Utc) - chrono::Utc::now();
    Some(delta.to_std().unwrap_or(Duration::ZERO))
}

/// How long the upstream says this key is rate limited for, from the first
/// family that answers:
///
/// 1. `Retry-After` (delta-seconds or HTTP-date);
/// 2. Anthropic `anthropic-ratelimit-{dim}-reset` (RFC 3339);
/// 3. OpenAI / OpenRouter / relays `x-ratelimit-reset[-{dim}]` (Go-style
///    duration like `6m0s`, seconds, or a Unix timestamp in s / ms);
/// 4. Gemini's `RetryInfo.retryDelay` (`"41s"`) in the error body.
///
/// Within a header family, dimensions whose matching `remaining` header is
/// `0` win — a request limit that resets in 2s must not be stretched to the
/// token limit's 6 minutes when only requests ran out.
pub fn rate_limit_wait(
    headers: &HeaderMap,
    body_lower: &str,
    now: DateTime<Utc>,
) -> Option<Duration> {
    if let Some(wait) = retry_after(headers) {
        return Some(wait);
    }
    for family in [ResetFamily::Anthropic, ResetFamily::XRateLimit] {
        if let Some(wait) = family_reset(headers, family, now) {
            return Some(wait);
        }
    }
    gemini_retry_delay(body_lower)
}

#[derive(Clone, Copy)]
enum ResetFamily {
    Anthropic,
    XRateLimit,
}

/// For a reset header name, the matching `remaining` header name.
fn remaining_header_for(family: ResetFamily, reset_name: &str) -> Option<String> {
    match family {
        ResetFamily::Anthropic => {
            let dim = reset_name
                .strip_prefix("anthropic-ratelimit-")?
                .strip_suffix("-reset")?;
            Some(format!("anthropic-ratelimit-{dim}-remaining"))
        }
        ResetFamily::XRateLimit => {
            if reset_name == "x-ratelimit-reset" {
                return Some("x-ratelimit-remaining".into());
            }
            let dim = reset_name.strip_prefix("x-ratelimit-reset-")?;
            Some(format!("x-ratelimit-remaining-{dim}"))
        }
    }
}

fn family_reset(headers: &HeaderMap, family: ResetFamily, now: DateTime<Utc>) -> Option<Duration> {
    let mut exhausted: Option<Duration> = None;
    let mut any: Option<Duration> = None;
    for (name, value) in headers {
        let name = name.as_str();
        let Some(remaining_name) = remaining_header_for(family, name) else {
            continue;
        };
        let Some(wait) = value
            .to_str()
            .ok()
            .and_then(|v| parse_reset_value(v, now))
            .filter(|w| !w.is_zero())
        else {
            continue;
        };
        any = Some(any.map_or(wait, |cur| cur.max(wait)));
        let is_exhausted = headers
            .get(remaining_name.as_str())
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<f64>().ok())
            .is_some_and(|r| r <= 0.0);
        if is_exhausted {
            exhausted = Some(exhausted.map_or(wait, |cur| cur.max(wait)));
        }
    }
    exhausted.or(any)
}

/// A reset header value as a wait from `now`: RFC 3339 instant, Go-style
/// duration (`1s`, `6m0s`, `20ms`), Unix timestamp (seconds or
/// milliseconds), or plain (fractional) seconds.
fn parse_reset_value(raw: &str, now: DateTime<Utc>) -> Option<Duration> {
    let value = raw.trim();
    if value.is_empty() {
        return None;
    }
    if let Ok(at) = DateTime::parse_from_rfc3339(value) {
        return (at.with_timezone(&Utc) - now).to_std().ok();
    }
    if let Ok(n) = value.parse::<u64>() {
        return match n {
            n if n >= 1_000_000_000_000 => {
                let at = DateTime::<Utc>::from_timestamp_millis(i64::try_from(n).ok()?)?;
                (at - now).to_std().ok()
            }
            n if n >= 1_000_000_000 => {
                let at = DateTime::<Utc>::from_timestamp(i64::try_from(n).ok()?, 0)?;
                (at - now).to_std().ok()
            }
            n => Some(Duration::from_secs(n)),
        };
    }
    if let Ok(secs) = value.parse::<f64>() {
        return (secs.is_finite() && secs > 0.0).then(|| Duration::from_secs_f64(secs));
    }
    parse_go_duration(value)
}

/// Parse a Go `time.Duration` string such as `1h2m3.5s`, `6m0s`, or `20ms`.
fn parse_go_duration(value: &str) -> Option<Duration> {
    let mut rest = value;
    let mut total = 0f64;
    let mut parsed_any = false;
    while !rest.is_empty() {
        let num_len = rest
            .find(|c: char| !(c.is_ascii_digit() || c == '.'))
            .unwrap_or(rest.len());
        if num_len == 0 {
            return None;
        }
        let number: f64 = rest[..num_len].parse().ok()?;
        rest = &rest[num_len..];
        let unit_len = rest
            .find(|c: char| c.is_ascii_digit() || c == '.')
            .unwrap_or(rest.len());
        let scale = match &rest[..unit_len] {
            "h" => 3600.0,
            "m" => 60.0,
            "s" => 1.0,
            "ms" => 1e-3,
            "us" | "µs" => 1e-6,
            "ns" => 1e-9,
            _ => return None,
        };
        rest = &rest[unit_len..];
        total += number * scale;
        parsed_any = true;
    }
    (parsed_any && total.is_finite() && total > 0.0).then(|| Duration::from_secs_f64(total))
}

/// Gemini puts the suggested wait in the body:
/// `{"@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": "41s"}`.
fn gemini_retry_delay(body_lower: &str) -> Option<Duration> {
    let after_key = &body_lower[body_lower.find("\"retrydelay\"")? + "\"retrydelay\"".len()..];
    let open = after_key.find('"')?;
    let value = &after_key[open + 1..];
    let close = value.find('"')?;
    parse_go_duration(value[..close].trim())
}

/// §2.2's last row: a timeout or connect failure never produced a status.
/// From here it is indistinguishable from upstream jitter, and every key
/// behind the same upstream shares it — so the key is not blamed and the
/// retry loop allows at most one more attempt.
pub fn classify_transport_failure(_config: &Config) -> Disposition {
    Disposition::new(
        KeyAction::Untouched,
        true,
        FaultScope::Upstream,
        Some(REASON_UPSTREAM),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> Config {
        Config::default()
    }

    fn at(code: u16) -> Disposition {
        classify(StatusCode::from_u16(code).unwrap(), &cfg())
    }

    fn body(code: u16, text: &str) -> Disposition {
        classify_response(
            StatusCode::from_u16(code).unwrap(),
            &HeaderMap::new(),
            text.as_bytes(),
            &cfg(),
        )
    }

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.append(
                http::header::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                v.parse().unwrap(),
            );
        }
        h
    }

    #[test]
    fn a_403_never_touches_the_key_and_never_retries() {
        // THE regression guard. If this flips, one moderation-flagged prompt
        // walks the entire pool into `dead` and §2.3 never revives it.
        let d = at(403);
        assert_eq!(d.key_action, KeyAction::Untouched);
        assert!(!d.retry, "retrying a 403 re-sends the same refused prompt");
        // A moderation refusal body names no key problem either.
        let d = body(
            403,
            r#"{"error":{"message":"Your request was flagged by our content moderation"}}"#,
        );
        assert_eq!(d.key_action, KeyAction::Untouched);
        assert!(!d.retry);
    }

    #[test]
    fn by_status_only_401_kills_a_key() {
        let auth = auth_failure_action(&cfg());
        assert_eq!(at(401).key_action, auth);
        assert!(at(401).retry);
        for code in [
            400, 402, 403, 404, 408, 413, 422, 429, 500, 502, 503, 504, 529, 200,
        ] {
            let action = at(code).key_action;
            assert!(
                action != KeyAction::Kill && action != auth,
                "{code} counted against the key's credential"
            );
        }
    }

    #[test]
    fn auth_failures_strike_until_the_threshold_then_kill() {
        // Default: the first 401 only cools briefly so a probe can re-check.
        assert_eq!(
            at(401).key_action,
            KeyAction::Strike {
                threshold: 2,
                cooldown: COOLDOWN_AUTH_STRIKE
            }
        );
        for threshold in [0, 1] {
            let config = Config {
                auth_failure_threshold: threshold,
                ..cfg()
            };
            assert_eq!(
                classify(StatusCode::UNAUTHORIZED, &config).key_action,
                KeyAction::Kill,
                "threshold {threshold} restores kill-on-first-401"
            );
        }
    }

    #[test]
    fn a_402_cools_for_a_long_time_and_retries_on_another_key() {
        // OpenRouter's 402 can mean "this request asks for more max_tokens
        // than this balance covers" — killing would burn every low-balance key
        // permanently on one large request.
        let d = at(402);
        assert_eq!(d.key_action, KeyAction::Cool(COOLDOWN_PAYMENT));
        assert!(d.retry);
        assert_eq!(d.scope, FaultScope::Key);
    }

    #[test]
    fn error_bodies_name_dead_keys_behind_request_scoped_statuses() {
        // Gemini answers an invalid key with 400, not 401.
        let gemini = r#"{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}"#;
        let auth = auth_failure_action(&cfg());
        let d = body(400, gemini);
        assert_eq!(d.key_action, auth);
        assert!(d.retry);
        assert_eq!(d.scope, FaultScope::Key);

        let suspended = r#"{"error":{"code":403,"message":"Permission denied: Consumer 'api_key:x' has been suspended.","status":"PERMISSION_DENIED"}}"#;
        assert_eq!(body(403, suspended).key_action, auth);

        // New API relay wording.
        assert_eq!(
            body(401, r#"{"error":{"message":"无效的令牌"}}"#).key_action,
            auth
        );
    }

    #[test]
    fn exhausted_quota_cools_long_and_beats_the_shared_quota_wording() {
        let openai = r#"{"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","code":"insufficient_quota"}}"#;
        let d = body(429, openai);
        assert_eq!(d.key_action, KeyAction::Cool(COOLDOWN_PAYMENT));
        assert!(d.retry);

        // Anthropic answers a drained balance with 400.
        let anthropic = r#"{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}"#;
        assert_eq!(
            body(400, anthropic).key_action,
            KeyAction::Cool(COOLDOWN_PAYMENT)
        );
        // A relay that reports quota with 403.
        assert_eq!(
            body(
                403,
                r#"{"error":{"message":"用户额度不足, 剩余额度: $0.00"}}"#
            )
            .key_action,
            KeyAction::Cool(COOLDOWN_PAYMENT)
        );

        // Gemini's per-minute limit shares the "exceeded your current quota"
        // text but is RESOURCE_EXHAUSTED: a transient rate limit honouring
        // its retryDelay, not a 30-minute bench.
        let gemini = r#"{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details.","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"41s"}]}}"#;
        assert_eq!(
            body(429, gemini).key_action,
            KeyAction::Cool(Duration::from_secs(41))
        );
    }

    #[test]
    fn rate_limit_words_cool_the_key_even_without_a_429() {
        let d = body(
            400,
            r#"{"error":{"message":"Rate limit reached for requests"}}"#,
        );
        assert_eq!(
            d.key_action,
            KeyAction::Cool(Duration::from_secs(cfg().cooldown_rate_limit_secs))
        );
        assert!(d.retry);
    }

    #[test]
    fn model_unavailable_benches_only_that_model_or_stops_on_5xx() {
        let openai = r#"{"error":{"message":"The model `gpt-9` does not exist or you do not have access to it.","code":"model_not_found"}}"#;
        let d = body(404, openai);
        assert_eq!(d.key_action, KeyAction::Untouched);
        assert!(d.retry, "another key may have access to the model");
        assert_eq!(d.scope, FaultScope::Model);
        assert_eq!(d.model_cooldown, Some(COOLDOWN_MODEL_UNAVAILABLE));

        // New API: "no channel serves this model" as 503 — upstream-wide.
        let d = body(
            503,
            r#"{"error":{"message":"当前分组 default 下对于模型 gpt-9 无可用渠道"}}"#,
        );
        assert_eq!(d.key_action, KeyAction::Untouched);
        assert!(!d.retry);
        assert_eq!(d.scope, FaultScope::Upstream);
        assert_eq!(d.model_cooldown, None);

        // Parameter errors that merely mention the model stay request-scoped.
        let d = body(
            400,
            r#"{"error":{"message":"Unsupported parameter: 'max_tokens' is not supported with this model."}}"#,
        );
        assert_eq!(d.scope, FaultScope::Request);
        assert!(!d.retry);
    }

    #[test]
    fn a_429_honours_retry_after_seconds_and_dates() {
        let classify_429 = |h: &HeaderMap| {
            classify_response(StatusCode::TOO_MANY_REQUESTS, h, b"", &cfg()).key_action
        };
        let mut h = HeaderMap::new();
        h.insert(http::header::RETRY_AFTER, "7".parse().unwrap());
        assert_eq!(classify_429(&h), KeyAction::Cool(Duration::from_secs(7)));

        // Clamped: a zero wait still benches for a second, a huge one for an hour.
        h.insert(http::header::RETRY_AFTER, "0".parse().unwrap());
        assert_eq!(classify_429(&h), KeyAction::Cool(Duration::from_secs(1)));
        h.insert(http::header::RETRY_AFTER, "999999".parse().unwrap());
        assert_eq!(classify_429(&h), KeyAction::Cool(MAX_RETRY_AFTER));

        let future = chrono::Utc::now() + chrono::Duration::seconds(120);
        h.insert(
            http::header::RETRY_AFTER,
            future.to_rfc2822().parse().unwrap(),
        );
        let KeyAction::Cool(wait) = classify_429(&h) else {
            panic!("429 must cool");
        };
        assert!((110..=120).contains(&wait.as_secs()), "{wait:?}");

        // Garbage falls back to the configured duration.
        h.insert(http::header::RETRY_AFTER, "soon".parse().unwrap());
        assert_eq!(
            classify_429(&h),
            KeyAction::Cool(Duration::from_secs(cfg().cooldown_rate_limit_secs))
        );
    }

    #[test]
    fn anthropic_and_openai_reset_headers_prefer_the_exhausted_dimension() {
        let now = Utc::now();
        // Anthropic: only the requests dimension is exhausted.
        let req_reset = (now + chrono::Duration::seconds(30)).to_rfc3339();
        let tok_reset = (now + chrono::Duration::seconds(300)).to_rfc3339();
        let h = headers(&[
            ("anthropic-ratelimit-requests-remaining", "0"),
            ("anthropic-ratelimit-requests-reset", &req_reset),
            ("anthropic-ratelimit-tokens-remaining", "12000"),
            ("anthropic-ratelimit-tokens-reset", &tok_reset),
        ]);
        let wait = rate_limit_wait(&h, "", now).unwrap();
        assert!((29..=30).contains(&wait.as_secs()), "{wait:?}");

        // OpenAI Go-style durations; tokens exhausted this time.
        let h = headers(&[
            ("x-ratelimit-remaining-requests", "10"),
            ("x-ratelimit-reset-requests", "8.64s"),
            ("x-ratelimit-remaining-tokens", "0"),
            ("x-ratelimit-reset-tokens", "6m0s"),
        ]);
        assert_eq!(rate_limit_wait(&h, "", now), Some(Duration::from_secs(360)));

        // No remaining info: the latest reset wins.
        let h = headers(&[
            ("x-ratelimit-reset-requests", "2s"),
            ("x-ratelimit-reset-tokens", "1m30s"),
        ]);
        assert_eq!(rate_limit_wait(&h, "", now), Some(Duration::from_secs(90)));

        // OpenRouter: millisecond Unix timestamp.
        let at_ms = (now + chrono::Duration::seconds(45)).timestamp_millis();
        let h = headers(&[
            ("x-ratelimit-remaining", "0"),
            ("x-ratelimit-reset", &at_ms.to_string()),
        ]);
        let wait = rate_limit_wait(&h, "", now).unwrap();
        assert!((44..=45).contains(&wait.as_secs()), "{wait:?}");

        // Retry-After outranks every other family.
        let h = headers(&[("retry-after", "3"), ("x-ratelimit-reset", "100")]);
        assert_eq!(rate_limit_wait(&h, "", now), Some(Duration::from_secs(3)));

        // The configured flat duration still applies when nothing parses.
        let h = headers(&[("x-ratelimit-reset-requests", "later")]);
        assert_eq!(rate_limit_wait(&h, "", now), None);
    }

    #[test]
    fn go_durations_parse() {
        assert_eq!(parse_go_duration("1h2m3s"), Some(Duration::from_secs(3723)));
        assert_eq!(parse_go_duration("20ms"), Some(Duration::from_millis(20)));
        assert_eq!(parse_go_duration("1.5s"), Some(Duration::from_millis(1500)));
        assert_eq!(parse_go_duration("0s"), None);
        assert_eq!(parse_go_duration("5x"), None);
        assert_eq!(parse_go_duration("s"), None);
    }

    #[test]
    fn cooldown_durations_come_from_config() {
        let mut c = cfg();
        c.cooldown_rate_limit_secs = 90;
        assert_eq!(
            classify(StatusCode::TOO_MANY_REQUESTS, &c).key_action,
            KeyAction::Cool(Duration::from_secs(90))
        );
    }

    #[test]
    fn upstream_faults_never_blame_the_key() {
        for code in [408, 500, 502, 503, 504, 529] {
            let d = at(code);
            assert_eq!(d.key_action, KeyAction::Untouched, "{code}");
            assert!(d.retry, "{code}");
            assert_eq!(d.scope, FaultScope::Upstream, "{code}");
        }
        let d = classify_transport_failure(&cfg());
        assert_eq!(d.key_action, KeyAction::Untouched);
        assert!(d.retry);
        assert_eq!(d.scope, FaultScope::Upstream);
    }

    #[test]
    fn the_request_scoped_row_is_never_retried() {
        for code in [400, 403, 404, 413, 422] {
            let d = at(code);
            assert_eq!(d.key_action, KeyAction::Untouched, "{code}");
            assert!(!d.retry, "{code} was retried");
            assert_eq!(d.scope, FaultScope::Request, "{code}");
        }
    }

    #[test]
    fn unlisted_statuses_relay_untouched() {
        // The catch-all row: 3xx, 501, 505, 507 and anything future.
        for code in [301, 302, 307, 418, 451, 501, 505, 507] {
            let d = at(code);
            assert_eq!(d.key_action, KeyAction::Untouched, "{code}");
            assert!(!d.retry, "{code} was retried");
        }
    }

    #[test]
    fn success_clears_the_failure_count_and_stops() {
        for code in [200, 201, 204, 299] {
            let d = at(code);
            assert_eq!(d.key_action, KeyAction::Succeeded, "{code}");
            assert!(!d.retry, "{code}");
            assert_eq!(d.scope, FaultScope::Success, "{code}");
        }
        // Success bodies are never scanned for markers.
        let d = body(
            200,
            r#"{"choices":[{"message":{"content":"invalid api key"}}]}"#,
        );
        assert_eq!(d.key_action, KeyAction::Succeeded);
    }

    #[test]
    fn every_retryable_verdict_either_blames_the_key_or_is_bounded() {
        // A retryable-but-Untouched verdict loops through the pool changing
        // nothing. Only scopes the retry loop bounds may do that: upstream
        // faults (capped at MAX_UPSTREAM_FAULT_ATTEMPTS) and model faults
        // (which bench the model on that key, so the next lease differs).
        for code in 100u16..600 {
            let Ok(status) = StatusCode::from_u16(code) else {
                continue;
            };
            let d = classify(status, &cfg());
            if d.retry && d.key_action == KeyAction::Untouched {
                assert!(
                    matches!(d.scope, FaultScope::Upstream | FaultScope::Model),
                    "{code} is retryable but blames nothing"
                );
            }
        }
    }
}
