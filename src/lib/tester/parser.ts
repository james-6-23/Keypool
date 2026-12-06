import type { ParsedEndpointInput, ProtocolKind } from '@/lib/ipc/types';
import { matchExclusiveKeyProvider } from './providerCatalog';

const ZERO_WIDTH_RE = /[\u200B\u200C\u200D\uFEFF\u2060]/g;

const PLACEHOLDER_KEYS = new Set([
  'your_api_key',
  'your-api-key',
  'your_key',
  'your-key',
  'api_key',
  'api-key',
  'sk-xxx',
  'sk-xxxx',
  'sk-xxxxx',
  'sk-...',
  'dummy',
  'placeholder',
  'replace_me',
]);

const WRAPPED_KEY_LINE_RE =
  /^(?:.*?(?:key|api[_-]?key|token|secret|密钥|令牌)\s*:\s*|.*?\b)?(?:sk-(?:ant-|proj-|svcacct-|or-v1-)?|AIza|gsk_|xai-|nvapi-|hf_)[A-Za-z0-9._-]*$/i;

const CONTINUATION_TOKEN_RE = /^[A-Za-z0-9._-]{8,}$/;

const VENDOR_LABEL_RE =
  /^\s*(?:供应商|提供商|渠道|平台|vendor|provider)\s*:\s*(.+)$/i;

const HEADER_OR_ENV_KEY_PATTERNS: readonly RegExp[] = [
  /Authorization\s*:\s*Bearer\s+["']?([^\s"'`,;\\]+)["']?/gi,
  /x-api-key\s*:\s*["']?([^\s"'`,;\\]+)["']?/gi,
  /x-goog-api-key\s*:\s*["']?([^\s"'`,;\\]+)["']?/gi,
  /\b[A-Z0-9_]*API_KEY\s*=\s*["']?([^\s"'`,;\\]+)["']?/g,
  /\bANTHROPIC_AUTH_TOKEN\s*=\s*["']?([^\s"'`,;\\]+)["']?/g,
];

const STANDALONE_KEY_RE =
  /(^|[^A-Za-z0-9_-])((?:sk-[A-Za-z0-9._-]{12,})|(?:AIza[A-Za-z0-9_-]{20,})|(?:nvapi-[A-Za-z0-9_-]{16,})|(?:xai-[A-Za-z0-9_-]{16,})|(?:gsk_[A-Za-z0-9]{16,})|(?:hf_[A-Za-z0-9]{16,}))(?=$|[^A-Za-z0-9._-])/g;

const URL_RE = /https?:\/\/[^\s"'<>`\\]+/i;

const TRAILING_URL_PUNCT_RE = /[.,;:!?)}\]'"，。；：！？）】》」』]+$/;

/**
 * Masks an API key for safe display / reports, preserving prefix + last 4 chars.
 * Example: `sk-z8kGcmFw...hmlc`
 */
export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 10) {
    if (trimmed.length <= 4) return '••••';
    return `${trimmed.slice(0, 3)}…${trimmed.slice(-2)}`;
  }
  const prefixLen = trimmed.startsWith('sk-or-v1-')
    ? 13
    : trimmed.startsWith('sk-ant-')
      ? 11
      : trimmed.startsWith('sk-proj-')
        ? 12
        : Math.min(8, Math.floor(trimmed.length / 3));
  const suffixLen = 4;
  if (prefixLen + suffixLen + 2 >= trimmed.length) {
    return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
  }
  return `${trimmed.slice(0, prefixLen)}…${trimmed.slice(-suffixLen)}`;
}

