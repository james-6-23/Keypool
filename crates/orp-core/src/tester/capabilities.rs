//! Tier-1 Model Capabilities (zero-token metadata + model ID heuristics).
//!
//! Authoritative provider metadata (New API `supported_endpoint_types`,
//! OpenRouter `architecture`/`supported_parameters`, Gemini
//! `supportedGenerationMethods`, Ollama/LM Studio `capabilities`) always takes
//! precedence over model-name heuristics and is tagged `CapabilitySource::Metadata`.

use std::collections::BTreeMap;

use serde_json::Value;

use super::{CapabilityBadge, CapabilityKey, CapabilitySource, ProtocolKind};

/// Extract supported wire protocols from New API / One API model metadata
/// (`supported_endpoint_types`), returning an empty vec when not present.
pub fn extract_supported_protocols_from_metadata(raw: &Value) -> Vec<ProtocolKind> {
    let mut out = Vec::new();
    let Some(arr) = raw
        .get("supported_endpoint_types")
        .and_then(Value::as_array)
    else {
        return out;
    };

    for item in arr {
        let Some(s) = item.as_str() else { continue };
        let mapped = match s.to_ascii_lowercase().as_str() {
            "openai" | "openai-chat" | "chat" | "chat_completions" => {
                Some(ProtocolKind::OpenAiChat)
            }
            "openai-response" | "openai-responses" | "responses" | "response" => {
                Some(ProtocolKind::OpenAiResponses)
            }
            "anthropic" | "anthropic-messages" | "claude" | "messages" => {
                Some(ProtocolKind::AnthropicMessages)
            }
            "gemini" | "gemini-native" | "google" => Some(ProtocolKind::GeminiNative),
            _ => None,
        };
        if let Some(proto) = mapped {
            if !out.contains(&proto) {
                out.push(proto);
            }
        }
    }
    out
}

/// Infer Tier-1 capability badges for a model from authoritative provider
/// metadata first, supplemented by canonicalized model ID heuristics.
pub fn infer_capabilities(model_id: &str, raw_meta: Option<&Value>) -> Vec<CapabilityBadge> {
    let mut badges: BTreeMap<CapabilityKey, CapabilityBadge> = BTreeMap::new();

    if let Some(meta) = raw_meta {
        extract_metadata_capabilities(meta, &mut badges);
    }

    // Specialized non-chat models should not receive chat heuristics.
    let specialized_non_chat = is_embedding_name(model_id)
        || is_rerank_name(model_id)
        || is_image_gen_name(model_id)
        || is_audio_video_or_moderation_name(model_id)
        || badges.contains_key(&CapabilityKey::Embedding)
        || badges.contains_key(&CapabilityKey::Rerank)
        || badges.contains_key(&CapabilityKey::ImageGen);

    if is_embedding_name(model_id) {
        insert_inferred(&mut badges, CapabilityKey::Embedding, None);
    }
    if is_rerank_name(model_id) {
        insert_inferred(&mut badges, CapabilityKey::Rerank, None);
    }
    if is_image_gen_name(model_id) {
        insert_inferred(&mut badges, CapabilityKey::ImageGen, None);
    }

    if !specialized_non_chat {
        if let Some(catalog_entry) =
            super::models_catalog::global_catalog().lookup(model_id, None, None)
        {
            let src_detail = Some("models.dev".to_string());
            if catalog_entry.vision {
                insert_inferred(&mut badges, CapabilityKey::Vision, src_detail.clone());
            }
            if catalog_entry.tool_call {
                insert_inferred(&mut badges, CapabilityKey::Tools, src_detail.clone());
            }
            if catalog_entry.reasoning {
                insert_inferred(&mut badges, CapabilityKey::Reasoning, src_detail.clone());
            }
            if catalog_entry.structured_output {
                insert_inferred(
                    &mut badges,
                    CapabilityKey::StructuredOutput,
                    src_detail.clone(),
                );
            }
            if catalog_entry.pdf || catalog_entry.attachment {
                insert_inferred(&mut badges, CapabilityKey::Files, src_detail);
            }
        } else {
            apply_model_id_heuristics(model_id, &mut badges);
        }
    }

    badges.into_values().collect()
}

