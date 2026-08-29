//! The 17 commands of CONTRACT.md §3.2.
//!
//! Every one returns `Result<T, String>` per §3.2's error convention: the string
//! is a sentence shown straight to the user, never a Rust `Debug` dump. That is
//! why `orp_core::Error`'s `Display` impls are written as sentences.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Instant;

use chrono::{DateTime, Utc};
use orp_core::keypool::{CreditsRefreshOutcome, Prober};
use orp_core::proxy::TracingKeyObserver;
use orp_core::store::{LogQuery, Store};
use orp_core::types::{
    ApiKey, BulkImportResult, ErrorKindFilter, KeyProvider, OpenRouterModel, RequestLog,
    ServerStatus, UsageSummary,
};
use orp_core::{Config, Language};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::events::{
    EmitImportKeyObserver, EmitKeyObserver, EmitObserver, EV_SERVER_STATUS, EV_SETTINGS_UPDATED,
};
use crate::state::{Running, Shared};

/// CONTRACT.md §3.2 wants a sentence, §3.2.0 wants it in the user's language.
/// One helper so no call site has to remember either.
fn ui(shared: &Shared, e: orp_core::Error) -> String {
    crate::i18n::core_error(shared.settings().language, &e)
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

/// Idempotent: starting an already-running server is a no-op rather than an
/// error, because the tray item and the dashboard button can both be clicked and
/// the user does not care which one won.
pub async fn start(app: &AppHandle, shared: Arc<Shared>) -> Result<(), String> {
    let mut guard = shared.server.lock().await;
    if guard.is_some() {
        return Ok(());
    }

    let config = shared.settings();
    let refresh_interval_secs = config.probe_interval_secs.max(1);
    let handle = orp_core::proxy::spawn(
        config,
        shared.store.clone(),
        EmitObserver::new(shared.store.clone(), app.clone()),
        EmitKeyObserver::new(app.clone()),
    )
    .await
    .map_err(|e| {
        // Port clashes are the common case and the message reqwest/hyper gives
        // is not something to show a user unedited.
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
        refresh_interval_secs,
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
pub fn keys_list(shared: State<'_, Arc<Shared>>) -> Result<Vec<ApiKey>, String> {
    shared.store.keys_list().map_err(|e| ui(&shared, e))
}

/// Import provider-scoped keys, then immediately refresh their balance.
/// OpenRouter imports also test Claude access so the table is useful without a
/// manual probe; that paid probe does not apply to direct DeepSeek keys.
#[tauri::command(rename_all = "camelCase")]
pub async fn keys_add_bulk(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    raw: String,
    provider: Option<KeyProvider>,
) -> Result<BulkImportResult, String> {
    let shared = shared.inner().clone();
    let provider = provider.unwrap_or_default();
    let mut result = shared
        .store
        .keys_add_bulk_for(&raw, provider)
        .map_err(|e| ui(&shared, e))?;
    // The pool size is part of `ServerStatus`, so an import changes it.
    emit_status(&app, &shared);

    // Neither check changes active/cooling/dead. A failed credits request
    // leaves a null balance; the Claude request records its own independent
    // unavailable state and diagnostic.
    if !result.added.is_empty() {
        let config = shared.settings();
        let http = orp_core::proxy::build_http_client().map_err(|e| ui(&shared, e))?;
        let include_claude = provider == KeyProvider::OpenRouter;
        let progress =
            EmitImportKeyObserver::new(app.clone(), provider, result.added.len(), include_claude);
        progress.start();
        let prober = Prober::new(
            shared.store.clone(),
            http,
            Arc::new(config),
            progress.clone(),
        );
        // Best-effort: import already succeeded; an upstream outage must not
        // roll the bulk result back into an error for the user.
        if let Ok(outcomes) = prober
            .refresh_credits_detailed(Some(result.added.as_slice()))
            .await
        {
            prune_unauthorized_imports(&shared.store, provider, &mut result, &outcomes)
                .map_err(|e| ui(&shared, e))?;
        }
        if include_claude {
            progress.start_claude();
            let _ = prober.probe_claude(Some(result.added.as_slice())).await;
        }
        progress.complete();
        emit_status(&app, &shared);
    }

    Ok(result)
}

/// Initial DeepSeek balance validation may remove only keys created by this
/// import and only when the upstream status is explicitly HTTP 401. Other
/// failures remain stored on the row so the user can retry them later.
fn prune_unauthorized_imports(
    store: &Store,
    provider: KeyProvider,
    result: &mut BulkImportResult,
    outcomes: &[CreditsRefreshOutcome],
) -> orp_core::Result<()> {
    if provider != KeyProvider::DeepSeek {
        return Ok(());
    }

    let imported: HashSet<String> = result.added.iter().cloned().collect();
    let unauthorized: Vec<String> = outcomes
        .iter()
        .filter(|outcome| {
            outcome.http_status == Some(401) && imported.contains(outcome.key.id.as_str())
        })
        .map(|outcome| outcome.key.id.clone())
        .collect();
    if unauthorized.is_empty() {
        return Ok(());
    }

    store.keys_delete(&unauthorized)?;
    let removed: HashSet<String> = unauthorized.iter().cloned().collect();
    result.added.retain(|id| !removed.contains(id));
    result.unauthorized_removed += unauthorized.len();
    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
pub fn keys_delete(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    ids: Vec<String>,
) -> Result<(), String> {
    shared.store.keys_delete(&ids).map_err(|e| ui(&shared, e))?;
    emit_status(&app, shared.inner());
    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
pub fn keys_set_enabled(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    id: String,
    enabled: bool,
) -> Result<ApiKey, String> {
    let key = shared
        .store
        .keys_set_enabled(&id, enabled)
        .map_err(|e| ui(&shared, e))?;
    let _ = app.emit(crate::events::EV_KEY_UPDATED, &key);
    emit_status(&app, shared.inner());
    Ok(key)
}

#[tauri::command(rename_all = "camelCase")]
pub fn keys_set_label(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    id: String,
    label: String,
) -> Result<ApiKey, String> {
    let key = shared
        .store
        .keys_set_label(&id, &label)
        .map_err(|e| ui(&shared, e))?;
    let _ = app.emit(crate::events::EV_KEY_UPDATED, &key);
    Ok(key)
}

/// Copy the **plaintext** key onto the system clipboard.
///
/// The secret never returns to the webview (CONTRACT.md §3.1): only a success
/// or a sentence-sized error crosses the IPC boundary.
#[tauri::command(rename_all = "camelCase")]
pub fn keys_copy(shared: State<'_, Arc<Shared>>, id: String) -> Result<(), String> {
    let lang = shared.settings().language;
    let secret = shared.store.key_secret(&id).map_err(|e| ui(&shared, e))?;
    write_clipboard(lang, secret)
}

/// Copy selected plaintext keys in caller-provided order, one key per line.
///
/// The joined text remains entirely in the Rust backend and is written in one
/// clipboard operation. No secret crosses back into the webview.
#[tauri::command(rename_all = "camelCase")]
pub fn keys_copy_bulk(shared: State<'_, Arc<Shared>>, ids: Vec<String>) -> Result<(), String> {
    if ids.is_empty() {
        return Ok(());
    }
    let lang = shared.settings().language;
    let secrets = shared.store.key_secrets(&ids).map_err(|e| ui(&shared, e))?;
    write_clipboard(lang, secrets.join("\n"))
}

fn write_clipboard(lang: Language, text: String) -> Result<(), String> {
    let mut clipboard = arboard::Clipboard::new()
        .map_err(|e| crate::i18n::t(lang, crate::i18n::M::ClipboardFailed(&e.to_string())))?;
    clipboard
        .set_text(text)
        .map_err(|e| crate::i18n::t(lang, crate::i18n::M::ClipboardFailed(&e.to_string())))?;
    Ok(())
}

/// Refresh provider balances without changing pool health or spending a Claude
/// model request. Omitted ids means every key; an empty list means none.
#[tauri::command(rename_all = "camelCase")]
pub async fn keys_refresh_credits(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    ids: Option<Vec<String>>,
) -> Result<Vec<ApiKey>, String> {
    let shared = shared.inner().clone();
    let config = shared.settings();
    let http = orp_core::proxy::build_http_client().map_err(|e| ui(&shared, e))?;
    let prober = Prober::new(
        shared.store.clone(),
        http,
        Arc::new(config),
        EmitKeyObserver::new(app),
    );

    prober
        .refresh_credits(ids.as_deref())
        .await
        .map_err(|e| ui(&shared, e))
}

/// `ids` omitted means every key; **`[]` means none** (CONTRACT.md §3.2).
///
/// Those must not collapse. `Option<Vec<_>>` keeps them apart in serde — absent
/// is `None`, `[]` is `Some(vec![])` — which is why this is not an
/// `Option<ErrorKind>`-style trap. A user who selects nothing and clicks "probe
/// selected" must not probe their whole pool.
#[tauri::command(rename_all = "camelCase")]
pub async fn keys_probe(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    ids: Option<Vec<String>>,
) -> Result<Vec<ApiKey>, String> {
    let shared = shared.inner().clone();
    let config = shared.settings();

    // A client of its own rather than the server's: probing must work while the
    // proxy is stopped, which is exactly when a user is trying to work out why.
    // Built by `orp-core` so the timeout and redirect policy stay in one place —
    // a second copy here would drift from §2.2's no-redirect rule silently.
    let http = orp_core::proxy::build_http_client().map_err(|e| ui(&shared, e))?;
    let prober = Prober::new(
        shared.store.clone(),
        http,
        Arc::new(config),
        EmitKeyObserver::new(app.clone()),
    );

    let updated = prober
        .probe(ids.as_deref())
        .await
        .map_err(|e| ui(&shared, e))?;
    emit_status(&app, &shared);
    Ok(updated)
}

// ── settings ────────────────────────────────────────────────────────────────

#[tauri::command]
pub fn settings_get(shared: State<'_, Arc<Shared>>) -> Result<Config, String> {
    Ok(shared.settings())
}

/// Fetch the upstream catalogue for the settings picker. No pool secret is
/// returned or attached; OpenRouter exposes this endpoint as public metadata.
#[tauri::command]
pub async fn models_list(shared: State<'_, Arc<Shared>>) -> Result<Vec<OpenRouterModel>, String> {
    let shared = shared.inner().clone();
    let config = shared.settings();
    let http = orp_core::proxy::build_http_client().map_err(|e| ui(&shared, e))?;
    let prober = Prober::new(
        shared.store.clone(),
        http,
        Arc::new(config),
        Arc::new(TracingKeyObserver),
    );
    prober.list_models().await.map_err(|e| ui(&shared, e))
}

/// Takes `{ patch: Partial<Settings> }` rather than the partial itself.
///
/// CONTRACT.md §3.2 originally described the payload *as* the partial. That
/// shape does not survive Tauri's calling convention: the invoke payload's keys
/// map to a command's **parameter names**, so a bare partial would need one Rust
/// parameter per setting — impossible for an object whose keys are unknown at
/// compile time. v3.8 records the wrapper and why.
#[tauri::command(rename_all = "camelCase")]
pub async fn settings_update(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    patch: serde_json::Value,
) -> Result<Config, String> {
    let shared = shared.inner().clone();
    let current = shared.settings();
    let next = crate::settings::apply_patch(&current, &patch)?;
    crate::settings::save(&shared.data_dir, &next)?;
    *shared.settings.lock().unwrap() = next.clone();

    // These values are captured in the server's immutable AppState, so restart
    // a running proxy to make either change effective immediately. Doing this
    // silently is the least surprising behaviour: the user changed the port or
    // access key in order to use it now, not after the next app launch.
    let server_identity_changed = next.port != current.port
        || next.proxy_api_key != current.proxy_api_key
        || next.upstream_base != current.upstream_base
        || next.deepseek_upstream_base != current.deepseek_upstream_base;
    if server_identity_changed && shared.server.lock().await.is_some() {
        stop(&shared).await;
        start(&app, shared.clone()).await?;
    }

    // The tray lives outside the webview, so it does not re-render with the UI.
    if next.language != current.language {
        crate::relabel_tray(&app, next.language);
    }

    // The close button already hides the window without stopping the proxy.
    // Dock visibility follows both this preference and the window state.
    if next.hide_dock_icon != current.hide_dock_icon {
        crate::sync_dock_visibility(&app);
    }

    // `launchAtLogin` is a real OS integration now, not just a stored flag.
    // Best-effort: a failure to register the login item must not fail the
    // settings save the user already committed to.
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

/// `before` is the previous page's `nextBefore`, passed back verbatim. Opaque:
/// never construct or parse one (CONTRACT.md §3.2).
#[tauri::command(rename_all = "camelCase")]
pub fn logs_list(
    shared: State<'_, Arc<Shared>>,
    limit: usize,
    before: Option<String>,
    endpoint: Option<String>,
    error_kind: Option<ErrorKindFilter>,
    only_errors: Option<bool>,
) -> Result<LogsListResult, String> {
    let page = shared
        .store
        .logs_list(&LogQuery {
            limit,
            before,
            endpoint,
            error_kind,
            only_errors: only_errors.unwrap_or(false),
        })
        .map_err(|e| ui(&shared, e))?;

    Ok(LogsListResult {
        items: page.items,
        total: page.total,
        next_before: page.next_before,
    })
}

#[tauri::command(rename_all = "camelCase")]
pub fn usage_summary(
    shared: State<'_, Arc<Shared>>,
    range_from: DateTime<Utc>,
    range_to: DateTime<Utc>,
) -> Result<UsageSummary, String> {
    shared
        .store
        .usage_summary(range_from, range_to)
        .map_err(|e| ui(&shared, e))
}

// ── shared helpers ──────────────────────────────────────────────────────────

/// `ServerStatus` carries the key counts, so anything that changes the pool has
/// to re-emit it or the dashboard goes stale. Fire-and-forget: a lost status
/// event is corrected by the next one, and `server_status` is polled anyway.
fn emit_status(app: &AppHandle, shared: &Arc<Shared>) {
    let app = app.clone();
    let shared = shared.clone();
    tauri::async_runtime::spawn(async move {
        let status = shared.status().await;
        let _ = app.emit(EV_SERVER_STATUS, &status);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deepseek_import_prunes_only_new_keys_with_an_explicit_401() {
        let store = Store::open_in_memory().unwrap();
        let existing_id = store
            .keys_add_bulk_for("sk-existing1234", KeyProvider::DeepSeek)
            .unwrap()
            .added[0]
            .clone();
        let mut result = store
            .keys_add_bulk_for(
                "sk-newunauthorized1234\nsk-newratelimited1234",
                KeyProvider::DeepSeek,
            )
            .unwrap();
        let unauthorized_id = result.added[0].clone();
        let rate_limited_id = result.added[1].clone();
        let outcomes = vec![
            CreditsRefreshOutcome {
                key: store.key_by_id(&unauthorized_id).unwrap(),
                http_status: Some(401),
            },
            CreditsRefreshOutcome {
                key: store.key_by_id(&rate_limited_id).unwrap(),
                http_status: Some(429),
            },
            CreditsRefreshOutcome {
                key: store.key_by_id(&existing_id).unwrap(),
                http_status: Some(401),
            },
        ];

        prune_unauthorized_imports(&store, KeyProvider::OpenRouter, &mut result, &outcomes)
            .unwrap();
        assert_eq!(result.added.len(), 2);
        assert_eq!(result.unauthorized_removed, 0);
        assert!(store.key_by_id(&unauthorized_id).is_ok());

        prune_unauthorized_imports(&store, KeyProvider::DeepSeek, &mut result, &outcomes).unwrap();

        assert_eq!(result.added, vec![rate_limited_id.clone()]);
        assert_eq!(result.unauthorized_removed, 1);
        assert!(store.key_by_id(&unauthorized_id).is_err());
        assert!(store.key_by_id(&rate_limited_id).is_ok());
        assert!(store.key_by_id(&existing_id).is_ok());
    }
}
