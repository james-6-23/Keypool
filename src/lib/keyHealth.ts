import type { ApiKey } from '@/lib/ipc';

/** The scheduler only routes Claude requests to keys with more than this USD balance. */
export const CLAUDE_ROUTABLE_CREDITS_MINIMUM = 5;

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
