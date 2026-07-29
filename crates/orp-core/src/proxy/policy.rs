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

use http::StatusCode;

use crate::Config;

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
        402 => Disposition {
            key_action: KeyAction::Kill,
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
    fn only_401_and_402_kill_a_key() {
        for code in [401, 402] {
            assert_eq!(at(code).key_action, KeyAction::Kill, "{code}");
            assert!(at(code).retry, "{code}");
        }
        // Every other status in the table must leave the key alive.
        for code in [400, 403, 404, 408, 413, 422, 429, 500, 502, 503, 504, 200] {
            assert_ne!(at(code).key_action, KeyAction::Kill, "{code} killed a key");
        }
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
