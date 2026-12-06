//! Smart Input Parser (`CONTRACT.md` §3.4.4).
//!
//! Zero-dependency parser kept in lockstep with `src/lib/tester/parser.ts` and
//! verified against all 14 golden cases in `fixtures/tester_parser_fixtures.json`.

use std::collections::HashSet;
use std::net::IpAddr;

use super::{ParsedEndpointInput, ProtocolKind, TesterClipboardPeek};

/// Parse arbitrary pasted text (chat snippets, cURL, `.env`, Telegram reports,
/// URL + Key pairs, etc.) into a structured [`ParsedEndpointInput`].
pub fn parse_endpoint_input(raw: &str) -> ParsedEndpointInput {
    let preprocessed = preprocess(raw);
    let stitched = stitch_wrapped_keys(&preprocessed);
    let joined = stitched.join("\n");

    let api_keys = extract_api_keys(&stitched);
    let (mut base_url, raw_url_mode, url_protocol_hint, url_candidate_model) =
        extract_and_normalize_url(&joined);

    // Step 4b: When no URL was provided, infer official endpoint ONLY for exclusive
    // high-confidence key prefixes (never guess for ambiguous generic `sk-` keys).
    let (key_vendor_hint, key_protocol_hint) = if base_url.is_none() {
        if let Some((inferred_url, inferred_vendor, inferred_proto)) = api_keys
            .first()
            .and_then(|k| infer_provider_from_exclusive_key(k))
        {
            base_url = Some(inferred_url.to_string());
            (Some(inferred_vendor.to_string()), Some(inferred_proto))
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };

    let protocol_hint = url_protocol_hint
        .or(key_protocol_hint)
        .or_else(|| infer_protocol_fallback(&joined, base_url.as_deref(), &api_keys));
    let vendor_hint = extract_vendor_hint(&stitched, base_url.as_deref()).or(key_vendor_hint);
    let candidate_models =
        extract_candidate_models(&stitched, &joined, url_candidate_model, &api_keys);

    ParsedEndpointInput {
        base_url,
        raw_url_mode,
        api_keys,
        vendor_hint,
        protocol_hint,
        candidate_models,
    }
}

/// Produce a privacy-safe clipboard peek summary without returning raw text or
/// any key characters (`CONTRACT.md` §3.4.2).
pub fn peek_clipboard_text(raw: &str) -> TesterClipboardPeek {
    let parsed = parse_endpoint_input(raw);
    let host = parsed.base_url.as_deref().and_then(extract_host);
    let is_local = host
        .as_deref()
        .map(is_loopback_or_lan_host)
        .unwrap_or(false);
    let detected = parsed.base_url.is_some() && (!parsed.api_keys.is_empty() || is_local);

    if detected {
        TesterClipboardPeek {
            detected: true,
            host,
            key_count: parsed.api_keys.len(),
            vendor_hint: parsed.vendor_hint,
            protocol_hint: parsed.protocol_hint,
        }
    } else {
        TesterClipboardPeek {
            detected: false,
            host: None,
            key_count: 0,
            vendor_hint: None,
            protocol_hint: None,
        }
    }
}

/// Extract `host` or `host:port` from an `http(s)://` URL.
pub fn extract_host(url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url).ok()?;
    let host = parsed.host_str()?;
    Some(match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    })
}

/// Returns `true` for loopback (`localhost`, `127.0.0.1`, `[::1]`) or RFC1918 /
/// link-local LAN addresses (`CONTRACT.md` §3.4.4).
pub fn is_loopback_or_lan_host(host_or_authority: &str) -> bool {
    let host_only = strip_port_from_authority(host_or_authority);
    let lower = host_only.to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".local") {
        return true;
    }
    let ip_str = lower
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(&lower);
    if let Ok(ip) = ip_str.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => {
                v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 64
            }
            IpAddr::V6(v6) => {
                v6.is_loopback()
                    || (v6.segments()[0] & 0xfe00) == 0xfc00 // fc00::/7 ULA
                    || (v6.segments()[0] & 0xffc0) == 0xfe80 // fe80::/10 link-local
            }
        };
    }
    false
}

fn strip_port_from_authority(authority: &str) -> &str {
    if let Some(rest) = authority.strip_prefix('[') {
        if let Some(end) = rest.find(']') {
            return &authority[..=end + 1];
        }
        return authority;
    }
    authority.split(':').next().unwrap_or(authority)
}

