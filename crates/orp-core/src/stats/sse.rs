//! Incremental, byte-preserving token usage extraction for OpenAI Chat
//! Completions, OpenAI/DeepSeek Responses, Anthropic Messages, and Google
//! Gemini native `generateContent` / `streamGenerateContent`.
//!
//! Operates strictly on a read-only tee of raw bytes: never mutates or buffers
//! the relayed body, caps per-line scratch memory so a pathological upstream
//! line cannot OOM the proxy, and gracefully skips malformed JSON.

use serde_json::Value;

use crate::provider::ApiFormat;

/// Maximum buffered bytes for a single SSE line before we stop accumulating
/// that line (and resume on the next `\n`). Large enough for any real `usage`
/// chunk while preventing unbounded memory growth on giant base64 lines.
const MAX_LINE_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TokenUsage {
    pub prompt_tokens: Option<u64>,
    pub completion_tokens: Option<u64>,
}

impl TokenUsage {
    fn merge(&mut self, other: TokenUsage) {
        if let Some(p) = other.prompt_tokens {
            self.prompt_tokens = Some(p);
        }
        if let Some(c) = other.completion_tokens {
            self.completion_tokens = Some(c);
        }
    }
}

/// Incremental SSE line scanner fed chunk-by-chunk from `UsageTeeStream`.
pub struct SseUsageParser {
    format: ApiFormat,
    buf: Vec<u8>,
    overflowed_line: bool,
    usage: TokenUsage,
}

impl SseUsageParser {
    pub fn new(format: ApiFormat) -> Self {
        Self {
            format,
            buf: Vec::with_capacity(1024),
            overflowed_line: false,
            usage: TokenUsage::default(),
        }
    }

    /// Feed a raw chunk of uncompressed UTF-8 SSE bytes.
    pub fn push_chunk(&mut self, chunk: &[u8]) {
        for &byte in chunk {
            if byte == b'\n' {
                if !self.overflowed_line {
                    self.process_line();
                }
                self.buf.clear();
                self.overflowed_line = false;
            } else if !self.overflowed_line {
                if self.buf.len() < MAX_LINE_BYTES {
                    self.buf.push(byte);
                } else {
                    self.buf.clear();
                    self.overflowed_line = true;
                }
            }
        }
    }

    /// Flush any trailing line without a final newline and return the captured usage.
    pub fn finish(mut self) -> TokenUsage {
        if !self.overflowed_line && !self.buf.is_empty() {
            self.process_line();
        }
        self.usage
    }

    pub fn snapshot(&self) -> TokenUsage {
        self.usage
    }

    fn process_line(&mut self) {
        let Ok(line) = std::str::from_utf8(&self.buf) else {
            return;
        };
        let line = line.trim();
        let Some(payload) = line.strip_prefix("data:") else {
            return;
        };
        let payload = payload.trim();
        if payload.is_empty() || payload == "[DONE]" {
            return;
        }
        let Ok(value) = serde_json::from_str::<Value>(payload) else {
            return;
        };
        if let Some(extracted) = extract_usage_from_value(self.format, &value) {
            self.usage.merge(extracted);
        }
    }
}

/// Extract token usage from a buffered (non-streaming) JSON response body.
///
/// Tolerates OpenRouter's anti-timeout leading blank/whitespace lines before
/// the opening `{`.
pub fn extract_usage_from_body(format: ApiFormat, body: &[u8]) -> TokenUsage {
    if format == ApiFormat::Models {
        return TokenUsage::default();
    }
    let Ok(text) = std::str::from_utf8(body) else {
        return TokenUsage::default();
    };
    let trimmed = text.trim();
    if format == ApiFormat::GeminiNative && trimmed.starts_with('[') {
        // Gemini `:streamGenerateContent` without `alt=sse` returns a JSON
        // array of chunks; the last chunk carrying `usageMetadata` wins.
        let Ok(Value::Array(chunks)) = serde_json::from_str::<Value>(trimmed) else {
            return TokenUsage::default();
        };
        let mut usage = TokenUsage::default();
        for chunk in &chunks {
            if let Some(extracted) = extract_usage_from_value(format, chunk) {
                usage.merge(extracted);
            }
        }
        return usage;
    }
    if !trimmed.starts_with('{') {
        return TokenUsage::default();
    }
    let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
        return TokenUsage::default();
    };
    extract_usage_from_value(format, &value).unwrap_or_default()
}

fn u64_field(obj: &Value, key: &str) -> Option<u64> {
    obj.get(key).and_then(Value::as_u64)
}

