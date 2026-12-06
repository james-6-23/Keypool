//! Tier-2 Active Capability Micro-Probes (`CONTRACT.md` §3.4).
//!
//! Actively verifies `Vision`, `Tools`, `Reasoning`, and `StructuredOutput`
//! against the live model using minimal payloads across all 4 wire protocols.

use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::sync::watch;

use super::protocols::{
    apply_protocol_auth, build_protocol_endpoint_url, extract_concise_error_detail,
    format_reqwest_error, normalize_base_url, read_bounded_bytes, rejects_max_tokens,
    rejects_temperature, scrub_secret, validate_http_url, MAX_ERROR_BODY_BYTES,
};
use super::{ActiveProbeOutcome, CapabilityKey, ProtocolKind, SecretString};

/// Genuine 16x16 solid red (`#FF0000`) RGB PNG encoded as base64 (79 bytes raw).
pub const RED_16X16_PNG_BASE64: &str = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR42mP4z8BAEmIY1TCqYfhqAACQ+f8B8u7oVwAAAABJRU5ErkJggg==";

const ACTIVE_PROBE_TIMEOUT: Duration = Duration::from_secs(20);

/// Run the requested Tier-2 active capability probes sequentially for one model.
#[allow(clippy::too_many_arguments)]
pub async fn run_active_probes(
    http: &reqwest::Client,
    base_url: &str,
    raw_url_mode: bool,
    secret: Option<&SecretString>,
    protocol: ProtocolKind,
    model_id: &str,
    capabilities: &[CapabilityKey],
    cancel: watch::Receiver<bool>,
) -> Vec<ActiveProbeOutcome> {
    if validate_http_url(base_url).is_err() {
        return Vec::new();
    }
    let base = normalize_base_url(base_url, raw_url_mode);
    let mut outcomes = Vec::new();

    for &cap in capabilities {
        if *cancel.borrow() {
            break;
        }
        if !matches!(
            cap,
            CapabilityKey::Vision
                | CapabilityKey::Tools
                | CapabilityKey::Reasoning
                | CapabilityKey::StructuredOutput
        ) {
            continue;
        }
        let outcome = run_single_active_probe(
            http,
            &base,
            raw_url_mode,
            secret,
            protocol,
            model_id,
            cap,
            cancel.clone(),
        )
        .await;
        outcomes.push(outcome);
    }

    outcomes
}

#[allow(clippy::too_many_arguments)]
async fn run_single_active_probe(
    http: &reqwest::Client,
    base: &str,
    raw_url_mode: bool,
    secret: Option<&SecretString>,
    protocol: ProtocolKind,
    model_id: &str,
    capability: CapabilityKey,
    mut cancel: watch::Receiver<bool>,
) -> ActiveProbeOutcome {
    let started = Instant::now();
    let payload = build_active_probe_payload(protocol, model_id, capability);

    let fut = send_active_probe_json(
        http,
        base,
        raw_url_mode,
        secret,
        protocol,
        model_id,
        &payload,
        &mut cancel,
    );

    let (status_code, body_val) = match tokio::time::timeout(ACTIVE_PROBE_TIMEOUT, fut).await {
        Ok(Ok(pair)) => pair,
        Ok(Err(msg)) => {
            return ActiveProbeOutcome {
                capability,
                passed: false,
                latency_ms: started.elapsed().as_millis() as u64,
                detail: Some(scrub_secret(&msg, secret)),
            };
        }
        Err(_) => {
            return ActiveProbeOutcome {
                capability,
                passed: false,
                latency_ms: started.elapsed().as_millis() as u64,
                detail: Some("active probe timed out".into()),
            };
        }
    };

    if !(200..300).contains(&status_code) {
        let raw_str = body_val.to_string();
        return ActiveProbeOutcome {
            capability,
            passed: false,
            latency_ms: started.elapsed().as_millis() as u64,
            detail: Some(scrub_secret(
                &format!(
                    "HTTP {status_code}: {}",
                    extract_concise_error_detail(&raw_str, Some(status_code))
                ),
                secret,
            )),
        };
    }

    let (passed, detail) = evaluate_active_probe(protocol, capability, &body_val);
    ActiveProbeOutcome {
        capability,
        passed,
        latency_ms: started.elapsed().as_millis() as u64,
        detail: detail.map(|d| scrub_secret(&d, secret)),
    }
}

