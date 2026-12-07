import type {
  CustomPoolAuthScheme,
  CustomPoolBalanceMode,
  CustomPoolLivenessMode,
  CustomPoolProtocolPreset,
} from '@/lib/ipc/types';
import { slugifyPoolName } from '@/lib/providers';
import type { PoolBrandIconId } from '@/components/PoolIcon';

export type CustomPoolPresetId =
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'xai'
  | 'groq'
  | 'nvidia'
  | 'cerebras'
  | 'minimax'
  | 'zhipu'
  | 'zai'
  | 'opencodeGo'
  | 'ollama'
  | 'newapi'
  | 'custom';

export type CustomPoolPresetIcon = PoolBrandIconId | 'custom';

export interface CustomPoolChannelPreset {
  id: CustomPoolPresetId;
  icon: CustomPoolPresetIcon;
  labelKey: string;
  displayNameKey: string | null;
  defaultSlug: string;
  baseUrl: string;
  /** True for template presets (like New API) where the user fills in their host after `https://`. */
  requiresCustomBaseUrl?: boolean;
  /** True for the blank/reset Custom preset. */
  isBlank?: boolean;
  protocolPreset: CustomPoolProtocolPreset;
  openaiAuthScheme: CustomPoolAuthScheme | null;
  anthropicAuthScheme: CustomPoolAuthScheme | null;
  /** Optional OpenAI path prefix override (e.g. Gemini's `/v1beta/openai`). */
  openaiPathPrefix?: string;
  /** Optional Anthropic Messages path override (e.g. MiniMax's `/anthropic/v1/messages`). */
  anthropicMessagesPath?: string;
  balanceMode: CustomPoolBalanceMode;
  livenessMode: CustomPoolLivenessMode;
  keyPrefixHint: string | null;
}

