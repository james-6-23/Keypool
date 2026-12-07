//! Settings persistence. CONTRACT.md §3.1 `Settings` is `orp_core::Config`
//! field-for-field, so there is no second type here — a mirror would be one
//! more thing that can drift.
//!
//! Stored as JSON next to the database rather than in it: `orp-core` owns the
//! schema and has no opinion about GUI configuration, and keeping it out means
//! the headless CLI keeps working against a database written by the app.

use std::path::{Path, PathBuf};

use orp_core::{Config, Language};

use crate::i18n::{t, M};

pub fn settings_path(data_dir: &Path) -> PathBuf {
    data_dir.join("settings.json")
}

/// Missing or unreadable file yields defaults rather than an error.
///
/// A corrupt settings file must not brick the app: the pool and the log live in
/// SQLite, and losing a port number is recoverable while losing access to your
/// keys is not. The parse failure is logged, not surfaced.
pub fn load(data_dir: &Path) -> Config {
    let path = settings_path(data_dir);
    match std::fs::read_to_string(&path) {
        Ok(raw) => match serde_json::from_str(&raw) {
            Ok(cfg) => cfg,
            Err(e) => {
                tracing::warn!("settings.json could not be parsed ({e}); using defaults");
                Config::default()
            }
        },
        Err(_) => Config::default(),
    }
}

pub fn save(data_dir: &Path, cfg: &Config) -> Result<(), String> {
    let lang = cfg.language;
    std::fs::create_dir_all(data_dir).map_err(|e| t(lang, M::DataDirFailed(&e.to_string())))?;
    let json = serde_json::to_string_pretty(cfg)
        .map_err(|e| t(lang, M::SettingsSerialiseFailed(&e.to_string())))?;
    let path = settings_path(data_dir);
    let tmp_path = data_dir.join(format!("settings.{}.tmp", uuid::Uuid::new_v4()));

    // Atomic write: create owner-only temp file, fsync, then rename into place
    // so a crash mid-write never corrupts settings.json.
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&tmp_path)
            .map_err(|e| t(lang, M::SettingsWriteFailed(&e.to_string())))?;
        file.write_all(json.as_bytes())
            .and_then(|()| file.sync_all())
            .map_err(|e| {
                let _ = std::fs::remove_file(&tmp_path);
                t(lang, M::SettingsWriteFailed(&e.to_string()))
            })?;
        std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600)).map_err(
            |e| {
                let _ = std::fs::remove_file(&tmp_path);
                t(lang, M::SettingsWriteFailed(&e.to_string()))
            },
        )?;
        std::fs::rename(&tmp_path, &path).map_err(|e| {
            let _ = std::fs::remove_file(&tmp_path);
            t(lang, M::SettingsWriteFailed(&e.to_string()))
        })
    }

    #[cfg(not(unix))]
    {
        std::fs::write(&tmp_path, json).map_err(|e| {
            let _ = std::fs::remove_file(&tmp_path);
            t(lang, M::SettingsWriteFailed(&e.to_string()))
        })?;
        std::fs::rename(&tmp_path, &path).map_err(|e| {
            let _ = std::fs::remove_file(&tmp_path);
            t(lang, M::SettingsWriteFailed(&e.to_string()))
        })
    }
}

/// Applies a `Partial<Settings>` patch (CONTRACT.md §3.2 `settings_update`).
///
/// Implemented as a JSON merge rather than an `Option`-per-field struct because
/// that struct would be a second mirror of `Config` and would need editing every
/// time a field is added — exactly the drift this module avoids elsewhere.
///
/// Unknown keys are rejected instead of ignored. A frontend typo would otherwise
/// look like a successful save whose value silently never took effect, which is
/// the same class of invisible failure CONTRACT.md §3.2.2 is about.
pub fn apply_patch(current: &Config, patch: &serde_json::Value) -> Result<Config, String> {
    // Messages use the language in force *before* the patch. Switching to
    // Chinese and hitting a validation error in the same save should not report
    // it in English, so the incoming `language` wins where it is present.
    let lang = patch
        .get("language")
        .and_then(|v| serde_json::from_value::<Language>(v.clone()).ok())
        .unwrap_or(current.language);

    let patch = patch
        .as_object()
        .ok_or_else(|| t(lang, M::PatchNotObject))?;

    let mut merged = serde_json::to_value(current)
        .map_err(|e| e.to_string())?
        .as_object()
        .cloned()
        .ok_or_else(|| t(lang, M::PatchNotObject))?;

    for (k, v) in patch {
        if !merged.contains_key(k) {
            return Err(t(lang, M::UnknownSetting(k)));
        }
        merged.insert(k.clone(), v.clone());
    }

    let cfg: Config = serde_json::from_value(serde_json::Value::Object(merged))
        .map_err(|e| t(lang, M::InvalidSettings(&e.to_string())))?;
    validate(&cfg)?;
    Ok(cfg)
}