#[allow(clippy::too_many_arguments)]
async fn send_active_probe_json(
    http: &reqwest::Client,
    base: &str,
    raw_url_mode: bool,
    secret: Option<&SecretString>,
    protocol: ProtocolKind,
    model_id: &str,
    payload: &Value,
    cancel: &mut watch::Receiver<bool>,
) -> std::result::Result<(u16, Value), String> {
    let url = build_protocol_endpoint_url(base, raw_url_mode, protocol, model_id, false);
    let mut first = do_post_json(http, &url, protocol, secret, payload, false, cancel).await?;

    // o-series / GPT-5 reject `max_tokens` (and a non-default `temperature`)
    // with a 400. The main probe already adapts; without the same here every
    // Deep probe against api.openai.com fails on parameter names alone.
    if protocol == ProtocolKind::OpenAiChat {
        let mut adapted = payload.clone();
        for _ in 0..2 {
            if first.0 != 400 || *cancel.borrow() {
                break;
            }
            let err_lower = first.1.to_string().to_ascii_lowercase();
            let Some(obj) = adapted.as_object_mut() else {
                break;
            };
            let mut changed = false;
            if rejects_max_tokens(&err_lower) {
                if let Some(max) = obj.remove("max_tokens") {
                    obj.insert("max_completion_tokens".into(), max);
                    changed = true;
                }
            }
            if rejects_temperature(&err_lower) && obj.remove("temperature").is_some() {
                changed = true;
            }
            if !changed {
                break;
            }
            first = do_post_json(http, &url, protocol, secret, &adapted, false, cancel).await?;
        }
    }

    if protocol == ProtocolKind::GeminiNative
        && matches!(first.0, 401 | 403)
        && secret.is_some_and(|s| !s.is_empty())
        && !*cancel.borrow()
    {
        return do_post_json(http, &url, protocol, secret, payload, true, cancel).await;
    }
    Ok(first)
}

async fn do_post_json(
    http: &reqwest::Client,
    base_url: &str,
    protocol: ProtocolKind,
    secret: Option<&SecretString>,
    payload: &Value,
    gemini_query_key: bool,
    cancel: &mut watch::Receiver<bool>,
) -> std::result::Result<(u16, Value), String> {
    if *cancel.borrow() {
        return Err("cancelled".into());
    }

    let mut url = base_url.to_string();
    if gemini_query_key && protocol == ProtocolKind::GeminiNative {
        if let Some(s) = secret.filter(|s| !s.is_empty()) {
            if let Ok(mut parsed) = reqwest::Url::parse(&url) {
                parsed.query_pairs_mut().append_pair("key", s.expose());
                url = parsed.to_string();
            }
        }
    }

    let rb = if gemini_query_key && protocol == ProtocolKind::GeminiNative {
        http.post(&url)
            .header("content-type", "application/json")
            .header("accept", "application/json")
            .header("accept-encoding", "identity")
            .header("cache-control", "no-store")
            .json(payload)
    } else {
        apply_protocol_auth(
            http.post(&url)
                .header("content-type", "application/json")
                .header("accept", "application/json"),
            protocol,
            secret,
        )
        .json(payload)
    };

    let resp = tokio::select! {
        _ = cancel.changed() => return Err("cancelled".into()),
        r = rb.send() => r.map_err(|e| format!("request failed: {}", format_reqwest_error(e, secret)))?,
    };
    let status = resp.status().as_u16();
    let bytes = read_bounded_bytes(resp, MAX_ERROR_BODY_BYTES * 4, false, Some(cancel))
        .await
        .map_err(|(_, msg)| msg)?;
    let text = String::from_utf8_lossy(&bytes);
    let val = serde_json::from_str::<Value>(text.trim())
        .unwrap_or_else(|_| json!({ "_raw": text.trim() }));
    Ok((status, val))
}

fn build_active_probe_payload(
    protocol: ProtocolKind,
    model_id: &str,
    capability: CapabilityKey,
) -> Value {
    match capability {
        CapabilityKey::Vision => build_vision_payload(protocol, model_id),
        CapabilityKey::Tools => build_tools_payload(protocol, model_id),
        CapabilityKey::Reasoning => build_reasoning_payload(protocol, model_id),
        CapabilityKey::StructuredOutput => build_structured_output_payload(protocol, model_id),
        _ => json!({}),
    }
}

