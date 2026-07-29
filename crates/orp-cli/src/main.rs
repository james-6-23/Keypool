use anyhow::Result;
use clap::Parser;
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
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_env("ORP_LOG").unwrap_or_else(|_| "info".into()))
        .init();

    let args = Args::parse();
    let config = Config {
        port: args.port,
        upstream_base: args.upstream_base,
        ..Config::default()
    };

    proxy::serve(config).await
}
