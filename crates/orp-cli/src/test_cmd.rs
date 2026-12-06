//! `orp test <url> [key]` CLI subcommand reusing `orp-core::tester`.

use std::sync::Arc;

use anyhow::{bail, Result};
use clap::{Args as ClapArgs, ValueEnum};
use orp_core::tester::{
    build_tester_http_client, detect_endpoint, mask_api_key, parse_endpoint_input, run_probe_batch,
    BatchProbeOptions, CapabilityKey, DetectEndpointRequest, DetectedEndpoint, DiscoveredModel,
    NoopProbeProgressObserver, ProbeModelResult, ProbeModelStatus, ProbeProfile, ProtocolKind,
    SecretString,
};
use tokio::sync::watch;
use uuid::Uuid;

#[derive(ClapArgs, Debug)]
pub struct TestCommandArgs {
    /// Endpoint base URL (or full endpoint URL; suffix `#` enables raw URL mode).
    pub url: String,

    /// Optional API key (omit for local keyless endpoints like Ollama / LM Studio).
    #[arg(env = "ORP_TEST_KEY")]
    pub key: Option<String>,

    /// Comma-separated model IDs to test. If omitted, discovered non-skipped models are tested.
    #[arg(long, value_delimiter = ',')]
    pub models: Option<Vec<String>>,

    /// Probe profile.
    #[arg(long, value_enum, default_value_t = ProfileArg::Identity)]
    pub profile: ProfileArg,

    /// Custom prompt (used when `--profile custom`).
    #[arg(long)]
    pub custom_prompt: Option<String>,

    /// Protocol to use (`auto` runs zero-token discovery first).
    #[arg(long, value_enum, default_value_t = ProtocolArg::Auto)]
    pub protocol: ProtocolArg,

    /// Output report format.
    #[arg(long, value_enum, default_value_t = FormatArg::Telegram)]
    pub format: FormatArg,

    /// Bounded concurrent probes (clamped to 1..=8).
    #[arg(long, default_value_t = 3)]
    pub concurrency: usize,

    /// Include full plaintext API key in output (default: masked).
    #[arg(long, default_value_t = false)]
    pub full_key: bool,

