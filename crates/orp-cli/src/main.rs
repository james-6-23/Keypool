mod test_cmd;

use std::sync::Arc;

use anyhow::Result;
use clap::{Parser, Subcommand, ValueEnum};
use orp_core::keypool::{build_probe_http_client, Prober};
use orp_core::proxy::TracingKeyObserver;
use orp_core::store::Store;
use orp_core::types::KeyProvider;
use orp_core::{proxy, Config};
use tracing_subscriber::EnvFilter;

#[derive(Parser, Debug)]
#[command(name = "orp", about = "Keypool headless server & Endpoint Lab CLI")]
struct Args {
    #[command(subcommand)]
    command: Option<Command>,

    #[arg(short, long, env = "ORP_PORT", default_value_t = 3100)]
    port: u16,

    #[arg(
        long,
        env = "ORP_UPSTREAM_BASE",
        default_value = "https://openrouter.ai/api"
    )]
    upstream_base: String,

    #[arg(
        long,
        env = "ORP_DEEPSEEK_UPSTREAM_BASE",
        default_value = "https://api.deepseek.com"
    )]
    deepseek_upstream_base: String,

    /// Optional local proxy access key required from clients.
    #[arg(long, env = "ORP_PROXY_API_KEY", default_value = "")]
    proxy_api_key: String,

    /// SQLite file holding the key pool and request log. Created on first run.
    #[arg(long, env = "ORP_DB", default_value = "data/orp.sqlite")]
    db: String,

    /// Import keys from a file (newline/comma separated) and exit without
    /// starting the server. The paste rules are CONTRACT.md §3.2.1.
    #[arg(long, value_name = "FILE")]
    import_keys: Option<String>,

    /// Provider pool for --import-keys.
    #[arg(long, value_enum, default_value_t = ProviderArg::Openrouter)]
    provider: ProviderArg,

    /// Skip post-import balance/Claude verification when using --import-keys.
    #[arg(long, default_value_t = false)]
    skip_verify: bool,
}

#[derive(Subcommand, Debug)]
enum Command {
    /// Detect and probe an AI API endpoint (OpenAI Chat / Responses / Anthropic / Gemini).
    Test(test_cmd::TestCommandArgs),
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum ProviderArg {
    Openrouter,
    Deepseek,
}

impl From<ProviderArg> for KeyProvider {
    fn from(value: ProviderArg) -> Self {
        match value {
            ProviderArg::Openrouter => Self::OpenRouter,
            ProviderArg::Deepseek => Self::DeepSeek,
        }
    }
}

#[cfg(unix)]
fn harden_db_permissions(path: &str) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn harden_db_permissions(_path: &str) {}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_env("ORP_LOG").unwrap_or_else(|_| "info".into()))
        .init();

    let args = Args::parse();

    if let Some(Command::Test(test_args)) = args.command {
        return test_cmd::run_test_command(test_args).await;
    }

    let store = Store::open(&args.db)?;
    harden_db_permissions(&args.db);

    let config = Config {
        port: args.port,
        proxy_api_key: args.proxy_api_key,
        upstream_base: args.upstream_base,
        deepseek_upstream_base: args.deepseek_upstream_base,
        ..Config::default()
    };

    if let Some(path) = args.import_keys {
        let raw = std::fs::read_to_string(&path)?;
        let provider: KeyProvider = args.provider.into();
        let r = if args.skip_verify {
            store.keys_add_bulk_for(&raw, provider)?
        } else {
            let http = build_probe_http_client()?;
            let prober = Prober::new(
                store.clone(),
                http,
                Arc::new(config.clone()),
                Arc::new(TracingKeyObserver),
            );
            prober.import_and_verify(&raw, provider).await?
        };
        // Counts only. Never echo a rejected line — CONTRACT.md §3.2.
        println!(
            "added {}, unauthorized removed {}, duplicates in paste {}, already present {}, invalid {}",
            r.added.len(),
            r.unauthorized_removed,
            r.duplicates_in_paste,
            r.duplicates_existing,
            r.invalid.len()
        );
        for bad in &r.invalid {
            println!("  line {}: {:?}", bad.line, bad.reason);
        }
        return Ok(());
    }

    proxy::serve(config, store).await
}