function stripOuterQuotesAndPunct(token: string): string {
  let s = token.trim();
  s = s.replace(/^["'`([{<]+/, '');
  s = s.replace(/["'`)\]}>.,;:!?，。；：！？]+$/, '');
  return s.trim();
}

function isPlaceholderKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (lower.length < 12) return true;
  if (PLACEHOLDER_KEYS.has(lower)) return true;
  if (/^\$?[A-Z0-9_]+$/.test(key) && key.includes('_')) return true;
  if (/^sk-x+$/i.test(key) || /^sk-\*+$/i.test(key)) return true;
  return false;
}

function looksLikeKeyOrUrl(token: string): boolean {
  const lower = token.toLowerCase();
  if (lower.startsWith('http://') || lower.startsWith('https://')) return true;
  if (/^sk-[a-z0-9._-]{12,}$/i.test(token)) return true;
  if (/^aiza[a-z0-9_-]{20,}$/i.test(token)) return true;
  if (/^(?:nvapi-|xai-)[a-z0-9_-]{16,}$/i.test(token)) return true;
  if (/^(?:gsk_|hf_)[a-z0-9]{16,}$/i.test(token)) return true;
  return false;
}

function preprocessLines(raw: string): string[] {
  const cleaned = raw
    .replace(ZERO_WIDTH_RE, '')
    .replace(/\r\n?/g, '\n')
    .replace(/：/g, ':');

  const rawLines = cleaned.split('\n');
  const filtered: string[] = [];
  for (const line of rawLines) {
    if (/^\s*```/.test(line)) continue;
    filtered.push(line);
  }

  // Step 2: Stitch wrapped keys split across lines (e.g. "key: sk-\nabcdef...")
  const stitched: string[] = [];
  let i = 0;
  while (i < filtered.length) {
    const line = filtered[i]!;
    const trimmedRight = line.trimEnd();
    if (WRAPPED_KEY_LINE_RE.test(trimmedRight)) {
      let nextIdx = i + 1;
      while (nextIdx < filtered.length && filtered[nextIdx]!.trim() === '') {
        nextIdx += 1;
      }
      if (nextIdx < filtered.length) {
        const candidate = filtered[nextIdx]!.trim();
        if (
          CONTINUATION_TOKEN_RE.test(candidate) &&
          !candidate.includes(':') &&
          !/^https?:\/\//i.test(candidate) &&
          !/^(?:sk-|AIza|gsk_|xai-|nvapi-|hf_)/i.test(candidate)
        ) {
          stitched.push(`${trimmedRight}${candidate}`);
          i = nextIdx + 1;
          continue;
        }
      }
    }
    stitched.push(line);
    i += 1;
  }

  return stitched;
}

function extractApiKeys(text: string): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];

  const pushKey = (raw: string) => {
    const cleaned = stripOuterQuotesAndPunct(raw);
    if (!cleaned || isPlaceholderKey(cleaned)) return;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      keys.push(cleaned);
    }
  };

  for (const pattern of HEADER_OR_ENV_KEY_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      if (match[1]) pushKey(match[1]);
    }
  }

  STANDALONE_KEY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = STANDALONE_KEY_RE.exec(text)) !== null) {
    if (match[2]) pushKey(match[2]);
  }

  return keys;
}

function normalizeUrlAndExtractHint(rawUrl: string): {
  baseUrl: string;
  rawUrlMode: boolean;
  protocolHint: ProtocolKind | null;
  geminiModel: string | null;
} {
  let cleaned = rawUrl.trim().replace(TRAILING_URL_PUNCT_RE, '');

  // Cherry Studio raw URL mode: trailing `#` disables auto path stripping.
  if (cleaned.endsWith('#')) {
    return {
      baseUrl: cleaned.slice(0, -1),
      rawUrlMode: true,
      protocolHint: null,
      geminiModel: null,
    };
  }

  // Strip ?query and #fragment
  const hashIdx = cleaned.indexOf('#');
  if (hashIdx !== -1) cleaned = cleaned.slice(0, hashIdx);
  const queryIdx = cleaned.indexOf('?');
  if (queryIdx !== -1) cleaned = cleaned.slice(0, queryIdx);
  cleaned = cleaned.replace(/\/+$/, '');

  let protocolHint: ProtocolKind | null = null;
  let geminiModel: string | null = null;

  // Ordered endpoint suffix stripping per CONTRACT.md §3.4.4 rule 4
  const geminiModelMatch = cleaned.match(
    /^(.*?)(?:\/v1beta\/models\/([^/:]+)(?::(?:generateContent|streamGenerateContent))?|\/v1\/models\/([^/:]+):(?:generateContent|streamGenerateContent))$/i,
  );
  if (geminiModelMatch) {
    cleaned = geminiModelMatch[1] ?? cleaned;
    geminiModel = (geminiModelMatch[2] || geminiModelMatch[3] || '').trim() || null;
    protocolHint = 'geminiNative';
  } else if (/\/chat\/completions$/i.test(cleaned)) {
    cleaned = cleaned.replace(/\/chat\/completions$/i, '');
    protocolHint = 'openaiChat';
  } else if (/\/responses$/i.test(cleaned)) {
    cleaned = cleaned.replace(/\/responses$/i, '');
    protocolHint = 'openaiResponses';
  } else if (/\/v1\/messages$/i.test(cleaned)) {
    cleaned = cleaned.replace(/\/v1\/messages$/i, '');
    protocolHint = 'anthropicMessages';
  } else if (/\/messages$/i.test(cleaned)) {
    cleaned = cleaned.replace(/\/messages$/i, '');
    protocolHint = 'anthropicMessages';
  } else if (/\/v1beta\/models$/i.test(cleaned)) {
    cleaned = cleaned.replace(/\/v1beta\/models$/i, '');
    protocolHint = 'geminiNative';
  } else if (/\/models$/i.test(cleaned)) {
    cleaned = cleaned.replace(/\/models$/i, '');
  }

  cleaned = cleaned.replace(/\/+$/, '');

  return {
    baseUrl: cleaned,
    rawUrlMode: false,
    protocolHint,
    geminiModel,
  };
}

function inferProtocolFallback(
  text: string,
  baseUrl: string | null,
  apiKeys: string[],
): ProtocolKind | null {
  const lowerText = text.toLowerCase();
  const lowerUrl = (baseUrl ?? '').toLowerCase();

  if (
    lowerText.includes('x-api-key') ||
    /\banthropic_[a-z0-9_]+/i.test(text) ||
    apiKeys.some((k) => k.startsWith('sk-ant-')) ||
    lowerUrl.includes('api.anthropic.com')
  ) {
    return 'anthropicMessages';
  }

  if (
    lowerText.includes('x-goog-api-key') ||
    /\b(?:gemini|google)_api_key\b/i.test(text) ||
    apiKeys.some((k) => k.startsWith('AIza')) ||
    lowerUrl.includes('generativelanguage.googleapis.com')
  ) {
    return 'geminiNative';
  }

  if (/\bopenai_(?:base_url|api_key)\b/i.test(text)) {
    return 'openaiChat';
  }

  return null;
}

function inferVendorHint(lines: string[], baseUrl: string | null): string | null {
  for (const line of lines) {
    const m = line.match(VENDOR_LABEL_RE);
    if (m && m[1]) {
      const value = stripOuterQuotesAndPunct(m[1]);
      if (value) return value;
    }
  }

  if (!baseUrl) return null;
  try {
    const parsed = new URL(baseUrl);
    const host = parsed.hostname.toLowerCase();
    const hostPort = parsed.port ? `${host}:${parsed.port}` : host;

    if (host === 'openrouter.ai' || host.endsWith('.openrouter.ai')) {
      return 'OpenRouter';
    }
    if (host === 'api.deepseek.com' || host === 'deepseek.com') {
      return 'DeepSeek';
    }
    if (host === 'api.openai.com') {
      return 'OpenAI';
    }
    if (host === 'api.anthropic.com') {
      return 'Anthropic';
    }
    if (host === 'generativelanguage.googleapis.com') {
      return 'Google Gemini';
    }
    if (host === 'api.x.ai') {
      return 'xAI (Grok)';
    }
    if (host === 'api.groq.com') {
      return 'Groq';
    }
    if (host === 'integrate.api.nvidia.com') {
      return 'NVIDIA NIM';
    }
    if (host === 'api.siliconflow.cn' || host === 'api.siliconflow.com') {
      return 'SiliconFlow';
    }
    if (
      host === 'dashscope.aliyuncs.com' ||
      host === 'dashscope-intl.aliyuncs.com'
    ) {
      return 'Qwen (DashScope)';
    }
    if (host === 'api.mistral.ai') {
      return 'Mistral';
    }
    if (
      host === 'router.huggingface.co' ||
      host === 'api-inference.huggingface.co'
    ) {
      return 'Hugging Face';
    }
    if (host === 'api.moonshot.cn' || host === 'api.moonshot.ai') {
      return 'Moonshot (Kimi)';
    }
    if (host === 'open.bigmodel.cn') {
      return 'Zhipu (GLM)';
    }
    if (hostPort === '127.0.0.1:11434' || hostPort === 'localhost:11434') {
      return 'Ollama';
    }
    if (hostPort === '127.0.0.1:1234' || hostPort === 'localhost:1234') {
      return 'LM Studio';
    }
  } catch {
    return null;
  }

  return null;
}

function isValidModelToken(token: string): boolean {
  if (!token || token.length < 2 || token.length > 120) return false;
  if (looksLikeKeyOrUrl(token)) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(token)) return false;
  return true;
}

function extractCandidateModels(
  lines: string[],
  text: string,
  geminiModel: string | null,
): string[] {
  const seen = new Set<string>();
  const models: string[] = [];

  const pushModel = (raw: string) => {
    const token = stripOuterQuotesAndPunct(raw);
    if (!isValidModelToken(token)) return;
    if (!seen.has(token)) {
      seen.add(token);
      models.push(token);
    }
  };

  if (geminiModel) {
    pushModel(geminiModel);
  }

  // JSON `"model": "..."`
  const jsonModelRe = /"model"\s*:\s*"([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = jsonModelRe.exec(text)) !== null) {
    if (m[1]) pushModel(m[1]);
  }

  for (const line of lines) {
    // `(OPENAI_|ANTHROPIC_|GEMINI_)?MODEL[:=]...`
    const envOrLabelMatch = line.match(
      /^\s*(?:(?:OPENAI_|ANTHROPIC_|GEMINI_)?MODEL)\s*[:=]\s*["']?([^\s"'`,;]+)["']?/i,
    );
    if (envOrLabelMatch && envOrLabelMatch[1]) {
      pushModel(envOrLabelMatch[1]);
      continue;
    }

    // Bullet / check status lines: `✅ gpt-6-astra`, `❌ ...`, `- model`, `* model`, `• model`
    const bulletMatch = line.match(
      /^\s*(?:✅|❌|[-*•])\s+([A-Za-z0-9][A-Za-z0-9._:/-]*)(?:\s|$)/,
    );
    if (bulletMatch && bulletMatch[1]) {
      const candidate = bulletMatch[1];
      if (/[-/.:]/.test(candidate)) {
        pushModel(candidate);
      }
      continue;
    }

    // Numbered list lines: `1. gpt-6-astra ✅ 👁 ...`
    const numberedMatch = line.match(
      /^\s*\d+\s*[.)、]\s*([A-Za-z0-9][A-Za-z0-9._:/-]*)(?:\s|$)/,
    );
    if (numberedMatch && numberedMatch[1]) {
      pushModel(numberedMatch[1]);
    }
  }

  return models;
}

/**
 * Extracts host label from a URL for compact display (banners, history rows).
 */
export function extractHost(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.port ? `${u.hostname}:${u.port}` : u.hostname;
  } catch {
    return null;
  }
}

/**
 * Returns true if the URL points to loopback or private LAN (no API key required).
 */
export function isLocalEndpointUrl(url: string | null): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    );
  } catch {
    return false;
  }
}