/// Returns `true` for non-chat generation/utility models (image, video, audio,
/// TTS, STT, embedding, rerank, moderation) that should be unchecked by default
/// during batch chat probing.
pub fn should_skip_batch_by_default(model_id: &str, raw_meta: Option<&Value>) -> bool {
    if is_embedding_name(model_id)
        || is_rerank_name(model_id)
        || is_image_gen_name(model_id)
        || is_audio_video_or_moderation_name(model_id)
    {
        return true;
    }

    if let Some(meta) = raw_meta {
        // New API supported_endpoint_types containing only non-chat endpoints
        if let Some(arr) = meta
            .get("supported_endpoint_types")
            .and_then(Value::as_array)
        {
            if !arr.is_empty() {
                let has_chat_endpoint = arr.iter().filter_map(Value::as_str).any(|s| {
                    matches!(
                        s.to_ascii_lowercase().as_str(),
                        "openai"
                            | "openai-chat"
                            | "openai-response"
                            | "openai-responses"
                            | "anthropic"
                            | "gemini"
                            | "messages"
                            | "responses"
                    )
                });
                if !has_chat_endpoint {
                    return true;
                }
            }
        }

        // OpenRouter architecture.output_modalities without "text"
        if let Some(out_mods) = meta
            .pointer("/architecture/output_modalities")
            .and_then(Value::as_array)
        {
            if !out_mods.is_empty()
                && !out_mods
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|m| m.eq_ignore_ascii_case("text"))
            {
                return true;
            }
        }

        // Gemini supportedGenerationMethods without generateContent
        if let Some(methods) = meta
            .get("supportedGenerationMethods")
            .and_then(Value::as_array)
        {
            if !methods.is_empty()
                && !methods
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|m| m.eq_ignore_ascii_case("generateContent"))
            {
                return true;
            }
        }
    }

    if raw_meta.is_none() {
        if let Some(catalog_entry) =
            super::models_catalog::global_catalog().lookup(model_id, None, None)
        {
            if !catalog_entry.text_output {
                return true;
            }
        }
    }

    false
}

fn insert_metadata(
    badges: &mut BTreeMap<CapabilityKey, CapabilityBadge>,
    capability: CapabilityKey,
    detail: Option<String>,
) {
    badges.insert(
        capability,
        CapabilityBadge {
            capability,
            source: CapabilitySource::Metadata,
            detail,
        },
    );
}

fn insert_inferred(
    badges: &mut BTreeMap<CapabilityKey, CapabilityBadge>,
    capability: CapabilityKey,
    detail: Option<String>,
) {
    badges.entry(capability).or_insert(CapabilityBadge {
        capability,
        source: CapabilitySource::Inferred,
        detail,
    });
}

