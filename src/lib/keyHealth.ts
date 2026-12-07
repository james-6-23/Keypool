import type { ApiKey, KeyModelProbe } from '@/lib/ipc';
import { isClaudeModelId } from '@/lib/openRouterModels';

/** The scheduler only routes Claude requests to keys with more than this USD balance. */
export const CLAUDE_ROUTABLE_CREDITS_MINIMUM = 5;

/**
 * Backend credits errors are `HTTP {status}: {detail}` from
 * `Prober::fetch_credits`. The prefix is the structured part; the rest is
 * display-only and must not be branched on.
 */
const CREDITS_HTTP_STATUS = /^HTTP (\d{3})\b/;

export function creditsHttpStatus(error: string | null): number | null {
  if (error === null) return null;
  const match = CREDITS_HTTP_STATUS.exec(error);
  if (match?.[1] === undefined) return null;
  return Number(match[1]);
}

/** Quota refresh proved the credential is invalid or revoked. */
export function isUnauthorizedCreditsKey(
  key: Pick<ApiKey, 'creditsError'>,
): boolean {
  return creditsHttpStatus(key.creditsError) === 401;
}

export type PersistedClaudeProbeState =
  | 'available'
  | 'unavailable'
  | 'stale'
  | 'unchecked';

/**
 * Returns all persisted per-model probe verdicts for a key, newest first.
 * Falls back to the legacy `claude_*` fields if `modelProbes` is absent.
 */
export function getKeyModelProbes(apiKey: ApiKey): KeyModelProbe[] {
  if (apiKey.modelProbes && apiKey.modelProbes.length > 0) {
    return apiKey.modelProbes;
  }
  if (
    apiKey.claudeUsable !== null &&
    apiKey.claudeCheckedAt !== null &&
    apiKey.claudeModel !== null
  ) {
    return [
      {
        model: apiKey.claudeModel,
        usable: apiKey.claudeUsable,
        error: apiKey.claudeError,
        latencyMs: null,
        checkedAt: apiKey.claudeCheckedAt,
      },
    ];
  }
  return [];
}

export function getModelProbe(
  apiKey: ApiKey,
  model: string,
): KeyModelProbe | null {
  const probes = getKeyModelProbes(apiKey);
  return probes.find((p) => p.model === model) ?? null;
}

/**
 * Availability verdict for a specific OpenRouter probe model (Claude or any
 * other model such as `openai/gpt-4o-mini` / `google/gemini-2.5-flash`).
 */
export function persistedModelProbeState(
  apiKey: ApiKey,
  probeModel: string,
): PersistedClaudeProbeState {
  const exact = getModelProbe(apiKey, probeModel);
  if (exact !== null) {
    return exact.usable ? 'available' : 'unavailable';
  }
  const all = getKeyModelProbes(apiKey);
  return all.length > 0 ? 'stale' : 'unchecked';
}

export function hasAnyUsableModelProbe(apiKey: ApiKey): boolean {
  return getKeyModelProbes(apiKey).some((p) => p.usable);
}

/**
 * Claude-specific verdict used for Claude Code routing eligibility.
 *
 * When the configured default probe model is a Claude model, this checks for
 * an exact match (marking older Claude models as `stale`). When the user has
 * switched the default probe model to a non-Claude model (e.g. GPT or Gemini),
 * the key's existing Claude verdict remains valid rather than turning stale.
 */
export function persistedClaudeProbeState(
  apiKey: ApiKey,
  probeModel: string,
): PersistedClaudeProbeState {
  const hasResult =
    apiKey.claudeUsable !== null && apiKey.claudeCheckedAt !== null;
  if (!hasResult) return 'unchecked';
  if (isClaudeModelId(probeModel) && apiKey.claudeModel !== probeModel) {
    return 'stale';
  }
  return apiKey.claudeUsable ? 'available' : 'unavailable';
}

export function isClaudeRoutable(apiKey: ApiKey, probeModel: string): boolean {
  return (
    apiKey.status === 'active' &&
    persistedClaudeProbeState(apiKey, probeModel) === 'available' &&
    apiKey.creditsRemaining !== null &&
    apiKey.creditsRemaining > CLAUDE_ROUTABLE_CREDITS_MINIMUM
  );
}
