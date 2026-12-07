import type { OpenRouterModel } from '@/lib/ipc';

export const DEFAULT_CLAUDE_PROBE_MODEL = 'anthropic/claude-haiku-4.5';

/**
 * Standard interactive Anthropic Claude model IDs on OpenRouter.
 *
 * Only these models update the Claude Code routing gate (`claudeUsable`).
 */
export const CLAUDE_MODEL_ID_RE = /^anthropic\/claude-[a-z0-9][a-z0-9._-]*$/i;

/**
 * Any valid OpenRouter model ID: `vendor/model` or `vendor/model:variant`
 * (for example `openai/gpt-4o-mini`, `google/gemini-2.5-flash`, or
 * `meta-llama/llama-3.3-70b-instruct:free`).
 */
export const OPENROUTER_MODEL_ID_RE =
  /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(?::[a-z0-9][a-z0-9._-]*)?$/i;

export const QUICK_PROBE_MODELS: readonly { id: string; label: string }[] = [
  { id: 'anthropic/claude-haiku-4.5', label: 'Claude Haiku 4.5' },
  { id: 'openai/gpt-4o-mini', label: 'GPT-4o mini' },
  { id: 'google/gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
  { id: 'deepseek/deepseek-chat', label: 'DeepSeek Chat' },
];

export const QUICK_GENERAL_PROBE_MODELS: readonly {
  id: string;
  label: string;
}[] = [
  { id: 'openai/gpt-4o-mini', label: 'GPT-4o mini' },
  { id: 'google/gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
  { id: 'deepseek/deepseek-chat', label: 'DeepSeek Chat' },
  {
    id: 'meta-llama/llama-3.3-70b-instruct:free',
    label: 'Llama 3.3 70B (free)',
  },
];

export function isClaudeModelId(model: string): boolean {
  return CLAUDE_MODEL_ID_RE.test(model.trim());
}

export function isValidOpenRouterModelId(model: string): boolean {
  const trimmed = model.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 160 &&
    trimmed === model &&
    OPENROUTER_MODEL_ID_RE.test(trimmed)
  );
}

export function shortModelLabel(modelId: string): string {
  const slash = modelId.indexOf('/');
  return slash >= 0 ? modelId.slice(slash + 1) : modelId;
}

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

export function filterOpenRouterProbeModels(
  models: readonly OpenRouterModel[],
): OpenRouterModel[] {
  const seen = new Set<string>();
  return models.filter((model) => {
    if (!isValidOpenRouterModelId(model.id) || seen.has(model.id)) {
      return false;
    }
    seen.add(model.id);
    return true;
  });
}
