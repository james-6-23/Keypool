//! SQLite persistence for dynamically configured custom provider pools
//! (Migration v13, CONTRACT.md §3.1 / §3.2).

use std::str::FromStr;

use chrono::{DateTime, Utc};
use rusqlite::{params, OptionalExtension, Row};

use super::{decode_ts, encode_ts, Store};
use crate::tester::EndpointAuth;
use crate::types::{
    is_valid_custom_pool_slug, CreateCustomPoolInput, CustomPool, CustomPoolAuthScheme,
    CustomPoolBalanceMode, CustomPoolLivenessMode, CustomPoolProtocolPreset,
    DeleteCustomPoolResult, KeyProvider, PromotePresetToPoolInput, PromotePresetToPoolResult,
    UpdateCustomPoolInput, MAX_SCHEDULED_PROBE_INTERVAL_SECS, MIN_SCHEDULED_PROBE_INTERVAL_SECS,
};
use crate::{Error, Result};

const SELECT_CUSTOM_POOL_COLUMNS: &str = "slug, display_name, base_url, protocol_preset, \
    openai_auth_scheme, anthropic_auth_scheme, openai_path_prefix, anthropic_messages_path, \
    balance_mode, balance_path, liveness_mode, liveness_model, key_prefix_hint, \
    scheduled_probe_interval_secs, last_scheduled_probe_at, created_at, updated_at";

struct NormalizedPoolFields {
    slug: String,
    display_name: String,
    base_url: String,
    protocol_preset: CustomPoolProtocolPreset,
    openai_auth_scheme: Option<CustomPoolAuthScheme>,
    anthropic_auth_scheme: Option<CustomPoolAuthScheme>,
    openai_path_prefix: Option<String>,
    anthropic_messages_path: Option<String>,
    balance_mode: CustomPoolBalanceMode,
    balance_path: Option<String>,
    liveness_mode: CustomPoolLivenessMode,
    liveness_model: Option<String>,
    key_prefix_hint: Option<String>,
    scheduled_probe_interval_secs: Option<u64>,
}

fn normalize_optional_text(value: Option<String>) -> Option<String> {
    value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn normalize_optional_path(value: Option<String>) -> Option<String> {
    let trimmed = normalize_optional_text(value)?;
    if trimmed == "/" {
        return Some("/".to_string());
    }
    let trimmed = trimmed.trim_end_matches('/');
    if trimmed.is_empty() {
        return Some("/".to_string());
    }
    if trimmed.starts_with('/') {
        Some(trimmed.to_string())
    } else {
        Some(format!("/{trimmed}"))
    }
}

fn validate_base_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(Error::Config("custom pool baseUrl cannot be empty".into()));
    }
    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|e| Error::Config(format!("invalid custom pool baseUrl {trimmed:?}: {e}")))?;
    match parsed.scheme() {
        "http" | "https" => {}
        scheme => {
            return Err(Error::Config(format!(
                "custom pool baseUrl must use http or https (got {scheme:?})"
            )));
        }
    }
    if parsed.host_str().is_none() {
        return Err(Error::Config(format!(
            "custom pool baseUrl {trimmed:?} is missing a host"
        )));
    }
    Ok(trimmed.to_string())
}

fn normalize_scheduled_probe_interval(value: Option<u64>) -> Result<Option<u64>> {
    match value {
        None | Some(0) => Ok(None),
        Some(secs)
            if (MIN_SCHEDULED_PROBE_INTERVAL_SECS..=MAX_SCHEDULED_PROBE_INTERVAL_SECS)
                .contains(&secs) =>
        {
            Ok(Some(secs))
        }
        Some(secs) => Err(Error::Config(format!(
            "scheduledProbeIntervalSecs must be between {MIN_SCHEDULED_PROBE_INTERVAL_SECS} and {MAX_SCHEDULED_PROBE_INTERVAL_SECS} seconds (got {secs})"
        ))),
    }
}

