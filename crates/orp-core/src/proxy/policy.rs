//! CONTRACT.md §2.2's table, as one function.
//!
//! It lives alone, takes no I/O and returns a plain value, because this table
//! is where the expensive mistakes are. The 403 row previously said "kill the
//! key", and since a 403 is a moderation refusal — a property of the *request*
//! — retrying re-sent the same prompt and killed the next key, and the next,
//! until the pool was gone and §2.3 would never revive any of it.
//!
//! Anything that decides "is this the key's fault?" belongs here and nowhere
//! else.

use std::time::Duration;

use http::{HeaderMap, StatusCode};

use crate::Config;

/// How long a `402` benches a key. Long enough that a depleted key is not
/// hammered every minute, short enough that a top-up is noticed the same
/// session. After it elapses §2.3's liveness probe decides.
pub const COOLDOWN_PAYMENT: Duration = Duration::from_secs(30 * 60);

/// Ceiling on an upstream-supplied `Retry-After`, so one hostile or buggy
/// header cannot bench a key for a week.
const MAX_RETRY_AFTER: Duration = Duration::from_secs(60 * 60);

/// What a response implies about the key that produced it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyAction {
    /// Clear the consecutive-failure count.
    Succeeded,
    /// Bench the key for a while, then let §2.3's probe decide.
    Cool(Duration),
    /// Permanently out. Only a user-initiated re-probe brings it back.
    Kill,
    /// **Not the key's fault.** The request would fail identically on every
    /// other key, so touching this one would burn the pool for nothing.
    Untouched,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Disposition {
    pub key_action: KeyAction,
    /// Whether trying a different key could plausibly change the outcome.
    pub retry: bool,
}

/// §2.2, row for row.
pub fn classify(status: StatusCode, config: &Config) -> Disposition {
    let cool_rate_limit = Duration::from_secs(config.cooldown_rate_limit_secs);
    let cool_server = Duration::from_secs(config.cooldown_server_error_secs);

    match status.as_u16() {
        // The key itself is invalid or broke — another key genuinely helps.
        401 => Disposition {
            key_action: KeyAction::Kill,
            retry: true,
        },
        // `402` is *not* proof the key is spent. OpenRouter also answers 402
        // with "requires more credits, or fewer max_tokens" — a property of
        // this request against this balance. Claude Code sends large
        // `max_tokens`, so killing here would walk every low-balance key into
        // `dead` for good, and a later top-up would never bring one back.
        // A long cooldown keeps the key out of rotation without making the
        // verdict permanent; another key with more headroom may succeed.
        402 => Disposition {
            key_action: KeyAction::Cool(COOLDOWN_PAYMENT),
            retry: true,
        },
        429 => Disposition {
            key_action: KeyAction::Cool(cool_rate_limit),
            retry: true,
        },
        408 | 500 | 502 | 503 | 504 => Disposition {
            key_action: KeyAction::Cool(cool_server),
            retry: true,
        },

        // The request is the problem. Rotating keys re-sends the same request
        // and gets the same answer — which is exactly how 403 used to eat the
        // pool. A genuinely revoked key surfaces as 401, not 403.
        400 | 403 | 404 | 413 | 422 => Disposition {
            key_action: KeyAction::Untouched,
            retry: false,
        },

        // Everything else the table does not name — 3xx, 501, 505, 507.
        // Relayed untouched rather than guessed at.
        s if (200..300).contains(&s) => Disposition {
            key_action: KeyAction::Succeeded,
            retry: false,
        },
        _ => Disposition {
            key_action: KeyAction::Untouched,
            retry: false,
        },
    }
}