/// Ports below 1024 need root on macOS, so offering them would be offering a
/// setting that cannot work.
fn validate(cfg: &Config) -> Result<(), String> {
    let lang = cfg.language;
    if cfg.port < 1024 {
        return Err(t(lang, M::PortReserved(cfg.port)));
    }
    if cfg.retry_max == 0 {
        return Err(t(lang, M::RetryMaxZero));
    }
    if cfg.credits_concurrency == 0 {
        return Err(t(lang, M::CreditsConcurrencyZero));
    }
    if cfg.credits_concurrency > 50 {
        return Err(t(lang, M::CreditsConcurrencyHigh));
    }
    if !(1..=10).contains(&cfg.auth_failure_threshold) {
        return Err(t(lang, M::AuthFailureThresholdRange));
    }
    if !cfg.upstream_base.starts_with("http://") && !cfg.upstream_base.starts_with("https://") {
        return Err(t(lang, M::UpstreamBaseScheme));
    }
    // CONTRACT.md §1: the base URL must NOT end in /v1 — the OpenRouter routes
    // are `/v1/*` under it, and a trailing /v1 produces `/v1/v1/messages`,
    // which is the single most common misconfiguration this proxy sees.
    if cfg.upstream_base.trim_end_matches('/').ends_with("/v1") {
        return Err(t(lang, M::UpstreamBaseEndsInV1));
    }
    if !cfg.deepseek_upstream_base.starts_with("http://")
        && !cfg.deepseek_upstream_base.starts_with("https://")
    {
        return Err(t(lang, M::DeepSeekUpstreamBaseScheme));
    }
    let deepseek_base = cfg.deepseek_upstream_base.trim_end_matches('/');
    if deepseek_base.ends_with("/v1")
        || deepseek_base.ends_with("/anthropic")
        || deepseek_base.ends_with("/anthropic/v1")
    {
        return Err(t(lang, M::DeepSeekUpstreamBaseHasApiSuffix));
    }
    if !is_valid_proxy_api_key(&cfg.proxy_api_key) {
        return Err(t(lang, M::ProxyApiKeyInvalid));
    }
    if !orp_core::is_claude_model_id(&cfg.claude_probe_model) {
        return Err(t(lang, M::ClaudeProbeModelInvalid));
    }
    if !cfg.openrouter_probe_model.is_empty()
        && !orp_core::is_valid_openrouter_model_id(&cfg.openrouter_probe_model)
    {
        return Err(t(lang, M::OpenRouterProbeModelInvalid));
    }
    Ok(())
}