export const CUSTOM_POOL_CHANNEL_PRESETS: readonly CustomPoolChannelPreset[] = [
  {
    id: 'openai',
    icon: 'openai',
    labelKey: 'pools.presets.items.openai.label',
    displayNameKey: 'pools.presets.items.openai.displayName',
    defaultSlug: 'openai',
    baseUrl: 'https://api.openai.com',
    protocolPreset: 'openAiCompatible',
    openaiAuthScheme: 'bearer',
    anthropicAuthScheme: null,
    balanceMode: 'none',
    livenessMode: 'modelsEndpoint',
    keyPrefixHint: 'sk-',
  },
  {
    id: 'anthropic',
    icon: 'claude',
    labelKey: 'pools.presets.items.anthropic.label',
    displayNameKey: 'pools.presets.items.anthropic.displayName',
    defaultSlug: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    protocolPreset: 'anthropicCompatible',
    openaiAuthScheme: null,
    anthropicAuthScheme: 'xApiKey',
    balanceMode: 'none',
    livenessMode: 'modelsEndpoint',
    keyPrefixHint: 'sk-ant-',
  },
  {
    id: 'gemini',
    icon: 'gemini',
    labelKey: 'pools.presets.items.gemini.label',
    displayNameKey: 'pools.presets.items.gemini.displayName',
    defaultSlug: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    protocolPreset: 'geminiNative',
    openaiAuthScheme: null,
    anthropicAuthScheme: null,
    balanceMode: 'none',
    livenessMode: 'modelsEndpoint',
    keyPrefixHint: 'AIza',
  },
  {
    id: 'xai',
    icon: 'grok',
    labelKey: 'pools.presets.items.xai.label',
    displayNameKey: 'pools.presets.items.xai.displayName',
    defaultSlug: 'xai',
    baseUrl: 'https://api.x.ai',
    protocolPreset: 'openAiCompatible',
    openaiAuthScheme: null,
    anthropicAuthScheme: null,
    balanceMode: 'none',
    livenessMode: 'modelsEndpoint',
    keyPrefixHint: 'xai-',
  },
  {
    id: 'groq',
    icon: 'groq',
    labelKey: 'pools.presets.items.groq.label',
    displayNameKey: 'pools.presets.items.groq.displayName',
    defaultSlug: 'groq',
    baseUrl: 'https://api.groq.com/openai',
    protocolPreset: 'openAiCompatible',
    openaiAuthScheme: null,
    anthropicAuthScheme: null,
    balanceMode: 'none',
    livenessMode: 'modelsEndpoint',
    keyPrefixHint: 'gsk_',
  },
  {
    id: 'nvidia',
    icon: 'nvidia',
    labelKey: 'pools.presets.items.nvidia.label',
    displayNameKey: 'pools.presets.items.nvidia.displayName',
    defaultSlug: 'nvidia',
    baseUrl: 'https://integrate.api.nvidia.com',
    protocolPreset: 'openAiCompatible',
    openaiAuthScheme: null,
    anthropicAuthScheme: null,
    balanceMode: 'none',
    livenessMode: 'modelsEndpoint',
    keyPrefixHint: 'nvapi-',
  },
  {
    id: 'cerebras',
    icon: 'cerebras',
    labelKey: 'pools.presets.items.cerebras.label',
    displayNameKey: 'pools.presets.items.cerebras.displayName',
    defaultSlug: 'cerebras',
    baseUrl: 'https://api.cerebras.ai',
    protocolPreset: 'openAiCompatible',
    openaiAuthScheme: null,
    anthropicAuthScheme: null,
    balanceMode: 'none',
    livenessMode: 'modelsEndpoint',
    keyPrefixHint: 'csk-',
  },
  {
    id: 'minimax',
    icon: 'minimax',
    labelKey: 'pools.presets.items.minimax.label',
    displayNameKey: 'pools.presets.items.minimax.displayName',
    defaultSlug: 'minimax',
    baseUrl: 'https://api.minimaxi.com',
    protocolPreset: 'dualRelay',
    openaiAuthScheme: null,
    anthropicAuthScheme: null,
    anthropicMessagesPath: '/anthropic/v1/messages',
    balanceMode: 'none',
    livenessMode: 'trafficOnly',
    keyPrefixHint: null,
  },
  {
    id: 'zhipu',
    icon: 'zhipu',
    labelKey: 'pools.presets.items.zhipu.label',
    displayNameKey: 'pools.presets.items.zhipu.displayName',
    defaultSlug: 'zhipu',
    baseUrl: 'https://open.bigmodel.cn',
    protocolPreset: 'dualRelay',
    openaiAuthScheme: null,
    anthropicAuthScheme: null,
    openaiPathPrefix: '/api/paas/v4',
    anthropicMessagesPath: '/api/anthropic/v1/messages',
    balanceMode: 'none',
    livenessMode: 'trafficOnly',
    keyPrefixHint: null,
  },
  {
    id: 'zai',
    icon: 'zai',
    labelKey: 'pools.presets.items.zai.label',
    displayNameKey: 'pools.presets.items.zai.displayName',
    defaultSlug: 'zai',
    baseUrl: 'https://api.z.ai',
    protocolPreset: 'dualRelay',
    openaiAuthScheme: null,
    anthropicAuthScheme: null,
    openaiPathPrefix: '/api/paas/v4',
    anthropicMessagesPath: '/api/anthropic/v1/messages',
    balanceMode: 'none',
    livenessMode: 'trafficOnly',
    keyPrefixHint: null,
  },
  {
    id: 'opencodeGo',
    icon: 'opencode',
    labelKey: 'pools.presets.items.opencodeGo.label',
    displayNameKey: 'pools.presets.items.opencodeGo.displayName',
    defaultSlug: 'opencode-go',
    baseUrl: 'https://opencode.ai/zen/go',
    protocolPreset: 'dualRelay',
    openaiAuthScheme: null,
    anthropicAuthScheme: null,
    balanceMode: 'none',
    livenessMode: 'trafficOnly',
    keyPrefixHint: null,
  },
  {
    id: 'ollama',
    icon: 'ollama',
    labelKey: 'pools.presets.items.ollama.label',
    displayNameKey: 'pools.presets.items.ollama.displayName',
    defaultSlug: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    protocolPreset: 'openAiCompatible',
    openaiAuthScheme: null,
    anthropicAuthScheme: null,
    balanceMode: 'none',
    livenessMode: 'modelsEndpoint',
    keyPrefixHint: null,
  },
  {
    id: 'newapi',
    icon: 'newapi',
    labelKey: 'pools.presets.items.newapi.label',
    displayNameKey: 'pools.presets.items.newapi.displayName',
    defaultSlug: 'newapi',
    baseUrl: 'https://',
    requiresCustomBaseUrl: true,
    protocolPreset: 'dualRelay',
    openaiAuthScheme: null,
    anthropicAuthScheme: null,
    balanceMode: 'newApi',
    livenessMode: 'modelsEndpoint',
    keyPrefixHint: 'sk-',
  },
  {
    id: 'custom',
    icon: 'custom',
    labelKey: 'pools.presets.items.custom.label',
    displayNameKey: null,
    defaultSlug: '',
    baseUrl: '',
    isBlank: true,
    protocolPreset: 'openAiCompatible',
    openaiAuthScheme: null,
    anthropicAuthScheme: null,
    balanceMode: 'none',
    livenessMode: 'trafficOnly',
    keyPrefixHint: null,
  },
];