    /// Prompt language (`en` or `zh-CN`).
    #[arg(long, default_value = "en")]
    pub language: String,
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum ProfileArg {
    Identity,
    Ping,
    Deep,
    Custom,
}

impl From<ProfileArg> for ProbeProfile {
    fn from(value: ProfileArg) -> Self {
        match value {
            ProfileArg::Identity => Self::Identity,
            ProfileArg::Ping => Self::Ping,
            ProfileArg::Deep => Self::Deep,
            ProfileArg::Custom => Self::Custom,
        }
    }
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum ProtocolArg {
    Auto,
    OpenaiChat,
    OpenaiResponses,
    Anthropic,
    Gemini,
}

impl ProtocolArg {
    fn to_protocol_hint(self) -> Option<ProtocolKind> {
        match self {
            Self::Auto => None,
            Self::OpenaiChat => Some(ProtocolKind::OpenAiChat),
            Self::OpenaiResponses => Some(ProtocolKind::OpenAiResponses),
            Self::Anthropic => Some(ProtocolKind::AnthropicMessages),
            Self::Gemini => Some(ProtocolKind::GeminiNative),
        }
    }
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum FormatArg {
    Telegram,
    Markdown,
    Json,
}

pub async fn run_test_command(args: TestCommandArgs) -> Result<()> {
    let parsed = parse_endpoint_input(&args.url);
    let base_url = parsed
        .base_url
        .clone()
        .unwrap_or_else(|| args.url.trim().to_string());
    let raw_url_mode = parsed.raw_url_mode;

    let secret = args
        .key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(SecretString::new)
        .or_else(|| {
            parsed
                .api_keys
                .first()
                .map(|k| SecretString::new(k.as_str()))
        });

    let explicit_protocol = args.protocol.to_protocol_hint();
    let protocol_hint = explicit_protocol.or(parsed.protocol_hint);

    let http = build_tester_http_client()?;

    let detected = detect_endpoint(
        &http,
        DetectEndpointRequest {
            base_url: base_url.clone(),
            raw_url_mode,
            secret: secret.clone(),
            protocol_hint,
            vendor_hint: parsed.vendor_hint.clone(),
            candidate_models: parsed.candidate_models.clone(),
        },
    )
    .await?;

    let active_protocol = explicit_protocol.unwrap_or(detected.preferred_protocol);

    let target_models: Vec<String> = match args.models {
        Some(list) => list
            .into_iter()
            .map(|m| m.trim().to_string())
            .filter(|m| !m.is_empty())
            .collect(),
        None => detected
            .models
            .iter()
            .filter(|m| !m.skip_batch_by_default)
            .map(|m| m.id.clone())
            .collect(),
    };

    if target_models.is_empty() {
        bail!("no models discovered or specified; pass --models <id1,id2>");
    }

    let profile: ProbeProfile = args.profile.into();
    let active_capabilities = if profile == ProbeProfile::Deep {
        vec![
            CapabilityKey::Vision,
            CapabilityKey::Tools,
            CapabilityKey::Reasoning,
            CapabilityKey::StructuredOutput,
        ]
    } else {
        Vec::new()
    };

    let (_cancel_tx, cancel_rx) = watch::channel(false);
    let results = run_probe_batch(
        &http,
        BatchProbeOptions {
            run_id: Uuid::new_v4().to_string(),
            base_url: detected.normalized_base_url.clone(),
            raw_url_mode: detected.raw_url_mode,
            secret: secret.clone(),
            protocol: active_protocol,
            models: target_models,
            profile,
            custom_prompt: args.custom_prompt.clone(),
            concurrency: args.concurrency.clamp(1, 8),
            language: args.language.clone(),
            active_capabilities,
        },
        cancel_rx,
        Arc::new(NoopProbeProgressObserver),
    )
    .await;

    let display_key = secret.as_ref().map(|s| {
        if args.full_key {
            s.expose().to_string()
        } else {
            mask_api_key(s.expose())
        }
    });

    let rendered = match args.format {
        FormatArg::Json => serde_json::to_string_pretty(&serde_json::json!({
            "endpoint": detected,
            "protocol": active_protocol,
            "key": display_key,
            "results": results,
        }))?,
        FormatArg::Telegram => {
            format_telegram_report(&detected, active_protocol, display_key.as_deref(), &results)
        }
        FormatArg::Markdown => {
            format_markdown_report(&detected, active_protocol, display_key.as_deref(), &results)
        }
    };

    println!("{rendered}");
    Ok(())
}

fn format_telegram_report(
    detected: &DetectedEndpoint,
    protocol: ProtocolKind,
    key: Option<&str>,
    results: &[ProbeModelResult],
) -> String {
    let mut out = String::new();
    if let Some(vendor) = &detected.vendor_hint {
        out.push_str(&format!("供应商: {vendor}\n"));
    }
    out.push_str(&format!("API: {}\n", detected.normalized_base_url));
    if let Some(k) = key {
        out.push_str(&format!("key: {k}\n"));
    }
    out.push_str(&format!("协议: {}\n", protocol.display_name()));
    if let Some(bal) = &detected.balance {
        if let Some(raw) = &bal.raw_text {
            out.push_str(&format!("余额: {raw}\n"));
        }
    }
    out.push_str("测试顺序\n");
    for r in results {
        let icon = if r.status == ProbeModelStatus::Passed {
            "✅"
        } else {
            "❌"
        };
        let timing = match r.ttft_ms {
            Some(ttft) => format!("TTFT {ttft}ms / {}ms", r.total_ms),
            None => format!("{}ms", r.total_ms),
        };
        let extra = if r.model_mismatch {
            format!(
                " ⚠️ 实际返回: {}",
                r.returned_model.as_deref().unwrap_or("unknown")
            )
        } else if let Some(err) = &r.error_detail {
            format!(" ({err})")
        } else {
            String::new()
        };
        out.push_str(&format!("{icon} {} ({timing}){extra}\n", r.model_id));
    }

    let replies: Vec<&ProbeModelResult> = results
        .iter()
        .filter(|r| r.reply_preview.is_some())
        .collect();
    if !replies.is_empty() {
        out.push_str("模型返回\n");
        for r in replies {
            out.push_str(&format!("{}\n", r.model_id));
            if let Some(preview) = &r.reply_preview {
                out.push_str(&format!("{preview}\n"));
            }
        }
    }

    if !detected.models.is_empty() {
        out.push_str(&format!("模型列表 (共 {} 个)\n", detected.models.len()));
        for (i, m) in detected.models.iter().enumerate() {
            let status_mark = results
                .iter()
                .find(|r| r.model_id == m.id)
                .map(|r| {
                    if r.status == ProbeModelStatus::Passed {
                        " ✅"
                    } else {
                        " ❌"
                    }
                })
                .unwrap_or("");
            let emojis = format_capability_emojis(m);
            if emojis.is_empty() {
                out.push_str(&format!("{}. {}{}\n", i + 1, m.id, status_mark));
            } else {
                out.push_str(&format!("{}. {}{} {}\n", i + 1, m.id, status_mark, emojis));
            }
        }
    }

    out.trim_end().to_string()
}

fn format_markdown_report(
    detected: &DetectedEndpoint,
    protocol: ProtocolKind,
    key: Option<&str>,
    results: &[ProbeModelResult],
) -> String {
    let mut out = String::new();
    out.push_str("# Endpoint Lab Report\n\n");
    if let Some(vendor) = &detected.vendor_hint {
        out.push_str(&format!("- **Vendor**: {vendor}\n"));
    }
    out.push_str(&format!("- **API**: `{}`\n", detected.normalized_base_url));
    if let Some(k) = key {
        out.push_str(&format!("- **Key**: `{k}`\n"));
    }
    out.push_str(&format!("- **Protocol**: {}\n\n", protocol.display_name()));

    out.push_str("| Model | Status | TTFT | Total | TPS | Returned Model | Preview / Error |\n");
    out.push_str("|---|---|---:|---:|---:|---|---|\n");
    for r in results {
        let status = if r.status == ProbeModelStatus::Passed {
            "PASS"
        } else {
            "FAIL"
        };
        let ttft = r
            .ttft_ms
            .map(|ms| format!("{ms}ms"))
            .unwrap_or_else(|| "-".into());
        let total = format!("{}ms", r.total_ms);
        let tps = r
            .tokens_per_sec
            .map(|v| format!("{v:.1}"))
            .unwrap_or_else(|| "-".into());
        let ret = r.returned_model.as_deref().unwrap_or("-");
        let note = r
            .reply_preview
            .as_deref()
            .or(r.error_detail.as_deref())
            .unwrap_or("-")
            .replace('|', "\\|");
        out.push_str(&format!(
            "| `{}` | {} | {} | {} | {} | `{}` | {} |\n",
            r.model_id, status, ttft, total, tps, ret, note
        ));
    }

    out.trim_end().to_string()
}

fn format_capability_emojis(model: &DiscoveredModel) -> String {
    model
        .capabilities
        .iter()
        .map(|b| b.capability.emoji())
        .collect::<Vec<_>>()
        .join(" ")
}
