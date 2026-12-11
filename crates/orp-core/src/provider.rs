//! Centralized provider specifications, route tables, custom pool registry,
//! and protocol metadata.
//!
//! Adding a new upstream provider should touch this registry (plus its balance
//! payload parser) rather than scattering `match provider` branches across
//! routing, header rewriting, key parsing, probing, and the Tauri shell.

use std::collections::BTreeMap;

use http::Method;

use crate::store::Store;
use crate::types::{CustomPool, CustomPoolAuthScheme, CustomPoolProtocolPreset, KeyProvider};
use crate::{Config, Result};

/// How the upstream expects the pooled credential to be sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthScheme {
    Bearer,
    XApiKey,
    /// Google Gemini native API: `x-goog-api-key: <key>`.
    GoogApiKey,
}

impl From<CustomPoolAuthScheme> for AuthScheme {
    fn from(value: CustomPoolAuthScheme) -> Self {
        match value {
            CustomPoolAuthScheme::Bearer => Self::Bearer,
            CustomPoolAuthScheme::XApiKey => Self::XApiKey,
        }
    }
}

/// Which proxy-origin error envelope the client expects.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorDialect {
    OpenAi,
    Anthropic,
    /// Google API error envelope (`{"error":{"code","message","status"}}`).
    Google,
}

/// Wire format spoken by a route — used by Phase 10 usage extraction to parse
/// the matching `usage` shape without rewriting the payload.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApiFormat {
    ChatCompletions,
    Responses,
    Messages,
    Models,
    /// Google Gemini native API (`/v1beta/models...`). Usage is read from
    /// `usageMetadata` when present (generateContent / streamGenerateContent).
    GeminiNative,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteMethod {
    Get,
    Post,
}

impl RouteMethod {
    pub fn as_http(self) -> Method {
        match self {
            Self::Get => Method::GET,
            Self::Post => Method::POST,
        }
    }
}

/// Static Axum route patterns for dynamically configured custom pools.
/// Registered once at server startup and resolved dynamically via
/// `ArcSwap<CustomPoolRegistry>`.
pub const CUSTOM_POOL_ROUTE_PATTERNS: &[(&str, RouteMethod)] = &[
    ("/p/{slug}/v1/chat/completions", RouteMethod::Post),
    ("/p/{slug}/v1/responses", RouteMethod::Post),
    ("/p/{slug}/v1/messages", RouteMethod::Post),
    ("/p/{slug}/v1/models", RouteMethod::Get),
    ("/p/{slug}/v1beta/{*rest}", RouteMethod::Get),
    ("/p/{slug}/v1beta/{*rest}", RouteMethod::Post),
];

/// Upstream path segment for the Gemini native API.
const GEMINI_NATIVE_VERSION: &str = "v1beta";

/// Default OpenAI-compatible prefix for Gemini native pools when the pool
/// does not override `openai_path_prefix`.
const GEMINI_OPENAI_COMPAT_PREFIX: &str = "/v1beta/openai";

/// Extract and validate the Gemini native tail (`models/...`) from a local
/// custom pool path tail such as `v1beta/models/gemini-2.5-flash:generateContent`.
///
/// Only the `models` collection is proxied (list/get/generate/stream/count/
/// embed). Dot segments, empty segments, backslashes, and percent-escapes are
/// rejected so a client can never steer the pooled credential to another
/// upstream path.
pub fn gemini_native_tail(tail: &str) -> Option<&str> {
    let rest = tail
        .strip_prefix(GEMINI_NATIVE_VERSION)?
        .strip_prefix('/')?;
    if rest != "models" && !rest.starts_with("models/") {
        return None;
    }
    if rest.contains(['\\', '%']) {
        return None;
    }
    if rest
        .split('/')
        .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return None;
    }
    Some(rest)
}

/// Model id embedded in a Gemini native path, e.g.
/// `/p/gemini/v1beta/models/gemini-2.5-flash:streamGenerateContent` →
/// `gemini-2.5-flash`.
pub fn gemini_model_from_path(path: &str) -> Option<String> {
    let rest = path.strip_prefix("/p/")?;
    let (_, tail) = rest.split_once('/')?;
    let native = gemini_native_tail(tail)?;
    let model = native.strip_prefix("models/")?;
    let model = model.split('/').next()?;
    let model = model.split_once(':').map_or(model, |(m, _)| m);
    (!model.is_empty()).then(|| model.to_string())
}