/// Header-safe subset shared with the frontend form. Blank explicitly means
/// "authentication disabled"; configured credentials need enough entropy not
/// to invite accidental weak values.
fn is_valid_proxy_api_key(value: &str) -> bool {
    value.is_empty()
        || ((8..=128).contains(&value.len())
            && value.bytes().all(|byte| {
                byte.is_ascii_alphanumeric()
                    || matches!(byte, b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-')
            }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// These assert on wording, so they pin the English locale explicitly
    /// rather than riding on whatever the default happens to be.
    fn en() -> Config {
        Config {
            language: Language::En,
            ..Config::default()
        }
    }

    #[test]
    fn patch_touches_only_the_named_fields() {
        let base = Config {
            language: Language::En,
            ..Config::default()
        };
        let got = apply_patch(&base, &serde_json::json!({ "port": 4000 })).unwrap();
        assert_eq!(got.port, 4000);
        assert_eq!(got.upstream_base, base.upstream_base);
        assert_eq!(got.deepseek_upstream_base, base.deepseek_upstream_base);
        assert_eq!(got.retry_max, base.retry_max);
    }

    #[test]
    fn unknown_keys_are_rejected_not_ignored() {
        let err = apply_patch(&en(), &serde_json::json!({ "prot": 4000 })).unwrap_err();
        assert!(err.contains("unknown setting"), "{err}");
    }

    #[test]
    fn reserved_ports_are_refused() {
        let err = apply_patch(&en(), &serde_json::json!({ "port": 80 })).unwrap_err();
        assert!(err.contains("reserved"), "{err}");
    }

    /// The misconfiguration CONTRACT.md §1 warns about, caught at the setting
    /// rather than as a wall of 404s later.
    #[test]
    fn an_upstream_base_ending_in_v1_is_refused() {
        let err = apply_patch(
            &en(),
            &serde_json::json!({ "upstreamBase": "https://openrouter.ai/api/v1" }),
        )
        .unwrap_err();
        assert!(err.contains("/v1"), "{err}");
    }

    #[test]
    fn a_deepseek_api_suffix_is_refused() {
        for value in [
            "https://api.deepseek.com/v1",
            "https://api.deepseek.com/anthropic",
            "https://api.deepseek.com/anthropic/v1",
        ] {
            let err = apply_patch(&en(), &serde_json::json!({ "deepseekUpstreamBase": value }))
                .unwrap_err();
            assert!(err.contains("deepseekUpstreamBase"), "{value}: {err}");
        }
    }

    /// The upgrade path. A settings file written before a field existed must
    /// still parse, or `load` falls back to defaults and silently resets the
    /// user's port and upstream along with the missing field.
    #[test]
    fn a_settings_file_from_before_the_language_field_still_parses() {
        let old = r#"{
            "port": 4242,
            "upstreamBase": "https://openrouter.ai/api",
            "rotation": "roundRobin",
            "retryMax": 5,
            "retryBudgetSecs": 30,
            "cooldownRateLimitSecs": 60,
            "cooldownServerErrorSecs": 15,
            "probeIntervalSecs": 60,
            "autostartServer": true,
            "launchAtLogin": false
        }"#;
        let cfg: Config = serde_json::from_str(old)
            .expect("a file missing `language` must still parse, not reset everything");
        assert_eq!(cfg.port, 4242, "the user's own settings must survive");
        assert_eq!(cfg.retry_max, 5);
        assert_eq!(cfg.language, Language::ZhCn, "missing means the default");
        assert_eq!(cfg.proxy_api_key, "", "missing auth means disabled");
        assert_eq!(
            cfg.deepseek_upstream_base,
            orp_core::DEFAULT_DEEPSEEK_UPSTREAM_BASE
        );
        assert_eq!(cfg.claude_probe_model, orp_core::DEFAULT_CLAUDE_PROBE_MODEL);
        assert!(!cfg.hide_dock_icon, "missing means the Dock stays visible");
    }

    #[test]
    fn zero_attempts_is_refused() {
        let err = apply_patch(&en(), &serde_json::json!({ "retryMax": 0 })).unwrap_err();
        assert!(err.contains("at least 1"), "{err}");
    }

    #[test]
    fn claude_probe_model_round_trips_in_a_patch() {
        let got = apply_patch(
            &en(),
            &serde_json::json!({
                "claudeProbeModel": "anthropic/claude-sonnet-4"
            }),
        )
        .unwrap();
        assert_eq!(got.claude_probe_model, "anthropic/claude-sonnet-4");
    }

    #[test]
    fn proxy_api_key_round_trips_and_rejects_unsafe_values() {
        let got = apply_patch(
            &en(),
            &serde_json::json!({ "proxyApiKey": "sk-kp-0123456789abcdef" }),
        )
        .unwrap();
        assert_eq!(got.proxy_api_key, "sk-kp-0123456789abcdef");

        for key in ["short", "contains space", "contains\nnewline"] {
            let err = apply_patch(&en(), &serde_json::json!({ "proxyApiKey": key })).unwrap_err();
            assert!(err.contains("proxyApiKey"), "{key:?}: {err}");
        }

        assert_eq!(
            apply_patch(&got, &serde_json::json!({ "proxyApiKey": "" }))
                .unwrap()
                .proxy_api_key,
            ""
        );
    }

    #[cfg(unix)]
    #[test]
    fn settings_file_with_proxy_key_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "keypool-settings-permissions-{}",
            uuid::Uuid::new_v4()
        ));
        let cfg = Config {
            proxy_api_key: "sk-kp-0123456789abcdef".into(),
            ..Config::default()
        };
        save(&dir, &cfg).unwrap();

        let path = settings_path(&dir);
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(load(&dir).proxy_api_key, cfg.proxy_api_key);

        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn non_claude_or_variant_claude_probe_model_ids_are_refused() {
        for model in [
            "openai/gpt-4o",
            "anthropic/claude-sonnet-4:batch",
            "anthropic/claude-",
        ] {
            let err =
                apply_patch(&en(), &serde_json::json!({ "claudeProbeModel": model })).unwrap_err();
            assert!(err.contains("anthropic/claude-"), "{model}: {err}");
        }
    }

    #[test]
    fn openrouter_probe_model_accepts_empty_and_general_models_and_refuses_malformed() {
        for model in [
            "",
            "openai/gpt-4o-mini",
            "google/gemini-2.5-flash",
            "deepseek/deepseek-chat",
            "meta-llama/llama-3.3-70b-instruct:free",
        ] {
            let got = apply_patch(&en(), &serde_json::json!({ "openrouterProbeModel": model }))
                .unwrap_or_else(|e| panic!("{model:?} should be accepted: {e}"));
            assert_eq!(got.openrouter_probe_model, model);
        }

        for bad in [
            "gpt-4o",
            "openai/",
            "/gpt-4o",
            "openai/gpt-4o:free:extra",
            "openai/gpt 4o",
        ] {
            let err = apply_patch(&en(), &serde_json::json!({ "openrouterProbeModel": bad }))
                .unwrap_err();
            assert!(err.contains("vendor/model"), "{bad}: {err}");
        }
    }
}
