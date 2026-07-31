//! Keypool core.
//!
//! Deliberately free of any Tauri dependency: everything here can be driven
//! from `orp-cli` and verified with `curl`, which keeps the development loop
//! at "cargo run + curl" instead of "rebuild the whole desktop app".
//!
//! Module map (see CONTRACT.md for the behaviour each one owes):
//!   config   — runtime settings, defaults live here
//!   types    — wire types shared with the frontend (camelCase over serde)
//!   error    — one error enum, user-facing strings
//!   proxy    — axum server + upstream forwarding + SSE passthrough
//!   keypool  — rotation, cooldown, probing        (Phase 5-7)
//!   store    — sqlite persistence                 (Phase 4)
//!   stats    — usage accounting from tee'd streams (Phase 10)

pub mod config;
pub mod error;
pub mod keyparse;
pub mod keypool;
pub mod proxy;
pub mod store;
pub mod types;

pub use config::{Config, Language, DEFAULT_CLAUDE_PROBE_MODEL, DEFAULT_DEEPSEEK_UPSTREAM_BASE};
pub use error::{Error, Result};
