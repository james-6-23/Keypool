//! The 17 Tauri IPC commands of CONTRACT v2.
//!
//! Every blocking SQLite or clipboard call runs on `tokio::task::spawn_blocking`
//! so commands never stall the macOS main UI thread.

use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use orp_core::keypool::{list_custom_pool_models, list_openrouter_models, Prober};
use orp_core::store::LogQuery;
use orp_core::tester::protocols::validate_http_url;
use orp_core::tester::{extract_host, EndpointAuth};
use orp_core::types::{
    ApiKey, BulkImportResult, CreateCustomPoolInput, CustomPool, CustomPoolBalanceMode,
    CustomPoolLivenessMode, DeleteCustomPoolResult, ErrorKindFilter, KeyProvider, OpenRouterModel,
    PoolListModelsInput, PoolModelOption, PromotePresetToPoolInput, PromotePresetToPoolResult,
    RequestLog, ServerStatus, UpdateCustomPoolInput, UsageSummary,
};
use orp_core::{Config, Language};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::events::{
    EmitKeyObserver, EmitObserver, EmitTaskProgressObserver, KeysDeletedPayload, UiNavigatePayload,
    EV_KEYS_DELETED, EV_KEY_UPDATED, EV_POOLS_CHANGED, EV_SERVER_STATUS, EV_SETTINGS_UPDATED,
    EV_UI_NAVIGATE,
};
use crate::state::{Running, Shared};

fn ui(shared: &Shared, e: orp_core::Error) -> String {
    crate::i18n::core_error(shared.settings().language, &e)
}

async fn run_blocking<F, T>(shared: &Arc<Shared>, f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    let lang = shared.settings().language;
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| crate::i18n::core_error(lang, &orp_core::Error::Other(anyhow::anyhow!(e))))?
}

fn build_prober(app: &AppHandle, shared: &Arc<Shared>) -> Prober {
    Prober::with_shared(
        shared.store.clone(),
        Some(shared.pool.clone()),
        shared.probe_http.clone(),
        shared.config.clone(),
        shared.custom_pools.clone(),
        EmitKeyObserver::new(app.clone()),
        EmitTaskProgressObserver::new(app.clone()),
    )
}

// ── server ──────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn server_status(shared: State<'_, Arc<Shared>>) -> Result<ServerStatus, String> {
    Ok(shared.status().await)
}

#[tauri::command]
pub async fn server_start(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
) -> Result<ServerStatus, String> {
    start(&app, shared.inner().clone()).await?;
    let status = shared.status().await;
    let _ = app.emit(EV_SERVER_STATUS, &status);
    Ok(status)
}

#[tauri::command]
pub async fn server_stop(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
) -> Result<ServerStatus, String> {
    stop(shared.inner()).await;
    let status = shared.status().await;
    let _ = app.emit(EV_SERVER_STATUS, &status);
    Ok(status)
}

/// Idempotent: starting an already-running server is a no-op.
pub async fn start(app: &AppHandle, shared: Arc<Shared>) -> Result<(), String> {
    let mut guard = shared.server.lock().await;
    if guard.is_some() {
        return Ok(());
    }
    start_locked(app, &shared, &mut guard).await
}

async fn start_locked(
    app: &AppHandle,
    shared: &Arc<Shared>,
    guard: &mut Option<Running>,
) -> Result<(), String> {
    let handle = orp_core::proxy::spawn_live(
        shared.config.clone(),
        shared.custom_pools.clone(),
        shared.store.clone(),
        shared.pool.clone(),
        shared.proxy_http.clone(),
        shared.probe_http.clone(),
        EmitObserver::new(shared.store.clone(), app.clone()),
        EmitKeyObserver::new(app.clone()),
        EmitTaskProgressObserver::new(app.clone()),
    )
    .await
    .map_err(|e| {
        let msg = crate::i18n::t(
            shared.settings().language,
            crate::i18n::M::ProxyStartFailed(&e.to_string()),
        );
        shared.set_last_error(Some(msg.clone()));
        msg
    })?;

    shared.set_last_error(None);
    *guard = Some(Running {
        handle,
        since: Instant::now(),
    });
    Ok(())
}

