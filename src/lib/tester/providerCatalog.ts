import type { ProtocolKind } from '@/lib/ipc/types';

export type ProviderIconId =
  | 'openai'
  | 'claude'
  | 'gemini'
  | 'openrouter'
  | 'deepseek'
  | 'grok'
  | 'groq'
  | 'nvidia'
  | 'siliconflow'
  | 'qwen'
  | 'mistral'
  | 'huggingface'
  | 'moonshot'
  | 'zhipu'
  | 'ollama';

export interface BuiltinProviderPreset {
  id: string;
  name: string;
  nameZh: string;
  vendorHint: string;
  icon: ProviderIconId;
  baseUrl: string;
  protocol: ProtocolKind;
  tier: 'featured' | 'more';
  /** High-confidence exclusive prefixes (0-click auto-match when pasted without URL). */
  exclusivePrefixes: readonly string[];
  /** True when the provider uses generic `sk-...` keys (shown in 1-click picker for ambiguous `sk-` paste). */
  usesGenericSk: boolean;
  /** True for keyless local servers like Ollama (auto-detect immediately on click). */
  keyOptional?: boolean;
  /** Hostnames associated with this official provider. */
  hosts: readonly string[];
}

export const BUILTIN_PROVIDER_PRESETS: readonly BuiltinProviderPreset[] = [
  // Tier 1: Featured (6 high-frequency providers)
  {
    id: 'openai',
    name: 'OpenAI',
    nameZh: 'OpenAI',
    vendorHint: 'OpenAI',
    icon: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    protocol: 'openaiChat',
    tier: 'featured',
    exclusivePrefixes: ['sk-proj-', 'sk-svcacct-'],
    usesGenericSk: true,
    hosts: ['api.openai.com'],
  },
  {
    id: 'anthropic',
    name: 'Claude (Anthropic)',
    nameZh: 'Anthropic (Claude)',
    vendorHint: 'Anthropic',
    icon: 'claude',
    baseUrl: 'https://api.anthropic.com',
    protocol: 'anthropicMessages',
    tier: 'featured',
    exclusivePrefixes: ['sk-ant-'],
    usesGenericSk: false,
    hosts: ['api.anthropic.com'],
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    nameZh: 'Google Gemini',
    vendorHint: 'Google Gemini',
    icon: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    protocol: 'geminiNative',
    tier: 'featured',
    exclusivePrefixes: ['AIza'],
    usesGenericSk: false,
    hosts: ['generativelanguage.googleapis.com'],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    nameZh: 'OpenRouter',
    vendorHint: 'OpenRouter',
    icon: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    protocol: 'openaiChat',
    tier: 'featured',
    exclusivePrefixes: ['sk-or-v1-'],
    usesGenericSk: false,
    hosts: ['openrouter.ai'],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    nameZh: 'DeepSeek',
    vendorHint: 'DeepSeek',
    icon: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    protocol: 'openaiChat',
    tier: 'featured',
    exclusivePrefixes: [],
    usesGenericSk: true,
    hosts: ['api.deepseek.com', 'deepseek.com'],
  },
  {
    id: 'xai',
    name: 'xAI (Grok)',
    nameZh: 'xAI (Grok)',
    vendorHint: 'xAI (Grok)',
    icon: 'grok',
    baseUrl: 'https://api.x.ai/v1',
    protocol: 'openaiChat',
    tier: 'featured',
    exclusivePrefixes: ['xai-'],
    usesGenericSk: false,
    hosts: ['api.x.ai'],
  },

  // Tier 2: Popular cloud, Chinese & local providers (9 providers)
  {
    id: 'groq',
    name: 'Groq',
    nameZh: 'Groq',
    vendorHint: 'Groq',
    icon: 'groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    protocol: 'openaiChat',
    tier: 'more',
    exclusivePrefixes: ['gsk_'],
    usesGenericSk: false,
    hosts: ['api.groq.com'],
  },
  {
    id: 'nvidia',
    name: 'NVIDIA NIM',
    nameZh: '英伟达 NIM',
    vendorHint: 'NVIDIA NIM',
    icon: 'nvidia',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    protocol: 'openaiChat',
    tier: 'more',
    exclusivePrefixes: ['nvapi-'],
    usesGenericSk: false,
    hosts: ['integrate.api.nvidia.com'],
  },
  {
    id: 'siliconflow',
    name: 'SiliconFlow',
    nameZh: '硅基流动',
    vendorHint: 'SiliconFlow',
    icon: 'siliconflow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    protocol: 'openaiChat',
    tier: 'more',
    exclusivePrefixes: [],
    usesGenericSk: true,
    hosts: ['api.siliconflow.cn', 'api.siliconflow.com'],
  },
  {
    id: 'qwen',
    name: 'Qwen (DashScope)',
    nameZh: '通义千问',
    vendorHint: 'Qwen (DashScope)',
    icon: 'qwen',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    protocol: 'openaiChat',
    tier: 'more',
    exclusivePrefixes: [],
    usesGenericSk: true,
    hosts: ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com'],
  },
  {
    id: 'mistral',
    name: 'Mistral',
    nameZh: 'Mistral',
    vendorHint: 'Mistral',
    icon: 'mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    protocol: 'openaiChat',
    tier: 'more',
    exclusivePrefixes: [],
    usesGenericSk: false,
    hosts: ['api.mistral.ai'],
  },
  {
    id: 'huggingface',
    name: 'Hugging Face',
    nameZh: 'Hugging Face',
    vendorHint: 'Hugging Face',
    icon: 'huggingface',
    baseUrl: 'https://router.huggingface.co/v1',
    protocol: 'openaiChat',
    tier: 'more',
    exclusivePrefixes: ['hf_'],
    usesGenericSk: false,
    hosts: ['router.huggingface.co', 'api-inference.huggingface.co'],
  },
  {
    id: 'moonshot',
    name: 'Moonshot (Kimi)',
    nameZh: '月之暗面 Kimi',
    vendorHint: 'Moonshot (Kimi)',
    icon: 'moonshot',
    baseUrl: 'https://api.moonshot.cn/v1',
    protocol: 'openaiChat',
    tier: 'more',
    exclusivePrefixes: [],
    usesGenericSk: true,
    hosts: ['api.moonshot.cn', 'api.moonshot.ai'],
  },
  {
    id: 'zhipu',
    name: 'Zhipu (GLM)',
    nameZh: '智谱 GLM',
    vendorHint: 'Zhipu (GLM)',
    icon: 'zhipu',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    protocol: 'openaiChat',
    tier: 'more',
    exclusivePrefixes: [],
    usesGenericSk: false,
    hosts: ['open.bigmodel.cn'],
  },
  {
    id: 'ollama',
    name: 'Ollama (Local)',
    nameZh: 'Ollama（本机）',
    vendorHint: 'Ollama',
    icon: 'ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    protocol: 'openaiChat',
    tier: 'more',
    exclusivePrefixes: [],
    usesGenericSk: false,
    keyOptional: true,
    hosts: ['127.0.0.1:11434', 'localhost:11434'],
  },
];

export const FEATURED_PROVIDERS: readonly BuiltinProviderPreset[] =
  BUILTIN_PROVIDER_PRESETS.filter((p) => p.tier === 'featured');

export const GENERIC_SK_PROVIDERS: readonly BuiltinProviderPreset[] =
  BUILTIN_PROVIDER_PRESETS.filter((p) => p.usesGenericSk);

/**
 * Match a high-confidence exclusive key prefix to its official provider preset.
 * Returns `null` for generic `sk-...` keys so secrets are never broadcast to unintended hosts.
 */
export function matchExclusiveKeyProvider(
  apiKey: string,
): BuiltinProviderPreset | null {
  const k = apiKey.trim();
  if (!k) return null;
  for (const preset of BUILTIN_PROVIDER_PRESETS) {
    if (preset.exclusivePrefixes.some((prefix) => k.startsWith(prefix))) {
      return preset;
    }
  }
  return null;
}

export function providerDisplayName(
  preset: BuiltinProviderPreset,
  lang: 'zh-CN' | 'en',
): string {
  return lang === 'zh-CN' ? preset.nameZh : preset.name;
}
