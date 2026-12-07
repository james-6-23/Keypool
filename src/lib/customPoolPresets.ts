import type {
  CustomPoolAuthScheme,
  CustomPoolBalanceMode,
  CustomPoolLivenessMode,
  CustomPoolProtocolPreset,
} from '@/lib/ipc/types';
import { slugifyPoolName } from '@/lib/providers';
import type { ProviderIconId } from '@/lib/tester/providerCatalog';

export type CustomPoolPresetId =
  | 'openai'
  | 'anthropic'
  | 'newapi'
  | 'siliconflow'
  | 'xai'
  | 'groq'
  | 'ollama'
  | 'custom';

export type CustomPoolPresetIcon = ProviderIconId | 'newapi' | 'custom';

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
    id: 'siliconflow',
    icon: 'siliconflow',
    labelKey: 'pools.presets.items.siliconflow.label',
    displayNameKey: 'pools.presets.items.siliconflow.displayName',
    defaultSlug: 'siliconflow',
    baseUrl: 'https://api.siliconflow.cn',
    protocolPreset: 'openAiCompatible',
    openaiAuthScheme: null,
    anthropicAuthScheme: null,
    balanceMode: 'none',
    livenessMode: 'modelsEndpoint',
    keyPrefixHint: 'sk-',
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
