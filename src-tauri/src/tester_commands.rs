//! Endpoint Lab Tauri IPC commands (`CONTRACT.md` §3.4.2).
//!
//! All blocking SQLite and clipboard operations execute on
//! `tokio::task::spawn_blocking`. Plaintext secrets for saved presets are
//! resolved exclusively on the Rust side and never returned over IPC.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use orp_core::store::{InsertProbeRunInput, SaveEndpointPresetInput, Store};
use orp_core::tester::{
    chat_stream, detect_endpoint, extract_host, parse_endpoint_input, peek_clipboard_text,
    run_probe_batch, BalanceSnapshot, BatchProbeOptions, CapabilityKey, CatalogModel, ChatMessage,
    ChatStreamEvent, ChatStreamRequest, DetectEndpointRequest, DetectedEndpoint, EndpointAuth,
    EndpointPresetSummary, ModelsCatalogMeta, ModelsCatalogRecommendations, ParsedEndpointInput,
    ProbeErrorCategory, ProbeHistoryPage, ProbeHistoryQuery, ProbeModelResult, ProbeModelStatus,
    ProbeProfile, ProbeRunDetail, ProbeRunSummary, ProtocolKind, ReasoningEffort, SecretString,
    TesterClipboardPeek, TesterProbeModelsResult,
};
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tokio::sync::watch;
use uuid::Uuid;

use crate::events::EmitTesterProbeProgressObserver;
use crate::state::Shared;

const DEFAULT_PROBE_CONCURRENCY: usize = 3;

fn default_probe_concurrency() -> usize {
    DEFAULT_PROBE_CONCURRENCY
}

fn default_probe_language() -> String {
    "en".to_string()
}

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

/// Resolve the credential for a request that will be sent to `target_base_url`.
/// A saved preset's key is only released for that preset's own host.
async fn resolve_auth(
    shared: &Arc<Shared>,
    auth: EndpointAuth,
    target_base_url: &str,
) -> Result<Option<SecretString>, String> {
    match auth {
        EndpointAuth::None => Ok(None),
        EndpointAuth::Ephemeral { api_key } => {
            let trimmed = api_key.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(SecretString::new(trimmed)))
            }
        }
        EndpointAuth::Preset { preset_id } => {
            let s = shared.clone();
            let target = target_base_url.to_string();
            run_blocking(shared, move || {
                s.store
                    .get_endpoint_preset_secret_for(&preset_id, &target)
                    .map_err(|e| ui(&s, e))
            })
            .await
        }
        EndpointAuth::HistoryRun { run_id } => {
            let s = shared.clone();
            let target = target_base_url.to_string();
            run_blocking(shared, move || {
                s.store
                    .get_probe_run_secret_for(&run_id, &target)
                    .map_err(|e| ui(&s, e))
            })
            .await
        }
    }
}

fn register_run_in(
    runs: &Mutex<HashMap<String, watch::Sender<bool>>>,
    run_id: &str,
) -> watch::Receiver<bool> {
    let (tx, rx) = watch::channel(false);
    runs.lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(run_id.to_string(), tx);
    rx
}

fn cancel_run_in(runs: &Mutex<HashMap<String, watch::Sender<bool>>>, run_id: &str) -> bool {
    let entry = runs
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .remove(run_id);
    if let Some(tx) = entry {
        let _ = tx.send(true);
        true
    } else {
        false
    }
}

fn remove_run_in(runs: &Mutex<HashMap<String, watch::Sender<bool>>>, run_id: &str) {
    runs.lock()
        .unwrap_or_else(|p| p.into_inner())
        .remove(run_id);
}

/// Cancels all active Endpoint Lab runs on application shutdown.
pub(crate) fn cancel_all_runs(shared: &Shared) {
    let drained: Vec<watch::Sender<bool>> = shared
        .tester_runs
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .drain()
        .map(|(_, tx)| tx)
        .collect();
    for tx in drained {
        let _ = tx.send(true);
    }
}

/// RAII guard that removes a `runId` from `Shared::tester_runs` on drop
/// (normal completion, early return, cancellation, or panic).
struct RunCleanupGuard {
    shared: Arc<Shared>,
    run_id: String,
}

impl RunCleanupGuard {
    fn register(shared: Arc<Shared>, run_id: String) -> (Self, watch::Receiver<bool>) {
        let rx = register_run_in(&shared.tester_runs, &run_id);
        (Self { shared, run_id }, rx)
    }
}

