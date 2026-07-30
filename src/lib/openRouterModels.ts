import type { OpenRouterModel } from '@/lib/ipc';

export const DEFAULT_CLAUDE_PROBE_MODEL = 'anthropic/claude-haiku-4.5';

/**
 * Interactive Anthropic Claude model IDs only.
 *
 * OpenRouter also publishes variants such as `:batch`; those are deliberately
 * excluded because this probe sends a normal synchronous `/v1/messages`
 * request. Keeping the expression exported makes the picker and validation
 * use exactly the same rule.
 */
export const CLAUDE_MODEL_ID_RE = /^anthropic\/claude-[a-z0-9][a-z0-9._-]*$/i;

export function filterClaudeModels(
  models: readonly OpenRouterModel[],
): OpenRouterModel[] {
  const seen = new Set<string>();
  return models.filter((model) => {
    if (!CLAUDE_MODEL_ID_RE.test(model.id) || seen.has(model.id)) {
      return false;
    }
    seen.add(model.id);
    return true;
  });
}