/// Step 1: strip invisible zero-width characters, normalize line endings, drop
/// Markdown code fences, and convert full-width colons to ASCII `:`.
fn preprocess(raw: &str) -> Vec<String> {
    let mut cleaned = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{FEFF}' | '\u{2060}' => {}
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                cleaned.push('\n');
            }
            '\u{FF1A}' => cleaned.push(':'),
            other => cleaned.push(other),
        }
    }

    cleaned
        .split('\n')
        .filter(|line| !line.trim_start().starts_with("```"))
        .map(ToString::to_string)
        .collect()
}

fn is_key_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')
}

fn is_aiza_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '-')
}

/// Extract trailing key prefix/fragment at the end of a line, if present.
fn trailing_key_fragment(line: &str) -> Option<&str> {
    let trimmed = line.trim_end();
    if trimmed.is_empty() {
        return None;
    }
    // Find the start of the last token separated by whitespace or key-value punctuation.
    let start = trimmed
        .rfind(|c: char| c.is_whitespace() || matches!(c, ':' | '=' | '"' | '\'' | '`' | ',' | ';'))
        .map(|idx| idx + 1)
        .unwrap_or(0);
    let token = &trimmed[start..];
    if (token.starts_with("sk-") && token.chars().all(is_key_char))
        || (token.starts_with("AIza") && token.chars().all(is_aiza_char))
        || (token.starts_with("gsk_") && token.chars().all(is_aiza_char))
        || (token.starts_with("xai-") && token.chars().all(is_aiza_char))
        || (token.starts_with("nvapi-") && token.chars().all(is_aiza_char))
        || (token.starts_with("hf_") && token.chars().all(is_aiza_char))
    {
        Some(token)
    } else {
        None
    }
}

fn looks_like_model_id_continuation(token: &str) -> bool {
    let lower = token.to_ascii_lowercase();
    const MODEL_PREFIXES: &[&str] = &[
        "gpt-",
        "claude-",
        "gemini-",
        "deepseek-",
        "qwen",
        "llama",
        "mistral",
        "codex-",
        "o1-",
        "o3-",
        "o4-",
        "glm-",
        "kimi-",
        "text-embedding",
        "whisper",
        "dall-e",
        "tts-",
    ];
    MODEL_PREFIXES.iter().any(|p| lower.starts_with(p))
}

/// Step 2: stitch API keys broken across a newline.
fn stitch_wrapped_keys(lines: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(lines.len());
    let mut i = 0;
    while i < lines.len() {
        let mut current = lines[i].clone();
        if let Some(frag) = trailing_key_fragment(&current) {
            let frag_is_clearly_incomplete = (frag.starts_with("sk-") && frag.len() < 15)
                || (frag.starts_with("AIza") && frag.len() < 24)
                || (frag.starts_with("gsk_") && frag.len() < 20)
                || (frag.starts_with("xai-") && frag.len() < 20)
                || (frag.starts_with("nvapi-") && frag.len() < 22)
                || (frag.starts_with("hf_") && frag.len() < 19);
            // Look ahead to the next non-empty line.
            let mut j = i + 1;
            while j < lines.len() && lines[j].trim().is_empty() {
                j += 1;
            }
            if j < lines.len() {
                let next = lines[j].trim();
                let is_single_token = next.len() >= 8
                    && !next.contains(':')
                    && !next.starts_with("http://")
                    && !next.starts_with("https://")
                    && !next.starts_with("sk-")
                    && !next.starts_with("AIza")
                    && !next.starts_with("gsk_")
                    && !next.starts_with("xai-")
                    && !next.starts_with("nvapi-")
                    && !next.starts_with("hf_")
                    && next.chars().all(is_key_char);
                let avoid_model_stitch =
                    !frag_is_clearly_incomplete && looks_like_model_id_continuation(next);
                if is_single_token && !avoid_model_stitch {
                    current = format!("{}{}", current.trim_end(), next);
                    out.push(current);
                    i = j + 1;
                    continue;
                }
            }
        }
        out.push(current);
        i += 1;
    }
    out
}