fn extract_usage_from_value(format: ApiFormat, v: &Value) -> Option<TokenUsage> {
    match format {
        ApiFormat::Models => None,
        ApiFormat::ChatCompletions => {
            let usage = v.get("usage")?;
            let prompt =
                u64_field(usage, "prompt_tokens").or_else(|| u64_field(usage, "input_tokens"));
            let completion =
                u64_field(usage, "completion_tokens").or_else(|| u64_field(usage, "output_tokens"));
            (prompt.is_some() || completion.is_some()).then_some(TokenUsage {
                prompt_tokens: prompt,
                completion_tokens: completion,
            })
        }
        ApiFormat::Responses => {
            // Non-streaming Responses carries top-level `usage`; streaming
            // Responses carries `response.usage` on `response.completed` /
            // `response.incomplete`.
            let usage = v
                .get("response")
                .and_then(|r| r.get("usage"))
                .or_else(|| v.get("usage"))?;
            let prompt =
                u64_field(usage, "input_tokens").or_else(|| u64_field(usage, "prompt_tokens"));
            let completion =
                u64_field(usage, "output_tokens").or_else(|| u64_field(usage, "completion_tokens"));
            (prompt.is_some() || completion.is_some()).then_some(TokenUsage {
                prompt_tokens: prompt,
                completion_tokens: completion,
            })
        }
        ApiFormat::Messages => {
            // Streaming Anthropic emits input tokens in `message_start`
            // (`message.usage`) and output tokens in `message_delta` (`usage`).
            // Non-streaming Anthropic emits both in top-level `usage`.
            let usage = v
                .get("message")
                .and_then(|m| m.get("usage"))
                .or_else(|| v.get("usage"))?;
            let base_input = u64_field(usage, "input_tokens");
            let cache_read = u64_field(usage, "cache_read_input_tokens");
            let cache_create = u64_field(usage, "cache_creation_input_tokens");
            let prompt = if base_input.is_some() || cache_read.is_some() || cache_create.is_some() {
                Some(base_input.unwrap_or(0) + cache_read.unwrap_or(0) + cache_create.unwrap_or(0))
            } else {
                None
            };
            let completion = u64_field(usage, "output_tokens");
            (prompt.is_some() || completion.is_some()).then_some(TokenUsage {
                prompt_tokens: prompt,
                completion_tokens: completion,
            })
        }
        ApiFormat::GeminiNative => {
            // `usageMetadata` appears on every streamed chunk (cumulative) and
            // on non-streaming responses. Thinking tokens are billed as output.
            let usage = v.get("usageMetadata")?;
            let prompt = u64_field(usage, "promptTokenCount");
            let candidates = u64_field(usage, "candidatesTokenCount");
            let thoughts = u64_field(usage, "thoughtsTokenCount");
            let completion = if candidates.is_some() || thoughts.is_some() {
                Some(candidates.unwrap_or(0) + thoughts.unwrap_or(0))
            } else {
                None
            };
            (prompt.is_some() || completion.is_some()).then_some(TokenUsage {
                prompt_tokens: prompt,
                completion_tokens: completion,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_openai_chat_sse_split_across_chunks() {
        let mut p = SseUsageParser::new(ApiFormat::ChatCompletions);
        p.push_chunk(b"data: {\"id\":\"1\",\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n");
        p.push_chunk(b"data: {\"id\":\"1\",\"choices\":[],\"usage\":{\"prompt_");
        p.push_chunk(b"tokens\":120,\"completion_tokens\":45}}\n\ndata: [DONE]\n\n");
        let usage = p.finish();
        assert_eq!(usage.prompt_tokens, Some(120));
        assert_eq!(usage.completion_tokens, Some(45));
    }

    #[test]
    fn parses_anthropic_messages_sse_across_start_and_delta() {
        let mut p = SseUsageParser::new(ApiFormat::Messages);
        p.push_chunk(
            b"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":100,\"cache_read_input_tokens\":50,\"output_tokens\":1}}}\n\n",
        );
        p.push_chunk(
            b"event: message_delta\ndata: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":77}}\n\n",
        );
        let usage = p.finish();
        assert_eq!(usage.prompt_tokens, Some(150));
        assert_eq!(usage.completion_tokens, Some(77));
    }

    #[test]
    fn parses_responses_sse_completed_event() {
        let mut p = SseUsageParser::new(ApiFormat::Responses);
        p.push_chunk(
            b"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":88,\"output_tokens\":33}}}\n\n",
        );
        let usage = p.finish();
        assert_eq!(usage.prompt_tokens, Some(88));
        assert_eq!(usage.completion_tokens, Some(33));
    }

    #[test]
    fn buffered_parser_skips_openrouter_keepalive_whitespace() {
        let body =
            b"\n  \n\t\n{\"id\":\"x\",\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":20}}";
        let usage = extract_usage_from_body(ApiFormat::ChatCompletions, body);
        assert_eq!(usage.prompt_tokens, Some(10));
        assert_eq!(usage.completion_tokens, Some(20));
    }

    #[test]
    fn gemini_native_usage_from_sse_json_and_chunk_array() {
        let mut p = SseUsageParser::new(ApiFormat::GeminiNative);
        p.push_chunk(b"data: {\"candidates\":[],\"usageMetadata\":{\"promptTokenCount\":4,\"candidatesTokenCount\":1}}\r\n\r\n");
        p.push_chunk(b"data: {\"candidates\":[],\"usageMetadata\":{\"promptTokenCount\":4,\"candidatesTokenCount\":9,\"thoughtsTokenCount\":3}}\r\n\r\n");
        let usage = p.finish();
        assert_eq!(usage.prompt_tokens, Some(4));
        assert_eq!(usage.completion_tokens, Some(12));

        let body =
            br#"{"candidates":[],"usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":6}}"#;
        let usage = extract_usage_from_body(ApiFormat::GeminiNative, body);
        assert_eq!(usage.prompt_tokens, Some(2));
        assert_eq!(usage.completion_tokens, Some(6));

        let array = br#"[{"candidates":[]},{"usageMetadata":{"promptTokenCount":7,"candidatesTokenCount":8}}]"#;
        let usage = extract_usage_from_body(ApiFormat::GeminiNative, array);
        assert_eq!(usage.prompt_tokens, Some(7));
        assert_eq!(usage.completion_tokens, Some(8));

        // Arrays are only interpreted for Gemini.
        assert_eq!(
            extract_usage_from_body(ApiFormat::ChatCompletions, array),
            TokenUsage::default()
        );
    }
}
