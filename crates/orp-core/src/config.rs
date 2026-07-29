use serde::{Deserialize, Serialize};

/// Mirrors `Settings` in CONTRACT.md §3.1.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub port: u16,
    /// Base URL without a trailing `/v1`. OpenRouter's Anthropic skin lives at
    /// `{upstream_base}/v1/messages`, the OpenAI one at
    /// `{upstream_base}/v1/chat/completions`.
    pub upstream_base: String,
    pub rotation: RotationStrategy,
    pub retry_max: u32,
    pub cooldown_rate_limit_secs: u64,
    pub cooldown_server_error_secs: u64,
    pub probe_interval_secs: u64,
    pub autostart_server: bool,
    pub launch_at_login: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RotationStrategy {
    RoundRobin,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            port: 3100,
            upstream_base: "https://openrouter.ai/api".to_string(),
            rotation: RotationStrategy::RoundRobin,
            retry_max: 3,
            cooldown_rate_limit_secs: 60,
            cooldown_server_error_secs: 15,
            probe_interval_secs: 60,
            autostart_server: true,
            launch_at_login: false,
        }
    }
}