fn build_vision_payload(protocol: ProtocolKind, model_id: &str) -> Value {
    let prompt = "What color is this image? Reply with one word.";
    let data_url = format!("data:image/png;base64,{RED_16X16_PNG_BASE64}");
    match protocol {
        ProtocolKind::OpenAiChat => json!({
            "model": model_id,
            "stream": false,
            "max_tokens": 32,
            "messages": [{
                "role": "user",
                "content": [
                    { "type": "text", "text": prompt },
                    { "type": "image_url", "image_url": { "url": data_url } }
                ]
            }]
        }),
        ProtocolKind::OpenAiResponses => json!({
            "model": model_id,
            "stream": false,
            "max_output_tokens": 32,
            "input": [{
                "role": "user",
                "content": [
                    { "type": "input_text", "text": prompt },
                    { "type": "input_image", "image_url": data_url }
                ]
            }]
        }),
        ProtocolKind::AnthropicMessages => json!({
            "model": model_id,
            "stream": false,
            "max_tokens": 32,
            "messages": [{
                "role": "user",
                "content": [
                    {
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": "image/png",
                            "data": RED_16X16_PNG_BASE64
                        }
                    },
                    { "type": "text", "text": prompt }
                ]
            }]
        }),
        ProtocolKind::GeminiNative => json!({
            "contents": [{
                "role": "user",
                "parts": [
                    {
                        "inline_data": {
                            "mime_type": "image/png",
                            "data": RED_16X16_PNG_BASE64
                        }
                    },
                    { "text": prompt }
                ]
            }],
            "generationConfig": { "maxOutputTokens": 32 }
        }),
    }
}

fn build_tools_payload(protocol: ProtocolKind, model_id: &str) -> Value {
    let prompt = "What is the current weather in Tokyo? Call the get_weather tool.";
    match protocol {
        ProtocolKind::OpenAiChat => json!({
            "model": model_id,
            "stream": false,
            "max_tokens": 128,
            "messages": [{ "role": "user", "content": prompt }],
            "tools": [{
                "type": "function",
                "function": {
                    "name": "get_weather",
                    "description": "Get the current weather for a city",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "city": { "type": "string", "description": "City name" }
                        },
                        "required": ["city"]
                    }
                }
            }],
            "tool_choice": "auto"
        }),
        ProtocolKind::OpenAiResponses => json!({
            "model": model_id,
            "stream": false,
            "max_output_tokens": 128,
            "input": prompt,
            "tools": [{
                "type": "function",
                "name": "get_weather",
                "description": "Get the current weather for a city",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "city": { "type": "string", "description": "City name" }
                    },
                    "required": ["city"]
                }
            }],
            "tool_choice": "auto"
        }),
        ProtocolKind::AnthropicMessages => json!({
            "model": model_id,
            "stream": false,
            "max_tokens": 128,
            "messages": [{ "role": "user", "content": prompt }],
            "tools": [{
                "name": "get_weather",
                "description": "Get the current weather for a city",
                "input_schema": {
                    "type": "object",
                    "properties": {
                        "city": { "type": "string", "description": "City name" }
                    },
                    "required": ["city"]
                }
            }],
            "tool_choice": { "type": "auto" }
        }),
        ProtocolKind::GeminiNative => json!({
            "contents": [{ "role": "user", "parts": [{ "text": prompt }] }],
            "tools": [{
                "functionDeclarations": [{
                    "name": "get_weather",
                    "description": "Get the current weather for a city",
                    "parameters": {
                        "type": "OBJECT",
                        "properties": {
                            "city": { "type": "STRING" }
                        },
                        "required": ["city"]
                    }
                }]
            }],
            "toolConfig": { "functionCallingConfig": { "mode": "AUTO" } },
            "generationConfig": { "maxOutputTokens": 128 }
        }),
    }
}

fn build_reasoning_payload(protocol: ProtocolKind, model_id: &str) -> Value {
    let prompt = "Which is larger: 9.11 or 9.9? Answer briefly.";
    match protocol {
        ProtocolKind::OpenAiChat => json!({
            "model": model_id,
            "stream": false,
            "max_tokens": 256,
            "messages": [{ "role": "user", "content": prompt }]
        }),
        ProtocolKind::OpenAiResponses => json!({
            "model": model_id,
            "stream": false,
            "max_output_tokens": 256,
            "input": prompt,
            "reasoning": { "effort": "low" }
        }),
        ProtocolKind::AnthropicMessages => json!({
            "model": model_id,
            "stream": false,
            "max_tokens": 1280,
            "thinking": { "type": "enabled", "budget_tokens": 1024 },
            "messages": [{ "role": "user", "content": prompt }]
        }),
        ProtocolKind::GeminiNative => json!({
            "contents": [{ "role": "user", "parts": [{ "text": prompt }] }],
            "generationConfig": {
                "maxOutputTokens": 256,
                "thinkingConfig": { "includeThoughts": true }
            }
        }),
    }
}

