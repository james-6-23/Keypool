//! Wire types shared with the frontend. Field names must stay in lockstep with
//! `src/lib/ipc/types.ts` — see CONTRACT.md §3.1.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::fmt;
use std::str::FromStr;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum KeyStatus {
    Active,
    Cooling,
    Dead,
    Disabled,
}

/// Validate a custom pool slug (`^[a-z0-9][a-z0-9-]{0,31}$`).
pub fn is_valid_custom_pool_slug(slug: &str) -> bool {
    let bytes = slug.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 {
        return false;
    }
    if !(bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit()) {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// The upstream and key-pool boundary. A request may never cross from one
/// provider to another based on a model-name guess.
///
/// Wire format (CONTRACT.md §3.1): `"openRouter"`, `"deepSeek"`, or
/// `"custom:<slug>"` where `<slug>` matches `^[a-z0-9][a-z0-9-]{0,31}$`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub enum KeyProvider {
    #[default]
    OpenRouter,
    DeepSeek,
    Custom(String),
}

impl KeyProvider {
    pub fn custom(slug: impl Into<String>) -> std::result::Result<Self, String> {
        let slug = slug.into();
        if !is_valid_custom_pool_slug(&slug) {
            return Err(format!(
                "invalid custom pool slug {slug:?}: must match ^[a-z0-9][a-z0-9-]{{0,31}}$"
            ));
        }
        Ok(Self::Custom(slug))
    }

    pub fn as_wire_str(&self) -> Cow<'_, str> {
        match self {
            Self::OpenRouter => Cow::Borrowed("openRouter"),
            Self::DeepSeek => Cow::Borrowed("deepSeek"),
            Self::Custom(slug) => Cow::Owned(format!("custom:{slug}")),
        }
    }

    pub fn custom_slug(&self) -> Option<&str> {
        match self {
            Self::Custom(slug) => Some(slug.as_str()),
            Self::OpenRouter | Self::DeepSeek => None,
        }
    }

    pub fn is_custom(&self) -> bool {
        matches!(self, Self::Custom(_))
    }
}

impl fmt::Display for KeyProvider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.as_wire_str())
    }
}

impl FromStr for KeyProvider {
    type Err = String;

    fn from_str(s: &str) -> std::result::Result<Self, Self::Err> {
        match s {
            "openRouter" => Ok(Self::OpenRouter),
            "deepSeek" => Ok(Self::DeepSeek),
            other => {
                if let Some(slug) = other.strip_prefix("custom:") {
                    Self::custom(slug)
                } else {
                    Err(format!("unknown key provider {other:?}"))
                }
            }
        }
    }
}

impl Serialize for KeyProvider {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.as_wire_str())
    }
}

impl<'de> Deserialize<'de> for KeyProvider {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        KeyProvider::from_str(&raw).map_err(serde::de::Error::custom)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CustomPoolProtocolPreset {
    OpenAiCompatible,
    AnthropicCompatible,
    DualRelay,
    /// Google Gemini native API (`/v1beta/models/{model}:generateContent`,
    /// `x-goog-api-key` auth) plus Gemini's OpenAI-compatible Chat Completions.
    GeminiNative,
}

impl CustomPoolProtocolPreset {
    pub fn as_wire_str(self) -> &'static str {
        match self {
            Self::OpenAiCompatible => "openAiCompatible",
            Self::AnthropicCompatible => "anthropicCompatible",
            Self::DualRelay => "dualRelay",
            Self::GeminiNative => "geminiNative",
        }
    }
}

impl FromStr for CustomPoolProtocolPreset {
    type Err = String;