/// Whether a Gemini native path is a streaming call (`:streamGenerateContent`).
/// Without `alt=sse` Gemini streams a chunked JSON array, so the proxy must
/// relay it incrementally even though it is not `text/event-stream`.
pub fn is_gemini_stream_path(path: &str) -> bool {
    path.contains("/v1beta/models/") && path.ends_with(":streamGenerateContent")
}

/// One locally exposed built-in proxy route and its exact upstream mapping.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteSpec {
    pub client_path: &'static str,
    pub method: RouteMethod,
    pub upstream_path: &'static str,
    pub provider: KeyProvider,
    pub format: ApiFormat,
    pub auth_scheme: AuthScheme,
    pub error_dialect: ErrorDialect,
}

/// Static specification of one built-in upstream provider pool.
#[derive(Debug, Clone)]
pub struct ProviderSpec {
    pub provider: KeyProvider,
    pub display_name: &'static str,
    pub key_prefix: &'static str,
    pub forbidden_prefixes: &'static [&'static str],
    pub liveness_path: &'static str,
    pub liveness_auth: AuthScheme,
    pub balance_path: &'static str,
    pub balance_auth: AuthScheme,
    pub supports_claude_probe: bool,
    pub prune_unauthorized_on_import: bool,
    pub send_openrouter_attribution: bool,
    pub routes: &'static [RouteSpec],
}

impl ProviderSpec {
    pub fn upstream_base<'a>(&self, config: &'a Config) -> &'a str {
        match self.provider {
            KeyProvider::OpenRouter => config.upstream_base.as_str(),
            KeyProvider::DeepSeek => config.deepseek_upstream_base.as_str(),
            KeyProvider::Custom(_) => "",
        }
    }
}

pub const OPENROUTER_ROUTES: &[RouteSpec] = &[
    RouteSpec {
        client_path: "/v1/chat/completions",
        method: RouteMethod::Post,
        upstream_path: "/v1/chat/completions",
        provider: KeyProvider::OpenRouter,
        format: ApiFormat::ChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        error_dialect: ErrorDialect::OpenAi,
    },
    RouteSpec {
        client_path: "/v1/responses",
        method: RouteMethod::Post,
        upstream_path: "/v1/responses",
        provider: KeyProvider::OpenRouter,
        format: ApiFormat::Responses,
        auth_scheme: AuthScheme::Bearer,
        error_dialect: ErrorDialect::OpenAi,
    },
    RouteSpec {
        client_path: "/v1/messages",
        method: RouteMethod::Post,
        upstream_path: "/v1/messages",
        provider: KeyProvider::OpenRouter,
        format: ApiFormat::Messages,
        auth_scheme: AuthScheme::Bearer,
        error_dialect: ErrorDialect::Anthropic,
    },
    RouteSpec {
        client_path: "/v1/models",
        method: RouteMethod::Get,
        upstream_path: "/v1/models",
        provider: KeyProvider::OpenRouter,
        format: ApiFormat::Models,
        auth_scheme: AuthScheme::Bearer,
        error_dialect: ErrorDialect::OpenAi,
    },
];

pub const DEEPSEEK_ROUTES: &[RouteSpec] = &[
    RouteSpec {
        client_path: "/deepseek/v1/chat/completions",
        method: RouteMethod::Post,
        upstream_path: "/chat/completions",
        provider: KeyProvider::DeepSeek,
        format: ApiFormat::ChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        error_dialect: ErrorDialect::OpenAi,
    },
    RouteSpec {
        client_path: "/deepseek/v1/responses",
        method: RouteMethod::Post,
        upstream_path: "/responses",
        provider: KeyProvider::DeepSeek,
        format: ApiFormat::Responses,
        auth_scheme: AuthScheme::Bearer,
        error_dialect: ErrorDialect::OpenAi,
    },
    RouteSpec {
        client_path: "/deepseek/v1/messages",
        method: RouteMethod::Post,
        upstream_path: "/anthropic/v1/messages",
        provider: KeyProvider::DeepSeek,
        format: ApiFormat::Messages,
        auth_scheme: AuthScheme::XApiKey,
        error_dialect: ErrorDialect::Anthropic,
    },
    RouteSpec {
        client_path: "/deepseek/v1/models",
        method: RouteMethod::Get,
        upstream_path: "/models",
        provider: KeyProvider::DeepSeek,
        format: ApiFormat::Models,
        auth_scheme: AuthScheme::Bearer,
        error_dialect: ErrorDialect::OpenAi,
    },
];