fn build_structured_output_payload(protocol: ProtocolKind, model_id: &str) -> Value {
    let prompt = "Return a JSON object with a single boolean field `ok` set to true.";
    let schema = json!({
        "type": "object",
        "properties": { "ok": { "type": "boolean" } },
        "required": ["ok"],
        "additionalProperties": false
    });
    match protocol {
        ProtocolKind::OpenAiChat => json!({
            "model": model_id,
            "stream": false,
            "max_tokens": 64,
            "messages": [{ "role": "user", "content": prompt }],
            "response_format": {
                "type": "json_schema",
                "json_schema": {
                    "name": "probe_ok",
                    "strict": true,
                    "schema": schema
                }
            }
        }),
        ProtocolKind::OpenAiResponses => json!({
            "model": model_id,
            "stream": false,
            "max_output_tokens": 64,
            "input": prompt,
            "text": {
                "format": {
                    "type": "json_schema",
                    "name": "probe_ok",
                    "strict": true,
                    "schema": schema
                }
            }
        }),
        ProtocolKind::AnthropicMessages => json!({
            "model": model_id,
            "stream": false,
            "max_tokens": 64,
            "system": "Respond with ONLY raw valid JSON matching {\"ok\": true} and no markdown fences.",
            "messages": [{ "role": "user", "content": prompt }]
        }),
        ProtocolKind::GeminiNative => json!({
            "contents": [{ "role": "user", "parts": [{ "text": prompt }] }],
            "generationConfig": {
                "maxOutputTokens": 64,
                "responseMimeType": "application/json",
                "responseSchema": {
                    "type": "OBJECT",
                    "properties": { "ok": { "type": "BOOLEAN" } },
                    "required": ["ok"]
                }
            }
        }),
    }
}

fn extract_reply_text(protocol: ProtocolKind, val: &Value) -> String {
    match protocol {
        ProtocolKind::OpenAiChat => val
            .pointer("/choices/0/message/content")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        ProtocolKind::OpenAiResponses => {
            if let Some(t) = val.get("output_text").and_then(Value::as_str) {
                return t.to_string();
            }
            let mut out = String::new();
            if let Some(items) = val.get("output").and_then(Value::as_array) {
                for item in items {
                    if let Some(content) = item.get("content").and_then(Value::as_array) {
                        for part in content {
                            if let Some(t) = part.get("text").and_then(Value::as_str) {
                                out.push_str(t);
                            }
                        }
                    }
                }
            }
            out
        }
        ProtocolKind::AnthropicMessages => {
            let mut out = String::new();
            if let Some(blocks) = val.get("content").and_then(Value::as_array) {
                for b in blocks {
                    if b.get("type").and_then(Value::as_str) == Some("text") {
                        if let Some(t) = b.get("text").and_then(Value::as_str) {
                            out.push_str(t);
                        }
                    }
                }
            }
            out
        }
        ProtocolKind::GeminiNative => {
            let mut out = String::new();
            if let Some(parts) = val
                .pointer("/candidates/0/content/parts")
                .and_then(Value::as_array)
            {
                for part in parts {
                    if part.get("thought").and_then(Value::as_bool) != Some(true) {
                        if let Some(t) = part.get("text").and_then(Value::as_str) {
                            out.push_str(t);
                        }
                    }
                }
            }
            out
        }
    }
}