fn extract_metadata_capabilities(
    meta: &Value,
    badges: &mut BTreeMap<CapabilityKey, CapabilityBadge>,
) {
    // 1. OpenRouter architecture.input_modalities / output_modalities
    if let Some(inputs) = meta
        .pointer("/architecture/input_modalities")
        .and_then(Value::as_array)
    {
        for m in inputs.iter().filter_map(Value::as_str) {
            match m.to_ascii_lowercase().as_str() {
                "image" | "vision" => insert_metadata(
                    badges,
                    CapabilityKey::Vision,
                    Some("input_modalities".into()),
                ),
                "file" | "pdf" | "document" => insert_metadata(
                    badges,
                    CapabilityKey::Files,
                    Some("input_modalities".into()),
                ),
                _ => {}
            }
        }
    }
    if let Some(outputs) = meta
        .pointer("/architecture/output_modalities")
        .and_then(Value::as_array)
    {
        for m in outputs.iter().filter_map(Value::as_str) {
            if m.eq_ignore_ascii_case("image") {
                insert_metadata(
                    badges,
                    CapabilityKey::ImageGen,
                    Some("output_modalities".into()),
                );
            }
        }
    }
    if let Some(modality) = meta
        .pointer("/architecture/modality")
        .and_then(Value::as_str)
    {
        let lower = modality.to_ascii_lowercase();
        if let Some((lhs, rhs)) = lower.split_once("->") {
            if lhs.contains("image") {
                insert_metadata(badges, CapabilityKey::Vision, Some("modality".into()));
            }
            if lhs.contains("file") {
                insert_metadata(badges, CapabilityKey::Files, Some("modality".into()));
            }
            if rhs.contains("image") {
                insert_metadata(badges, CapabilityKey::ImageGen, Some("modality".into()));
            }
        }
    }

    // 2. OpenRouter supported_parameters
    if let Some(params) = meta.get("supported_parameters").and_then(Value::as_array) {
        for p in params.iter().filter_map(Value::as_str) {
            match p.to_ascii_lowercase().as_str() {
                "tools" | "tool_choice" | "functions" => insert_metadata(
                    badges,
                    CapabilityKey::Tools,
                    Some("supported_parameters".into()),
                ),
                "reasoning" | "include_reasoning" | "reasoning_effort" => insert_metadata(
                    badges,
                    CapabilityKey::Reasoning,
                    Some("supported_parameters".into()),
                ),
                "structured_outputs" | "response_format" => insert_metadata(
                    badges,
                    CapabilityKey::StructuredOutput,
                    Some("supported_parameters".into()),
                ),
                "web_search_options" | "web_search" => insert_metadata(
                    badges,
                    CapabilityKey::WebSearch,
                    Some("supported_parameters".into()),
                ),
                _ => {}
            }
        }
    }

    // 3. New API supported_endpoint_types
    if let Some(types) = meta
        .get("supported_endpoint_types")
        .and_then(Value::as_array)
    {
        for t in types.iter().filter_map(Value::as_str) {
            match t.to_ascii_lowercase().as_str() {
                "image-generation" | "image" | "images" | "midjourney" | "dall-e" => {
                    insert_metadata(
                        badges,
                        CapabilityKey::ImageGen,
                        Some("supported_endpoint_types".into()),
                    );
                }
                "embeddings" | "embedding" => {
                    insert_metadata(
                        badges,
                        CapabilityKey::Embedding,
                        Some("supported_endpoint_types".into()),
                    );
                }
                "rerank" => {
                    insert_metadata(
                        badges,
                        CapabilityKey::Rerank,
                        Some("supported_endpoint_types".into()),
                    );
                }
                _ => {}
            }
        }
    }

    // 4. Gemini supportedGenerationMethods & thinking flag
    if let Some(methods) = meta
        .get("supportedGenerationMethods")
        .and_then(Value::as_array)
    {
        for m in methods.iter().filter_map(Value::as_str) {
            match m {
                "embedContent" | "batchEmbedContents" | "embedText" => insert_metadata(
                    badges,
                    CapabilityKey::Embedding,
                    Some("supportedGenerationMethods".into()),
                ),
                "generateImages" | "predict" => insert_metadata(
                    badges,
                    CapabilityKey::ImageGen,
                    Some("supportedGenerationMethods".into()),
                ),
                _ => {}
            }
        }
    }
    if meta.get("thinking").and_then(Value::as_bool) == Some(true) {
        insert_metadata(badges, CapabilityKey::Reasoning, Some("thinking".into()));
    }

    // 5. Ollama / LM Studio `capabilities` (array of strings or object of bools)
    if let Some(caps) = meta.get("capabilities") {
        if let Some(arr) = caps.as_array() {
            for c in arr.iter().filter_map(Value::as_str) {
                map_capability_token(c, "capabilities", badges);
            }
        } else if let Some(obj) = caps.as_object() {
            for (k, v) in obj {
                if v.as_bool() == Some(true) {
                    map_capability_token(k, "capabilities", badges);
                }
            }
        }
    }
}

