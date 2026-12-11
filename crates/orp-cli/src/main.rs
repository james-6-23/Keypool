mod test_cmd;

use std::str::FromStr;
use std::sync::Arc;

use anyhow::Result;
use clap::{Args as ClapArgs, Parser, Subcommand, ValueEnum};
use orp_core::keypool::{build_probe_http_client, Prober};
use orp_core::proxy::TracingKeyObserver;
use orp_core::store::Store;
use orp_core::types::{
    CreateCustomPoolInput, CustomPoolAuthScheme, CustomPoolBalanceMode, CustomPoolLivenessMode,
    CustomPoolProtocolPreset, KeyProvider,
};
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

    /// Provider pool for --import-keys: openrouter, deepseek, or custom:<slug>.
    #[arg(long, default_value = "openrouter", value_parser = parse_provider_arg)]
    provider: KeyProvider,

    /// Skip post-import balance/Claude verification when using --import-keys.
    #[arg(long, default_value_t = false)]
    skip_verify: bool,
}

#[derive(Subcommand, Debug)]
enum Command {
    /// Detect and probe an AI API endpoint (OpenAI Chat / Responses / Anthropic / Gemini).
    Test(test_cmd::TestCommandArgs),
    /// Manage dynamically configured custom provider pools in the SQLite database.
    Pool(PoolCommandArgs),
}

#[derive(ClapArgs, Debug)]
struct PoolCommandArgs {
    #[command(subcommand)]
    action: PoolAction,
}