pub const OPENROUTER_SPEC: ProviderSpec = ProviderSpec {
    provider: KeyProvider::OpenRouter,
    display_name: "OpenRouter",
    key_prefix: "sk-or-v1-",
    forbidden_prefixes: &[],
    // Not `/v1/models`: that catalog is public (the Settings page lists it
    // with no key at all), so a 200 there proves only that OpenRouter is
    // reachable and would revive a revoked key. `/v1/credits` is per-account
    // and rejects a bad key with 401.
    liveness_path: "/v1/credits",
    liveness_auth: AuthScheme::Bearer,
    balance_path: "/v1/credits",
    balance_auth: AuthScheme::Bearer,
    supports_claude_probe: true,
    prune_unauthorized_on_import: false,
    send_openrouter_attribution: true,
    routes: OPENROUTER_ROUTES,
};

pub const DEEPSEEK_SPEC: ProviderSpec = ProviderSpec {
    provider: KeyProvider::DeepSeek,
    display_name: "DeepSeek",
    key_prefix: "sk-",
    forbidden_prefixes: &["sk-or-v1-"],
    liveness_path: "/models",
    liveness_auth: AuthScheme::Bearer,
    balance_path: "/user/balance",
    balance_auth: AuthScheme::Bearer,
    supports_claude_probe: false,
    prune_unauthorized_on_import: true,
    send_openrouter_attribution: false,
    routes: DEEPSEEK_ROUTES,
};

pub const ALL_PROVIDERS: &[ProviderSpec] = &[OPENROUTER_SPEC, DEEPSEEK_SPEC];

/// Look up the static spec for a built-in provider. Returns `None` for custom pools.
pub fn provider_spec(provider: &KeyProvider) -> Option<&'static ProviderSpec> {
    match provider {
        KeyProvider::OpenRouter => Some(&OPENROUTER_SPEC),
        KeyProvider::DeepSeek => Some(&DEEPSEEK_SPEC),
        KeyProvider::Custom(_) => None,
    }
}

pub fn all_routes() -> impl Iterator<Item = &'static RouteSpec> {
    ALL_PROVIDERS.iter().flat_map(|spec| spec.routes.iter())
}

pub fn route_by_client_path(path: &str) -> Option<&'static RouteSpec> {
    all_routes().find(|route| route.client_path == path)
}

/// Parse a local `/p/<slug>/v1/<endpoint>` path into `(slug, ApiFormat)`.
pub fn parse_custom_pool_path(path: &str) -> Option<(&str, ApiFormat)> {
    let rest = path.strip_prefix("/p/")?;
    let (slug, tail) = rest.split_once('/')?;
    if slug.is_empty() {
        return None;
    }
    let format = match tail {
        "v1/chat/completions" => ApiFormat::ChatCompletions,
        "v1/responses" => ApiFormat::Responses,
        "v1/messages" => ApiFormat::Messages,
        "v1/models" => ApiFormat::Models,
        other if gemini_native_tail(other).is_some() => ApiFormat::GeminiNative,
        _ => return None,
    };
    Some((slug, format))
}

pub fn error_dialect_for_path(path: &str) -> ErrorDialect {
    if let Some(route) = route_by_client_path(path) {
        return route.error_dialect;
    }
    match parse_custom_pool_path(path) {
        Some((_, ApiFormat::Messages)) => ErrorDialect::Anthropic,
        Some((_, ApiFormat::GeminiNative)) => ErrorDialect::Google,
        _ if path.starts_with("/p/") && path.contains("/v1beta/") => ErrorDialect::Google,
        _ => ErrorDialect::OpenAi,
    }
}

/// Client route paths belonging to a given provider — used by SQL filters in
/// `logs_list` and `usage_summary`. Works for built-in providers as well as
/// active or previously deleted custom pools.
pub fn provider_client_paths(provider: &KeyProvider) -> Vec<String> {
    match provider {
        KeyProvider::OpenRouter => OPENROUTER_ROUTES
            .iter()
            .map(|route| route.client_path.to_string())
            .collect(),
        KeyProvider::DeepSeek => DEEPSEEK_ROUTES
            .iter()
            .map(|route| route.client_path.to_string())
            .collect(),
        KeyProvider::Custom(slug) => vec![
            format!("/p/{slug}/v1/chat/completions"),
            format!("/p/{slug}/v1/responses"),
            format!("/p/{slug}/v1/messages"),
            format!("/p/{slug}/v1/models"),
        ],
    }
}