fn map_capability_token(
    token: &str,
    source_detail: &str,
    badges: &mut BTreeMap<CapabilityKey, CapabilityBadge>,
) {
    match token.to_ascii_lowercase().as_str() {
        "vision" | "image" | "images" | "multimodal" => {
            insert_metadata(badges, CapabilityKey::Vision, Some(source_detail.into()))
        }
        "tools" | "tool_use" | "function_calling" | "functions" => {
            insert_metadata(badges, CapabilityKey::Tools, Some(source_detail.into()))
        }
        "thinking" | "reasoning" => {
            insert_metadata(badges, CapabilityKey::Reasoning, Some(source_detail.into()))
        }
        "structured_output" | "structured_outputs" | "json_schema" | "json" => insert_metadata(
            badges,
            CapabilityKey::StructuredOutput,
            Some(source_detail.into()),
        ),
        "files" | "file" | "pdf" | "document" => {
            insert_metadata(badges, CapabilityKey::Files, Some(source_detail.into()))
        }
        "web_search" | "search" => {
            insert_metadata(badges, CapabilityKey::WebSearch, Some(source_detail.into()))
        }
        "embedding" | "embeddings" => {
            insert_metadata(badges, CapabilityKey::Embedding, Some(source_detail.into()))
        }
        "rerank" | "reranking" => {
            insert_metadata(badges, CapabilityKey::Rerank, Some(source_detail.into()))
        }
        "image_generation" | "image_gen" | "imagegen" => {
            insert_metadata(badges, CapabilityKey::ImageGen, Some(source_detail.into()))
        }
        _ => {}
    }
}

/// Canonicalize a model ID by lowercasing and stripping vendor prefix (`openai/`)
/// and OpenRouter-style variant suffixes (`:free`, `:beta`, etc.).
fn canonical_model_name(model_id: &str) -> (String, Vec<String>) {
    let lower = model_id.trim().to_ascii_lowercase();
    let without_vendor = lower
        .rsplit_once('/')
        .map(|(_, tail)| tail)
        .unwrap_or(&lower);
    let mut tags = Vec::new();
    let mut parts = without_vendor.split(':');
    let base = parts.next().unwrap_or(without_vendor).to_string();
    for tag in parts {
        tags.push(tag.to_string());
    }
    (base, tags)
}

fn is_embedding_name(model_id: &str) -> bool {
    let (name, _) = canonical_model_name(model_id);
    name.contains("embed")
        || name.starts_with("bge-m3")
        || name.starts_with("bge-large")
        || name.starts_with("bge-base")
        || name.starts_with("bge-small")
        || name.starts_with("e5-")
        || name.starts_with("gte-")
}

fn is_rerank_name(model_id: &str) -> bool {
    let (name, _) = canonical_model_name(model_id);
    name.contains("rerank")
}

fn is_image_gen_name(model_id: &str) -> bool {
    let (name, _) = canonical_model_name(model_id);
    name.contains("dall-e")
        || name.contains("gpt-image")
        || name.starts_with("imagen")
        || name.contains("flux")
        || name.contains("midjourney")
        || name.contains("stable-diffusion")
        || name.starts_with("sdxl")
        || name.starts_with("sd3")
        || name.contains("ideogram")
        || name.contains("recraft")
        || name.contains("seedream")
        || name.contains("cogview")
        || name.contains("kolors")
        || name.contains("wanx")
        || name.contains("-image-generation")
        || name.contains("image-gen")
}

fn is_audio_video_or_moderation_name(model_id: &str) -> bool {
    let (name, _) = canonical_model_name(model_id);
    name.starts_with("whisper")
        || name.contains("-whisper")
        || name.starts_with("tts-")
        || name.ends_with("-tts")
        || name.contains("-tts-")
        || name.contains("transcribe")
        || name.contains("moderation")
        || name.starts_with("sora")
        || name.starts_with("veo")
        || name.starts_with("kling")
        || name.starts_with("runway")
        || name.starts_with("luma")
        || name.starts_with("cogvideo")
        || name.contains("-video")
        || name.contains("speech-")
        || name.contains("-realtime")
        || name.contains("audio-preview")
}