#[derive(Subcommand, Debug)]
enum PoolAction {
    /// List all configured custom pools.
    List,
    /// Add a new custom provider pool.
    Add {
        /// Unique URL slug (`^[a-z0-9][a-z0-9-]{0,31}$`), exposed at `/p/<slug>/v1/*`.
        #[arg(long)]
        slug: String,
        /// Human-readable pool name.
        #[arg(long)]
        name: String,
        /// Upstream base URL (e.g. `https://relay.example.com` or `http://127.0.0.1:11434/v1`).
        #[arg(long)]
        base_url: String,
        /// Protocol preset for routing and default auth headers.
        #[arg(long, value_enum, default_value_t = ProtocolPresetArg::OpenaiCompatible)]
        preset: ProtocolPresetArg,
        /// Optional auth scheme override for OpenAI routes.
        #[arg(long, value_enum)]
        openai_auth: Option<AuthSchemeArg>,
        /// Optional auth scheme override for Anthropic `/messages`.
        #[arg(long, value_enum)]
        anthropic_auth: Option<AuthSchemeArg>,
        /// Optional OpenAI path prefix override (use `/` to suppress `/v1`).
        #[arg(long)]
        openai_path_prefix: Option<String>,
        /// Optional Anthropic messages path override (default `/v1/messages`).
        #[arg(long)]
        anthropic_messages_path: Option<String>,
        /// Optional balance polling mode.
        #[arg(long, value_enum, default_value_t = BalanceModeArg::None)]
        balance_mode: BalanceModeArg,
        /// Optional custom balance endpoint path.
        #[arg(long)]
        balance_path: Option<String>,
        /// Liveness probe strategy.
        #[arg(long, value_enum, default_value_t = LivenessModeArg::TrafficOnly)]
        liveness_mode: LivenessModeArg,
        /// Model ID required when `--liveness-mode one-token-model`.
        #[arg(long)]
        liveness_model: Option<String>,
        /// Optional key prefix hint displayed in import UIs.
        #[arg(long)]
        key_prefix_hint: Option<String>,
    },
    /// Remove a custom pool and cascade-delete its keys (preserving request logs).
    Remove {
        /// Slug of the custom pool to delete.
        slug: String,
    },
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum ProtocolPresetArg {
    OpenaiCompatible,
    AnthropicCompatible,
    DualRelay,
}

impl From<ProtocolPresetArg> for CustomPoolProtocolPreset {
    fn from(value: ProtocolPresetArg) -> Self {
        match value {
            ProtocolPresetArg::OpenaiCompatible => Self::OpenAiCompatible,
            ProtocolPresetArg::AnthropicCompatible => Self::AnthropicCompatible,
            ProtocolPresetArg::DualRelay => Self::DualRelay,
        }
    }
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum AuthSchemeArg {
    Bearer,
    XApiKey,
}

impl From<AuthSchemeArg> for CustomPoolAuthScheme {
    fn from(value: AuthSchemeArg) -> Self {
        match value {
            AuthSchemeArg::Bearer => Self::Bearer,
            AuthSchemeArg::XApiKey => Self::XApiKey,
        }
    }
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum BalanceModeArg {
    None,
    NewApi,
}

impl From<BalanceModeArg> for CustomPoolBalanceMode {
    fn from(value: BalanceModeArg) -> Self {
        match value {
            BalanceModeArg::None => Self::None,
            BalanceModeArg::NewApi => Self::NewApi,
        }
    }
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum LivenessModeArg {
    TrafficOnly,
    ModelsEndpoint,
    OneTokenModel,
}

impl From<LivenessModeArg> for CustomPoolLivenessMode {
    fn from(value: LivenessModeArg) -> Self {
        match value {
            LivenessModeArg::TrafficOnly => Self::TrafficOnly,
            LivenessModeArg::ModelsEndpoint => Self::ModelsEndpoint,
            LivenessModeArg::OneTokenModel => Self::OneTokenModel,
        }
    }
}

fn parse_provider_arg(raw: &str) -> std::result::Result<KeyProvider, String> {
    let trimmed = raw.trim();
    if trimmed.eq_ignore_ascii_case("openrouter") {
        return Ok(KeyProvider::OpenRouter);
    }
    if trimmed.eq_ignore_ascii_case("deepseek") {
        return Ok(KeyProvider::DeepSeek);
    }
    KeyProvider::from_str(trimmed).map_err(|_| {
        format!(
            "invalid provider {trimmed:?}: expected `openrouter`, `deepseek`, or `custom:<slug>`"
        )
    })
}

fn run_pool_command(store: &Store, args: PoolCommandArgs) -> Result<()> {
    match args.action {
        PoolAction::List => {
            let pools = store.custom_pools_list()?;
            if pools.is_empty() {
                println!("no custom pools configured");
                return Ok(());
            }
            for pool in pools {
                let keys = store.keys_count_for(pool.provider())?;
                println!(
                    "{}\t{}\t{}\t{}\tkeys={keys}",
                    pool.slug,
                    pool.display_name,
                    pool.protocol_preset.as_wire_str(),
                    pool.base_url
                );
            }
            Ok(())
        }
        PoolAction::Add {
            slug,
            name,
            base_url,
            preset,
            openai_auth,
            anthropic_auth,
            openai_path_prefix,
            anthropic_messages_path,
            balance_mode,
            balance_path,
            liveness_mode,
            liveness_model,
            key_prefix_hint,
        } => {
            let created = store.custom_pools_create(CreateCustomPoolInput {
                slug,
                display_name: name,
                base_url,
                protocol_preset: preset.into(),
                openai_auth_scheme: openai_auth.map(Into::into),
                anthropic_auth_scheme: anthropic_auth.map(Into::into),
                openai_path_prefix,
                anthropic_messages_path,
                balance_mode: balance_mode.into(),
                balance_path,
                liveness_mode: liveness_mode.into(),
                liveness_model,
                key_prefix_hint,
                scheduled_probe_interval_secs: None,
            })?;
            println!(
                "created custom pool `{}` ({}) -> /p/{}/v1/* => {}",
                created.slug, created.display_name, created.slug, created.base_url
            );
            Ok(())
        }
        PoolAction::Remove { slug } => {
            let removed = store.custom_pools_delete_cascade(&slug)?;
            println!(
                "deleted custom pool `{}` (cascade-deleted {} key(s); request logs preserved)",
                removed.slug, removed.deleted_keys
            );
            Ok(())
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

    if let Some(Command::Pool(pool_args)) = args.command {
        return run_pool_command(&store, pool_args);
    }

    let config = Config {
        port: args.port,
        proxy_api_key: args.proxy_api_key,
        upstream_base: args.upstream_base,
        deepseek_upstream_base: args.deepseek_upstream_base,
        ..Config::default()
    };

    if let Some(path) = args.import_keys {
        let raw = std::fs::read_to_string(&path)?;
        let provider = args.provider;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_arg_accepts_builtin_and_custom_slugs() {
        assert_eq!(
            parse_provider_arg("openrouter").unwrap(),
            KeyProvider::OpenRouter
        );
        assert_eq!(
            parse_provider_arg("openRouter").unwrap(),
            KeyProvider::OpenRouter
        );
        assert_eq!(
            parse_provider_arg("deepseek").unwrap(),
            KeyProvider::DeepSeek
        );
        assert_eq!(
            parse_provider_arg("custom:local-ollama").unwrap(),
            KeyProvider::Custom("local-ollama".into())
        );
        assert!(parse_provider_arg("custom:INVALID").is_err());
        assert!(parse_provider_arg("unknown").is_err());
    }
}