fn clean_key_candidate(raw: &str) -> String {
    let trimmed = raw
        .trim()
        .trim_matches(|c: char| matches!(c, '"' | '\'' | '`' | '(' | ')' | '[' | ']' | '<' | '>'));
    let trimmed = trimmed.trim_end_matches(|c: char| {
        matches!(
            c,
            ',' | ';' | '.' | ')' | ']' | '}' | '"' | '\'' | '`' | '，' | '。' | '；' | '！' | '？'
        )
    });
    trimmed.to_string()
}

fn is_valid_key_candidate(candidate: &str) -> bool {
    if candidate.is_empty() || candidate.len() < 8 {
        return false;
    }
    if candidate.contains(char::is_whitespace)
        || candidate.contains("...")
        || candidate.contains('*')
        || candidate.starts_with('$')
        || candidate.starts_with('<')
        || candidate.starts_with("http://")
        || candidate.starts_with("https://")
    {
        return false;
    }
    let lower = candidate.to_ascii_lowercase();
    const PLACEHOLDERS: &[&str] = &[
        "your-api-key",
        "your_api_key",
        "your-openai-api-key",
        "your_openai_api_key",
        "sk-your-key",
        "sk-your-api-key",
        "sk-xxxxxxxx",
        "sk-xxxxxxxxxxxx",
        "replace-me",
        "replace_me",
        "changeme",
        "placeholder",
        "api_key_here",
        "dummy",
    ];
    if PLACEHOLDERS.iter().any(|p| lower == *p) {
        return false;
    }
    if lower.starts_with("sk-xxx") && lower[3..].chars().all(|c| c == 'x' || c == '-') {
        return false;
    }
    true
}

fn push_unique_key(keys: &mut Vec<String>, seen: &mut HashSet<String>, raw: &str) {
    let cleaned = clean_key_candidate(raw);
    if is_valid_key_candidate(&cleaned) && seen.insert(cleaned.clone()) {
        keys.push(cleaned);
    }
}

fn is_word_boundary_before(s: &str, byte_idx: usize) -> bool {
    if byte_idx == 0 {
        return true;
    }
    let Some(prev) = s[..byte_idx].chars().next_back() else {
        return true;
    };
    !(prev.is_ascii_alphanumeric() || prev == '_' || prev == '-')
}

