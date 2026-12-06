use serde::{Deserialize, Serialize};

pub const DEFAULT_CLAUDE_PROBE_MODEL: &str = "anthropic/claude-haiku-4.5";
pub const DEFAULT_DEEPSEEK_UPSTREAM_BASE: &str = "https://api.deepseek.com";

/// Mirrors `Settings` in CONTRACT.md §3.1.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub port: u16,
    /// Base URL without a trailing `/v1`. OpenRouter's Anthropic skin lives at
    /// `{upstream_base}/v1/messages`; its OpenAI-compatible routes include
    /// `{upstream_base}/v1/chat/completions` and
    /// `{upstream_base}/v1/responses`.
    pub upstream_base: String,
    /// DeepSeek root URL. Provider-specific paths are appended by the proxy:
    /// `/chat/completions`, `/responses`, `/anthropic/v1/messages`, `/models`,
    /// and `/user/balance`.
    #[serde(default = "default_deepseek_upstream_base")]
    pub deepseek_upstream_base: String,
    /// Optional credential required from local proxy clients. An empty value
    /// preserves the original loopback-only, no-auth behaviour.
    ///
    /// `serde(default)` is the upgrade path for settings files written before
    /// client authentication existed.
    #[serde(default)]
    pub proxy_api_key: String,
    pub rotation: RotationStrategy,
    /// Total attempts against the upstream, not extra retries: 3 means at most
    /// three requests (one initial + two retries). CONTRACT.md §1.
    pub retry_max: u32,
    /// Wall-clock ceiling on retrying. Once it elapses, stop and return
    /// `retriesExhausted` regardless of remaining attempts — otherwise
    /// `retry_max` × the connect timeout can exceed the client's own patience
    /// and Claude Code times out first, which is miserable to diagnose.
    pub retry_budget_secs: u64,
    pub cooldown_rate_limit_secs: u64,
    pub cooldown_server_error_secs: u64,
    pub probe_interval_secs: u64,
    /// Max parallel provider balance checks and dedicated OpenRouter Claude
    /// availability requests. Default 10. Independent of liveness probing,
    /// which stays sequential on purpose.
    #[serde(default = "default_credits_concurrency")]
    pub credits_concurrency: u32,
    /// OpenRouter model used by the paid, one-token Claude availability test.
    /// Stored as a model id returned by `GET /v1/models`.
    #[serde(default = "default_claude_probe_model")]
    pub claude_probe_model: String,
    pub autostart_server: bool,
    /// On macOS, keep the running app in the menu bar without a Dock icon.
    ///
    /// The Tauri shell owns the platform side effect, but this lives in the
    /// shared settings shape so it persists and crosses IPC with the rest of
    /// the desktop preferences. Missing values preserve the old Dock-visible
    /// behaviour for existing settings files.
    #[serde(default)]
    pub hide_dock_icon: bool,
    pub launch_at_login: bool,
    /// UI language. Lives here rather than only in the GUI because
    /// CONTRACT.md §3.2.0 makes the *backend's* error sentences follow it too —
    /// an English "no usable key" popup inside a Chinese UI lands in exactly the
    /// place a user most needs to understand.
    ///
    /// `orp-core` itself stays English regardless: it is a library, and the
    /// headless `orp-cli` should log in one predictable language. The rendering
    /// happens at the IPC boundary in `src-tauri`.
    ///
    /// `#[serde(default)]` because settings files written before this field
    /// existed must still parse. Without it a missing key fails the whole
    /// deserialise, and `settings::load` would fall back to defaults — silently
    /// resetting the user's port and upstream along with it. Every field added
    /// from here on needs the same treatment.
    #[serde(default)]
    pub language: Language,
}

fn default_credits_concurrency() -> u32 {
    10
}

fn default_claude_probe_model() -> String {
    DEFAULT_CLAUDE_PROBE_MODEL.to_string()
}

fn default_deepseek_upstream_base() -> String {
    DEFAULT_DEEPSEEK_UPSTREAM_BASE.to_string()
}

/// CONTRACT.md §3.1.
///
/// Deliberately **not** derived from the OS locale at runtime. System language
/// and "what language do I want to read this tool in" are different questions —
/// plenty of developers run macOS in English while preferring a Chinese
/// technical UI. The frontend guesses once on first launch; after that the
/// setting is the only authority.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub enum Language {
    #[default]
    #[serde(rename = "zh-CN")]
    ZhCn,
    #[serde(rename = "en")]
    En,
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
            deepseek_upstream_base: default_deepseek_upstream_base(),
            proxy_api_key: String::new(),
            rotation: RotationStrategy::RoundRobin,
            retry_max: 3,
            retry_budget_secs: 20,
            cooldown_rate_limit_secs: 60,
            cooldown_server_error_secs: 15,
            probe_interval_secs: 60,
            credits_concurrency: default_credits_concurrency(),
            claude_probe_model: default_claude_probe_model(),
            autostart_server: false,
            hide_dock_icon: false,
            launch_at_login: false,
            language: Language::ZhCn,
        }
    }
}
