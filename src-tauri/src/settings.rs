//! Settings persistence. CONTRACT.md §3.1 `Settings` is `orp_core::Config`
//! field-for-field, so there is no second type here — a mirror would be one
//! more thing that can drift.
//!
//! Stored as JSON next to the database rather than in it: `orp-core` owns the
//! schema and has no opinion about GUI configuration, and keeping it out means
//! the headless CLI keeps working against a database written by the app.

use std::path::{Path, PathBuf};

use orp_core::Config;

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
    std::fs::create_dir_all(data_dir)
        .map_err(|e| format!("could not create the data directory: {e}"))?;
    let json = serde_json::to_string_pretty(cfg)
        .map_err(|e| format!("could not serialise the settings: {e}"))?;
    std::fs::write(settings_path(data_dir), json)
        .map_err(|e| format!("could not write the settings file: {e}"))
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
    let patch = patch
        .as_object()
        .ok_or_else(|| "the settings patch must be an object".to_string())?;

    let mut merged = serde_json::to_value(current)
        .map_err(|e| e.to_string())?
        .as_object()
        .cloned()
        .ok_or_else(|| "settings did not serialise to an object".to_string())?;

    for (k, v) in patch {
        if !merged.contains_key(k) {
            return Err(format!("unknown setting: {k}"));
        }
        merged.insert(k.clone(), v.clone());
    }

    let cfg: Config = serde_json::from_value(serde_json::Value::Object(merged))
        .map_err(|e| format!("invalid settings: {e}"))?;
    validate(&cfg)?;
    Ok(cfg)
}

/// Ports below 1024 need root on macOS, so offering them would be offering a
/// setting that cannot work.
fn validate(cfg: &Config) -> Result<(), String> {
    if cfg.port < 1024 {
        return Err(format!(
            "port {} is reserved; choose something between 1024 and 65535",
            cfg.port
        ));
    }
    if cfg.retry_max == 0 {
        return Err("retryMax is the total number of attempts, so it must be at least 1".into());
    }
    if !cfg.upstream_base.starts_with("http://") && !cfg.upstream_base.starts_with("https://") {
        return Err("upstreamBase must start with http:// or https://".into());
    }
    // CONTRACT.md §1: the base URL must NOT end in /v1 — both routed paths are
    // `/v1/*` under it, and a trailing /v1 produces `/v1/v1/messages`, which is
    // the single most common misconfiguration this proxy sees.
    if cfg.upstream_base.trim_end_matches('/').ends_with("/v1") {
        return Err(
            "upstreamBase must not end in /v1 — the proxy appends /v1/... itself, \
             so use https://openrouter.ai/api"
                .into(),
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patch_touches_only_the_named_fields() {
        let base = Config::default();
        let got = apply_patch(&base, &serde_json::json!({ "port": 4000 })).unwrap();
        assert_eq!(got.port, 4000);
        assert_eq!(got.upstream_base, base.upstream_base);
        assert_eq!(got.retry_max, base.retry_max);
    }

    #[test]
    fn unknown_keys_are_rejected_not_ignored() {
        let err =
            apply_patch(&Config::default(), &serde_json::json!({ "prot": 4000 })).unwrap_err();
        assert!(err.contains("unknown setting"), "{err}");
    }

    #[test]
    fn reserved_ports_are_refused() {
        let err = apply_patch(&Config::default(), &serde_json::json!({ "port": 80 })).unwrap_err();
        assert!(err.contains("reserved"), "{err}");
    }

    /// The misconfiguration CONTRACT.md §1 warns about, caught at the setting
    /// rather than as a wall of 404s later.
    #[test]
    fn an_upstream_base_ending_in_v1_is_refused() {
        let err = apply_patch(
            &Config::default(),
            &serde_json::json!({ "upstreamBase": "https://openrouter.ai/api/v1" }),
        )
        .unwrap_err();
        assert!(err.contains("/v1"), "{err}");
    }

    #[test]
    fn zero_attempts_is_refused() {
        let err =
            apply_patch(&Config::default(), &serde_json::json!({ "retryMax": 0 })).unwrap_err();
        assert!(err.contains("at least 1"), "{err}");
    }
}
