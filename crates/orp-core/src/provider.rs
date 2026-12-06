//! Centralized provider specifications, route tables, and protocol metadata.
//!
//! Adding a new upstream provider should touch this registry (plus its balance
//! payload parser) rather than scattering `match provider` branches across
//! routing, header rewriting, key parsing, probing, and the Tauri shell.

use http::Method;

use crate::types::KeyProvider;
use crate::Config;

/// How the upstream expects the pooled credential to be sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthScheme {
    Bearer,
    XApiKey,
}

/// Which proxy-origin error envelope the client expects.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorDialect {
    OpenAi,
    Anthropic,
}

/// Wire format spoken by a route — used by Phase 10 usage extraction to parse
/// the matching `usage` shape without rewriting the payload.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApiFormat {
    ChatCompletions,
    Responses,
    Messages,
    Models,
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

/// One locally exposed proxy route and its exact upstream mapping.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RouteSpec {
    pub client_path: &'static str,
    pub method: RouteMethod,
    pub upstream_path: &'static str,
    pub provider: KeyProvider,
    pub format: ApiFormat,
    pub auth_scheme: AuthScheme,
    pub error_dialect: ErrorDialect,
}

/// Static specification of one upstream provider pool.
#[derive(Debug, Clone, Copy)]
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

pub fn provider_spec(provider: KeyProvider) -> &'static ProviderSpec {
    match provider {
        KeyProvider::OpenRouter => &OPENROUTER_SPEC,
        KeyProvider::DeepSeek => &DEEPSEEK_SPEC,
    }
}

pub fn all_routes() -> impl Iterator<Item = &'static RouteSpec> {
    ALL_PROVIDERS.iter().flat_map(|spec| spec.routes.iter())
}

pub fn route_by_client_path(path: &str) -> Option<&'static RouteSpec> {
    all_routes().find(|route| route.client_path == path)
}

pub fn error_dialect_for_path(path: &str) -> ErrorDialect {
    route_by_client_path(path)
        .map(|route| route.error_dialect)
        .unwrap_or(ErrorDialect::OpenAi)
}

/// Client route paths belonging to a given provider — used by SQL filters in
/// `logs_list` and `usage_summary`.
pub fn provider_client_paths(provider: KeyProvider) -> Vec<&'static str> {
    provider_spec(provider)
        .routes
        .iter()
        .map(|route| route.client_path)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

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
            error_dialect_for_path("/v1/chat/completions"),
            ErrorDialect::OpenAi
        );
        assert_eq!(
            error_dialect_for_path("/deepseek/v1/responses"),
            ErrorDialect::OpenAi
        );
        assert_eq!(error_dialect_for_path("/unknown"), ErrorDialect::OpenAi);
    }
}