/// Step 3: extract API keys from auth headers, `.env` vars, and standalone
/// `sk-...` / `AIza...` tokens, preserving first-seen order without duplicates.
fn extract_api_keys(lines: &[String]) -> Vec<String> {
    let mut keys = Vec::new();
    let mut seen = HashSet::new();

    for line in lines {
        let lower = line.to_ascii_lowercase();

        // a) Authorization: Bearer <token>
        if let Some(pos) = lower.find("bearer ") {
            let after = line[pos + "bearer ".len()..].trim_start();
            let token = after
                .split(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '`' | ',' | ';'))
                .next()
                .unwrap_or("");
            push_unique_key(&mut keys, &mut seen, token);
        }

        // b) x-api-key: <token> / x-goog-api-key: <token>
        for header in ["x-api-key:", "x-goog-api-key:"] {
            if let Some(pos) = lower.find(header) {
                let after = line[pos + header.len()..].trim_start();
                let token = after
                    .split(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '`' | ',' | ';'))
                    .next()
                    .unwrap_or("");
                push_unique_key(&mut keys, &mut seen, token);
            }
        }

        // c) .env assignments: *_API_KEY=<val> or API_KEY=<val> or *_AUTH_TOKEN=<val>
        let trimmed = line.trim();
        let stripped_export = trimmed
            .strip_prefix("export ")
            .unwrap_or(trimmed)
            .trim_start();
        if let Some((lhs, rhs)) = stripped_export.split_once('=') {
            let var = lhs.trim().to_ascii_uppercase();
            if var == "API_KEY"
                || var.ends_with("_API_KEY")
                || var.ends_with("_AUTH_TOKEN")
                || var == "OPENAI_KEY"
            {
                let val = rhs.trim();
                // Strip inline comment only if unquoted
                let val = if val.starts_with('"') || val.starts_with('\'') {
                    val
                } else {
                    val.split('#').next().unwrap_or(val).trim()
                };
                push_unique_key(&mut keys, &mut seen, val);
            }
        }

        // d) Standalone sk- / AIza / gsk_ / xai- / nvapi- / hf_ tokens
        let bytes = line.as_bytes();
        let mut idx = 0;
        while idx < bytes.len() {
            if line[idx..].starts_with("sk-") && is_word_boundary_before(line, idx) {
                let rest = &line[idx + 3..];
                let len: usize = rest
                    .chars()
                    .take_while(|&c| is_key_char(c))
                    .map(char::len_utf8)
                    .sum();
                if len >= 12 {
                    let token = &line[idx..idx + 3 + len];
                    push_unique_key(&mut keys, &mut seen, token);
                    idx += 3 + len;
                    continue;
                }
            } else if line[idx..].starts_with("AIza") && is_word_boundary_before(line, idx) {
                let rest = &line[idx + 4..];
                let len: usize = rest
                    .chars()
                    .take_while(|&c| is_aiza_char(c))
                    .map(char::len_utf8)
                    .sum();
                if len >= 20 {
                    let token = &line[idx..idx + 4 + len];
                    push_unique_key(&mut keys, &mut seen, token);
                    idx += 4 + len;
                    continue;
                }
            } else if let Some((prefix, min_rest, alnum_only)) = [
                ("nvapi-", 16usize, false),
                ("xai-", 16usize, false),
                ("gsk_", 16usize, true),
                ("hf_", 16usize, true),
            ]
            .into_iter()
            .find(|(p, _, _)| line[idx..].starts_with(p))
            {
                if is_word_boundary_before(line, idx) {
                    let rest = &line[idx + prefix.len()..];
                    let len: usize = rest
                        .chars()
                        .take_while(|&c| {
                            if alnum_only {
                                c.is_ascii_alphanumeric()
                            } else {
                                is_aiza_char(c)
                            }
                        })
                        .map(char::len_utf8)
                        .sum();
                    if len >= min_rest {
                        let token = &line[idx..idx + prefix.len() + len];
                        push_unique_key(&mut keys, &mut seen, token);
                        idx += prefix.len() + len;
                        continue;
                    }
                }
            }
            // Advance by one UTF-8 character
            if let Some(ch) = line[idx..].chars().next() {
                idx += ch.len_utf8();
            } else {
                break;
            }
        }
    }

    keys
}

/// Step 4: extract first `http(s)://` URL, handle `#` rawUrlMode, and strip
/// known endpoint suffixes to determine normalized `baseUrl` and `protocolHint`.
fn extract_and_normalize_url(
    text: &str,
) -> (Option<String>, bool, Option<ProtocolKind>, Option<String>) {
    let start = match (text.find("https://"), text.find("http://")) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };
    let Some(start) = start else {
        return (None, false, None, None);
    };

    let slice = &text[start..];
    let mut end = slice.len();
    for (idx, c) in slice.char_indices() {
        if c.is_whitespace()
            || matches!(
                c,
                '"' | '\''
                    | '`'
                    | '<'
                    | '>'
                    | '('
                    | ')'
                    | '['
                    | ']'
                    | '{'
                    | '}'
                    | '\\'
                    | ','
                    | ';'
                    | '，'
                    | '。'
                    | '；'
                    | '！'
                    | '？'
                    | '）'
                    | '】'
                    | '》'
                    | '、'
            )
        {
            end = idx;
            break;
        }
    }

    let raw_url = slice[..end].trim_end_matches(|c: char| {
        matches!(c, '.' | ',' | ';' | ':' | '!' | '?' | '\'' | '"' | ')')
    });

    if raw_url.len() <= "https://".len() {
        return (None, false, None, None);
    }

    // Raw URL mode: ends with `#` -> keep path & suffix intact, remove only trailing `#`.
    if let Some(without_hash) = raw_url.strip_suffix('#') {
        if reqwest::Url::parse(without_hash).is_ok() {
            return (Some(without_hash.to_string()), true, None, None);
        }
        return (None, false, None, None);
    }

    // Strip ?query and #fragment
    let mut url = raw_url
        .split('#')
        .next()
        .unwrap_or(raw_url)
        .split('?')
        .next()
        .unwrap_or(raw_url)
        .trim_end_matches('/')
        .to_string();

    if reqwest::Url::parse(&url).is_err() {
        return (None, false, None, None);
    }

    let lower = url.to_ascii_lowercase();
    let mut protocol_hint = None;
    let mut candidate_model = None;

    // 1) /chat/completions -> strip that segment (keep /v1)
    if lower.ends_with("/chat/completions") {
        url.truncate(url.len() - "/chat/completions".len());
        protocol_hint = Some(ProtocolKind::OpenAiChat);
    }
    // 2) /responses -> strip that segment (keep /v1)
    else if lower.ends_with("/responses") {
        url.truncate(url.len() - "/responses".len());
        protocol_hint = Some(ProtocolKind::OpenAiResponses);
    }
    // 3) /v1/messages or /messages -> strip that segment
    else if lower.ends_with("/v1/messages") {
        url.truncate(url.len() - "/v1/messages".len());
        protocol_hint = Some(ProtocolKind::AnthropicMessages);
    } else if lower.ends_with("/messages") {
        url.truncate(url.len() - "/messages".len());
        protocol_hint = Some(ProtocolKind::AnthropicMessages);
    }
    // 4) Gemini model endpoint:
    //    /v1beta/models/<id>(?::(?:generateContent|streamGenerateContent))?
    //    or /v1/models/<id>:(?:generateContent|streamGenerateContent)
    else if let Some((prefix_len, model_id)) = match_gemini_model_url(&url, &lower) {
        url.truncate(prefix_len);
        protocol_hint = Some(ProtocolKind::GeminiNative);
        candidate_model = Some(model_id);
    }
    // 5) /v1beta/models
    else if lower.ends_with("/v1beta/models") {
        url.truncate(url.len() - "/v1beta/models".len());
        protocol_hint = Some(ProtocolKind::GeminiNative);
    }
    // 6) /models -> strip /models (keep /v1)
    else if lower.ends_with("/models") {
        url.truncate(url.len() - "/models".len());
    }

    let normalized = trim_trailing_slashes_preserving_scheme(&url);
    (Some(normalized), false, protocol_hint, candidate_model)
}

