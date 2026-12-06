//! Concurrent batch probe runner with bounded concurrency (`1..=8`), adaptive
//! HTTP 429 throttling (dropping to concurrency 1 + honoring `Retry-After`
//! capped at 5s), immediate stream cancellation via `watch::Receiver<bool>`,
//! and per-model progress callbacks (`CONTRACT.md` §3.4.2 & §3.4.3).

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::{watch, Mutex, Semaphore};

use super::active_probes::run_active_probes;
use super::protocols::{probe_model, ProbeModelRequest};
use super::{
    CapabilityKey, ProbeErrorCategory, ProbeModelResult, ProbeModelStatus, ProbeProfile,
    ProtocolKind, SecretString, TesterProbePhase, TesterProbeProgress,
};

pub const DEFAULT_CONCURRENCY: usize = 3;
pub const MIN_CONCURRENCY: usize = 1;
pub const MAX_CONCURRENCY: usize = 8;
const MAX_RETRY_AFTER_SECS: u64 = 5;

pub trait ProbeProgressObserver: Send + Sync {
    fn on_progress(&self, progress: TesterProbeProgress);
}

pub struct NoopProbeProgressObserver;

impl ProbeProgressObserver for NoopProbeProgressObserver {
    fn on_progress(&self, _progress: TesterProbeProgress) {}
}

#[derive(Debug, Clone)]
pub struct BatchProbeOptions {
    pub run_id: String,
    pub base_url: String,
    pub raw_url_mode: bool,
    pub secret: Option<SecretString>,
    pub protocol: ProtocolKind,
    pub models: Vec<String>,
    pub profile: ProbeProfile,
    pub custom_prompt: Option<String>,
    pub concurrency: usize,
    pub language: String,
    pub active_capabilities: Vec<CapabilityKey>,
}

