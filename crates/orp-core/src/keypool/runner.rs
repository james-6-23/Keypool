//! Shared bounded-concurrency execution and structured task progress events.

use std::collections::HashMap;
use std::future::Future;

use futures::stream::{self, StreamExt};
use serde::{Deserialize, Serialize};

use crate::types::KeyProvider;
use crate::Result;

/// Category of a background key-pool batch operation (CONTRACT v2 `keys:task-progress`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskKind {
    Import,
    Probe,
    Credits,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskPhase {
    Liveness,
    Credits,
    Claude,
}

/// Count-only progress payload emitted during batch import, probe, and credit refresh.
/// Never carries key secrets or raw input lines.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskProgress {
    pub run_id: String,
    pub kind: TaskKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<KeyProvider>,
    pub phase: TaskPhase,
    pub completed: usize,
    pub total: usize,
    pub phase_completed: usize,
    pub phase_total: usize,
    pub done: bool,
}

pub trait TaskProgressObserver: Send + Sync {
    fn on_progress(&self, progress: TaskProgress);
}

pub struct NoopTaskProgressObserver;

impl TaskProgressObserver for NoopTaskProgressObserver {
    fn on_progress(&self, _progress: TaskProgress) {}
}

/// Run an async task over `(id, item)` pairs with bounded concurrency and
/// reassemble the outputs in the caller's original `id` order.
pub async fn run_bounded_ordered<T, O, F, Fut>(
    items: Vec<(String, T)>,
    concurrency: usize,
    f: F,
) -> Result<Vec<O>>
where
    F: Fn(String, T) -> Fut,
    Fut: Future<Output = Result<(String, O)>>,
{
    let order: Vec<String> = items.iter().map(|(id, _)| id.clone()).collect();
    let results: Vec<Result<(String, O)>> = stream::iter(items)
        .map(|(id, item)| f(id, item))
        .buffer_unordered(concurrency.max(1))
        .collect()
        .await;

    let mut by_id: HashMap<String, O> = HashMap::with_capacity(results.len());
    for res in results {
        let (id, out) = res?;
        by_id.insert(id, out);
    }

    let mut ordered = Vec::with_capacity(order.len());
    for id in order {
        if let Some(out) = by_id.remove(&id) {
            ordered.push(out);
        }
    }
    Ok(ordered)
}
