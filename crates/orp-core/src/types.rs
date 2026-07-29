//! Wire types shared with the frontend. Field names must stay in lockstep with
//! `src/lib/ipc/types.ts` — see CONTRACT.md §3.1.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum KeyStatus {
    Active,
    Cooling,
    Dead,
    Disabled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiKey {
    pub id: String,
    pub label: String,
    /// Masked form only. The plaintext key never crosses the IPC boundary.
    pub key_masked: String,
    pub status: KeyStatus,
    pub cooldown_until: Option<DateTime<Utc>>,
    pub consecutive_failures: u32,
    pub last_error: Option<String>,
    pub last_used_at: Option<DateTime<Utc>>,
    pub total_requests: u64,
    pub total_tokens: u64,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerStatus {
    pub running: bool,
    pub port: u16,
    pub uptime_secs: u64,
    pub total_keys: usize,
    pub active_keys: usize,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestLog {
    pub id: String,
    pub ts: DateTime<Utc>,
    pub endpoint: String,
    pub model: Option<String>,
    pub key_id: Option<String>,
    pub key_masked: Option<String>,
    /// `None` when the upstream was never reached (network-level failure).
    pub status_code: Option<u16>,
    pub latency_ms: u64,
    pub streamed: bool,
    pub prompt_tokens: Option<u64>,
    pub completion_tokens: Option<u64>,
    pub retry_count: u32,
    pub error: Option<String>,
}

/// `sk-or-v1-abcdef...wxyz` — keeps enough for a human to tell keys apart.
pub fn mask_key(key: &str) -> String {
    let n = key.chars().count();
    if n <= 12 {
        return "*".repeat(n);
    }
    let head: String = key.chars().take(12).collect();
    let tail: String = key.chars().skip(n - 4).collect();
    format!("{head}...{tail}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_long_keys() {
        assert_eq!(
            mask_key("sk-or-v1-0123456789abcdef"),
            "sk-or-v1-012...cdef"
        );
    }

    #[test]
    fn fully_masks_short_input() {
        assert_eq!(mask_key("short"), "*****");
    }
}