#[allow(clippy::too_many_arguments)]
fn normalize_fields(
    slug: String,
    display_name: String,
    base_url: String,
    protocol_preset: CustomPoolProtocolPreset,
    openai_auth_scheme: Option<CustomPoolAuthScheme>,
    anthropic_auth_scheme: Option<CustomPoolAuthScheme>,
    openai_path_prefix: Option<String>,
    anthropic_messages_path: Option<String>,
    balance_mode: CustomPoolBalanceMode,
    balance_path: Option<String>,
    liveness_mode: CustomPoolLivenessMode,
    liveness_model: Option<String>,
    key_prefix_hint: Option<String>,
    scheduled_probe_interval_secs: Option<u64>,
) -> Result<NormalizedPoolFields> {
    let slug = slug.trim().to_string();
    if !is_valid_custom_pool_slug(&slug) {
        return Err(Error::Config(format!(
            "invalid custom pool slug {slug:?}: must match ^[a-z0-9][a-z0-9-]{{0,31}}$"
        )));
    }
    let display_name = display_name.trim().to_string();
    if display_name.is_empty() {
        return Err(Error::Config(
            "custom pool displayName cannot be empty".into(),
        ));
    }
    let base_url = validate_base_url(&base_url)?;
    let liveness_model = normalize_optional_text(liveness_model);
    if liveness_mode == CustomPoolLivenessMode::OneTokenModel && liveness_model.is_none() {
        return Err(Error::Config(
            "livenessModel is required when livenessMode is oneTokenModel".into(),
        ));
    }
    let scheduled_probe_interval_secs =
        normalize_scheduled_probe_interval(scheduled_probe_interval_secs)?;

    Ok(NormalizedPoolFields {
        slug,
        display_name,
        base_url,
        protocol_preset,
        openai_auth_scheme,
        anthropic_auth_scheme,
        openai_path_prefix: normalize_optional_path(openai_path_prefix),
        anthropic_messages_path: normalize_optional_path(anthropic_messages_path),
        balance_mode,
        balance_path: normalize_optional_path(balance_path),
        liveness_mode,
        liveness_model,
        key_prefix_hint: normalize_optional_text(key_prefix_hint),
        scheduled_probe_interval_secs,
    })
}

fn row_to_custom_pool(row: &Row<'_>) -> rusqlite::Result<CustomPool> {
    let conv = |e: Error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
    };
    let preset_raw: String = row.get(3)?;
    let openai_auth_raw: Option<String> = row.get(4)?;
    let anthropic_auth_raw: Option<String> = row.get(5)?;
    let balance_mode_raw: String = row.get(8)?;
    let liveness_mode_raw: String = row.get(10)?;
    let scheduled_interval_raw: Option<i64> = row.get(13)?;
    let last_scheduled_raw: Option<String> = row.get(14)?;
    let created_at_raw: String = row.get(15)?;
    let updated_at_raw: String = row.get(16)?;

    Ok(CustomPool {
        slug: row.get(0)?,
        display_name: row.get(1)?,
        base_url: row.get(2)?,
        protocol_preset: CustomPoolProtocolPreset::from_str(&preset_raw)
            .map_err(Error::Config)
            .map_err(conv)?,
        openai_auth_scheme: openai_auth_raw
            .as_deref()
            .map(|s| CustomPoolAuthScheme::from_str(s).map_err(Error::Config))
            .transpose()
            .map_err(conv)?,
        anthropic_auth_scheme: anthropic_auth_raw
            .as_deref()
            .map(|s| CustomPoolAuthScheme::from_str(s).map_err(Error::Config))
            .transpose()
            .map_err(conv)?,
        openai_path_prefix: row.get(6)?,
        anthropic_messages_path: row.get(7)?,
        balance_mode: CustomPoolBalanceMode::from_str(&balance_mode_raw)
            .map_err(Error::Config)
            .map_err(conv)?,
        balance_path: row.get(9)?,
        liveness_mode: CustomPoolLivenessMode::from_str(&liveness_mode_raw)
            .map_err(Error::Config)
            .map_err(conv)?,
        liveness_model: row.get(11)?,
        key_prefix_hint: row.get(12)?,
        scheduled_probe_interval_secs: scheduled_interval_raw
            .and_then(|v| u64::try_from(v).ok())
            .filter(|&v| v > 0),
        last_scheduled_probe_at: last_scheduled_raw
            .as_deref()
            .map(decode_ts)
            .transpose()
            .map_err(conv)?,
        created_at: decode_ts(&created_at_raw).map_err(conv)?,
        updated_at: decode_ts(&updated_at_raw).map_err(conv)?,
    })
}