fn apply_model_id_heuristics(
    model_id: &str,
    badges: &mut BTreeMap<CapabilityKey, CapabilityBadge>,
) {
    let (name, tags) = canonical_model_name(model_id);
    let full_lower = model_id.to_ascii_lowercase();

    // Variant tag signals
    if tags.iter().any(|t| t == "thinking" || t == "reasoning") {
        insert_inferred(badges, CapabilityKey::Reasoning, None);
    }
    if tags.iter().any(|t| t == "online")
        || name.contains("sonar")
        || full_lower.contains("perplexity/")
        || name.contains("search-preview")
        || name.contains("web-search")
    {
        insert_inferred(badges, CapabilityKey::WebSearch, None);
    }

    let is_gpt_modern = name.starts_with("gpt-4o")
        || name.starts_with("gpt-4.1")
        || name.starts_with("gpt-4.5")
        || name.starts_with("gpt-5")
        || name.starts_with("gpt-6");
    let is_o_series = name == "o1"
        || name.starts_with("o1-")
        || name == "o3"
        || name.starts_with("o3-")
        || name == "o4"
        || name.starts_with("o4-");
    let is_claude_3_or_4 = name.starts_with("claude-3")
        || name.starts_with("claude-4")
        || name.starts_with("claude-sonnet-4")
        || name.starts_with("claude-opus-4")
        || name.starts_with("claude-haiku-4");
    let is_gemini_modern = name.starts_with("gemini-1.5")
        || name.starts_with("gemini-2")
        || name.starts_with("gemini-3")
        || name.starts_with("gemini-exp");

    // Vision
    if is_gpt_modern
        || is_o_series
        || is_claude_3_or_4
        || is_gemini_modern
        || name.starts_with("gpt-4-turbo")
        || name.contains("vision")
        || name.contains("-vl")
        || name.starts_with("qvq")
        || name.starts_with("glm-4v")
        || name.starts_with("glm-4.5v")
        || name.starts_with("glm-4.6v")
        || name.starts_with("pixtral")
        || name.starts_with("llava")
        || name.starts_with("internvl")
        || name.starts_with("grok-3")
        || name.starts_with("grok-4")
    {
        insert_inferred(badges, CapabilityKey::Vision, None);
    }

    // Tools / Function Calling
    if is_gpt_modern
        || is_o_series
        || is_claude_3_or_4
        || is_gemini_modern
        || name.starts_with("gpt-4")
        || name.starts_with("gpt-3.5")
        || name.starts_with("codex")
        || name.starts_with("deepseek-chat")
        || name.starts_with("deepseek-v3")
        || name.starts_with("deepseek-v4")
        || name.starts_with("deepseek-reasoner")
        || name.starts_with("qwen2.5")
        || name.starts_with("qwen3")
        || name.starts_with("qwen-max")
        || name.starts_with("qwen-plus")
        || name.starts_with("qwen-turbo")
        || name.starts_with("glm-4")
        || name.starts_with("kimi")
        || name.starts_with("moonshot")
        || name.starts_with("mistral")
        || name.starts_with("mixtral")
        || name.starts_with("llama-3.1")
        || name.starts_with("llama-3.2")
        || name.starts_with("llama-3.3")
        || name.starts_with("llama-4")
        || name.starts_with("grok-2")
        || name.starts_with("grok-3")
        || name.starts_with("grok-4")
        || name.starts_with("command-r")
        || name.starts_with("doubao")
        || name.starts_with("minimax")
    {
        insert_inferred(badges, CapabilityKey::Tools, None);
    }

    // Reasoning / Thinking
    if is_o_series
        || name.starts_with("gpt-5")
        || name.starts_with("gpt-6")
        || name.contains("reasoner")
        || name.contains("thinking")
        || name.starts_with("deepseek-r1")
        || name.starts_with("qwq")
        || name.starts_with("qvq")
        || name.starts_with("qwen3")
        || name.starts_with("claude-3.7")
        || name.starts_with("claude-3-7")
        || name.starts_with("claude-4")
        || name.starts_with("claude-sonnet-4")
        || name.starts_with("claude-opus-4")
        || name.starts_with("claude-haiku-4")
        || name.starts_with("gemini-2.5")
        || name.starts_with("gemini-3")
        || name.starts_with("grok-3-mini")
        || name.starts_with("grok-4")
        || name.starts_with("glm-z1")
        || name.starts_with("glm-4.5")
        || name.starts_with("glm-4.6")
        || name.starts_with("kimi-k2")
    {
        insert_inferred(badges, CapabilityKey::Reasoning, None);
    }

    // Structured Output (JSON Schema)
    if is_gpt_modern
        || is_o_series
        || is_gemini_modern
        || name.starts_with("claude-3.5")
        || name.starts_with("claude-3-5")
        || name.starts_with("claude-3.7")
        || name.starts_with("claude-3-7")
        || name.starts_with("claude-4")
        || name.starts_with("claude-sonnet-4")
        || name.starts_with("claude-opus-4")
        || name.starts_with("claude-haiku-4")
        || name.starts_with("deepseek-chat")
        || name.starts_with("deepseek-v3")
        || name.starts_with("deepseek-v4")
        || name.starts_with("qwen2.5")
        || name.starts_with("qwen3")
        || name.starts_with("grok-3")
        || name.starts_with("grok-4")
        || name.starts_with("mistral-large")
    {
        insert_inferred(badges, CapabilityKey::StructuredOutput, None);
    }

    // Files / Document Input
    if is_gpt_modern
        || is_gemini_modern
        || name.starts_with("claude-3.5")
        || name.starts_with("claude-3-5")
        || name.starts_with("claude-3.7")
        || name.starts_with("claude-3-7")
        || name.starts_with("claude-4")
        || name.starts_with("claude-sonnet-4")
        || name.starts_with("claude-opus-4")
        || name.starts_with("claude-haiku-4")
        || name.starts_with("kimi")
        || name.starts_with("moonshot")
    {
        insert_inferred(badges, CapabilityKey::Files, None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn openrouter_metadata_takes_precedence_over_heuristics() {
        let meta = json!({
            "id": "custom/my-model",
            "architecture": {
                "input_modalities": ["text", "image", "file"],
                "output_modalities": ["text"]
            },
            "supported_parameters": ["tools", "reasoning", "structured_outputs"]
        });
        let badges = infer_capabilities("custom/my-model", Some(&meta));
        let find = |k| badges.iter().find(|b| b.capability == k);
        assert_eq!(
            find(CapabilityKey::Vision).unwrap().source,
            CapabilitySource::Metadata
        );
        assert_eq!(
            find(CapabilityKey::Files).unwrap().source,
            CapabilitySource::Metadata
        );
        assert_eq!(
            find(CapabilityKey::Tools).unwrap().source,
            CapabilitySource::Metadata
        );
        assert_eq!(
            find(CapabilityKey::Reasoning).unwrap().source,
            CapabilitySource::Metadata
        );
        assert_eq!(
            find(CapabilityKey::StructuredOutput).unwrap().source,
            CapabilitySource::Metadata
        );
        assert!(!should_skip_batch_by_default(
            "custom/my-model",
            Some(&meta)
        ));
    }

    #[test]
    fn non_chat_models_are_skipped_by_default() {
        for id in [
            "text-embedding-3-large",
            "dall-e-3",
            "gpt-image-1",
            "whisper-1",
            "tts-1-hd",
            "bge-reranker-v2-m3",
            "omni-moderation-latest",
        ] {
            assert!(
                should_skip_batch_by_default(id, None),
                "{id} should be skipped in batch by default"
            );
        }
        assert!(!should_skip_batch_by_default("gpt-6-astra", None));
        assert!(!should_skip_batch_by_default("claude-sonnet-4-5", None));
    }

    #[test]
    fn extracts_new_api_supported_endpoint_types() {
        let meta = json!({
            "id": "claude-sonnet-4-5",
            "supported_endpoint_types": ["openai", "openai-response", "anthropic"]
        });
        let protos = extract_supported_protocols_from_metadata(&meta);
        assert_eq!(
            protos,
            vec![
                ProtocolKind::OpenAiChat,
                ProtocolKind::OpenAiResponses,
                ProtocolKind::AnthropicMessages,
            ]
        );
    }

    #[test]
    fn infers_new_generation_models_from_models_dev_catalog() {
        let badges = infer_capabilities("MiniMax-M4", None);
        let has = |k| badges.iter().any(|b| b.capability == k);
        assert!(has(CapabilityKey::Tools));
        assert!(has(CapabilityKey::Reasoning));
        assert!(has(CapabilityKey::Vision));
        assert!(badges
            .iter()
            .any(|b| b.detail.as_deref() == Some("models.dev")));
    }
}