/// [`classify`], plus what the response headers add: a `429` carrying
/// `Retry-After` (delta-seconds or HTTP-date) cools for exactly that long,
/// clamped to `1s..=1h`, instead of the configured flat duration.
pub fn classify_response(status: StatusCode, headers: &HeaderMap, config: &Config) -> Disposition {
    let mut d = classify(status, config);
    if status == StatusCode::TOO_MANY_REQUESTS {
        if let Some(wait) = retry_after(headers) {
            d.key_action = KeyAction::Cool(wait.clamp(Duration::from_secs(1), MAX_RETRY_AFTER));
        }
    }
    d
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

/// §2.2's last row: a timeout or connect failure never produced a status.
/// Treated like upstream jitter, because from here the two are
/// indistinguishable and both are worth a different key.
pub fn classify_transport_failure(config: &Config) -> Disposition {
    Disposition {
        key_action: KeyAction::Cool(Duration::from_secs(config.cooldown_server_error_secs)),
        retry: true,
    }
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

    #[test]
    fn a_403_never_touches_the_key_and_never_retries() {
        // THE regression guard. If this flips, one moderation-flagged prompt
        // walks the entire pool into `dead` and §2.3 never revives it.
        let d = at(403);
        assert_eq!(d.key_action, KeyAction::Untouched);
        assert!(!d.retry, "retrying a 403 re-sends the same refused prompt");
    }

    #[test]
    fn only_401_kills_a_key() {
        assert_eq!(at(401).key_action, KeyAction::Kill);
        assert!(at(401).retry);
        // Every other status in the table must leave the key alive.
        for code in [
            400, 402, 403, 404, 408, 413, 422, 429, 500, 502, 503, 504, 200,
        ] {
            assert_ne!(at(code).key_action, KeyAction::Kill, "{code} killed a key");
        }
    }

    #[test]
    fn a_402_cools_for_a_long_time_and_retries_on_another_key() {
        // THE second regression guard. OpenRouter's 402 can mean "this request
        // asks for more max_tokens than this balance covers" — killing would
        // burn every low-balance key permanently on one large request.
        let d = at(402);
        assert_eq!(d.key_action, KeyAction::Cool(COOLDOWN_PAYMENT));
        assert!(d.retry);
    }

    #[test]
    fn a_429_honours_retry_after_seconds_and_dates() {
        let mut h = HeaderMap::new();
        h.insert(http::header::RETRY_AFTER, "7".parse().unwrap());
        assert_eq!(
            classify_response(StatusCode::TOO_MANY_REQUESTS, &h, &cfg()).key_action,
            KeyAction::Cool(Duration::from_secs(7))
        );

        // Clamped: a zero wait still benches for a second, a huge one for an hour.
        h.insert(http::header::RETRY_AFTER, "0".parse().unwrap());
        assert_eq!(
            classify_response(StatusCode::TOO_MANY_REQUESTS, &h, &cfg()).key_action,
            KeyAction::Cool(Duration::from_secs(1))
        );
        h.insert(http::header::RETRY_AFTER, "999999".parse().unwrap());
        assert_eq!(
            classify_response(StatusCode::TOO_MANY_REQUESTS, &h, &cfg()).key_action,
            KeyAction::Cool(MAX_RETRY_AFTER)
        );

        let future = chrono::Utc::now() + chrono::Duration::seconds(120);
        h.insert(
            http::header::RETRY_AFTER,
            future.to_rfc2822().parse().unwrap(),
        );
        let KeyAction::Cool(wait) =
            classify_response(StatusCode::TOO_MANY_REQUESTS, &h, &cfg()).key_action
        else {
            panic!("429 must cool");
        };
        assert!((110..=120).contains(&wait.as_secs()), "{wait:?}");

        // Garbage falls back to the configured duration; other statuses ignore it.
        h.insert(http::header::RETRY_AFTER, "soon".parse().unwrap());
        assert_eq!(
            classify_response(StatusCode::TOO_MANY_REQUESTS, &h, &cfg()).key_action,
            KeyAction::Cool(Duration::from_secs(cfg().cooldown_rate_limit_secs))
        );
        h.insert(http::header::RETRY_AFTER, "7".parse().unwrap());
        assert_eq!(
            classify_response(StatusCode::SERVICE_UNAVAILABLE, &h, &cfg()).key_action,
            KeyAction::Cool(Duration::from_secs(cfg().cooldown_server_error_secs))
        );
    }

    #[test]
    fn cooldown_durations_come_from_config() {
        let mut c = cfg();
        c.cooldown_rate_limit_secs = 90;
        c.cooldown_server_error_secs = 5;

        assert_eq!(
            classify(StatusCode::TOO_MANY_REQUESTS, &c).key_action,
            KeyAction::Cool(Duration::from_secs(90))
        );
        for code in [408, 500, 502, 503, 504] {
            assert_eq!(
                classify(StatusCode::from_u16(code).unwrap(), &c).key_action,
                KeyAction::Cool(Duration::from_secs(5)),
                "{code}"
            );
        }
        assert_eq!(
            classify_transport_failure(&c).key_action,
            KeyAction::Cool(Duration::from_secs(5))
        );
    }

    #[test]
    fn the_request_scoped_row_is_never_retried() {
        for code in [400, 403, 404, 413, 422] {
            let d = at(code);
            assert_eq!(d.key_action, KeyAction::Untouched, "{code}");
            assert!(!d.retry, "{code} was retried");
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
        }
    }

    #[test]
    fn transport_failure_cools_and_retries() {
        let d = classify_transport_failure(&cfg());
        assert!(d.retry);
        assert_eq!(
            d.key_action,
            KeyAction::Cool(Duration::from_secs(cfg().cooldown_server_error_secs))
        );
    }

    #[test]
    fn every_retryable_status_is_one_the_key_could_be_blamed_for() {
        // A structural invariant rather than a row check: if a status is worth
        // retrying on a different key, it must have done something to this one.
        // A retryable-but-Untouched status would loop through the whole pool
        // changing nothing — burning attempts and latency for free.
        for code in 100u16..600 {
            let Ok(status) = StatusCode::from_u16(code) else {
                continue;
            };
            let d = classify(status, &cfg());
            if d.retry {
                assert_ne!(
                    d.key_action,
                    KeyAction::Untouched,
                    "{code} is retryable but blames nothing"
                );
            }
        }
    }
}