fn match_gemini_model_url(url: &str, lower: &str) -> Option<(usize, String)> {
    // Check /v1beta/models/<id>[:generateContent|:streamGenerateContent]
    if let Some(pos) = lower.find("/v1beta/models/") {
        let rest = &url[pos + "/v1beta/models/".len()..];
        if !rest.is_empty() && !rest.contains('/') {
            let model_id = strip_gemini_action(rest);
            if !model_id.is_empty() {
                return Some((pos, model_id.to_string()));
            }
        }
    }
    // Check /v1/models/<id>:(generateContent|streamGenerateContent)
    if let Some(pos) = lower.find("/v1/models/") {
        let rest = &url[pos + "/v1/models/".len()..];
        let rest_lower = &lower[pos + "/v1/models/".len()..];
        if !rest.contains('/')
            && (rest_lower.ends_with(":generatecontent")
                || rest_lower.ends_with(":streamgeneratecontent"))
        {
            let model_id = strip_gemini_action(rest);
            if !model_id.is_empty() {
                return Some((pos, model_id.to_string()));
            }
        }
    }
    None
}

fn strip_gemini_action(seg: &str) -> &str {
    let lower = seg.to_ascii_lowercase();
    if lower.ends_with(":streamgeneratecontent") {
        &seg[..seg.len() - ":streamgeneratecontent".len()]
    } else if lower.ends_with(":generatecontent") {
        &seg[..seg.len() - ":generatecontent".len()]
    } else {
        seg
    }
}

fn trim_trailing_slashes_preserving_scheme(url: &str) -> String {
    let mut s = url.to_string();
    while s.ends_with('/') && !s.ends_with("://") {
        s.pop();
    }
    s
}

