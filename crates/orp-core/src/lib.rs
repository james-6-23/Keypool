//! Keypool core.
//!
//! Deliberately free of any Tauri dependency: everything here can be driven
//! from `orp-cli` and verified with `curl`.
//!
//! Module map (see CONTRACT.md for the behaviour each one owes):
//!   config   — runtime settings, defaults live here
//!   provider — centralized ProviderSpec registry & route table
//!   types    — wire types shared with the frontend (camelCase over serde)
//!   error    — one error enum, user-facing strings
//!   proxy    — axum server + routing + retry + Phase 10 streaming relay
//!   keypool  — in-memory write-through pool, probing, catalogue, housekeeping
//!   store    — sqlite persistence (WAL + read-only query connection)
//!   stats    — Phase 10 usage accounting (SSE parser + async log writer)

pub mod config;
pub mod error;
pub mod keyparse;
pub mod keypool;
pub mod provider;
pub mod proxy;
pub mod stats;
pub mod store;
pub mod tester;
pub mod types;

pub use config::{
    is_claude_model_id, is_valid_openrouter_model_id, Config, Language, DEFAULT_CLAUDE_PROBE_MODEL,
    DEFAULT_DEEPSEEK_UPSTREAM_BASE,
};
pub use error::{Error, Result};