const MAX_SLUG_LENGTH = 32;

/**
 * Returns `baseSlug` if unused, or the lowest available numbered variant
 * (`<base>-2`, `<base>-3`, ...) that fits the 32-character custom pool slug limit.
 */
export function allocateUniquePoolSlug(
  baseSlug: string,
  existingSlugs: Iterable<string>,
): string {
  const normalizedBase = slugifyPoolName(baseSlug);
  if (!normalizedBase) return '';

  const used = new Set<string>();
  for (const existing of existingSlugs) {
    const clean = existing.trim().toLowerCase();
    if (clean) used.add(clean);
  }

  if (!used.has(normalizedBase)) return normalizedBase;

  for (let suffixNum = 2; suffixNum < 10_000; suffixNum++) {
    const suffix = `-${suffixNum}`;
    const maxPrefixLen = Math.max(1, MAX_SLUG_LENGTH - suffix.length);
    const prefix =
      normalizedBase.slice(0, maxPrefixLen).replace(/-+$/, '') ||
      normalizedBase.slice(0, 1);
    const candidate = `${prefix}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }

  return normalizedBase;
}

function normalizeUrlForCompare(raw: string): string {
  return raw.trim().replace(/\/+$/, '').toLowerCase();
}

/**
 * Checks whether the current form fields still match a previously selected preset.
 * When the user diverges from the preset's base URL or protocol preset, the active
 * preset highlight falls back to `custom`.
 */
export function resolveActivePresetId(
  selectedPresetId: CustomPoolPresetId | null,
  state: {
    baseUrl: string;
    protocolPreset: CustomPoolProtocolPreset;
    balanceMode: CustomPoolBalanceMode;
  },
): CustomPoolPresetId {
  if (!selectedPresetId || selectedPresetId === 'custom') {
    return 'custom';
  }
  const preset = CUSTOM_POOL_CHANNEL_PRESETS.find(
    (p) => p.id === selectedPresetId,
  );
  if (!preset || preset.isBlank) return 'custom';
  if (state.protocolPreset !== preset.protocolPreset) return 'custom';

  if (preset.requiresCustomBaseUrl) {
    return state.balanceMode === preset.balanceMode ? preset.id : 'custom';
  }

  const currentUrl = normalizeUrlForCompare(state.baseUrl);
  const presetUrl = normalizeUrlForCompare(preset.baseUrl);
  return currentUrl === presetUrl ? preset.id : 'custom';
}