/// High-confidence key prefix -> official provider endpoint inference (`CONTRACT.md` §3.4.4 4b).
/// Generic `sk-...` keys deliberately return `None` to avoid guessing or broadcasting secrets.
pub fn infer_provider_from_exclusive_key(
    key: &str,
) -> Option<(&'static str, &'static str, ProtocolKind)> {
    let k = key.trim();
    if k.starts_with("sk-ant-") {
        Some((
            "https://api.anthropic.com",
            "Anthropic",
            ProtocolKind::AnthropicMessages,
        ))
    } else if k.starts_with("AIza") {
        Some((
            "https://generativelanguage.googleapis.com",
            "Google Gemini",
            ProtocolKind::GeminiNative,
        ))
    } else if k.starts_with("sk-or-v1-") {
        Some((
            "https://openrouter.ai/api/v1",
            "OpenRouter",
            ProtocolKind::OpenAiChat,
        ))
    } else if k.starts_with("sk-proj-") || k.starts_with("sk-svcacct-") {
        Some((
            "https://api.openai.com/v1",
            "OpenAI",
            ProtocolKind::OpenAiChat,
        ))
    } else if k.starts_with("gsk_") {
        Some((
            "https://api.groq.com/openai/v1",
            "Groq",
            ProtocolKind::OpenAiChat,
        ))
    } else if k.starts_with("xai-") {
        Some((
            "https://api.x.ai/v1",
            "xAI (Grok)",
            ProtocolKind::OpenAiChat,
        ))
    } else if k.starts_with("nvapi-") {
        Some((
            "https://integrate.api.nvidia.com/v1",
            "NVIDIA NIM",
            ProtocolKind::OpenAiChat,
        ))
    } else if k.starts_with("hf_") {
        Some((
            "https://router.huggingface.co/v1",
            "Hugging Face",
            ProtocolKind::OpenAiChat,
        ))
    } else {
        None
    }
}

/// Step 5: protocol hint fallback when URL path did not already determine it.
fn infer_protocol_fallback(
    text: &str,
    base_url: Option<&str>,
    api_keys: &[String],
) -> Option<ProtocolKind> {
    let lower = text.to_ascii_lowercase();
    let url_lower = base_url.unwrap_or("").to_ascii_lowercase();

    if lower.contains("x-api-key")
        || text.contains("ANTHROPIC_")
        || api_keys.iter().any(|k| k.starts_with("sk-ant-"))
        || url_lower.contains("api.anthropic.com")
    {
        return Some(ProtocolKind::AnthropicMessages);
    }

    if lower.contains("x-goog-api-key")
        || text.contains("GEMINI_API_KEY")
        || text.contains("GOOGLE_API_KEY")
        || api_keys.iter().any(|k| k.starts_with("AIza"))
        || url_lower.contains("generativelanguage.googleapis.com")
    {
        return Some(ProtocolKind::GeminiNative);
    }

    if text.contains("OPENAI_BASE_URL") || text.contains("OPENAI_API_KEY") {
        return Some(ProtocolKind::OpenAiChat);
    }

    None
}

/// Step 6: vendor hint from explicit label line or known hostnames.
fn extract_vendor_hint(lines: &[String], base_url: Option<&str>) -> Option<String> {
    const LABELS: &[&str] = &["供应商", "提供商", "渠道", "平台", "vendor", "provider"];

    for line in lines {
        let trimmed = line.trim();
        if let Some((lhs, rhs)) = trimmed.split_once(':') {
            let key = lhs.trim().to_ascii_lowercase();
            if LABELS.iter().any(|l| *l == key) {
                let val = rhs
                    .trim()
                    .trim_matches(|c: char| matches!(c, '"' | '\'' | '`'))
                    .trim();
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
    }

    let host = base_url.and_then(extract_host)?.to_ascii_lowercase();
    let host_no_port = strip_port_from_authority(&host);

    if host_no_port == "openrouter.ai" || host_no_port.ends_with(".openrouter.ai") {
        Some("OpenRouter".into())
    } else if host_no_port == "api.deepseek.com" || host_no_port == "deepseek.com" {
        Some("DeepSeek".into())
    } else if host_no_port == "api.openai.com" {
        Some("OpenAI".into())
    } else if host_no_port == "api.anthropic.com" {
        Some("Anthropic".into())
    } else if host_no_port == "generativelanguage.googleapis.com" {
        Some("Google Gemini".into())
    } else if host_no_port == "api.x.ai" {
        Some("xAI (Grok)".into())
    } else if host_no_port == "api.groq.com" {
        Some("Groq".into())
    } else if host_no_port == "integrate.api.nvidia.com" {
        Some("NVIDIA NIM".into())
    } else if host_no_port == "api.siliconflow.cn" || host_no_port == "api.siliconflow.com" {
        Some("SiliconFlow".into())
    } else if host_no_port == "dashscope.aliyuncs.com"
        || host_no_port == "dashscope-intl.aliyuncs.com"
    {
        Some("Qwen (DashScope)".into())
    } else if host_no_port == "api.mistral.ai" {
        Some("Mistral".into())
    } else if host_no_port == "router.huggingface.co"
        || host_no_port == "api-inference.huggingface.co"
    {
        Some("Hugging Face".into())
    } else if host_no_port == "api.moonshot.cn" || host_no_port == "api.moonshot.ai" {
        Some("Moonshot (Kimi)".into())
    } else if host_no_port == "open.bigmodel.cn" {
        Some("Zhipu (GLM)".into())
    } else if host == "127.0.0.1:11434" || host == "localhost:11434" {
        Some("Ollama".into())
    } else if host == "127.0.0.1:1234" || host == "localhost:1234" {
        Some("LM Studio".into())
    } else {
        None
    }
}

fn is_valid_model_token(tok: &str, api_key_set: &HashSet<&str>) -> bool {
    if tok.is_empty() || tok.len() > 160 {
        return false;
    }
    if tok.starts_with("http://")
        || tok.starts_with("https://")
        || tok.starts_with("sk-")
        || tok.starts_with("AIza")
        || tok.starts_with("gsk_")
        || tok.starts_with("xai-")
        || tok.starts_with("nvapi-")
        || tok.starts_with("hf_")
        || api_key_set.contains(tok)
    {
        return false;
    }
    tok.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | ':' | '@'))
        && tok
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
}

