use anyhow::Result;
use clap::Parser;
use orp_core::store::Store;
use orp_core::{proxy, Config};
use tracing_subscriber::EnvFilter;

#[derive(Parser, Debug)]
#[command(name = "orp", about = "or-proxy headless server")]
struct Args {
    #[arg(short, long, env = "ORP_PORT", default_value_t = 3100)]
    port: u16,

    #[arg(
        long,
        env = "ORP_UPSTREAM_BASE",
        default_value = "https://openrouter.ai/api"
    )]
    upstream_base: String,

    /// SQLite file holding the key pool and request log. Created on first run.
    #[arg(long, env = "ORP_DB", default_value = "data/orp.sqlite")]
    db: String,

    /// Import keys from a file (newline/comma separated) and exit without
    /// starting the server. The paste rules are CONTRACT.md §3.2.1.
    #[arg(long, value_name = "FILE")]
    import_keys: Option<String>,
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_env("ORP_LOG").unwrap_or_else(|_| "info".into()))
        .init();

    let args = Args::parse();
    let store = Store::open(&args.db)?;

    // A tiny CLI affordance so the pool can be filled before the Tauri UI
    // exists. Phase 6 replaces this with `keys_add_bulk` over IPC.
    if let Some(path) = args.import_keys {
        let raw = std::fs::read_to_string(&path)?;
        let r = store.keys_add_bulk(&raw)?;
        // Counts only. Never echo a rejected line — CONTRACT.md §3.2.
        println!(
            "added {}, duplicates in paste {}, already present {}, invalid {}",
            r.added.len(),
            r.duplicates_in_paste,
            r.duplicates_existing,
            r.invalid.len()
        );
        for bad in &r.invalid {
            println!("  line {}: {:?}", bad.line, bad.reason);
        }
        return Ok(());
    }

    let config = Config {
        port: args.port,
        upstream_base: args.upstream_base,
        ..Config::default()
    };

    proxy::serve(config, store).await
}