impl Store {
    /// List all custom pools ordered by creation time ascending, then slug.
    pub fn custom_pools_list(&self) -> Result<Vec<CustomPool>> {
        let conn = self.reader();
        let mut stmt = conn.prepare(&format!(
            "SELECT {SELECT_CUSTOM_POOL_COLUMNS} FROM custom_pools ORDER BY created_at ASC, slug ASC"
        ))?;
        let rows = stmt.query_map([], row_to_custom_pool)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Fetch a single custom pool by its slug.
    pub fn custom_pools_get(&self, slug: &str) -> Result<Option<CustomPool>> {
        let conn = self.reader();
        conn.query_row(
            &format!("SELECT {SELECT_CUSTOM_POOL_COLUMNS} FROM custom_pools WHERE slug = ?1"),
            params![slug],
            row_to_custom_pool,
        )
        .optional()
        .map_err(Into::into)
    }

    /// Create a new custom provider pool. Rejects invalid or duplicate slugs.
    pub fn custom_pools_create(&self, input: CreateCustomPoolInput) -> Result<CustomPool> {
        let f = normalize_fields(
            input.slug,
            input.display_name,
            input.base_url,
            input.protocol_preset,
            input.openai_auth_scheme,
            input.anthropic_auth_scheme,
            input.openai_path_prefix,
            input.anthropic_messages_path,
            input.balance_mode,
            input.balance_path,
            input.liveness_mode,
            input.liveness_model,
            input.key_prefix_hint,
            input.scheduled_probe_interval_secs,
        )?;

        let now = Utc::now();
        let now_str = encode_ts(now);
        let scheduled_i64 = f
            .scheduled_probe_interval_secs
            .and_then(|v| i64::try_from(v).ok());
        let conn = self.lock();
        let inserted = conn.execute(
            "INSERT INTO custom_pools (
                slug, display_name, base_url, protocol_preset,
                openai_auth_scheme, anthropic_auth_scheme,
                openai_path_prefix, anthropic_messages_path,
                balance_mode, balance_path,
                liveness_mode, liveness_model, key_prefix_hint,
                scheduled_probe_interval_secs, last_scheduled_probe_at,
                created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, NULL, ?15, ?16)",
            params![
                &f.slug,
                &f.display_name,
                &f.base_url,
                f.protocol_preset.as_wire_str(),
                f.openai_auth_scheme.map(|s| s.as_wire_str()),
                f.anthropic_auth_scheme.map(|s| s.as_wire_str()),
                &f.openai_path_prefix,
                &f.anthropic_messages_path,
                f.balance_mode.as_wire_str(),
                &f.balance_path,
                f.liveness_mode.as_wire_str(),
                &f.liveness_model,
                &f.key_prefix_hint,
                scheduled_i64,
                &now_str,
                &now_str,
            ],
        );

        match inserted {
            Ok(_) => Ok(CustomPool {
                slug: f.slug,
                display_name: f.display_name,
                base_url: f.base_url,
                protocol_preset: f.protocol_preset,
                openai_auth_scheme: f.openai_auth_scheme,
                anthropic_auth_scheme: f.anthropic_auth_scheme,
                openai_path_prefix: f.openai_path_prefix,
                anthropic_messages_path: f.anthropic_messages_path,
                balance_mode: f.balance_mode,
                balance_path: f.balance_path,
                liveness_mode: f.liveness_mode,
                liveness_model: f.liveness_model,
                key_prefix_hint: f.key_prefix_hint,
                scheduled_probe_interval_secs: f.scheduled_probe_interval_secs,
                last_scheduled_probe_at: None,
                created_at: now,
                updated_at: now,
            }),
            Err(rusqlite::Error::SqliteFailure(err, _))
                if err.code == rusqlite::ErrorCode::ConstraintViolation =>
            {
                Err(Error::Config(format!(
                    "custom pool `{}` already exists",
                    f.slug
                )))
            }
            Err(e) => Err(e.into()),
        }
    }

