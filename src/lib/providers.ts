import {
  customPoolSlug,
  isCustomProvider,
  providerRoutePrefix,
  type CustomPool,
  type CustomPoolProtocolPreset,
  type DetectedEndpoint,
  type KeyProvider,
  type ProtocolKind,
} from '@/lib/ipc/types';

/** Turns an arbitrary label/hostname into a valid custom pool slug (`^[a-z0-9][a-z0-9-]{0,31}$`). */
export function slugifyPoolName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '');
  return cleaned;
}

/** Human-readable pool name for both built-in and dynamic custom pools. */
export function getProviderDisplayName(
  provider: KeyProvider,
  pools: readonly CustomPool[],
  t: (key: string) => string,
): string {
  if (provider === 'openRouter') return t('providers.openRouter');
  if (provider === 'deepSeek') return t('providers.deepSeek');
  const slug = customPoolSlug(provider);
  if (slug !== null) {
    const found = pools.find((p) => p.slug === slug);
    if (found) return found.displayName;
    return slug;
  }
  return provider;
}

/** Finds the matching CustomPool for a `KeyProvider`, or null for built-in providers. */
export function findCustomPool(
  provider: KeyProvider,
  pools: readonly CustomPool[],
): CustomPool | null {
  const slug = customPoolSlug(provider);
  if (slug === null) return null;
  return pools.find((p) => p.slug === slug) ?? null;
}

/** Local client dialects a copyable proxy snippet can target. */
export type ProxyClientKind = 'claude' | 'openai' | 'gemini';

/** Whether a provider pool supports a given local client dialect. */
export function providerSupportsClient(
  provider: KeyProvider,
  client: 'claude' | 'openai',
  pools: readonly CustomPool[],
): boolean {
  if (!isCustomProvider(provider)) return true;
  const pool = findCustomPool(provider, pools);
  if (!pool) return true;
  if (pool.protocolPreset === 'dualRelay') return true;
  if (
    pool.protocolPreset === 'openAiCompatible' ||
    pool.protocolPreset === 'geminiNative'
  ) {
    return client === 'openai';
  }
  return client === 'claude';
}

/** Preferred client snippet tab for a given provider. */
export function defaultClientForProvider(
  provider: KeyProvider,
  pools: readonly CustomPool[],
): 'claude' | 'openai' {
  if (!isCustomProvider(provider)) return 'claude';
  const pool = findCustomPool(provider, pools);
  if (
    pool?.protocolPreset === 'openAiCompatible' ||
    pool?.protocolPreset === 'geminiNative'
  ) {
    return 'openai';
  }
  return 'claude';
}

/**
 * Generates copyable shell exports targeting the local Keypool proxy for any
 * built-in or dynamic custom pool.
 */
export function buildProxyClientSnippet(
  provider: KeyProvider,
  client: ProxyClientKind,
  port: number,
  proxyApiKey: string,
): string {
  const token = proxyApiKey.trim() || 'dummy';
  const base = `http://127.0.0.1:${port}${providerRoutePrefix(provider)}`;
  if (client === 'gemini') {
    // Gemini CLI and the google-genai SDKs append `/v1beta/models/...`.
    return [
      `export GOOGLE_GEMINI_BASE_URL="${base}"`,
      `export GEMINI_API_KEY="${token}"`,
    ].join('\n');
  }
  if (client === 'claude') {
    return [
      `export ANTHROPIC_BASE_URL="${base}"`,
      `export ANTHROPIC_AUTH_TOKEN="${token}"`,
      'export ANTHROPIC_API_KEY=""',
    ].join('\n');
  }
  return [
    `export OPENAI_BASE_URL="${base}/v1"`,
    `export OPENAI_API_KEY="${token}"`,
  ].join('\n');
}

/** Local endpoints served by a custom pool according to its protocol preset. */
export function customPoolEndpoints(pool: CustomPool): string[] {
  const prefix = `/p/${pool.slug}/v1`;
  const list: string[] = [];
  if (pool.protocolPreset === 'geminiNative') {
    // Native `/v1beta/models/{model}:…` paths are dynamic; the provider
    // filter matches them by prefix.
    return [
      `${prefix}/chat/completions`,
      `${prefix}/models`,
      `/p/${pool.slug}/v1beta/models`,
    ];
  }
  if (
    pool.protocolPreset === 'openAiCompatible' ||
    pool.protocolPreset === 'dualRelay'
  ) {
    list.push(
      `${prefix}/chat/completions`,
      `${prefix}/responses`,
      `${prefix}/models`,
    );
  }
  if (
    pool.protocolPreset === 'anthropicCompatible' ||
    pool.protocolPreset === 'dualRelay'
  ) {
    list.push(`${prefix}/messages`);
    if (!list.includes(`${prefix}/models`)) {
      list.push(`${prefix}/models`);
    }
  }
  return list;
}

/** Infers the best `CustomPoolProtocolPreset` from Endpoint Lab detection or hint. */
export function inferCustomPoolPreset(
  detected: DetectedEndpoint | null,
  effectiveProtocol: ProtocolKind | null,
): CustomPoolProtocolPreset {
  if (detected) {
    const hasOpenAi = detected.protocols.some(
      (p) =>
        (p.protocol === 'openaiChat' || p.protocol === 'openaiResponses') &&
        (p.status === 'verified' || p.status === 'partial'),
    );
    const hasAnthropic = detected.protocols.some(
      (p) =>
        p.protocol === 'anthropicMessages' &&
        (p.status === 'verified' || p.status === 'partial'),
    );
    const hasGemini = detected.protocols.some(
      (p) =>
        p.protocol === 'geminiNative' &&
        (p.status === 'verified' || p.status === 'partial'),
    );
    if (hasGemini && !hasAnthropic) return 'geminiNative';
    if (hasOpenAi && hasAnthropic) return 'dualRelay';
    if (hasAnthropic && !hasOpenAi) return 'anthropicCompatible';
    if (hasOpenAi) return 'openAiCompatible';
  }
  if (effectiveProtocol === 'anthropicMessages') return 'anthropicCompatible';
  if (effectiveProtocol === 'geminiNative') return 'geminiNative';
  return 'openAiCompatible';
}

/**
 * Strips a trailing `/v1`, `/v1beta`, or `/v1beta/openai` (Gemini) or slash
 * from an Endpoint Lab URL for pool root baseUrl.
 */
export function normalizePoolBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  return trimmed.replace(/\/v1beta\/openai$/i, '').replace(/\/v1(beta)?$/i, '');
}
