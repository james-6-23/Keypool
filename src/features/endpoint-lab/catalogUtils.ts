import type { CapabilityBadge, CatalogModel } from '@/lib/ipc/types';

/** Format token limit compactly (e.g. 1048576 -> "1M", 200000 -> "200K"). */
export function formatContextWindow(tokens?: number | null): string | null {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) {
    return null;
  }
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    const rounded = Math.round(m * 10) / 10;
    // Normalize 1.048576M (2^20) -> 1M for readability
    if (Math.abs(tokens - 1_048_576) <= 65_536) return '1M';
    if (Math.abs(tokens - 2_097_152) <= 131_072) return '2M';
    return Number.isInteger(rounded) ? `${rounded}M` : `${rounded.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    const k = Math.round(tokens / 1_000);
    return `${k}K`;
  }
  return String(tokens);
}

/** Format input/output per-1M token price (e.g. "$2 / $10"). */
export function formatModelCost(
  input?: number | null,
  output?: number | null,
): string | null {
  const fmt = (v: number): string => {
    if (v === 0) return '$0';
    if (v < 0.01) return `$${v.toFixed(4).replace(/0+$/, '')}`;
    if (v < 1) return `$${Number(v.toFixed(2))}`;
    return `$${Number(v.toFixed(2))}`;
  };
  if (input != null && output != null) {
    return `${fmt(input)} / ${fmt(output)}`;
  }
  if (input != null) return `${fmt(input)} in`;
  if (output != null) return `${fmt(output)} out`;
  return null;
}

/** Convert a `models.dev` catalog entry into Keypool capability badges. */
export function catalogModelToCapabilities(
  model: CatalogModel,
): CapabilityBadge[] {
  const badges: CapabilityBadge[] = [];
  const add = (capability: CapabilityBadge['capability']) =>
    badges.push({ capability, source: 'inferred', detail: 'models.dev' });

  if (model.vision) add('vision');
  if (model.toolCall) add('tools');
  if (model.reasoning) add('reasoning');
  if (model.structuredOutput) add('structuredOutput');
  if (model.pdf || model.attachment) add('files');
  return badges;
}