/// Endpoint prefix for dynamic (path-parameterized) routes of a provider,
/// matched with SQL `LIKE '<prefix>%'` alongside [`provider_client_paths`].
/// Only custom pools have one: the Gemini native `/p/<slug>/v1beta/` tree.
pub fn provider_client_path_prefix(provider: &KeyProvider) -> Option<String> {
    match provider {
        KeyProvider::Custom(slug) => Some(format!("/p/{slug}/{GEMINI_NATIVE_VERSION}/")),
        KeyProvider::OpenRouter | KeyProvider::DeepSeek => None,
    }
}

/// Hot-swappable in-memory registry of dynamic custom provider pools.
///
/// Wrapped in `Arc<ArcSwap<CustomPoolRegistry>>` so pool edits/deletions take
/// effect immediately for new requests without interrupting in-flight streams.
#[derive(Debug, Clone, Default)]
pub struct CustomPoolRegistry {
    pools: BTreeMap<String, CustomPool>,
}

impl CustomPoolRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn from_pools(pools: impl IntoIterator<Item = CustomPool>) -> Self {
        let mut map = BTreeMap::new();
        for pool in pools {
            map.insert(pool.slug.clone(), pool);
        }
        Self { pools: map }
    }

    pub fn load_from_store(store: &Store) -> Result<Self> {
        let pools = store.custom_pools_list()?;
        Ok(Self::from_pools(pools))
    }

    pub fn get(&self, slug: &str) -> Option<&CustomPool> {
        self.pools.get(slug)
    }

    pub fn iter(&self) -> impl Iterator<Item = &CustomPool> {
        self.pools.values()
    }

    pub fn is_empty(&self) -> bool {
        self.pools.is_empty()
    }

    pub fn len(&self) -> usize {
        self.pools.len()
    }
}

/// Resolved upstream target for one custom pool endpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedCustomEndpoint {
    pub upstream_url: String,
    pub auth_scheme: AuthScheme,
    pub error_dialect: ErrorDialect,
}

impl CustomPool {
    /// Effective auth scheme for OpenAI-family routes (`/chat/completions`,
    /// `/responses`, and `/models` on OpenAI-compatible or dual-relay pools).
    pub fn effective_openai_auth(&self) -> AuthScheme {
        self.openai_auth_scheme
            .map(AuthScheme::from)
            .unwrap_or(match self.protocol_preset {
                CustomPoolProtocolPreset::AnthropicCompatible => AuthScheme::XApiKey,
                CustomPoolProtocolPreset::OpenAiCompatible
                | CustomPoolProtocolPreset::DualRelay
                | CustomPoolProtocolPreset::GeminiNative => AuthScheme::Bearer,
            })
    }

    /// Effective auth scheme for Anthropic routes (`/messages`, and `/models`
    /// on Anthropic-compatible pools).
    pub fn effective_anthropic_auth(&self) -> AuthScheme {
        self.anthropic_auth_scheme
            .map(AuthScheme::from)
            .unwrap_or(AuthScheme::XApiKey)
    }

    /// Build an OpenAI-family upstream URL (`suffix` like `"/chat/completions"`).
    ///
    /// When `openai_path_prefix` is unset (`None`), avoids double `/v1/v1` when
    /// `base_url` already ends in `/v1`. An explicit `Some("/")` suppresses `/v1`.
    pub fn openai_endpoint_url(&self, suffix: &str) -> String {
        let base = self.base_url.trim_end_matches('/');
        let prefix = self.openai_path_prefix.as_deref().or((self.protocol_preset
            == CustomPoolProtocolPreset::GeminiNative)
            .then_some(GEMINI_OPENAI_COMPAT_PREFIX));
        match prefix {
            Some("/") => format!("{base}{suffix}"),
            Some(prefix) => format!("{base}{}{suffix}", prefix.trim_end_matches('/')),
            None => {
                if base.ends_with("/v1") {
                    format!("{base}{suffix}")
                } else {
                    format!("{base}/v1{suffix}")
                }
            }
        }
    }