pub async fn stop(shared: &Arc<Shared>) {
    if let Some(running) = shared.server.lock().await.take() {
        running.handle.shutdown().await;
    }
}

// ── keys ────────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn keys_list(shared: State<'_, Arc<Shared>>) -> Result<Vec<ApiKey>, String> {
    let s = shared.inner().clone();
    run_blocking(&s, {
        let s = s.clone();
        move || s.store.keys_list().map_err(|e| ui(&s, e))
    })
    .await
}

/// Unified import + balance verification + DeepSeek 401 pruning + OpenRouter
/// Claude check, delegated to `orp_core::keypool::Prober::import_and_verify`.
#[tauri::command(rename_all = "camelCase")]
pub async fn keys_add_bulk(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    raw: String,
    provider: Option<KeyProvider>,
) -> Result<BulkImportResult, String> {
    let shared = shared.inner().clone();
    let provider = provider.unwrap_or_default();
    let prober = build_prober(&app, &shared);

    let result = prober
        .import_and_verify(&raw, provider)
        .await
        .map_err(|e| ui(&shared, e))?;
    emit_status(&app, &shared);
    Ok(result)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn keys_delete(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    ids: Vec<String>,
) -> Result<(), String> {
    let s = shared.inner().clone();
    let ids_clone = ids.clone();
    run_blocking(&s, {
        let s = s.clone();
        move || {
            s.store.keys_delete(&ids_clone).map_err(|e| ui(&s, e))?;
            s.pool.remove_keys(&ids_clone);
            Ok(())
        }
    })
    .await?;

    if !ids.is_empty() {
        let _ = app.emit(EV_KEYS_DELETED, &KeysDeletedPayload { ids });
    }
    emit_status(&app, &s);
    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
pub async fn keys_set_enabled(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    id: String,
    enabled: bool,
) -> Result<ApiKey, String> {
    let s = shared.inner().clone();
    let key = run_blocking(&s, {
        let s = s.clone();
        move || {
            let key = s
                .store
                .keys_set_enabled(&id, enabled)
                .map_err(|e| ui(&s, e))?;
            s.pool.sync_key(&key);
            Ok(key)
        }
    })
    .await?;
    let _ = app.emit(EV_KEY_UPDATED, &key);
    emit_status(&app, &s);
    Ok(key)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn keys_set_label(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    id: String,
    label: String,
) -> Result<ApiKey, String> {
    let s = shared.inner().clone();
    let key = run_blocking(&s, {
        let s = s.clone();
        move || {
            let key = s.store.keys_set_label(&id, &label).map_err(|e| ui(&s, e))?;
            s.pool.sync_key(&key);
            Ok(key)
        }
    })
    .await?;
    let _ = app.emit(EV_KEY_UPDATED, &key);
    Ok(key)
}

/// Copy the **plaintext** key onto the system clipboard without returning it
/// to the webview.
#[tauri::command(rename_all = "camelCase")]
pub async fn keys_copy(shared: State<'_, Arc<Shared>>, id: String) -> Result<(), String> {
    let s = shared.inner().clone();
    run_blocking(&s, {
        let s = s.clone();
        move || {
            let lang = s.settings().language;
            let secret = s.store.key_secret(&id).map_err(|e| ui(&s, e))?;
            write_clipboard(lang, secret)
        }
    })
    .await
}

/// Return **one** plaintext key to the webview, for the explicit "show key"
/// (eye) toggle on the Keys screen. This is the single, deliberate exception
/// to "pool plaintext never crosses IPC" (CONTRACT.md §3.2): one id per call,
/// only on a user click, and the frontend keeps it in component state only
/// (never the query cache) and re-masks it after a few seconds.
#[tauri::command(rename_all = "camelCase")]
pub async fn keys_reveal(shared: State<'_, Arc<Shared>>, id: String) -> Result<String, String> {
    let s = shared.inner().clone();
    run_blocking(&s, {
        let s = s.clone();
        move || s.store.key_secret(&id).map_err(|e| ui(&s, e))
    })
    .await
}

/// Copy selected plaintext keys in caller-provided order, one key per line.
#[tauri::command(rename_all = "camelCase")]
pub async fn keys_copy_bulk(
    shared: State<'_, Arc<Shared>>,
    ids: Vec<String>,
) -> Result<(), String> {
    if ids.is_empty() {
        return Ok(());
    }
    let s = shared.inner().clone();
    run_blocking(&s, {
        let s = s.clone();
        move || {
            let lang = s.settings().language;
            let secrets = s.store.key_secrets(&ids).map_err(|e| ui(&s, e))?;
            write_clipboard(lang, secrets.join("\n"))
        }
    })
    .await
}

pub(crate) fn write_clipboard(lang: Language, text: String) -> Result<(), String> {
    let mut clipboard = arboard::Clipboard::new()
        .map_err(|e| crate::i18n::t(lang, crate::i18n::M::ClipboardFailed(&e.to_string())))?;
    clipboard
        .set_text(text)
        .map_err(|e| crate::i18n::t(lang, crate::i18n::M::ClipboardFailed(&e.to_string())))?;
    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
pub async fn keys_refresh_credits(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    ids: Option<Vec<String>>,
) -> Result<Vec<ApiKey>, String> {
    let shared = shared.inner().clone();
    let prober = build_prober(&app, &shared);
    prober
        .refresh_credits(ids.as_deref())
        .await
        .map_err(|e| ui(&shared, e))
}

#[tauri::command(rename_all = "camelCase")]
pub async fn keys_probe(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    ids: Option<Vec<String>>,
    model: Option<String>,
) -> Result<Vec<ApiKey>, String> {
    let shared = shared.inner().clone();
    let prober = build_prober(&app, &shared);

    let updated = prober
        .probe_with_model(ids.as_deref(), model.as_deref())
        .await
        .map_err(|e| ui(&shared, e))?;
    emit_status(&app, &shared);
    Ok(updated)
}

// ── custom pools ────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn pools_list(shared: State<'_, Arc<Shared>>) -> Result<Vec<CustomPool>, String> {
    let s = shared.inner().clone();
    run_blocking(&s, {
        let s = s.clone();
        move || s.store.custom_pools_list().map_err(|e| ui(&s, e))
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn pools_create(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    input: CreateCustomPoolInput,
) -> Result<CustomPool, String> {
    let s = shared.inner().clone();
    let _write_guard = s.pools_lock.lock().await;
    let (pool, all_pools) = run_blocking(&s, {
        let s = s.clone();
        move || {
            let pool = s.store.custom_pools_create(input).map_err(|e| ui(&s, e))?;
            let all_pools = s.reload_custom_pools().map_err(|e| ui(&s, e))?;
            Ok((pool, all_pools))
        }
    })
    .await?;
    let _ = app.emit(EV_POOLS_CHANGED, &all_pools);
    Ok(pool)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn pools_update(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    input: UpdateCustomPoolInput,
) -> Result<CustomPool, String> {
    let s = shared.inner().clone();
    let _write_guard = s.pools_lock.lock().await;
    let (pool, all_pools) = run_blocking(&s, {
        let s = s.clone();
        move || {
            let pool = s.store.custom_pools_update(input).map_err(|e| ui(&s, e))?;
            let all_pools = s.reload_custom_pools().map_err(|e| ui(&s, e))?;
            Ok((pool, all_pools))
        }
    })
    .await?;
    let _ = app.emit(EV_POOLS_CHANGED, &all_pools);
    Ok(pool)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn pools_delete(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    slug: String,
) -> Result<DeleteCustomPoolResult, String> {
    let s = shared.inner().clone();
    let _write_guard = s.pools_lock.lock().await;
    let (result, all_pools) = run_blocking(&s, {
        let s = s.clone();
        move || {
            let result = s
                .store
                .custom_pools_delete_cascade(&slug)
                .map_err(|e| ui(&s, e))?;
            // Publish the updated pool registry first so new requests immediately
            // resolve as 404 notRouted rather than 503 noKeys while keys clear.
            let all_pools = s.reload_custom_pools().map_err(|e| ui(&s, e))?;
            s.pool
                .remove_provider(&KeyProvider::Custom(result.slug.clone()));
            Ok((result, all_pools))
        }
    })
    .await?;
    let _ = app.emit(EV_POOLS_CHANGED, &all_pools);
    emit_status(&app, &s);
    Ok(result)
}

/// Promotes an Endpoint Lab preset or tested endpoint into a new custom pool.
/// Saved preset secrets are resolved purely inside Rust with host-binding
/// enforcement and never cross IPC.
#[tauri::command(rename_all = "camelCase")]
pub async fn pools_promote_from_preset(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    input: PromotePresetToPoolInput,
) -> Result<PromotePresetToPoolResult, String> {
    let s = shared.inner().clone();
    let _write_guard = s.pools_lock.lock().await;
    let (result, all_pools) = run_blocking(&s, {
        let s = s.clone();
        move || {
            let result = s
                .store
                .custom_pools_promote_from_preset(input)
                .map_err(|e| ui(&s, e))?;
            // Hydrate newly promoted keys into the live in-memory pool before
            // exposing the pool via ArcSwap so the very first routed request sees them.
            if result.imported_keys > 0 {
                s.pool.reload_from_store().map_err(|e| ui(&s, e))?;
            }
            let all_pools = s.reload_custom_pools().map_err(|e| ui(&s, e))?;
            Ok((result, all_pools))
        }
    })
    .await?;
    let _ = app.emit(EV_POOLS_CHANGED, &all_pools);
    emit_status(&app, &s);
    Ok(result)
}

/// Fetch selectable models from a custom pool's upstream `/models` endpoint.
/// Uses stored pool keys (with strict host-binding) or supplied `EndpointAuth`
/// purely inside Rust so plaintext keys never cross IPC.
#[tauri::command(rename_all = "camelCase")]
pub async fn pools_list_models(
    shared: State<'_, Arc<Shared>>,
    input: PoolListModelsInput,
) -> Result<Vec<PoolModelOption>, String> {
    let s = shared.inner().clone();
    let trimmed_url = input.base_url.trim().trim_end_matches('/').to_string();
    validate_http_url(&trimmed_url).map_err(|e| ui(&s, e))?;

    let slug = input
        .slug
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    let auth = input.auth;
    let target_url = trimmed_url.clone();

    let secrets: Vec<String> = run_blocking(&s, {
        let s = s.clone();
        move || {
            if let Some(auth) = auth {
                match auth {
                    EndpointAuth::Ephemeral { api_key } => {
                        let trimmed = api_key.trim();
                        return Ok(if trimmed.is_empty() {
                            Vec::new()
                        } else {
                            vec![trimmed.to_string()]
                        });
                    }
                    EndpointAuth::Preset { preset_id } => {
                        let secret = s
                            .store
                            .get_endpoint_preset_secret_for(&preset_id, &target_url)
                            .map_err(|e| ui(&s, e))?;
                        return Ok(secret
                            .map(|v| vec![v.expose().to_string()])
                            .unwrap_or_default());
                    }
                    EndpointAuth::HistoryRun { run_id } => {
                        let secret = s
                            .store
                            .get_probe_run_secret_for(&run_id, &target_url)
                            .map_err(|e| ui(&s, e))?;
                        return Ok(secret
                            .map(|v| vec![v.expose().to_string()])
                            .unwrap_or_default());
                    }
                    EndpointAuth::None => {}
                }
            }

            if let Some(slug) = slug {
                if let Some(persisted) = s.store.custom_pools_get(&slug).map_err(|e| ui(&s, e))? {
                    let host_matches = match (
                        extract_host(persisted.base_url.trim()),
                        extract_host(target_url.trim()),
                    ) {
                        (Some(a), Some(b)) => a.eq_ignore_ascii_case(&b),
                        _ => false,
                    };
                    if host_matches {
                        return s
                            .store
                            .keys_secrets_for_provider(&KeyProvider::Custom(slug), 3)
                            .map_err(|e| ui(&s, e));
                    }
                }
            }
            Ok(Vec::new())
        }
    })
    .await?;

    let normalize_prefix = |value: Option<String>| -> Option<String> {
        let trimmed = value?.trim().to_string();
        if trimmed.is_empty() {
            return None;
        }
        if trimmed == "/" {
            return Some("/".to_string());
        }
        let trimmed = trimmed.trim_end_matches('/');
        if trimmed.is_empty() {
            Some("/".to_string())
        } else if trimmed.starts_with('/') {
            Some(trimmed.to_string())
        } else {
            Some(format!("/{trimmed}"))
        }
    };

    let now = Utc::now();
    let temp_pool = CustomPool {
        slug: input.slug.unwrap_or_else(|| "preview".to_string()),
        display_name: "Preview".to_string(),
        base_url: trimmed_url,
        protocol_preset: input.protocol_preset,
        openai_auth_scheme: input.openai_auth_scheme,
        anthropic_auth_scheme: input.anthropic_auth_scheme,
        openai_path_prefix: normalize_prefix(input.openai_path_prefix),
        anthropic_messages_path: None,
        balance_mode: CustomPoolBalanceMode::None,
        balance_path: None,
        liveness_mode: CustomPoolLivenessMode::ModelsEndpoint,
        liveness_model: None,
        key_prefix_hint: None,
        scheduled_probe_interval_secs: None,
        last_scheduled_probe_at: None,
        created_at: now,
        updated_at: now,
    };

    list_custom_pool_models(&s.probe_http, &temp_pool, &secrets)
        .await
        .map_err(|e| ui(&s, e))
}

/// Periodic background task that executes due per-pool scheduled probes even
/// when the local proxy server is stopped (deduplicated with `Prober::sweep`).
pub(crate) fn spawn_scheduled_pool_probe_loop(app: AppHandle, shared: Arc<Shared>) {
    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(15));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // Let startup settle before checking for overdue schedules.
        ticker.tick().await;
        loop {
            ticker.tick().await;
            let prober = build_prober(&app, &shared);
            match prober.run_due_scheduled_probes().await {
                Ok(ran) if !ran.is_empty() => {
                    if let Ok(all_pools) = shared.reload_custom_pools() {
                        let _ = app.emit(EV_POOLS_CHANGED, &all_pools);
                    }
                    emit_status(&app, &shared);
                }
                Ok(_) => {}
                Err(err) => {
                    tracing::error!(error = %err, "scheduled pool probe tick failed");
                }
            }
        }
    });
}

// ── settings ────────────────────────────────────────────────────────────────

#[tauri::command]
pub fn settings_get(shared: State<'_, Arc<Shared>>) -> Result<Config, String> {
    Ok(shared.settings())
}

#[tauri::command]
pub async fn models_list(shared: State<'_, Arc<Shared>>) -> Result<Vec<OpenRouterModel>, String> {
    let shared = shared.inner().clone();
    let upstream_base = shared.settings().upstream_base;
    list_openrouter_models(&shared.probe_http, &upstream_base)
        .await
        .map_err(|e| ui(&shared, e))
}

#[tauri::command(rename_all = "camelCase")]
pub async fn settings_update(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    patch: serde_json::Value,
) -> Result<Config, String> {
    let shared = shared.inner().clone();
    let _write_guard = shared.settings_lock.lock().await;

    let current = shared.settings();
    let next = crate::settings::apply_patch(&current, &patch)?;
    let data_dir = shared.data_dir.clone();
    let next_for_disk = next.clone();
    run_blocking(&shared, move || {
        crate::settings::save(&data_dir, &next_for_disk)
    })
    .await?;

    // Publish live config via ArcSwap: proxy_api_key, upstreams, retries,
    // cooldowns, concurrency, probe interval, and Claude probe model all take
    // effect immediately with zero dropped streams!
    shared.config.store(Arc::new(next.clone()));

    // Only a listening port change requires restarting the TCP listener,
    // performed under a single `server` lock to prevent races.
    if next.port != current.port {
        let mut server_guard = shared.server.lock().await;
        if let Some(running) = server_guard.take() {
            running.handle.shutdown().await;
            start_locked(&app, &shared, &mut server_guard).await?;
        }
    }

    if next.language != current.language {
        crate::relabel_tray(&app, next.language);
    }

    if next.hide_dock_icon != current.hide_dock_icon {
        crate::sync_dock_visibility(&app);
    }

    if next.launch_at_login != current.launch_at_login {
        use tauri_plugin_autostart::ManagerExt;
        let result = if next.launch_at_login {
            app.autolaunch().enable()
        } else {
            app.autolaunch().disable()
        };
        if let Err(error) = result {
            tracing::error!(error = %error, "could not update the login item");
        }
    }

    let _ = app.emit(EV_SETTINGS_UPDATED, &next);
    emit_status(&app, &shared);
    Ok(next)
}

// ── logs & usage ────────────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogsListResult {
    pub items: Vec<RequestLog>,
    pub total: usize,
    pub next_before: Option<String>,
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "camelCase")]
pub async fn logs_list(
    shared: State<'_, Arc<Shared>>,
    limit: usize,
    before: Option<String>,
    provider: Option<KeyProvider>,
    endpoint: Option<String>,
    error_kind: Option<ErrorKindFilter>,
    only_errors: Option<bool>,
    key_id: Option<String>,
    model: Option<String>,
    search: Option<String>,
) -> Result<LogsListResult, String> {
    let s = shared.inner().clone();
    run_blocking(&s, {
        let s = s.clone();
        move || {
            let page = s
                .store
                .logs_list(&LogQuery {
                    limit,
                    before,
                    provider,
                    endpoint,
                    error_kind,
                    only_errors: only_errors.unwrap_or(false),
                    key_id,
                    model,
                    search,
                })
                .map_err(|e| ui(&s, e))?;

            Ok(LogsListResult {
                items: page.items,
                total: page.total,
                next_before: page.next_before,
            })
        }
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn usage_summary(
    shared: State<'_, Arc<Shared>>,
    range_from: DateTime<Utc>,
    range_to: DateTime<Utc>,
    buckets: Option<usize>,
    provider: Option<KeyProvider>,
) -> Result<UsageSummary, String> {
    let s = shared.inner().clone();
    run_blocking(&s, {
        let s = s.clone();
        move || {
            s.store
                .usage_summary_filtered(
                    range_from,
                    range_to,
                    buckets.unwrap_or(orp_core::store::USAGE_DEFAULT_BUCKETS),
                    provider,
                )
                .map_err(|e| ui(&s, e))
        }
    })
    .await
}

// ── desktop shell window & app controls ─────────────────────────────────────

#[tauri::command(rename_all = "camelCase")]
pub fn window_open_main(
    app: AppHandle,
    screen: Option<String>,
    provider: Option<KeyProvider>,
    action: Option<String>,
) -> Result<(), String> {
    crate::popover::hide_popover(&app);
    crate::show_main_window(&app);
    if screen.is_some() || provider.is_some() || action.is_some() {
        let payload = UiNavigatePayload {
            screen,
            provider,
            action,
        };
        let _ = app.emit_to("main", EV_UI_NAVIGATE, &payload);
    }
    Ok(())
}

#[tauri::command]
pub fn window_hide_popover(app: AppHandle) -> Result<(), String> {
    crate::popover::hide_popover(&app);
    Ok(())
}

#[tauri::command]
pub fn app_quit(app: AppHandle) -> Result<(), String> {
    crate::popover::hide_popover(&app);
    app.exit(0);
    Ok(())
}

// ── shared helpers ──────────────────────────────────────────────────────────

fn emit_status(app: &AppHandle, shared: &Arc<Shared>) {
    let app = app.clone();
    let shared = shared.clone();
    tauri::async_runtime::spawn(async move {
        let status = shared.status().await;
        let _ = app.emit(EV_SERVER_STATUS, &status);
    });
}
