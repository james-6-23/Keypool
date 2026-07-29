use thiserror::Error;

pub type Result<T> = std::result::Result<T, Error>;

/// Display strings are shown to the user verbatim (CONTRACT.md §3.2), so keep
/// them as sentences, not Debug dumps.
#[derive(Debug, Error)]
pub enum Error {
    #[error("no usable API key: all {total} keys are cooling down or disabled")]
    NoUsableKey { total: usize },

    #[error("upstream request failed after {attempts} attempts: {last}")]
    UpstreamExhausted { attempts: u32, last: String },

    #[error("upstream connection error: {0}")]
    Upstream(#[from] reqwest::Error),

    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),

    #[error("invalid configuration: {0}")]
    Config(String),

    #[error("{0}")]
    Other(#[from] anyhow::Error),
}