    /// Build the Anthropic `/messages` upstream URL.
    pub fn anthropic_messages_url(&self) -> String {
        let base = self.base_url.trim_end_matches('/');
        match self.anthropic_messages_path.as_deref() {
            Some(path) => format!("{base}{path}"),
            None => {
                if base.ends_with("/v1") {
                    format!("{base}/messages")
                } else {
                    format!("{base}/v1/messages")
                }
            }
        }
    }

    /// Root of the Gemini native API (`{base}/v1beta`). Avoids doubling the
    /// version when `base_url` already ends in `/v1beta`.
    pub fn gemini_native_root(&self) -> String {
        let base = self.base_url.trim_end_matches('/');
        if base.ends_with("/v1beta") {
            base.to_string()
        } else {
            format!("{base}/{GEMINI_NATIVE_VERSION}")
        }
    }

    /// Full Gemini native upstream URL for a validated tail (`models/...`).
    pub fn gemini_native_url(&self, native_tail: &str) -> String {
        format!("{}/{native_tail}", self.gemini_native_root())
    }

    /// Resolve a requested local endpoint format against this pool's protocol
    /// preset and overrides. Returns `None` if the preset does not enable this
    /// endpoint (caller must emit `404 notRouted`).
    ///
    /// For [`ApiFormat::GeminiNative`] the returned `upstream_url` is the
    /// native API root (`{base}/v1beta`); callers append the validated
    /// `models/...` tail via [`CustomPool::gemini_native_url`].
    pub fn resolve_endpoint(&self, format: ApiFormat) -> Option<ResolvedCustomEndpoint> {
        match (self.protocol_preset, format) {
            (CustomPoolProtocolPreset::GeminiNative, ApiFormat::GeminiNative) => {
                Some(ResolvedCustomEndpoint {
                    upstream_url: self.gemini_native_root(),
                    auth_scheme: AuthScheme::GoogApiKey,
                    error_dialect: ErrorDialect::Google,
                })
            }
            (_, ApiFormat::GeminiNative) => None,
            (
                CustomPoolProtocolPreset::OpenAiCompatible
                | CustomPoolProtocolPreset::DualRelay
                | CustomPoolProtocolPreset::GeminiNative,
                ApiFormat::ChatCompletions,
            ) => Some(ResolvedCustomEndpoint {
                upstream_url: self.openai_endpoint_url("/chat/completions"),
                auth_scheme: self.effective_openai_auth(),
                error_dialect: ErrorDialect::OpenAi,
            }),
            (
                CustomPoolProtocolPreset::OpenAiCompatible | CustomPoolProtocolPreset::DualRelay,
                ApiFormat::Responses,
            ) => Some(ResolvedCustomEndpoint {
                upstream_url: self.openai_endpoint_url("/responses"),
                auth_scheme: self.effective_openai_auth(),
                error_dialect: ErrorDialect::OpenAi,
            }),
            (
                CustomPoolProtocolPreset::AnthropicCompatible | CustomPoolProtocolPreset::DualRelay,
                ApiFormat::Messages,
            ) => Some(ResolvedCustomEndpoint {
                upstream_url: self.anthropic_messages_url(),
                auth_scheme: self.effective_anthropic_auth(),
                error_dialect: ErrorDialect::Anthropic,
            }),
            (preset, ApiFormat::Models) => Some(ResolvedCustomEndpoint {
                upstream_url: self.openai_endpoint_url("/models"),
                auth_scheme: if preset == CustomPoolProtocolPreset::AnthropicCompatible {
                    self.effective_anthropic_auth()
                } else {
                    self.effective_openai_auth()
                },
                error_dialect: ErrorDialect::OpenAi,
            }),
            (
                CustomPoolProtocolPreset::AnthropicCompatible,
                ApiFormat::ChatCompletions | ApiFormat::Responses,
            )
            | (CustomPoolProtocolPreset::OpenAiCompatible, ApiFormat::Messages)
            | (
                CustomPoolProtocolPreset::GeminiNative,
                ApiFormat::Responses | ApiFormat::Messages,
            ) => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{CustomPoolBalanceMode, CustomPoolLivenessMode};
    use chrono::Utc;

    fn sample_pool(base_url: &str, preset: CustomPoolProtocolPreset) -> CustomPool {
        let now = Utc::now();
        CustomPool {
            slug: "relay".into(),
            display_name: "Relay".into(),
            base_url: base_url.into(),
            protocol_preset: preset,
            openai_auth_scheme: None,
            anthropic_auth_scheme: None,
            openai_path_prefix: None,
            anthropic_messages_path: None,
            balance_mode: CustomPoolBalanceMode::None,
            balance_path: None,
            liveness_mode: CustomPoolLivenessMode::TrafficOnly,
            liveness_model: None,
            key_prefix_hint: None,
            scheduled_probe_interval_secs: None,
            last_scheduled_probe_at: None,
            created_at: now,
            updated_at: now,
        }
    }

    #[test]
    fn every_provider_has_a_registered_spec_and_unique_paths() {
        let mut seen = std::collections::HashSet::new();
        for route in all_routes() {
            assert!(
                seen.insert(route.client_path),
                "duplicate client route {}",
                route.client_path
            );
            assert_eq!(route_by_client_path(route.client_path), Some(route));
        }
        assert_eq!(seen.len(), 8);
    }

    #[test]
    fn error_dialect_matches_messages_routes_only() {
        assert_eq!(
            error_dialect_for_path("/v1/messages"),
            ErrorDialect::Anthropic
        );
        assert_eq!(
            error_dialect_for_path("/deepseek/v1/messages"),
            ErrorDialect::Anthropic
        );
        assert_eq!(
            error_dialect_for_path("/p/my-relay/v1/messages"),
            ErrorDialect::Anthropic
        );
        assert_eq!(
            error_dialect_for_path("/p/my-relay/v1/chat/completions"),
            ErrorDialect::OpenAi
        );
        assert_eq!(
            error_dialect_for_path("/v1/chat/completions"),
            ErrorDialect::OpenAi
        );
        assert_eq!(
            error_dialect_for_path("/deepseek/v1/responses"),
            ErrorDialect::OpenAi
        );
        assert_eq!(error_dialect_for_path("/unknown"), ErrorDialect::OpenAi);
    }

    #[test]
    fn custom_pool_presets_and_v1_deduplication() {
        let openai = sample_pool(
            "https://relay.example.com/v1",
            CustomPoolProtocolPreset::OpenAiCompatible,
        );
        assert_eq!(
            openai
                .resolve_endpoint(ApiFormat::ChatCompletions)
                .unwrap()
                .upstream_url,
            "https://relay.example.com/v1/chat/completions"
        );
        assert!(openai.resolve_endpoint(ApiFormat::Messages).is_none());

        let anthropic = sample_pool(
            "https://claude-relay.example.com",
            CustomPoolProtocolPreset::AnthropicCompatible,
        );
        let msg = anthropic.resolve_endpoint(ApiFormat::Messages).unwrap();
        assert_eq!(
            msg.upstream_url,
            "https://claude-relay.example.com/v1/messages"
        );
        assert_eq!(msg.auth_scheme, AuthScheme::XApiKey);
        assert_eq!(msg.error_dialect, ErrorDialect::Anthropic);
        assert!(anthropic
            .resolve_endpoint(ApiFormat::ChatCompletions)
            .is_none());
        assert!(anthropic.resolve_endpoint(ApiFormat::Responses).is_none());

        let dual = sample_pool(
            "https://newapi.example.com",
            CustomPoolProtocolPreset::DualRelay,
        );
        assert_eq!(
            dual.resolve_endpoint(ApiFormat::ChatCompletions)
                .unwrap()
                .auth_scheme,
            AuthScheme::Bearer
        );
        assert_eq!(
            dual.resolve_endpoint(ApiFormat::Messages)
                .unwrap()
                .auth_scheme,
            AuthScheme::XApiKey
        );
    }

    #[test]
    fn anthropic_compatible_models_endpoint_follows_anthropic_auth_scheme() {
        let mut anthropic = sample_pool(
            "https://api.anthropic.com",
            CustomPoolProtocolPreset::AnthropicCompatible,
        );
        let default_models = anthropic.resolve_endpoint(ApiFormat::Models).unwrap();
        assert_eq!(
            default_models.upstream_url,
            "https://api.anthropic.com/v1/models"
        );
        assert_eq!(default_models.auth_scheme, AuthScheme::XApiKey);

        // Overriding `anthropic_auth_scheme` (with `openai_auth_scheme: None`)
        // keeps `/models` aligned with `/messages`.
        anthropic.anthropic_auth_scheme = Some(CustomPoolAuthScheme::Bearer);
        assert_eq!(
            anthropic
                .resolve_endpoint(ApiFormat::Messages)
                .unwrap()
                .auth_scheme,
            AuthScheme::Bearer
        );
        assert_eq!(
            anthropic
                .resolve_endpoint(ApiFormat::Models)
                .unwrap()
                .auth_scheme,
            AuthScheme::Bearer
        );

        // DualRelay `/models` continues to follow `effective_openai_auth()`.
        let mut dual = sample_pool(
            "https://newapi.example.com",
            CustomPoolProtocolPreset::DualRelay,
        );
        dual.openai_auth_scheme = Some(CustomPoolAuthScheme::XApiKey);
        dual.anthropic_auth_scheme = Some(CustomPoolAuthScheme::Bearer);
        assert_eq!(
            dual.resolve_endpoint(ApiFormat::Models)
                .unwrap()
                .auth_scheme,
            AuthScheme::XApiKey
        );
    }

    #[test]
    fn gemini_native_paths_parse_validate_and_resolve() {
        assert_eq!(
            parse_custom_pool_path("/p/gem/v1beta/models/gemini-2.5-pro:streamGenerateContent"),
            Some(("gem", ApiFormat::GeminiNative))
        );
        assert_eq!(
            parse_custom_pool_path("/p/gem/v1beta/models"),
            Some(("gem", ApiFormat::GeminiNative))
        );
        for bad in [
            "/p/gem/v1beta/files",
            "/p/gem/v1beta/",
            "/p/gem/v1beta/models/../files",
            "/p/gem/v1beta/models//x",
            "/p/gem/v1beta/models/a%2fb",
            "/p/gem/v1beta/modelsX",
        ] {
            assert_eq!(parse_custom_pool_path(bad), None, "{bad}");
        }
        assert_eq!(
            error_dialect_for_path("/p/gem/v1beta/models/x:generateContent"),
            ErrorDialect::Google
        );
        assert_eq!(
            gemini_model_from_path("/p/gem/v1beta/models/gemini-2.5-flash:countTokens").as_deref(),
            Some("gemini-2.5-flash")
        );
        assert_eq!(gemini_model_from_path("/p/gem/v1beta/models"), None);
        assert!(is_gemini_stream_path(
            "/p/gem/v1beta/models/gemini-2.5-flash:streamGenerateContent"
        ));
        assert!(!is_gemini_stream_path(
            "/p/gem/v1beta/models/gemini-2.5-flash:generateContent"
        ));

        let gem = sample_pool(
            "https://generativelanguage.googleapis.com/",
            CustomPoolProtocolPreset::GeminiNative,
        );
        let native = gem.resolve_endpoint(ApiFormat::GeminiNative).unwrap();
        assert_eq!(native.auth_scheme, AuthScheme::GoogApiKey);
        assert_eq!(native.error_dialect, ErrorDialect::Google);
        assert_eq!(
            gem.gemini_native_url("models/gemini-2.5-flash:generateContent"),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
        );
        // OpenAI-compatible endpoints default to Gemini's `/v1beta/openai`.
        let chat = gem.resolve_endpoint(ApiFormat::ChatCompletions).unwrap();
        assert_eq!(
            chat.upstream_url,
            "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
        );
        assert_eq!(chat.auth_scheme, AuthScheme::Bearer);
        assert_eq!(
            gem.resolve_endpoint(ApiFormat::Models)
                .unwrap()
                .upstream_url,
            "https://generativelanguage.googleapis.com/v1beta/openai/models"
        );
        assert!(gem.resolve_endpoint(ApiFormat::Messages).is_none());
        assert!(gem.resolve_endpoint(ApiFormat::Responses).is_none());

        // A base URL that already ends in /v1beta is not doubled.
        let versioned = sample_pool(
            "https://relay.example.com/v1beta",
            CustomPoolProtocolPreset::GeminiNative,
        );
        assert_eq!(
            versioned.gemini_native_url("models"),
            "https://relay.example.com/v1beta/models"
        );

        // Non-Gemini pools never serve native routes.
        let dual = sample_pool(
            "https://relay.example.com",
            CustomPoolProtocolPreset::DualRelay,
        );
        assert!(dual.resolve_endpoint(ApiFormat::GeminiNative).is_none());
        assert_eq!(
            provider_client_path_prefix(&KeyProvider::Custom("gem".into())).as_deref(),
            Some("/p/gem/v1beta/")
        );
        assert_eq!(provider_client_path_prefix(&KeyProvider::OpenRouter), None);
    }
}
