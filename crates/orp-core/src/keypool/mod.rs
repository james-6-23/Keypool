//! Key pool management: in-memory write-through scheduling, liveness & balance
//! probing, model catalogue fetching, and background log housekeeping.

pub mod catalog;
pub mod housekeeping;
pub mod pool;
pub mod prober;
pub mod runner;

pub use catalog::{list_custom_pool_models, list_openrouter_models};
pub use housekeeping::run_log_retention_forever;
pub use pool::InMemoryKeyPool;
pub use prober::{build_probe_http_client, CreditsRefreshOutcome, Prober};
pub use runner::{
    NoopTaskProgressObserver, TaskKind, TaskPhase, TaskProgress, TaskProgressObserver,
};

#[cfg(test)]
mod tests {
    use super::prober::{concise_error, parse_f64_field};
    use crate::store::{probe_backoff, MAX_PROBE_BACKOFF};
    use serde_json::json;
    use std::time::Duration;

    #[test]
    fn backoff_doubles_from_the_base() {
        let base = Duration::from_secs(15);
        assert_eq!(probe_backoff(base, 1), Duration::from_secs(15));
        assert_eq!(probe_backoff(base, 2), Duration::from_secs(30));
        assert_eq!(probe_backoff(base, 3), Duration::from_secs(60));
        assert_eq!(probe_backoff(base, 4), Duration::from_secs(120));
    }

    #[test]
    fn backoff_is_capped_at_thirty_minutes() {
        let base = Duration::from_secs(15);
        assert_eq!(probe_backoff(base, 12), MAX_PROBE_BACKOFF);
        assert_eq!(probe_backoff(base, 64), MAX_PROBE_BACKOFF);
        assert_eq!(probe_backoff(base, u32::MAX), MAX_PROBE_BACKOFF);
    }

    #[test]
    fn a_huge_base_is_still_capped() {
        assert_eq!(
            probe_backoff(Duration::from_secs(u64::MAX), 1),
            MAX_PROBE_BACKOFF
        );
    }

    #[test]
    fn credits_fields_parse_numbers_and_strings() {
        assert_eq!(parse_f64_field(Some(&json!(100.5))), Some(100.5));
        assert_eq!(parse_f64_field(Some(&json!("26.74"))), Some(26.74));
        assert_eq!(parse_f64_field(Some(&json!(null))), None);
        assert_eq!(parse_f64_field(None), None);
        assert_eq!(parse_f64_field(Some(&json!("NaN"))), None);
    }

    #[test]
    fn claude_error_prefers_the_structured_message_and_flattens_it() {
        assert_eq!(
            concise_error(r#"{"error":{"message":"model access\nnot available"}}"#).as_deref(),
            Some("model access not available")
        );
        assert_eq!(concise_error("{}"), None);
        assert_eq!(concise_error("not json"), None);
    }
}