fn clean_model_token(raw: &str) -> &str {
    raw.trim()
        .trim_matches(|c: char| matches!(c, '"' | '\'' | '`' | ',' | ';' | '(' | ')' | '[' | ']'))
}

fn push_unique_model(
    models: &mut Vec<String>,
    seen: &mut HashSet<String>,
    raw: &str,
    api_key_set: &HashSet<&str>,
) {
    let cleaned = clean_model_token(raw);
    if is_valid_model_token(cleaned, api_key_set) && seen.insert(cleaned.to_string()) {
        models.push(cleaned.to_string());
    }
}

/// Step 7: extract candidate models in order of appearance, deduplicated.
fn extract_candidate_models(
    lines: &[String],
    joined: &str,
    url_candidate: Option<String>,
    api_keys: &[String],
) -> Vec<String> {
    let mut models = Vec::new();
    let mut seen = HashSet::new();
    let api_key_set: HashSet<&str> = api_keys.iter().map(String::as_str).collect();

    if let Some(m) = url_candidate {
        push_unique_model(&mut models, &mut seen, &m, &api_key_set);
    }

    // Extract JSON `"model": "..."` occurrences
    extract_json_model_fields(joined, &mut models, &mut seen, &api_key_set);

    for line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        // a) (OPENAI_|ANTHROPIC_|GEMINI_)?MODEL[:=]...
        if let Some(val) = match_model_kv_line(trimmed) {
            push_unique_model(&mut models, &mut seen, val, &api_key_set);
            continue;
        }

        // b) Bullet / status lines: ✅ / ❌ / - / * / • <token>
        if let Some(rest) = strip_model_bullet(trimmed) {
            // Avoid cURL flags like `-H "..."` or `-d '...'`
            let first = rest.split_whitespace().next().unwrap_or("");
            let cleaned = clean_model_token(first);
            if cleaned.contains('-')
                || cleaned.contains('/')
                || cleaned.contains('.')
                || cleaned.contains(':')
            {
                push_unique_model(&mut models, &mut seen, cleaned, &api_key_set);
            }
            continue;
        }

        // c) Numbered list lines: `^\s*\d+[.)、]\s*<token>`
        if let Some(rest) = strip_numbered_prefix(trimmed) {
            let first = rest.split_whitespace().next().unwrap_or("");
            let cleaned = clean_model_token(first);
            if cleaned.contains('-')
                || cleaned.contains('/')
                || cleaned.contains('.')
                || cleaned.contains(':')
            {
                push_unique_model(&mut models, &mut seen, cleaned, &api_key_set);
            }
        }
    }

    models
}