    fn from_str(s: &str) -> std::result::Result<Self, Self::Err> {
        match s {
            "openAiCompatible" => Ok(Self::OpenAiCompatible),
            "anthropicCompatible" => Ok(Self::AnthropicCompatible),
            "dualRelay" => Ok(Self::DualRelay),
            "geminiNative" => Ok(Self::GeminiNative),
            other => Err(format!("unknown custom pool protocol preset {other:?}")),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CustomPoolAuthScheme {
    Bearer,
    XApiKey,
}

impl CustomPoolAuthScheme {
    pub fn as_wire_str(self) -> &'static str {
        match self {
            Self::Bearer => "bearer",
            Self::XApiKey => "xApiKey",
        }
    }
}

impl FromStr for CustomPoolAuthScheme {
    type Err = String;

    fn from_str(s: &str) -> std::result::Result<Self, Self::Err> {
        match s {
            "bearer" => Ok(Self::Bearer),
            "xApiKey" => Ok(Self::XApiKey),
            other => Err(format!("unknown custom pool auth scheme {other:?}")),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CustomPoolBalanceMode {
    #[default]
    None,
    NewApi,
}

impl CustomPoolBalanceMode {
    pub fn as_wire_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::NewApi => "newApi",
        }
    }
}

impl FromStr for CustomPoolBalanceMode {
    type Err = String;

    fn from_str(s: &str) -> std::result::Result<Self, Self::Err> {
        match s {
            "none" => Ok(Self::None),
            "newApi" => Ok(Self::NewApi),
            other => Err(format!("unknown custom pool balance mode {other:?}")),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CustomPoolLivenessMode {
    #[default]
    TrafficOnly,
    ModelsEndpoint,
    OneTokenModel,
}

impl CustomPoolLivenessMode {
    pub fn as_wire_str(self) -> &'static str {
        match self {
            Self::TrafficOnly => "trafficOnly",
            Self::ModelsEndpoint => "modelsEndpoint",
            Self::OneTokenModel => "oneTokenModel",
        }
    }
}

impl FromStr for CustomPoolLivenessMode {
    type Err = String;

    fn from_str(s: &str) -> std::result::Result<Self, Self::Err> {
        match s {
            "trafficOnly" => Ok(Self::TrafficOnly),
            "modelsEndpoint" => Ok(Self::ModelsEndpoint),
            "oneTokenModel" => Ok(Self::OneTokenModel),
            other => Err(format!("unknown custom pool liveness mode {other:?}")),
        }
    }
}

/// Minimum and maximum bounds for a custom pool's scheduled probe interval.
pub const MIN_SCHEDULED_PROBE_INTERVAL_SECS: u64 = 60;
pub const MAX_SCHEDULED_PROBE_INTERVAL_SECS: u64 = 7 * 24 * 60 * 60;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomPool {
    pub slug: String,
    pub display_name: String,
    pub base_url: String,
    pub protocol_preset: CustomPoolProtocolPreset,
    pub openai_auth_scheme: Option<CustomPoolAuthScheme>,
    pub anthropic_auth_scheme: Option<CustomPoolAuthScheme>,
    pub openai_path_prefix: Option<String>,
    pub anthropic_messages_path: Option<String>,
    pub balance_mode: CustomPoolBalanceMode,
    pub balance_path: Option<String>,
    pub liveness_mode: CustomPoolLivenessMode,
    pub liveness_model: Option<String>,
    pub key_prefix_hint: Option<String>,
    #[serde(default)]
    pub scheduled_probe_interval_secs: Option<u64>,
    #[serde(default)]
    pub last_scheduled_probe_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl CustomPool {
    pub fn provider(&self) -> KeyProvider {
        KeyProvider::Custom(self.slug.clone())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateCustomPoolInput {
    pub slug: String,
    pub display_name: String,
    pub base_url: String,
    pub protocol_preset: CustomPoolProtocolPreset,
    #[serde(default)]
    pub openai_auth_scheme: Option<CustomPoolAuthScheme>,
    #[serde(default)]
    pub anthropic_auth_scheme: Option<CustomPoolAuthScheme>,
    #[serde(default)]
    pub openai_path_prefix: Option<String>,
    #[serde(default)]
    pub anthropic_messages_path: Option<String>,
    #[serde(default)]
    pub balance_mode: CustomPoolBalanceMode,
    #[serde(default)]
    pub balance_path: Option<String>,
    #[serde(default)]
    pub liveness_mode: CustomPoolLivenessMode,
    #[serde(default)]
    pub liveness_model: Option<String>,
    #[serde(default)]
    pub key_prefix_hint: Option<String>,
    #[serde(default)]
    pub scheduled_probe_interval_secs: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCustomPoolInput {
    pub slug: String,
    pub display_name: String,
    pub base_url: String,
    pub protocol_preset: CustomPoolProtocolPreset,
    #[serde(default)]
    pub openai_auth_scheme: Option<CustomPoolAuthScheme>,
    #[serde(default)]
    pub anthropic_auth_scheme: Option<CustomPoolAuthScheme>,
    #[serde(default)]
    pub openai_path_prefix: Option<String>,
    #[serde(default)]
    pub anthropic_messages_path: Option<String>,
    pub balance_mode: CustomPoolBalanceMode,
    #[serde(default)]
    pub balance_path: Option<String>,
    pub liveness_mode: CustomPoolLivenessMode,
    #[serde(default)]
    pub liveness_model: Option<String>,
    #[serde(default)]
    pub key_prefix_hint: Option<String>,
    #[serde(default)]
    pub scheduled_probe_interval_secs: Option<u64>,
}

/// Request payload for fetching selectable models from a custom pool's upstream.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolListModelsInput {
    /// Existing pool slug (when editing a pool, Rust looks up stored keys with host-binding).
    #[serde(default)]
    pub slug: Option<String>,
    pub base_url: String,
    pub protocol_preset: CustomPoolProtocolPreset,
    #[serde(default)]
    pub openai_auth_scheme: Option<CustomPoolAuthScheme>,
    #[serde(default)]
    pub anthropic_auth_scheme: Option<CustomPoolAuthScheme>,
    #[serde(default)]
    pub openai_path_prefix: Option<String>,
    /// Optional auth (e.g. when promoting from Endpoint Lab or supplying a one-off key).
    #[serde(default)]
    pub auth: Option<crate::tester::EndpointAuth>,
}

/// One model returned by `pools_list_models` for selecting a pool's probe model.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolModelOption {
    pub id: String,
    #[serde(default)]
    pub owned_by: Option<String>,
    #[serde(default)]
    pub skip_by_default: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteCustomPoolResult {
    pub slug: String,
    pub deleted_keys: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromotePresetToPoolInput {
    pub pool: CreateCustomPoolInput,
    pub auth: crate::tester::EndpointAuth,
    #[serde(default)]
    pub extra_api_keys: Vec<String>,
    #[serde(default)]
    pub key_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromotePresetToPoolResult {
    pub pool: CustomPool,
    pub imported_keys: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomPoolHealth {
    pub slug: String,
    pub display_name: String,
    pub base_url: String,
    pub protocol_preset: CustomPoolProtocolPreset,
    pub has_key: bool,
}

/// Per-model availability probe verdict stored for a pooled API key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyModelProbe {
    pub model: String,
    pub usable: bool,
    pub error: Option<String>,
    pub latency_ms: Option<u64>,
    pub checked_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiKey {
    pub id: String,
    pub provider: KeyProvider,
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
    /// Provider balance snapshot. OpenRouter supplies total/used/remaining;
    /// DeepSeek supplies only the available amount. Null until probed.
    pub credits_total: Option<f64>,
    pub credits_used: Option<f64>,
    pub credits_remaining: Option<f64>,
    /// Default ISO 4217 snapshot. OpenRouter is USD; DeepSeek prefers USD.
    pub credits_currency: Option<String>,
    /// Every available currency returned by the provider. DeepSeek currently
    /// returns both CNY and USD; OpenRouter contains only USD.
    #[serde(default)]
    pub credits_by_currency: BTreeMap<String, f64>,
    /// Last successful credits refresh.
    pub credits_checked_at: Option<DateTime<Utc>>,
    /// Most recent credits refresh failure; cleared by the next success.
    pub credits_error: Option<String>,
    /// Last credits refresh attempt, whether it succeeded or failed.
    pub credits_attempted_at: Option<DateTime<Utc>>,
    /// Whether this key can complete a minimal Claude request through
    /// OpenRouter. Null until a Claude model probe has run.
    pub claude_usable: Option<bool>,
    pub claude_error: Option<String>,
    pub claude_checked_at: Option<DateTime<Utc>>,
    /// Exact model used for the persisted Claude result.
    pub claude_model: Option<String>,
    /// Per-model probe verdicts (most recently checked first). Includes both
    /// Claude and non-Claude OpenRouter models without cross-contaminating
    /// `claude_usable`.
    #[serde(default)]
    pub model_probes: Vec<KeyModelProbe>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenRouterModel {
    pub id: String,
    #[serde(default)]
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerStatus {
    pub running: bool,
    pub port: u16,
    pub uptime_secs: u64,
    /// The next scheduled background credits refresh. `None` while stopped.
    pub next_refresh_at: Option<DateTime<Utc>>,
    pub total_keys: usize,
    pub active_keys: usize,
    pub last_error: Option<String>,
}

/// Who to blame for a failure. CONTRACT.md §3.1: the UI branches on this, never
/// on the free-text `error`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RequestOrigin {
    Upstream,
    Proxy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorKind {
    /// No usable key, so the request was never sent. Client gets 503.
    NoKeys,
    /// Burned through `retryMax` keys and still failed. Client gets 502.
    RetriesExhausted,
    /// Could not reach the upstream at all (DNS/TLS/timeout). Client gets 502.
    ConnectFailed,
    /// The upstream returned an error status, which was relayed verbatim.
    UpstreamStatus,
    /// The proxy rejected the request before reaching the upstream (oversized
    /// body and the like). Distinct from `NoKeys` so that `None` unambiguously
    /// means success.
    BadRequest,
    /// The local client omitted or supplied the wrong configured proxy access
    /// key. Rejected before a pool key or the upstream is touched.
    Unauthorized,
    /// A browser sent an `Origin` header that is not the Keypool app itself.
    ///
    /// Loopback does not stop a website from fetching this proxy (simple
    /// requests skip CORS preflight), and every successful call spends a pool
    /// key. Native clients never send `Origin`, so its presence is the browser
    /// signal; foreign origins get a 403 before any key or upstream is
    /// touched. Distinct from `Unauthorized` so the log can tell "wrong key"
    /// from "not your browser".
    OriginBlocked,
    /// The path/method is not one we serve at all.
    ///
    /// Base-URL confusion is the most likely misconfiguration for this proxy —
    /// `/api` vs `/api/v1`, with Claude Code appending `/v1/messages` itself
    /// and OpenAI clients appending `/chat/completions` to a base that already
    /// ends in `/v1`. Those requests are rejected by the router before any
    /// forwarding happens, so without a log the dashboard shows *no traffic*
    /// while traffic is in fact arriving and bouncing. Those two readings send
    /// a user in opposite directions.
    NotRouted,
    /// The response head was 200 but the body died partway through.
    ///
    /// §2.1 forbids retrying once the stream has started, so this is recorded
    /// rather than repaired. Without the marker such a request has
    /// `statusCode == clientStatus == 200` and `origin: Upstream` — identical
    /// in the log to a request that fully succeeded. v2 fixed the ambiguity
    /// before the head arrived; this fixes the one in the middle of the body.
    StreamTruncated,
}

/// The filter type for `logs_list` — deliberately **not** [`ErrorKind`].
///
/// CONTRACT.md §3.2: `errorKind?: ErrorKind` is a trap, because `ErrorKind`
/// itself includes `null`. "No filter" (absent) and "only successes" (`null`)
/// then both serialise to JSON `null` and become indistinguishable once they
/// cross an IPC boundary. Replacing that `null` with an explicit `'success'`
/// removes the ambiguity rather than documenting around it.
///
/// Wire form is a flat string union, so `Option<ErrorKindFilter>` maps cleanly:
/// `None` is "no filter", and every other value says exactly what it means.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKindFilter {
    /// Rows where `error_kind` is null — requests that actually worked.
    Success,
    Kind(ErrorKind),
}

impl Serialize for ErrorKindFilter {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            // Must not collide with any `ErrorKind` value; none is `success`.
            Self::Success => s.serialize_str("success"),
            Self::Kind(k) => k.serialize(s),
        }
    }
}

impl<'de> Deserialize<'de> for ErrorKindFilter {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        use serde::de::IntoDeserializer;
        let raw = String::deserialize(d)?;
        if raw == "success" {
            return Ok(Self::Success);
        }
        ErrorKind::deserialize(raw.as_str().into_deserializer()).map(Self::Kind)
    }
}

/// CONTRACT.md §3.1.
///
/// The `statusCode` / `clientStatus` split is the point of v2 and is easy to
/// collapse back by accident: `statusCode` is what the *upstream* said and is
/// `None` whenever it never answered, while `clientStatus` is what we actually
/// wrote to the client and always exists. They coincide on a relayed upstream
/// error and diverge on every proxy-origin one — which is exactly how the UI
/// tells "your keys ran out" apart from "the selected upstream is down", since
/// both show the client a 502/503.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestLog {
    pub id: String,
    pub ts: DateTime<Utc>,
    /// The path the client actually asked for. Normally one of the known
    /// provider routes, but arbitrary when `error_kind` is `NotRouted` —
    /// which is exactly when the value is most worth showing.
    pub endpoint: String,
    /// Needed to tell a 405 from a 404: same path, different mistake.
    pub method: String,
    pub model: Option<String>,
    /// The key finally used, or the last one attempted.
    pub key_id: Option<String>,
    pub key_masked: Option<String>,
    /// Every key tried this request, in order, including the final one.
    /// `retryCount` alone cannot express *which* keys failed on the way.
    pub attempted_key_ids: Vec<String>,
    pub origin: RequestOrigin,
    /// `None` on success.
    pub error_kind: Option<ErrorKind>,
    /// The **upstream's** status. Always `None` when `origin` is `Proxy`.
    pub status_code: Option<u16>,
    /// What the proxy returned to the **client**. Never absent.
    pub client_status: u16,
    /// Milliseconds from receiving the client request to the **upstream
    /// response head** arriving. Same meaning for streaming and non-streaming,
    /// so the two are directly comparable in one column.
    ///
    /// CONTRACT.md §3.1 pins this permanently: Phase 10 moves `request:done`
    /// to end-of-stream but must **not** redefine this field.
    pub latency_ms: u64,
    /// Milliseconds until the response body finished. Equal to `latency_ms`
    /// for non-streaming requests, and equal to it everywhere until Phase 10
    /// gains the ability to observe stream end.
    pub total_ms: u64,
    pub streamed: bool,
    pub prompt_tokens: Option<u64>,
    pub completion_tokens: Option<u64>,
    pub retry_count: u32,
    /// Display only. Wording is not stable; never branch on it.
    pub error: Option<String>,
}

/// CONTRACT.md §3.3, payload of `request:started`.
///
/// Emitted the moment the upstream response head arrives, so the dashboard can
/// show an in-flight row immediately. Once Phase 10 moves `request:done` to
/// end-of-stream, a multi-minute completion would otherwise leave the live
/// view blank for exactly the requests a user most wants to watch. The frontend
/// pairs the two events by `id`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestStarted {
    /// Matches the `id` of the `RequestLog` that follows.
    pub id: String,
    pub ts: DateTime<Utc>,
    /// The path the client actually asked for. Normally one of the configured
    /// provider routes, but arbitrary when `error_kind` is `NotRouted` — which
    /// is exactly when the value is most worth showing.
    pub endpoint: String,
    /// Needed to tell a 405 from a 404: same path, different mistake.
    pub method: String,
    pub model: Option<String>,
    pub key_id: Option<String>,
    pub key_masked: Option<String>,
    pub streamed: bool,
}

/// CONTRACT.md §3.2. Returned by `keys_add_bulk` (Phase 6).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkImportResult {
    /// Ids of newly added keys, so the UI can highlight and scroll to them.
    pub added: Vec<String>,
    /// Newly inserted DeepSeek keys removed after the initial balance request
    /// returned an explicit HTTP 401.
    #[serde(default)]
    pub unauthorized_removed: usize,
    pub duplicates_in_paste: usize,
    pub duplicates_existing: usize,
    pub invalid: Vec<InvalidKeyLine>,
}

/// Deliberately carries no key material — see the security callout in
/// CONTRACT.md §3.2. A near-miss line is usually a truncated or mistyped real
/// key, so echoing it back would leak key-shaped material into the UI and logs.
/// Only the position and the reason travel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvalidKeyLine {
    /// **Physical** 0-based line number, not the segment ordinal — CONTRACT.md
    /// §3.2.1. The two diverge as soon as one line holds comma-separated keys,
    /// and this field's only job is to let the UI highlight the line the user
    /// is looking at. Blank lines still consume a number; skipping them would
    /// shift every subsequent line and highlight the wrong one.
    ///
    /// Several invalid segments on one line produce several entries with the
    /// same `line`.
    pub line: usize,
    pub reason: InvalidKeyReason,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InvalidKeyReason {
    BadPrefix,
    TooShort,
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

/// CONTRACT.md §3.1 `usage_summary`.
///
/// Token columns are nullable in the schema and stay `NULL` until Phase 10
/// learns to read `usage` out of a response body, so `tokens` is honestly 0
/// rather than absent for now. Request counts and the error rate are already
/// real, which is what makes the screen worth having before then.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageByKey {
    pub key_id: String,
    pub key_masked: String,
    pub requests: u64,
    pub tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageByModel {
    pub model: String,
    pub requests: u64,
    pub tokens: u64,
}

/// One equal-width slice of a `usage_summary` range. `start` is inclusive;
/// the slice ends where the next one starts (the last one ends at `rangeTo`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucket {
    pub start: DateTime<Utc>,
    pub requests: u64,
    /// Requests in the slice with a non-null `error_kind`.
    pub errors: u64,
    pub tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub range_from: DateTime<Utc>,
    pub range_to: DateTime<Utc>,
    pub total_requests: u64,
    pub total_tokens: u64,
    /// Share of requests in range with a non-null `error_kind`, 0.0..=1.0.
    pub error_rate: f64,
    /// `noKeys` failures have no key to attribute, so they raise `error_rate`
    /// while appearing in neither breakdown. The UI says so explicitly.
    pub by_key: Vec<UsageByKey>,
    pub by_model: Vec<UsageByModel>,
    /// The range split into equal-width buckets, oldest first. Empty buckets
    /// are present with zero counts so a chart never has to fill gaps.
    #[serde(default)]
    pub timeline: Vec<UsageBucket>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_long_keys() {
        assert_eq!(mask_key("sk-or-v1-0123456789abcdef"), "sk-or-v1-012...cdef");
    }

    #[test]
    fn fully_masks_short_input() {
        assert_eq!(mask_key("short"), "*****");
    }

    #[test]
    fn error_kind_filter_is_a_flat_string_union() {
        // The whole point of the type: every value is a distinct string, so
        // nothing collapses to `null` on the wire.
        assert_eq!(json_of(&ErrorKindFilter::Success), "\"success\"");
        assert_eq!(
            json_of(&ErrorKindFilter::Kind(ErrorKind::NotRouted)),
            "\"notRouted\""
        );
        // Absent stays absent; only that means "no filter".
        assert_eq!(json_of(&Option::<ErrorKindFilter>::None), "null");

        for (raw, want) in [
            ("success", ErrorKindFilter::Success),
            ("noKeys", ErrorKindFilter::Kind(ErrorKind::NoKeys)),
            ("notRouted", ErrorKindFilter::Kind(ErrorKind::NotRouted)),
            (
                "streamTruncated",
                ErrorKindFilter::Kind(ErrorKind::StreamTruncated),
            ),
        ] {
            let got: ErrorKindFilter = serde_json::from_str(&format!("\"{raw}\"")).unwrap();
            assert_eq!(got, want, "{raw}");
        }

        // A bad value is rejected rather than silently treated as no filter,
        // which would quietly show the user everything.
        assert!(serde_json::from_str::<ErrorKindFilter>("\"nonsense\"").is_err());
    }

    /// `src/lib/ipc/types.ts` is a hand-written mirror, so these strings are the
    /// actual interface. A rename here is a silent break there.
    #[test]
    fn discriminators_serialise_to_the_contract_strings() {
        assert_eq!(json_of(&RequestOrigin::Upstream), "\"upstream\"");
        assert_eq!(json_of(&RequestOrigin::Proxy), "\"proxy\"");
        assert_eq!(json_of(&KeyProvider::OpenRouter), "\"openRouter\"");
        assert_eq!(json_of(&KeyProvider::DeepSeek), "\"deepSeek\"");
        assert_eq!(
            json_of(&KeyProvider::Custom("my-relay".into())),
            "\"custom:my-relay\""
        );
        assert_eq!(
            serde_json::from_str::<KeyProvider>("\"custom:local-ollama\"").unwrap(),
            KeyProvider::Custom("local-ollama".into())
        );
        assert!(serde_json::from_str::<KeyProvider>("\"custom:\"").is_err());
        assert!(serde_json::from_str::<KeyProvider>("\"custom:BadUpper\"").is_err());
        assert!(serde_json::from_str::<KeyProvider>("\"custom:-leading-dash\"").is_err());
        assert!(
            serde_json::from_str::<KeyProvider>(&format!("\"custom:{}\"", "a".repeat(33))).is_err()
        );

        assert_eq!(
            json_of(&CustomPoolProtocolPreset::OpenAiCompatible),
            "\"openAiCompatible\""
        );
        assert_eq!(
            json_of(&CustomPoolProtocolPreset::AnthropicCompatible),
            "\"anthropicCompatible\""
        );
        assert_eq!(
            json_of(&CustomPoolProtocolPreset::DualRelay),
            "\"dualRelay\""
        );
        assert_eq!(
            json_of(&CustomPoolProtocolPreset::GeminiNative),
            "\"geminiNative\""
        );
        assert_eq!(json_of(&CustomPoolAuthScheme::Bearer), "\"bearer\"");
        assert_eq!(json_of(&CustomPoolAuthScheme::XApiKey), "\"xApiKey\"");
        assert_eq!(json_of(&CustomPoolBalanceMode::None), "\"none\"");
        assert_eq!(json_of(&CustomPoolBalanceMode::NewApi), "\"newApi\"");
        assert_eq!(
            json_of(&CustomPoolLivenessMode::TrafficOnly),
            "\"trafficOnly\""
        );
        assert_eq!(
            json_of(&CustomPoolLivenessMode::ModelsEndpoint),
            "\"modelsEndpoint\""
        );
        assert_eq!(
            json_of(&CustomPoolLivenessMode::OneTokenModel),
            "\"oneTokenModel\""
        );

        assert_eq!(json_of(&ErrorKind::NoKeys), "\"noKeys\"");
        assert_eq!(
            json_of(&ErrorKind::RetriesExhausted),
            "\"retriesExhausted\""
        );
        assert_eq!(json_of(&ErrorKind::ConnectFailed), "\"connectFailed\"");
        assert_eq!(json_of(&ErrorKind::UpstreamStatus), "\"upstreamStatus\"");
        assert_eq!(json_of(&ErrorKind::BadRequest), "\"badRequest\"");
        assert_eq!(json_of(&ErrorKind::Unauthorized), "\"unauthorized\"");
        assert_eq!(json_of(&ErrorKind::StreamTruncated), "\"streamTruncated\"");
        assert_eq!(json_of(&ErrorKind::NotRouted), "\"notRouted\"");

        assert_eq!(json_of(&InvalidKeyReason::BadPrefix), "\"badPrefix\"");
        assert_eq!(json_of(&InvalidKeyReason::TooShort), "\"tooShort\"");

        // `null`, not an omitted field: the TS type is `ErrorKind | null`.
        assert_eq!(json_of(&Option::<ErrorKind>::None), "null");
    }

    fn json_of<T: Serialize>(v: &T) -> String {
        serde_json::to_string(v).unwrap()
    }

    #[test]
    fn request_log_uses_camel_case_field_names() {
        let log = RequestLog {
            id: "1".into(),
            ts: DateTime::from_timestamp(0, 0).unwrap(),
            endpoint: "/v1/messages".into(),
            method: "POST".into(),
            model: None,
            key_id: None,
            key_masked: None,
            attempted_key_ids: vec!["a".into(), "b".into()],
            origin: RequestOrigin::Proxy,
            error_kind: Some(ErrorKind::NoKeys),
            status_code: None,
            client_status: 503,
            latency_ms: 7,
            total_ms: 7,
            streamed: false,
            prompt_tokens: None,
            completion_tokens: None,
            retry_count: 0,
            error: Some("no usable API key".into()),
        };
        let v: serde_json::Value = serde_json::from_str(&json_of(&log)).unwrap();

        assert_eq!(v["attemptedKeyIds"], serde_json::json!(["a", "b"]));
        assert_eq!(v["clientStatus"], 503);
        assert_eq!(v["latencyMs"], 7);
        assert_eq!(v["totalMs"], 7);
        assert!(v["statusCode"].is_null());
        assert_eq!(v["origin"], "proxy");
        assert_eq!(v["method"], "POST");
        assert_eq!(v["errorKind"], "noKeys");
        // The snake_case originals must not leak through.
        assert!(v.get("client_status").is_none());
        assert!(v.get("attempted_key_ids").is_none());
        assert!(v.get("total_ms").is_none());
    }

    /// CONTRACT.md §3.3. The `id` is what the frontend pairs against the
    /// `request:done` that follows, so the field set is load-bearing.
    #[test]
    fn request_started_matches_the_contract_payload() {
        let v: serde_json::Value = serde_json::from_str(&json_of(&RequestStarted {
            id: "req-1".into(),
            ts: DateTime::from_timestamp(0, 0).unwrap(),
            endpoint: "/v1/chat/completions".into(),
            method: "POST".into(),
            model: None,
            key_id: Some("key-0".into()),
            key_masked: Some("sk-or-v1-abc...wxyz".into()),
            streamed: true,
        }))
        .unwrap();

        assert_eq!(v["id"], "req-1");
        assert_eq!(v["endpoint"], "/v1/chat/completions");
        assert_eq!(v["keyId"], "key-0");
        assert_eq!(v["keyMasked"], "sk-or-v1-abc...wxyz");
        assert_eq!(v["streamed"], true);
        assert!(v["model"].is_null());
        assert!(v["ts"].is_string());
        assert!(v.get("key_id").is_none(), "snake_case leaked");

        // The payload is deliberately a strict subset of RequestLog — no
        // status, no timings. Anything a consumer could mistake for a result
        // would be wrong at this point, since the body has not been relayed.
        for absent in [
            "clientStatus",
            "statusCode",
            "origin",
            "errorKind",
            "latencyMs",
            "totalMs",
        ] {
            assert!(
                v.get(absent).is_none(),
                "{absent} must not be in the started payload"
            );
        }
    }

    /// CONTRACT.md §3.2.1 renamed this field from `index` to `line` in v3, and
    /// redefined it as the physical line number. The rename is the sort of
    /// thing a hand-written TS mirror silently misses.
    #[test]
    fn invalid_key_line_serialises_line_not_index() {
        let v: serde_json::Value = serde_json::from_str(&json_of(&InvalidKeyLine {
            line: 4,
            reason: InvalidKeyReason::TooShort,
        }))
        .unwrap();
        assert_eq!(v["line"], 4);
        assert_eq!(v["reason"], "tooShort");
        assert!(v.get("index").is_none(), "the v2 field name must be gone");
    }
}