/**
 * Smart Input Parser matching CONTRACT.md §3.4.4 and `fixtures/tester_parser_fixtures.json`.
 */
export function parseEndpointInput(rawText: string): ParsedEndpointInput {
  const lines = preprocessLines(rawText);
  const normalizedText = lines.join('\n');

  const apiKeys = extractApiKeys(normalizedText);

  const urlMatch = normalizedText.match(URL_RE);
  let baseUrl: string | null = null;
  let rawUrlMode = false;
  let protocolHint: ProtocolKind | null = null;
  let geminiModel: string | null = null;

  if (urlMatch && urlMatch[0]) {
    const parsedUrl = normalizeUrlAndExtractHint(urlMatch[0]);
    baseUrl = parsedUrl.baseUrl || null;
    rawUrlMode = parsedUrl.rawUrlMode;
    protocolHint = parsedUrl.protocolHint;
    geminiModel = parsedUrl.geminiModel;
  }

  // Step 4b: When no URL was provided, infer official endpoint ONLY for exclusive
  // high-confidence key prefixes (never guess for ambiguous generic `sk-` keys).
  let keyVendorHint: string | null = null;
  if (baseUrl === null && apiKeys.length > 0) {
    const matched = matchExclusiveKeyProvider(apiKeys[0]!);
    if (matched) {
      baseUrl = matched.baseUrl;
      keyVendorHint = matched.vendorHint;
      if (protocolHint === null) {
        protocolHint = matched.protocol;
      }
    }
  }

  if (protocolHint === null) {
    protocolHint = inferProtocolFallback(normalizedText, baseUrl, apiKeys);
  }

  const vendorHint = inferVendorHint(lines, baseUrl) ?? keyVendorHint;
  const candidateModels = extractCandidateModels(
    lines,
    normalizedText,
    geminiModel,
  );

  return {
    baseUrl,
    rawUrlMode,
    apiKeys,
    vendorHint,
    protocolHint,
    candidateModels,
  };
}