fn evaluate_active_probe(
    protocol: ProtocolKind,
    capability: CapabilityKey,
    val: &Value,
) -> (bool, Option<String>) {
    match capability {
        CapabilityKey::Vision => {
            let text = extract_reply_text(protocol, val);
            let lower = text.to_ascii_lowercase();
            // Whole word: `contains("red")` passed refusals like "I can't
            // see the image you sha*red*" or "rende*red*".
            let passed = lower
                .split(|c: char| !c.is_ascii_alphanumeric())
                .any(|word| word == "red")
                || text.contains('红');
            let detail = if text.trim().is_empty() {
                Some("empty reply".into())
            } else {
                Some(text.trim().chars().take(80).collect())
            };
            (passed, detail)
        }
        CapabilityKey::Tools => {
            let has_tool_call = match protocol {
                ProtocolKind::OpenAiChat => val
                    .pointer("/choices/0/message/tool_calls")
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty()),
                ProtocolKind::OpenAiResponses => val
                    .get("output")
                    .and_then(Value::as_array)
                    .is_some_and(|items| {
                        items
                            .iter()
                            .any(|i| i.get("type").and_then(Value::as_str) == Some("function_call"))
                    }),
                ProtocolKind::AnthropicMessages => val
                    .get("content")
                    .and_then(Value::as_array)
                    .is_some_and(|blocks| {
                        blocks
                            .iter()
                            .any(|b| b.get("type").and_then(Value::as_str) == Some("tool_use"))
                    }),
                ProtocolKind::GeminiNative => val
                    .pointer("/candidates/0/content/parts")
                    .and_then(Value::as_array)
                    .is_some_and(|parts| parts.iter().any(|p| p.get("functionCall").is_some())),
            };
            (
                has_tool_call,
                Some(if has_tool_call {
                    "structured tool call returned".into()
                } else {
                    "no structured tool call in response".into()
                }),
            )
        }
        CapabilityKey::Reasoning => {
            let text = extract_reply_text(protocol, val);
            let has_think_tag =
                text.to_ascii_lowercase().contains("<think>") && text.len() > "<think>".len();
            let has_structured_reasoning = match protocol {
                // OpenAI never returns the trace itself, only a count of
                // hidden reasoning tokens — which is just as conclusive.
                ProtocolKind::OpenAiChat => {
                    val.pointer("/choices/0/message/reasoning_content")
                        .or_else(|| val.pointer("/choices/0/message/reasoning"))
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.trim().is_empty())
                        || val
                            .pointer("/usage/completion_tokens_details/reasoning_tokens")
                            .and_then(Value::as_u64)
                            .is_some_and(|n| n > 0)
                }
                ProtocolKind::OpenAiResponses => {
                    val.get("output")
                        .and_then(Value::as_array)
                        .is_some_and(|items| {
                            items
                                .iter()
                                .any(|i| i.get("type").and_then(Value::as_str) == Some("reasoning"))
                        })
                        || val
                            .pointer("/usage/output_tokens_details/reasoning_tokens")
                            .and_then(Value::as_u64)
                            .is_some_and(|n| n > 0)
                }
                ProtocolKind::AnthropicMessages => val
                    .get("content")
                    .and_then(Value::as_array)
                    .is_some_and(|blocks| {
                        blocks.iter().any(|b| {
                            b.get("type").and_then(Value::as_str) == Some("thinking")
                                && b.get("thinking")
                                    .and_then(Value::as_str)
                                    .is_some_and(|s| !s.trim().is_empty())
                        })
                    }),
                ProtocolKind::GeminiNative => val
                    .pointer("/candidates/0/content/parts")
                    .and_then(Value::as_array)
                    .is_some_and(|parts| {
                        parts
                            .iter()
                            .any(|p| p.get("thought").and_then(Value::as_bool) == Some(true))
                    }),
            };
            let passed = has_structured_reasoning || has_think_tag;
            (
                passed,
                Some(if passed {
                    "reasoning trace emitted".into()
                } else {
                    "no reasoning trace emitted".into()
                }),
            )
        }
        CapabilityKey::StructuredOutput => {
            let text = extract_reply_text(protocol, val);
            let trimmed = text.trim();
            match serde_json::from_str::<Value>(trimmed) {
                Ok(parsed) if parsed.get("ok") == Some(&Value::Bool(true)) => {
                    (true, Some("valid JSON {\"ok\": true}".into()))
                }
                Ok(_) => (false, Some("JSON parsed but `ok` was not true".into())),
                Err(_) => (
                    false,
                    Some(format!(
                        "invalid JSON output: {}",
                        trimmed.chars().take(60).collect::<String>()
                    )),
                ),
            }
        }
        _ => (false, Some("unsupported active capability probe".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vision_probe_requires_the_word_red_not_a_substring() {
        let reply = |t: &str| json!({ "choices": [{ "message": { "content": t } }] });
        let eval = |t: &str| {
            evaluate_active_probe(ProtocolKind::OpenAiChat, CapabilityKey::Vision, &reply(t)).0
        };
        assert!(eval("Red."));
        assert!(eval("红色"));
        assert!(!eval("I can't see the image you shared."));
        assert!(!eval("The image could not be rendered."));
    }

    #[test]
    fn openai_hidden_reasoning_tokens_count_as_reasoning() {
        let val = json!({
            "choices": [{ "message": { "content": "9.9" } }],
            "usage": { "completion_tokens_details": { "reasoning_tokens": 64 } }
        });
        assert!(evaluate_active_probe(ProtocolKind::OpenAiChat, CapabilityKey::Reasoning, &val).0);
        let none = json!({ "choices": [{ "message": { "content": "9.9" } }] });
        assert!(
            !evaluate_active_probe(ProtocolKind::OpenAiChat, CapabilityKey::Reasoning, &none).0
        );
    }
}