impl Drop for RunCleanupGuard {
    fn drop(&mut self) {
        remove_run_in(&self.shared.tester_runs, &self.run_id);
    }
}

fn empty_clipboard_peek() -> TesterClipboardPeek {
    TesterClipboardPeek {
        detected: false,
        host: None,
        key_count: 0,
        vendor_hint: None,
        protocol_hint: None,
    }
}

// ── Command Input / Output DTOs ─────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TesterParseInputInput {
    pub text: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TesterDetectEndpointInput {
    pub base_url: String,
    #[serde(default)]
    pub raw_url_mode: bool,
    pub auth: EndpointAuth,
    #[serde(default)]
    pub protocol_hint: Option<ProtocolKind>,
    #[serde(default)]
    pub vendor_hint: Option<String>,
    #[serde(default)]
    pub candidate_models: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TesterProbeModelsInput {
    pub base_url: String,
    #[serde(default)]
    pub raw_url_mode: bool,
    pub auth: EndpointAuth,
    pub protocol: ProtocolKind,
    pub models: Vec<String>,
    pub profile: ProbeProfile,
    #[serde(default)]
    pub custom_prompt: Option<String>,
    #[serde(default = "default_probe_concurrency")]
    pub concurrency: usize,
    #[serde(default = "default_probe_language")]
    pub language: String,
    #[serde(default)]
    pub active_capabilities: Vec<CapabilityKey>,
    #[serde(default)]
    pub preset_id: Option<String>,
    #[serde(default)]
    pub vendor_hint: Option<String>,
    #[serde(default)]
    pub save_history: bool,
    /// Balance the Lab showed when the run started; recorded with the history.
    #[serde(default)]
    pub balance: Option<BalanceSnapshot>,
    /// Client-generated run id, so the UI can filter `tester:probe-progress`
    /// events from the very first one. Ignored unless it is non-empty, at
    /// most 64 chars, and only `[A-Za-z0-9-]`; a server id is minted instead.
    #[serde(default)]
    pub run_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TesterCancelProbeInput {
    pub run_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TesterCancelProbeResult {
    pub cancelled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TesterChatStreamInput {
    pub base_url: String,
    #[serde(default)]
    pub raw_url_mode: bool,
    pub auth: EndpointAuth,
    pub protocol: ProtocolKind,
    pub model: String,
    pub messages: Vec<ChatMessage>,
    #[serde(default)]
    pub temperature: Option<f64>,
    #[serde(default)]
    pub max_tokens: Option<u32>,
    #[serde(default)]
    pub enable_reasoning: bool,
    #[serde(default)]
    pub reasoning_effort: Option<ReasoningEffort>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TesterChatStreamResult {
    pub run_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TesterCopyReportInput {
    pub report_masked: String,
    #[serde(default)]
    pub report_template_with_key_placeholder: Option<String>,
    #[serde(default)]
    pub include_full_key: bool,
    pub auth: EndpointAuth,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OkResult {
    pub ok: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TesterPresetSaveInput {
    #[serde(default)]
    pub id: Option<String>,
    pub label: String,
    pub base_url: String,
    #[serde(default)]
    pub raw_url_mode: bool,
    #[serde(default)]
    pub protocol_hint: Option<ProtocolKind>,
    #[serde(default)]
    pub vendor_hint: Option<String>,
    pub auth: EndpointAuth,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TesterIdInput {
    pub id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TesterHistoryListInput {
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TesterHistorySetPinnedInput {
    pub id: String,
    pub pinned: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TesterHistoryClearInput {
    #[serde(default)]
    pub include_pinned: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TesterHistoryClearResult {
    pub deleted: usize,
}

// ── Pure helpers (unit-testable without a WebView or OS clipboard) ──────────

fn assemble_report_text(store: &Store, input: &TesterCopyReportInput) -> orp_core::Result<String> {
    if !input.include_full_key {
        return Ok(input.report_masked.clone());
    }
    let Some(template) = input
        .report_template_with_key_placeholder
        .as_deref()
        .filter(|s| !s.is_empty())
    else {
        return Ok(input.report_masked.clone());
    };

    let secret = input.auth.resolve(
        |preset_id| store.get_endpoint_preset_secret(preset_id),
        |run_id| store.get_probe_run_secret(run_id),
    )?;
    match secret {
        Some(secret) => Ok(template.replace("{{API_KEY}}", secret.expose())),
        None => Ok(input.report_masked.clone()),
    }
}

fn build_probe_history_summary_json(results: &[ProbeModelResult]) -> String {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct CompactModelSummary<'a> {
        model_id: &'a str,
        protocol: ProtocolKind,
        status: ProbeModelStatus,
        ttft_ms: Option<u64>,
        total_ms: u64,
        tokens_per_sec: Option<f64>,
        http_status: Option<u16>,
        error_category: Option<orp_core::tester::ProbeErrorCategory>,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct SummaryDoc<'a> {
        models: Vec<&'a str>,
        results: Vec<CompactModelSummary<'a>>,
    }

    let doc = SummaryDoc {
        models: results.iter().map(|r| r.model_id.as_str()).collect(),
        results: results
            .iter()
            .map(|r| CompactModelSummary {
                model_id: r.model_id.as_str(),
                protocol: r.protocol,
                status: r.status,
                ttft_ms: r.ttft_ms,
                total_ms: r.total_ms,
                tokens_per_sec: r.tokens_per_sec,
                http_status: r.http_status,
                error_category: r.error_category,
            })
            .collect(),
    };

    serde_json::to_string(&doc).unwrap_or_else(|_| "{}".to_string())
}

// ── Tauri Commands ──────────────────────────────────────────────────────────

#[tauri::command(rename_all = "camelCase")]
pub fn tester_parse_input(input: TesterParseInputInput) -> Result<ParsedEndpointInput, String> {
    Ok(parse_endpoint_input(&input.text))
}

#[tauri::command(rename_all = "camelCase")]
pub async fn tester_detect_endpoint(
    shared: State<'_, Arc<Shared>>,
    input: TesterDetectEndpointInput,
) -> Result<DetectedEndpoint, String> {
    let s = shared.inner().clone();
    let secret = resolve_auth(&s, input.auth, &input.base_url).await?;

    detect_endpoint(
        &s.tester_http,
        DetectEndpointRequest {
            base_url: input.base_url,
            raw_url_mode: input.raw_url_mode,
            secret,
            protocol_hint: input.protocol_hint,
            vendor_hint: input.vendor_hint,
            candidate_models: input.candidate_models,
        },
    )
    .await
    .map_err(|e| ui(&s, e))
}

#[tauri::command(rename_all = "camelCase")]
pub async fn tester_probe_models(
    app: AppHandle,
    shared: State<'_, Arc<Shared>>,
    input: TesterProbeModelsInput,
) -> Result<TesterProbeModelsResult, String> {
    let s = shared.inner().clone();
    let preset_id_from_auth = match &input.auth {
        EndpointAuth::Preset { preset_id } => Some(preset_id.clone()),
        _ => None,
    };
    let run_id = input
        .run_id
        .as_deref()
        .map(str::trim)
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 64
                && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        .map(str::to_owned)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    // Register before resolving auth, so a cancel sent with the client's
    // `runId` during that await is not lost.
    let (guard, cancel_rx) = RunCleanupGuard::register(s.clone(), run_id.clone());
    let secret = resolve_auth(&s, input.auth, &input.base_url).await?;
    let key_masked = secret.as_ref().map(SecretString::masked);
    let history_api_key = secret.clone();
    let custom_prompt = input
        .custom_prompt
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(str::to_owned);
    let concurrency = input.concurrency.clamp(1, 8);
    let started_at = chrono::Utc::now();
    let started = std::time::Instant::now();

    let results = run_probe_batch(
        &s.tester_http,
        BatchProbeOptions {
            run_id: run_id.clone(),
            base_url: input.base_url.clone(),
            raw_url_mode: input.raw_url_mode,
            secret,
            protocol: input.protocol,
            models: input.models,
            profile: input.profile,
            custom_prompt: custom_prompt.clone(),
            concurrency,
            language: input.language.clone(),
            active_capabilities: input.active_capabilities.clone(),
        },
        cancel_rx,
        EmitTesterProbeProgressObserver::new(app),
    )
    .await;
    let duration_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;

    drop(guard);

    let history_id = if input.save_history {
        let base_url = input.base_url.trim().to_string();
        let host = extract_host(&base_url).unwrap_or_else(|| base_url.clone());
        let models_total = results.len();
        let models_passed = results
            .iter()
            .filter(|r| r.status == ProbeModelStatus::Passed)
            .count();
        let models_failed = results
            .iter()
            .filter(|r| r.status == ProbeModelStatus::Failed)
            .count();
        let summary_json = build_probe_history_summary_json(&results);
        let insert_input = InsertProbeRunInput {
            preset_id: input.preset_id.or(preset_id_from_auth),
            host,
            base_url,
            protocol: input.protocol,
            vendor_hint: input.vendor_hint,
            api_key: history_api_key,
            key_masked,
            models_total,
            models_passed,
            models_failed,
            summary_json,
            profile: Some(input.profile),
            custom_prompt: if input.profile == ProbeProfile::Custom {
                custom_prompt
            } else {
                None
            },
            language: Some(input.language),
            concurrency: Some(concurrency),
            active_capabilities: input.active_capabilities,
            raw_url_mode: input.raw_url_mode,
            started_at: Some(started_at),
            duration_ms: Some(duration_ms),
            cancelled: results
                .iter()
                .any(|r| r.error_category == Some(ProbeErrorCategory::Cancelled)),
            balance: input.balance,
            results: results.clone(),
        };
        let store_shared = s.clone();
        match run_blocking(&s, move || {
            store_shared
                .store
                .insert_probe_run(insert_input)
                .map_err(|e| ui(&store_shared, e))
        })
        .await
        {
            Ok(saved) => Some(saved.id),
            Err(err) => {
                tracing::warn!(error = %err, "failed to persist Endpoint Lab probe run history");
                None
            }
        }
    } else {
        None
    };

    Ok(TesterProbeModelsResult {
        run_id,
        results,
        history_id,
    })
}

#[tauri::command(rename_all = "camelCase")]
pub fn tester_cancel_probe(
    shared: State<'_, Arc<Shared>>,
    input: TesterCancelProbeInput,
) -> Result<TesterCancelProbeResult, String> {
    let cancelled = cancel_run_in(&shared.tester_runs, &input.run_id);
    Ok(TesterCancelProbeResult { cancelled })
}

#[tauri::command(rename_all = "camelCase")]
pub async fn tester_chat_stream(
    shared: State<'_, Arc<Shared>>,
    input: TesterChatStreamInput,
    on_event: Channel<ChatStreamEvent>,
) -> Result<TesterChatStreamResult, String> {
    let s = shared.inner().clone();
    let secret = resolve_auth(&s, input.auth, &input.base_url).await?;

    let run_id = Uuid::new_v4().to_string();
    let (guard, cancel_rx) = RunCleanupGuard::register(s.clone(), run_id.clone());
    let http = s.tester_http.clone();

    let req = ChatStreamRequest {
        base_url: input.base_url,
        raw_url_mode: input.raw_url_mode,
        secret,
        protocol: input.protocol,
        model: input.model,
        messages: input.messages,
        temperature: input.temperature,
        max_tokens: input.max_tokens,
        enable_reasoning: input.enable_reasoning,
        reasoning_effort: input.reasoning_effort,
    };

    tauri::async_runtime::spawn(async move {
        let _guard = guard;
        chat_stream(&http, req, cancel_rx, move |event| {
            let _ = on_event.send(event);
        })
        .await;
    });

    Ok(TesterChatStreamResult { run_id })
}

#[tauri::command]
pub async fn tester_peek_clipboard() -> Result<TesterClipboardPeek, String> {
    let peek = tokio::task::spawn_blocking(|| {
        let Ok(mut clipboard) = arboard::Clipboard::new() else {
            return empty_clipboard_peek();
        };
        let Ok(text) = clipboard.get_text() else {
            return empty_clipboard_peek();
        };
        peek_clipboard_text(&text)
    })
    .await
    .unwrap_or_else(|_| empty_clipboard_peek());
    Ok(peek)
}

#[tauri::command]
pub async fn tester_consume_clipboard() -> Result<Option<ParsedEndpointInput>, String> {
    let parsed = tokio::task::spawn_blocking(|| {
        let Ok(mut clipboard) = arboard::Clipboard::new() else {
            return None;
        };
        let Ok(text) = clipboard.get_text() else {
            return None;
        };
        let parsed = parse_endpoint_input(&text);
        if parsed.base_url.is_none() && parsed.api_keys.is_empty() {
            None
        } else {
            Some(parsed)
        }
    })
    .await
    .unwrap_or(None);
    Ok(parsed)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn tester_copy_report(
    shared: State<'_, Arc<Shared>>,
    input: TesterCopyReportInput,
) -> Result<OkResult, String> {
    let s = shared.inner().clone();
    run_blocking(&s, {
        let s = s.clone();
        move || {
            let lang = s.settings().language;
            let final_text = assemble_report_text(&s.store, &input).map_err(|e| ui(&s, e))?;
            crate::commands::write_clipboard(lang, final_text)?;
            Ok(OkResult { ok: true })
        }
    })
    .await
}

#[tauri::command]
pub async fn tester_presets_list(
    shared: State<'_, Arc<Shared>>,
) -> Result<Vec<EndpointPresetSummary>, String> {
    let s = shared.inner().clone();
    run_blocking(&s, {
        let s = s.clone();
        move || s.store.list_endpoint_presets().map_err(|e| ui(&s, e))
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn tester_presets_save(
    shared: State<'_, Arc<Shared>>,
    input: TesterPresetSaveInput,
) -> Result<EndpointPresetSummary, String> {
    let s = shared.inner().clone();
    run_blocking(&s, {
        let s = s.clone();
        move || {
            s.store
                .save_endpoint_preset(SaveEndpointPresetInput {
                    id: input.id,
                    label: input.label,
                    base_url: input.base_url,
                    raw_url_mode: input.raw_url_mode,
                    protocol_hint: input.protocol_hint,
                    vendor_hint: input.vendor_hint,
                    auth: input.auth,
                })
                .map_err(|e| ui(&s, e))
        }
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn tester_presets_delete(
    shared: State<'_, Arc<Shared>>,
    input: TesterIdInput,
) -> Result<OkResult, String> {
    let s = shared.inner().clone();
    run_blocking(&s, {
        let s = s.clone();
        move || {
            s.store
                .delete_endpoint_preset(&input.id)
                .map_err(|e| ui(&s, e))?;
            Ok(OkResult { ok: true })
        }
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn tester_history_list(
    shared: State<'_, Arc<Shared>>,
    input: TesterHistoryListInput,
) -> Result<Vec<ProbeRunSummary>, String> {
    let s = shared.inner().clone();
    run_blocking(&s, {
        let s = s.clone();
        move || s.store.list_probe_runs(input.limit).map_err(|e| ui(&s, e))
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn tester_history_delete(
    shared: State<'_, Arc<Shared>>,
    input: TesterIdInput,
) -> Result<OkResult, String> {
    let s = shared.inner().clone();
    run_blocking(&s, {
        let s = s.clone();
        move || {
            s.store.delete_probe_run(&input.id).map_err(|e| ui(&s, e))?;
            Ok(OkResult { ok: true })
        }
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn tester_history_query(
    shared: State<'_, Arc<Shared>>,
    input: ProbeHistoryQuery,
) -> Result<ProbeHistoryPage, String> {
    let s = shared.inner().clone();
    run_blocking(&s, {
        let s = s.clone();
        move || s.store.query_probe_runs(&input).map_err(|e| ui(&s, e))
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn tester_history_get(
    shared: State<'_, Arc<Shared>>,
    input: TesterIdInput,
) -> Result<Option<ProbeRunDetail>, String> {
    let s = shared.inner().clone();
    run_blocking(&s, {
        let s = s.clone();
        move || {
            s.store
                .get_probe_run_detail(&input.id)
                .map_err(|e| ui(&s, e))
        }
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn tester_history_set_pinned(
    shared: State<'_, Arc<Shared>>,
    input: TesterHistorySetPinnedInput,
) -> Result<OkResult, String> {
    let s = shared.inner().clone();
    run_blocking(&s, {
        let s = s.clone();
        move || {
            let ok = s
                .store
                .set_probe_run_pinned(&input.id, input.pinned)
                .map_err(|e| ui(&s, e))?;
            Ok(OkResult { ok })
        }
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn tester_history_clear(
    shared: State<'_, Arc<Shared>>,
    input: TesterHistoryClearInput,
) -> Result<TesterHistoryClearResult, String> {
    let s = shared.inner().clone();
    run_blocking(&s, {
        let s = s.clone();
        move || {
            let deleted = s
                .store
                .clear_probe_runs(input.include_pinned)
                .map_err(|e| ui(&s, e))?;
            Ok(TesterHistoryClearResult { deleted })
        }
    })
    .await
}

// ── models.dev Catalog Commands ─────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TesterModelsCatalogRecommendInput {
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub vendor_hint: Option<String>,
    pub protocol: ProtocolKind,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TesterModelsCatalogSearchInput {
    pub query: String,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub vendor_hint: Option<String>,
    #[serde(default)]
    pub protocol: Option<ProtocolKind>,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TesterModelsCatalogLookupInput {
    pub model_id: String,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub vendor_hint: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TesterModelsCatalogRefreshInput {
    #[serde(default)]
    pub force: bool,
}

#[tauri::command(rename_all = "camelCase")]
pub async fn tester_models_catalog_recommend(
    shared: State<'_, Arc<Shared>>,
    input: TesterModelsCatalogRecommendInput,
) -> Result<ModelsCatalogRecommendations, String> {
    let catalog = shared.models_catalog.current();
    Ok(catalog.recommend(
        input.base_url.as_deref(),
        input.vendor_hint.as_deref(),
        input.protocol,
        input.limit.unwrap_or(5),
    ))
}

#[tauri::command(rename_all = "camelCase")]
pub async fn tester_models_catalog_search(
    shared: State<'_, Arc<Shared>>,
    input: TesterModelsCatalogSearchInput,
) -> Result<Vec<CatalogModel>, String> {
    let catalog = shared.models_catalog.current();
    Ok(catalog.search(
        &input.query,
        input.base_url.as_deref(),
        input.vendor_hint.as_deref(),
        input.protocol,
        input.limit.unwrap_or(10),
    ))
}

#[tauri::command(rename_all = "camelCase")]
pub async fn tester_models_catalog_lookup(
    shared: State<'_, Arc<Shared>>,
    input: TesterModelsCatalogLookupInput,
) -> Result<Option<CatalogModel>, String> {
    let catalog = shared.models_catalog.current();
    Ok(catalog
        .lookup(
            &input.model_id,
            input.base_url.as_deref(),
            input.vendor_hint.as_deref(),
        )
        .cloned())
}

#[tauri::command(rename_all = "camelCase")]
pub async fn tester_models_catalog_refresh(
    shared: State<'_, Arc<Shared>>,
    input: Option<TesterModelsCatalogRefreshInput>,
) -> Result<ModelsCatalogMeta, String> {
    let force = input.map(|i| i.force).unwrap_or(true);
    shared
        .models_catalog
        .refresh(&shared.probe_http, force)
        .await
        .map_err(|e| ui(&shared, orp_core::Error::Other(e)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::UiNavigatePayload;
    use orp_core::proxy::KeyObserver;
    use orp_core::types::{ApiKey, KeyProvider};
    use orp_core::Config;

    struct NoopKeyObserver;

    impl KeyObserver for NoopKeyObserver {
        fn on_key_updated(&self, _key: ApiKey) {}
    }

    fn temp_shared() -> Arc<Shared> {
        let dir = std::env::temp_dir().join(format!("keypool-tester-bridge-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(dir.join("orp.sqlite")).unwrap();
        Arc::new(
            Shared::new(dir, store, Config::default(), Arc::new(NoopKeyObserver))
                .expect("Shared::new must succeed in tests"),
        )
    }

    #[test]
    fn copy_report_substitutes_preset_secret_only_when_requested() {
        let shared = temp_shared();
        let saved = shared
            .store
            .save_endpoint_preset(SaveEndpointPresetInput {
                id: None,
                label: "Staging Relay".into(),
                base_url: "https://relay.example.com/v1".into(),
                raw_url_mode: false,
                protocol_hint: Some(ProtocolKind::OpenAiChat),
                vendor_hint: Some("New API".into()),
                auth: EndpointAuth::Ephemeral {
                    api_key: "sk-preset-top-secret-9999".into(),
                },
            })
            .unwrap();

        let masked_only = assemble_report_text(
            &shared.store,
            &TesterCopyReportInput {
                report_masked: "Key: sk-pres...9999".into(),
                report_template_with_key_placeholder: Some("Key: {{API_KEY}}".into()),
                include_full_key: false,
                auth: EndpointAuth::Preset {
                    preset_id: saved.id.clone(),
                },
            },
        )
        .unwrap();
        assert_eq!(masked_only, "Key: sk-pres...9999");

        let with_preset_key = assemble_report_text(
            &shared.store,
            &TesterCopyReportInput {
                report_masked: "Key: sk-pres...9999".into(),
                report_template_with_key_placeholder: Some(
                    "URL: https://relay.example.com/v1\nKey: {{API_KEY}}".into(),
                ),
                include_full_key: true,
                auth: EndpointAuth::Preset {
                    preset_id: saved.id.clone(),
                },
            },
        )
        .unwrap();
        assert_eq!(
            with_preset_key,
            "URL: https://relay.example.com/v1\nKey: sk-preset-top-secret-9999"
        );

        let fallback_none_auth = assemble_report_text(
            &shared.store,
            &TesterCopyReportInput {
                report_masked: "Key: (none)".into(),
                report_template_with_key_placeholder: Some("Key: {{API_KEY}}".into()),
                include_full_key: true,
                auth: EndpointAuth::None,
            },
        )
        .unwrap();
        assert_eq!(fallback_none_auth, "Key: (none)");

        // HistoryRun auth resolves its saved secret inside Rust without exposing plaintext over IPC.
        let run = shared
            .store
            .insert_probe_run(InsertProbeRunInput {
                api_key: Some(SecretString::new("sk-history-secret-8888")),
                ..InsertProbeRunInput::basic(
                    "relay.example.com",
                    "https://relay.example.com/v1",
                    ProtocolKind::OpenAiChat,
                )
            })
            .unwrap();
        let with_history_key = assemble_report_text(
            &shared.store,
            &TesterCopyReportInput {
                report_masked: "Key: sk-hist...8888".into(),
                report_template_with_key_placeholder: Some(
                    "URL: https://relay.example.com/v1\nKey: {{API_KEY}}".into(),
                ),
                include_full_key: true,
                auth: EndpointAuth::HistoryRun { run_id: run.id },
            },
        )
        .unwrap();
        assert_eq!(
            with_history_key,
            "URL: https://relay.example.com/v1\nKey: sk-history-secret-8888"
        );
    }

    #[test]
    fn tester_runs_cancel_and_raii_guard_cleanup_on_drop_and_panic() {
        let shared = temp_shared();

        // 1. Active cancel triggers watch receiver and removes entry.
        let (guard, rx) = RunCleanupGuard::register(shared.clone(), "run-cancel".into());
        assert!(!*rx.borrow());
        assert!(cancel_run_in(&shared.tester_runs, "run-cancel"));
        assert!(*rx.borrow());
        // Second cancel returns false.
        assert!(!cancel_run_in(&shared.tester_runs, "run-cancel"));
        drop(guard);
        assert!(shared.tester_runs.lock().unwrap().is_empty());

        // 2. Normal drop removes uncancelled entry.
        {
            let (_guard, rx2) = RunCleanupGuard::register(shared.clone(), "run-normal".into());
            assert!(shared
                .tester_runs
                .lock()
                .unwrap()
                .contains_key("run-normal"));
            assert!(!*rx2.borrow());
        }
        assert!(shared.tester_runs.lock().unwrap().is_empty());

        // 3. Panic unwind still removes entry via RAII Drop.
        let shared_for_panic = shared.clone();
        let panic_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let (_guard, _rx) = RunCleanupGuard::register(shared_for_panic, "run-panic".into());
            panic!("simulated probe task panic");
        }));
        assert!(panic_res.is_err());
        assert!(shared.tester_runs.lock().unwrap().is_empty());
    }

    #[test]
    fn ui_navigate_payload_serializes_and_deserializes_with_optional_action() {
        let full = UiNavigatePayload {
            screen: Some("lab".into()),
            provider: Some(KeyProvider::OpenRouter),
            action: Some("consumeClipboard".into()),
        };
        let value = serde_json::to_value(&full).unwrap();
        assert_eq!(value["screen"], "lab");
        assert_eq!(value["provider"], "openRouter");
        assert_eq!(value["action"], "consumeClipboard");

        let minimal = UiNavigatePayload {
            screen: Some("settings".into()),
            provider: None,
            action: None,
        };
        let min_value = serde_json::to_value(&minimal).unwrap();
        assert_eq!(min_value["screen"], "settings");
        assert!(min_value.get("provider").is_none());
        assert!(min_value.get("action").is_none());

        let decoded: UiNavigatePayload = serde_json::from_str(r#"{"screen":"keys"}"#).unwrap();
        assert_eq!(
            decoded,
            UiNavigatePayload {
                screen: Some("keys".into()),
                provider: None,
                action: None,
            }
        );
    }
}