/// Execute a batch of model probes concurrently, emitting `running` and `done`
/// progress updates and returning results in the caller's exact `models` order.
pub async fn run_probe_batch(
    http: &reqwest::Client,
    options: BatchProbeOptions,
    cancel: watch::Receiver<bool>,
    observer: Arc<dyn ProbeProgressObserver>,
) -> Vec<ProbeModelResult> {
    let total = options.models.len();
    if total == 0 {
        return Vec::new();
    }

    let concurrency = options.concurrency.clamp(MIN_CONCURRENCY, MAX_CONCURRENCY);
    let semaphore = Arc::new(Semaphore::new(concurrency));
    let serial_gate = Arc::new(Mutex::new(()));
    let throttled = Arc::new(AtomicBool::new(false));
    let rate_limit_hits = Arc::new(AtomicUsize::new(0));
    let backoff_until = Arc::new(Mutex::new(None::<Instant>));
    let completed = Arc::new(AtomicUsize::new(0));

    let shared_opts = Arc::new(options);
    let mut handles = Vec::with_capacity(total);

    for (idx, model_id) in shared_opts.models.iter().cloned().enumerate() {
        let http = http.clone();
        let opts = shared_opts.clone();
        let mut cancel_rx = cancel.clone();
        let observer = observer.clone();
        let semaphore = semaphore.clone();
        let serial_gate = serial_gate.clone();
        let throttled = throttled.clone();
        let rate_limit_hits = rate_limit_hits.clone();
        let backoff_until = backoff_until.clone();
        let completed = completed.clone();

        handles.push(tokio::spawn(async move {
            // Acquire bounded concurrency permit (interruptible by cancel)
            let _permit = if *cancel_rx.borrow() {
                let res = cancelled_result(&model_id, opts.protocol);
                let done = completed.fetch_add(1, Ordering::AcqRel) + 1;
                observer.on_progress(TesterProbeProgress {
                    run_id: opts.run_id.clone(),
                    model_id: model_id.clone(),
                    phase: TesterProbePhase::Done,
                    completed: done.min(total),
                    total,
                    result: Some(res.clone()),
                });
                return (idx, res);
            } else {
                tokio::select! {
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            let res = cancelled_result(&model_id, opts.protocol);
                            let done = completed.fetch_add(1, Ordering::AcqRel) + 1;
                            observer.on_progress(TesterProbeProgress {
                                run_id: opts.run_id.clone(),
                                model_id: model_id.clone(),
                                phase: TesterProbePhase::Done,
                                completed: done.min(total),
                                total,
                                result: Some(res.clone()),
                            });
                            return (idx, res);
                        }
                        match semaphore.acquire_owned().await {
                            Ok(p) => p,
                            Err(_) => return (idx, cancelled_result(&model_id, opts.protocol)),
                        }
                    }
                    permit = semaphore.clone().acquire_owned() => {
                        match permit {
                            Ok(p) => p,
                            Err(_) => return (idx, cancelled_result(&model_id, opts.protocol)),
                        }
                    }
                }
            };

            // Respect shared Retry-After backoff window (capped at 5s), interruptible by cancel
            let wait_for = {
                let guard = backoff_until.lock().await;
                guard.and_then(|deadline| deadline.checked_duration_since(Instant::now()))
            };
            if let Some(dur) = wait_for {
                tokio::select! {
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            let res = cancelled_result(&model_id, opts.protocol);
                            let done = completed.fetch_add(1, Ordering::AcqRel) + 1;
                            observer.on_progress(TesterProbeProgress {
                                run_id: opts.run_id.clone(),
                                model_id: model_id.clone(),
                                phase: TesterProbePhase::Done,
                                completed: done.min(total),
                                total,
                                result: Some(res.clone()),
                            });
                            return (idx, res);
                        }
                    }
                    _ = tokio::time::sleep(dur) => {}
                }
            }

            // Adaptive 429 throttle: checked AFTER any initial backoff sleep so tasks
            // that woke up after the 2nd 429 also serialize strictly (concurrency -> 1).
            let _serial_guard = if throttled.load(Ordering::Acquire) {
                let guard = tokio::select! {
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            let res = cancelled_result(&model_id, opts.protocol);
                            let done = completed.fetch_add(1, Ordering::AcqRel) + 1;
                            observer.on_progress(TesterProbeProgress {
                                run_id: opts.run_id.clone(),
                                model_id: model_id.clone(),
                                phase: TesterProbePhase::Done,
                                completed: done.min(total),
                                total,
                                result: Some(res.clone()),
                            });
                            return (idx, res);
                        }
                        serial_gate.lock().await
                    }
                    guard = serial_gate.lock() => guard,
                };
                // Re-check backoff_until in case the preceding serialized probe hit 429 too.
                let post_wait = {
                    let b = backoff_until.lock().await;
                    b.and_then(|deadline| deadline.checked_duration_since(Instant::now()))
                };
                if let Some(dur) = post_wait {
                    tokio::select! {
                        _ = cancel_rx.changed() => {
                            if *cancel_rx.borrow() {
                                let res = cancelled_result(&model_id, opts.protocol);
                                let done = completed.fetch_add(1, Ordering::AcqRel) + 1;
                                observer.on_progress(TesterProbeProgress {
                                    run_id: opts.run_id.clone(),
                                    model_id: model_id.clone(),
                                    phase: TesterProbePhase::Done,
                                    completed: done.min(total),
                                    total,
                                    result: Some(res.clone()),
                                });
                                return (idx, res);
                            }
                        }
                        _ = tokio::time::sleep(dur) => {}
                    }
                }
                Some(guard)
            } else {
                None
            };

            if *cancel_rx.borrow() {
                let res = cancelled_result(&model_id, opts.protocol);
                let done = completed.fetch_add(1, Ordering::AcqRel) + 1;
                observer.on_progress(TesterProbeProgress {
                    run_id: opts.run_id.clone(),
                    model_id: model_id.clone(),
                    phase: TesterProbePhase::Done,
                    completed: done.min(total),
                    total,
                    result: Some(res.clone()),
                });
                return (idx, res);
            }

            observer.on_progress(TesterProbeProgress {
                run_id: opts.run_id.clone(),
                model_id: model_id.clone(),
                phase: TesterProbePhase::Running,
                completed: completed.load(Ordering::Acquire).min(total),
                total,
                result: None,
            });

            let probe_req = ProbeModelRequest {
                base_url: opts.base_url.clone(),
                raw_url_mode: opts.raw_url_mode,
                secret: opts.secret.clone(),
                protocol: opts.protocol,
                model_id: model_id.clone(),
                profile: opts.profile,
                custom_prompt: opts.custom_prompt.clone(),
                language: opts.language.clone(),
            };

            let mut result = probe_model(&http, &probe_req, cancel_rx.clone()).await;

            // Update adaptive 429 throttle if upstream rate-limited this probe
            if result.http_status == Some(429)
                || result.error_category == Some(ProbeErrorCategory::RateLimited)
            {
                let hits = rate_limit_hits.fetch_add(1, Ordering::AcqRel) + 1;
                if hits >= 2 {
                    throttled.store(true, Ordering::Release);
                }
                let retry_after_secs = result
                    .response_headers
                    .get("retry-after")
                    .and_then(|v| v.trim().parse::<u64>().ok())
                    .map(|s| s.min(MAX_RETRY_AFTER_SECS))
                    .unwrap_or(if hits >= 2 { 1 } else { 0 });
                if retry_after_secs > 0 {
                    let deadline = Instant::now() + Duration::from_secs(retry_after_secs);
                    let mut guard = backoff_until.lock().await;
                    match *guard {
                        Some(existing) if existing >= deadline => {}
                        _ => *guard = Some(deadline),
                    }
                }
            }

            // Tier-2 active capability probes (only when primary probe passed and not cancelled)
            if result.status == ProbeModelStatus::Passed
                && !opts.active_capabilities.is_empty()
                && !*cancel_rx.borrow()
            {
                let active_outcomes = run_active_probes(
                    &http,
                    &opts.base_url,
                    opts.raw_url_mode,
                    opts.secret.as_ref(),
                    result.protocol,
                    &model_id,
                    &opts.active_capabilities,
                    cancel_rx.clone(),
                )
                .await;
                result.active_probes = active_outcomes;
            }

            let done = completed.fetch_add(1, Ordering::AcqRel) + 1;
            observer.on_progress(TesterProbeProgress {
                run_id: opts.run_id.clone(),
                model_id,
                phase: TesterProbePhase::Done,
                completed: done.min(total),
                total,
                result: Some(result.clone()),
            });

            (idx, result)
        }));
    }

    let mut ordered: Vec<Option<ProbeModelResult>> = vec![None; total];
    for handle in handles {
        if let Ok((idx, res)) = handle.await {
            ordered[idx] = Some(res);
        }
    }

    ordered
        .into_iter()
        .enumerate()
        .map(|(i, item)| {
            item.unwrap_or_else(|| cancelled_result(&shared_opts.models[i], shared_opts.protocol))
        })
        .collect()
}

fn cancelled_result(model_id: &str, protocol: ProtocolKind) -> ProbeModelResult {
    ProbeModelResult {
        model_id: model_id.to_string(),
        protocol,
        status: ProbeModelStatus::Failed,
        ttft_ms: None,
        total_ms: 0,
        output_tokens: None,
        input_tokens: None,
        tokens_per_sec: None,
        reply_preview: None,
        full_reply: None,
        returned_model: None,
        model_mismatch: false,
        repetition_warning: false,
        http_status: None,
        error_category: Some(ProbeErrorCategory::Cancelled),
        error_detail: Some("probe cancelled".into()),
        suggested_protocol: None,
        active_probes: Vec::new(),
        response_headers: BTreeMap::new(),
        request_url: None,
        request_headers: BTreeMap::new(),
        request_body: None,
        response_body: None,
    }
}