fn extract_json_model_fields(
    text: &str,
    models: &mut Vec<String>,
    seen: &mut HashSet<String>,
    api_key_set: &HashSet<&str>,
) {
    let needle = "\"model\"";
    let mut offset = 0;
    while let Some(pos) = text[offset..].find(needle) {
        let after_key = &text[offset + pos + needle.len()..];
        let after_ws = after_key.trim_start();
        if let Some(after_colon) = after_ws.strip_prefix(':') {
            let after_colon = after_colon.trim_start();
            if let Some(after_quote) = after_colon.strip_prefix('"') {
                if let Some(end_quote) = after_quote.find('"') {
                    let val = &after_quote[..end_quote];
                    push_unique_model(models, seen, val, api_key_set);
                }
            }
        }
        offset += pos + needle.len();
    }
}

fn match_model_kv_line(trimmed: &str) -> Option<&str> {
    let stripped = trimmed
        .strip_prefix("export ")
        .unwrap_or(trimmed)
        .trim_start();
    let sep_idx = stripped.find([':', '='])?;
    let lhs = stripped[..sep_idx].trim().to_ascii_uppercase();
    if matches!(
        lhs.as_str(),
        "MODEL" | "OPENAI_MODEL" | "ANTHROPIC_MODEL" | "GEMINI_MODEL"
    ) {
        let rhs = stripped[sep_idx + 1..].trim();
        let val = rhs.split_whitespace().next().unwrap_or("");
        return Some(val);
    }
    None
}

fn strip_model_bullet(trimmed: &str) -> Option<&str> {
    for prefix in ["✅", "❌", "•"] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            return Some(rest.trim_start());
        }
    }
    // For `-` and `*`, require whitespace immediately after so `-H` / `-d` / `--flag` are ignored.
    if let Some(rest) = trimmed.strip_prefix("- ") {
        return Some(rest.trim_start());
    }
    if let Some(rest) = trimmed.strip_prefix("* ") {
        return Some(rest.trim_start());
    }
    None
}

fn strip_numbered_prefix(trimmed: &str) -> Option<&str> {
    let digit_len = trimmed.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digit_len == 0 {
        return None;
    }
    let after_digits = &trimmed[digit_len..];
    let rest = after_digits
        .strip_prefix('.')
        .or_else(|| after_digits.strip_prefix(')'))
        .or_else(|| after_digits.strip_prefix('、'))?;
    Some(rest.trim_start())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn golden_parser_fixtures_all_pass() {
        #[derive(serde::Deserialize)]
        struct Fixture {
            name: String,
            input: String,
            expected: ParsedEndpointInput,
        }

        let raw = include_str!("../../../../fixtures/tester_parser_fixtures.json");
        let fixtures: Vec<Fixture> = serde_json::from_str(raw).expect("valid fixture json");
        assert_eq!(fixtures.len(), 18, "expected 18 golden parser fixtures");

        for fixture in fixtures {
            let actual = parse_endpoint_input(&fixture.input);
            assert_eq!(
                actual, fixture.expected,
                "fixture `{}` mismatch",
                fixture.name
            );
        }
    }

    #[test]
    fn peek_clipboard_redacts_keys_and_detects_local_or_keyed() {
        let peek =
            peek_clipboard_text("API: https://jojocode.com/v1\nkey: sk-secretKeyValue1234567890");
        assert!(peek.detected);
        assert_eq!(peek.host.as_deref(), Some("jojocode.com"));
        assert_eq!(peek.key_count, 1);

        let local = peek_clipboard_text("http://127.0.0.1:11434/v1");
        assert!(local.detected);
        assert_eq!(local.vendor_hint.as_deref(), Some("Ollama"));
        assert_eq!(local.key_count, 0);

        let bare_gemini = peek_clipboard_text("AIzaSyBareGeminiClipboardTest1234567890ab");
        assert!(bare_gemini.detected);
        assert_eq!(
            bare_gemini.host.as_deref(),
            Some("generativelanguage.googleapis.com")
        );
        assert_eq!(bare_gemini.vendor_hint.as_deref(), Some("Google Gemini"));
        assert_eq!(bare_gemini.protocol_hint, Some(ProtocolKind::GeminiNative));
        assert_eq!(bare_gemini.key_count, 1);

        let bare_generic_sk = peek_clipboard_text("sk-genericAmbiguousKey1234567890");
        assert!(!bare_generic_sk.detected);
        assert_eq!(bare_generic_sk.host, None);

        let random_url = peek_clipboard_text("Check out https://example.com/docs");
        assert!(!random_url.detected);
        assert_eq!(random_url.host, None);
    }
}
