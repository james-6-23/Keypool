import type {
  CapabilityKey,
  ProbeErrorCategory,
  ProtocolKind,
} from '@/lib/ipc/types';

export type ProtocolSelection = 'auto' | ProtocolKind;

export type ModelFilterChip =
  | 'all'
  | 'passed'
  | 'failed'
  | 'vision'
  | 'tools'
  | 'reasoning'
  | 'files'
  | 'untested';

export type DeepProbeCapability =
  | 'vision'
  | 'tools'
  | 'reasoning'
  | 'structuredOutput';

export const DEEP_PROBE_CAPABILITIES: readonly DeepProbeCapability[] = [
  'vision',
  'tools',
  'reasoning',
  'structuredOutput',
];

export const PROTOCOL_ORDER: readonly ProtocolKind[] = [
  'openaiChat',
  'openaiResponses',
  'anthropicMessages',
  'geminiNative',
];

export function protocolShortLabelKey(protocol: ProtocolKind): string {
  switch (protocol) {
    case 'openaiChat':
      return 'lab.protocol.openaiChat';
    case 'openaiResponses':
      return 'lab.protocol.openaiResponses';
    case 'anthropicMessages':
      return 'lab.protocol.anthropicMessages';
    case 'geminiNative':
      return 'lab.protocol.geminiNative';
  }
}

export function errorCategoryLabelKey(category: ProbeErrorCategory): string {
  return `lab.errors.${category}`;
}

export function capabilityLabelKey(capability: CapabilityKey): string {
  return `lab.capabilities.${capability}`;
}

export function formatLatencyMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}