    /// Update an existing custom provider pool in place. The slug PK is immutable.
    pub fn custom_pools_update(&self, input: UpdateCustomPoolInput) -> Result<CustomPool> {
        let f = normalize_fields(
            input.slug,
            input.display_name,
            input.base_url,
            input.protocol_preset,
            input.openai_auth_scheme,
            input.anthropic_auth_scheme,
            input.openai_path_prefix,
            input.anthropic_messages_path,
            input.balance_mode,
            input.balance_path,
            input.liveness_mode,
            input.liveness_model,
            input.key_prefix_hint,
            input.scheduled_probe_interval_secs,
        )?;

        let now = Utc::now();
        let now_str = encode_ts(now);
        let scheduled_i64 = f
            .scheduled_probe_interval_secs
            .and_then(|v| i64::try_from(v).ok());
        {
            let conn = self.lock();
            // Reset `last_scheduled_probe_at` when transitioning from disabled -> enabled
            // so the new schedule anchors cleanly to `updated_at` instead of firing
            // immediately due to a stale timestamp from before it was disabled.
            let prev_interval: Option<Option<i64>> = conn
                .query_row(
                    "SELECT scheduled_probe_interval_secs FROM custom_pools WHERE slug = ?1",
                    params![&f.slug],
                    |r| r.get(0),
                )
                .optional()?;
            let reset_last_scheduled =
                prev_interval.flatten().is_none() && f.scheduled_probe_interval_secs.is_some();

            let affected = conn.execute(
                "UPDATE custom_pools SET
                    display_name = ?1,
                    base_url = ?2,
                    protocol_preset = ?3,
                    openai_auth_scheme = ?4,
                    anthropic_auth_scheme = ?5,
                    openai_path_prefix = ?6,
                    anthropic_messages_path = ?7,
                    balance_mode = ?8,
                    balance_path = ?9,
                    liveness_mode = ?10,
                    liveness_model = ?11,
                    key_prefix_hint = ?12,
                    scheduled_probe_interval_secs = ?13,
                    last_scheduled_probe_at = CASE WHEN ?14 != 0 THEN NULL ELSE last_scheduled_probe_at END,
                    updated_at = ?15
                 WHERE slug = ?16",
                params![
                    &f.display_name,
                    &f.base_url,
                    f.protocol_preset.as_wire_str(),
                    f.openai_auth_scheme.map(|s| s.as_wire_str()),
                    f.anthropic_auth_scheme.map(|s| s.as_wire_str()),
                    &f.openai_path_prefix,
                    &f.anthropic_messages_path,
                    f.balance_mode.as_wire_str(),
                    &f.balance_path,
                    f.liveness_mode.as_wire_str(),
                    &f.liveness_model,
                    &f.key_prefix_hint,
                    scheduled_i64,
                    i64::from(reset_last_scheduled),
                    &now_str,
                    &f.slug,
                ],
            )?;
            if affected == 0 {
                return Err(Error::Config(format!("custom pool `{}` not found", f.slug)));
            }
        }
        self.custom_pools_get(&f.slug)?
            .ok_or_else(|| Error::Config(format!("custom pool `{}` not found", f.slug)))
    }

