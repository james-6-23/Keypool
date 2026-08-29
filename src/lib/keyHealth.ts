import type { ApiKey } from '@/lib/ipc';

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
  'available' | 'unavailable' | 'stale' | 'unchecked';

/**
 * A Claude verdict is meaningful only for the model currently configured in
 * Settings.  Keeping the interpretation here makes Dashboard and Keys use the
 * exact same definition of "available".
 */
export function persistedClaudeProbeState(
  apiKey: ApiKey,
  probeModel: string,
): PersistedClaudeProbeState {
  const hasResult =
    apiKey.claudeUsable !== null && apiKey.claudeCheckedAt !== null;
  if (!hasResult) return 'unchecked';
  if (apiKey.claudeModel !== probeModel) return 'stale';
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
