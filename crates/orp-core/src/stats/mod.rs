//! Phase 10 usage accounting: protocol-aware SSE & buffered token extraction,
//! plus a bounded async log writer with flush-on-shutdown.

pub mod sse;
pub mod writer;

pub use sse::{extract_usage_from_body, SseUsageParser, TokenUsage};
pub use writer::{AsyncLogHandle, AsyncLogObserver};