    /// Record the timestamp of a custom pool's scheduled probe run.
    pub fn custom_pools_mark_scheduled_probe_at(
        &self,
        slug: &str,
        ts: DateTime<Utc>,
    ) -> Result<Option<CustomPool>> {
        let ts_str = encode_ts(ts);
        {
            let conn = self.lock();
            conn.execute(
                "UPDATE custom_pools SET last_scheduled_probe_at = ?1 WHERE slug = ?2",
                params![&ts_str, slug],
            )?;
        }
        self.custom_pools_get(slug)
    }

    /// Transactionally delete a custom pool and cascade-delete all keys under
    /// `custom:<slug>`. Historical `requests` rows are deliberately preserved.
    pub fn custom_pools_delete_cascade(&self, slug: &str) -> Result<DeleteCustomPoolResult> {
        let slug = slug.trim();
        let provider_wire = format!("custom:{slug}");
        let mut conn = self.lock();
        let tx = conn.transaction()?;

        let removed_pool = tx.execute("DELETE FROM custom_pools WHERE slug = ?1", params![slug])?;
        if removed_pool == 0 {
            return Err(Error::Config(format!("custom pool `{slug}` not found")));
        }

        let deleted_keys = tx.execute(
            "DELETE FROM keys WHERE provider = ?1",
            params![&provider_wire],
        )?;
        tx.commit()?;

        Ok(DeleteCustomPoolResult {
            slug: slug.to_string(),
            deleted_keys,
        })
    }

    /// Promote an Endpoint Lab preset or tested endpoint into a new custom pool.
    ///
    /// When `auth` is `EndpointAuth::Preset { preset_id }`, the saved preset's
    /// plaintext secret is read directly from SQLite in Rust (with host-binding
    /// validation against `pool.base_url`) and never leaves the backend.
    pub fn custom_pools_promote_from_preset(
        &self,
        input: PromotePresetToPoolInput,
    ) -> Result<PromotePresetToPoolResult> {
        let validated_base_url = validate_base_url(&input.pool.base_url)?;
        let mut initial_secrets: Vec<String> = Vec::new();

        match input.auth {
            EndpointAuth::Preset { preset_id } => {
                if let Some(secret) =
                    self.get_endpoint_preset_secret_for(&preset_id, &validated_base_url)?
                {
                    let trimmed = secret.expose().trim();
                    if !trimmed.is_empty() {
                        initial_secrets.push(trimmed.to_string());
                    }
                }
            }
            EndpointAuth::HistoryRun { run_id } => {
                if let Some(secret) = self.get_probe_run_secret_for(&run_id, &validated_base_url)? {
                    let trimmed = secret.expose().trim();
                    if !trimmed.is_empty() {
                        initial_secrets.push(trimmed.to_string());
                    }
                }
            }
            EndpointAuth::Ephemeral { api_key } => {
                let trimmed = api_key.trim();
                if !trimmed.is_empty() {
                    initial_secrets.push(trimmed.to_string());
                }
            }
            EndpointAuth::None => {}
        }

        for extra in input.extra_api_keys {
            let trimmed = extra.trim();
            if !trimmed.is_empty() {
                initial_secrets.push(trimmed.to_string());
            }
        }

        let pool = self.custom_pools_create(input.pool)?;
        let mut imported_keys = 0usize;

        if !initial_secrets.is_empty() {
            let raw = initial_secrets.join("\n");
            let added = self
                .keys_add_bulk_for(&raw, KeyProvider::Custom(pool.slug.clone()))?
                .added;
            imported_keys = added.len();

            if let Some(label) = normalize_optional_text(input.key_label) {
                for id in &added {
                    let _ = self.keys_set_label(id, &label);
                }
            }
        }

        Ok(PromotePresetToPoolResult {
            pool,
            imported_keys,
        })
    }
}
