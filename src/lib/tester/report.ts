import type {
  CapabilityBadge,
  CapabilityKey,
  DiscoveredModel,
  Language,
  ProbeModelResult,
  ProtocolKind,
} from '@/lib/ipc/types';
import { maskApiKey } from './parser';

export const CAPABILITY_EMOJI: Record<CapabilityKey, string> = {
  vision: '👁',
  tools: '🛠️',
  reasoning: '🧠',
  structuredOutput: '🔣',
  files: '📎',
  webSearch: '🌐',
  embedding: '📐',
  rerank: '🔀',
  imageGen: '🎨',
};

const CAPABILITY_ORDER: readonly CapabilityKey[] = [
  'vision',
  'tools',
  'reasoning',
  'structuredOutput',
  'files',
  'webSearch',
  'embedding',
  'rerank',
  'imageGen',
];

export const API_KEY_PLACEHOLDER = '{{API_KEY}}';

export type ReportFormat = 'telegram' | 'markdown';

export interface EndpointReportOptions {
  format: ReportFormat;
  testedOnly: boolean;
  /** Masked key string (or null when endpoint has no key). */
  keyMasked: string | null;
  /**
   * When true, inserts `{{API_KEY}}` placeholder in the template output
   * (replaced by Rust `tester_copy_report` or caller for ephemeral keys).
   */
  useKeyPlaceholder?: boolean;
  /** Plaintext key override used only when formatting locally in non-placeholder mode. */
  rawKeyOverride?: string | null;
  vendorHint: string | null;
  baseUrl: string;
  protocol: ProtocolKind;
  models: DiscoveredModel[];
  results: Record<string, ProbeModelResult>;
  testedOrder: string[];
  language?: Language;
}

export function protocolDisplayName(protocol: ProtocolKind): string {
  switch (protocol) {
    case 'openaiChat':
      return 'OpenAI Chat';
    case 'openaiResponses':
      return 'OpenAI Responses';
    case 'anthropicMessages':
      return 'Anthropic Messages';
    case 'geminiNative':
      return 'Gemini Native';
  }
}

export function formatCapabilityEmojis(
  badges: CapabilityBadge[],
  result?: ProbeModelResult,
): string {
  const activeMap = new Map<CapabilityKey, boolean>();
  if (result) {
    for (const probe of result.activeProbes) {
      activeMap.set(probe.capability, probe.passed);
    }
  }

  const present = new Set<CapabilityKey>();
  for (const badge of badges) {
    if (badge.source === 'failed') continue;
    const activeOutcome = activeMap.get(badge.capability);
    if (activeOutcome === false) continue;
    present.add(badge.capability);
  }
  for (const [cap, passed] of activeMap.entries()) {
    if (passed) present.add(cap);
  }

  return CAPABILITY_ORDER.filter((cap) => present.has(cap))
    .map((cap) => CAPABILITY_EMOJI[cap])
    .join(' ');
}

function formatLatency(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

function resolveKeyDisplay(opts: EndpointReportOptions): string | null {
  if (opts.useKeyPlaceholder) {
    return opts.keyMasked !== null || opts.rawKeyOverride
      ? API_KEY_PLACEHOLDER
      : null;
  }
  if (opts.rawKeyOverride) {
    return opts.rawKeyOverride;
  }
  return opts.keyMasked ? opts.keyMasked : null;
}

function resolveTestedOrder(opts: EndpointReportOptions): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const id of opts.testedOrder) {
    if (opts.results[id] && !seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  for (const id of Object.keys(opts.results)) {
    if (!seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  return ordered;
}

function formatTelegramReport(opts: EndpointReportOptions): string {
  const isEn = opts.language === 'en';
  const lines: string[] = [];
  const keyText = resolveKeyDisplay(opts);
  const testedIds = resolveTestedOrder(opts);

  if (opts.vendorHint) {
    lines.push(`${isEn ? 'Vendor' : '供应商'}: ${opts.vendorHint}`);
  }
  lines.push(`API: ${opts.baseUrl}`);
  if (keyText) {
    lines.push(`Key: ${keyText}`);
  }
  lines.push(
    `${isEn ? 'Protocol' : '协议'}: ${protocolDisplayName(opts.protocol)}`,
  );

  if (testedIds.length > 0) {
    lines.push(isEn ? 'Test Order' : '测试顺序');
    for (const modelId of testedIds) {
      const res = opts.results[modelId]!;
      const icon = res.status === 'passed' ? '✅' : '❌';
      const timing =
        res.ttftMs !== null
          ? `TTFT ${formatLatency(res.ttftMs)} / ${formatLatency(res.totalMs)}`
          : formatLatency(res.totalMs);
      const tps =
        res.tokensPerSec !== null ? ` · ${res.tokensPerSec.toFixed(1)} tok/s` : '';
      const mismatch =
        res.modelMismatch && res.returnedModel
          ? isEn
            ? ` (returned: ${res.returnedModel})`
            : ` (实际返回: ${res.returnedModel})`
          : '';
      lines.push(`${icon} ${modelId} (${timing}${tps})${mismatch}`);
    }

    const withReplies = testedIds.filter((id) => {
      const r = opts.results[id];
      return r && (r.replyPreview || r.fullReply || r.errorDetail);
    });
    if (withReplies.length > 0) {
      lines.push(isEn ? 'Model Replies' : '模型返回');
      for (const modelId of withReplies) {
        const res = opts.results[modelId]!;
        lines.push(modelId);
        if (res.status === 'passed') {
          const reply = (res.replyPreview ?? res.fullReply ?? '')
            .replace(/\s+/g, ' ')
            .trim();
          if (reply) lines.push(reply);
        } else if (res.errorDetail) {
          lines.push(`❌ ${res.errorDetail}`);
        }
      }
    }
  }

  const listModels = opts.testedOnly
    ? opts.models.filter((m) => Boolean(opts.results[m.id]))
    : opts.models;

  if (listModels.length > 0) {
    lines.push(
      isEn
        ? `Models (${listModels.length} total)`
        : `模型列表 (共 ${listModels.length} 个)`,
    );
    listModels.forEach((model, idx) => {
      const res = opts.results[model.id];
      const statusPart = res ? (res.status === 'passed' ? ' ✅' : ' ❌') : '';
      const emojis = formatCapabilityEmojis(model.capabilities, res);
      const capPart = emojis ? ` ${emojis}` : '';
      lines.push(`${idx + 1}. ${model.id}${statusPart}${capPart}`);
    });
  }

  return lines.join('\n');
}

function escapeMdCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\n+/g, ' ').trim();
}

function formatMarkdownReport(opts: EndpointReportOptions): string {
  const isEn = opts.language === 'en';
  const lines: string[] = [];
  const keyText = resolveKeyDisplay(opts);

  lines.push(
    `### ${opts.vendorHint ? `${opts.vendorHint} — ` : ''}${isEn ? 'Endpoint Verification Report' : '接口验真报告'}`,
  );
  lines.push('');
  lines.push(`- **API**: \`${opts.baseUrl}\``);
  if (keyText) {
    lines.push(`- **Key**: \`${keyText}\``);
  }
  lines.push(
    `- **${isEn ? 'Protocol' : '协议'}**: ${protocolDisplayName(opts.protocol)}`,
  );
  lines.push('');

  const listModels = opts.testedOnly
    ? opts.models.filter((m) => Boolean(opts.results[m.id]))
    : opts.models;

  lines.push(
    isEn
      ? '| # | Model | Status | TTFT | Total | tok/s | Capabilities | Reply / Note |'
      : '| # | 模型 | 状态 | 首字 | 总耗时 | 吞吐 | 能力 | 回复 / 诊断 |',
  );
  lines.push('|---|---|---|---|---|---|---|---|');

  listModels.forEach((model, idx) => {
    const res = opts.results[model.id];
    const statusCell = res ? (res.status === 'passed' ? '✅' : '❌') : '—';
    const ttftCell =
      res && res.ttftMs !== null ? formatLatency(res.ttftMs) : '—';
    const totalCell = res ? formatLatency(res.totalMs) : '—';
    const tpsCell =
      res && res.tokensPerSec !== null ? res.tokensPerSec.toFixed(1) : '—';
    const capCell = formatCapabilityEmojis(model.capabilities, res) || '—';
    let noteCell = '—';
    if (res) {
      if (res.status === 'passed') {
        const parts: string[] = [];
        if (res.modelMismatch && res.returnedModel) {
          parts.push(
            isEn
              ? `Returned: \`${res.returnedModel}\``
              : `实际返回: \`${res.returnedModel}\``,
          );
        }
        if (res.replyPreview) {
          parts.push(res.replyPreview);
        }
        noteCell = parts.join(' · ') || 'OK';
      } else {
        noteCell = res.errorDetail ?? res.errorCategory ?? 'Failed';
      }
    }
    lines.push(
      `| ${idx + 1} | \`${escapeMdCell(model.id)}\` | ${statusCell} | ${ttftCell} | ${totalCell} | ${tpsCell} | ${capCell} | ${escapeMdCell(noteCell)} |`,
    );
  });

  return lines.join('\n');
}

export function formatEndpointReport(opts: EndpointReportOptions): string {
  return opts.format === 'markdown'
    ? formatMarkdownReport(opts)
    : formatTelegramReport(opts);
}

/**
 * Convenience helper to produce both the safe masked report and the
 * `{{API_KEY}}` template for `tester_copy_report` IPC.
 */
export function buildCopyReportPayload(
  opts: Omit<EndpointReportOptions, 'useKeyPlaceholder' | 'rawKeyOverride'> & {
    ephemeralApiKey?: string | null;
  },
): {
  reportMasked: string;
  reportTemplateWithKeyPlaceholder: string | null;
} {
  const keyMasked =
    opts.keyMasked ??
    (opts.ephemeralApiKey ? maskApiKey(opts.ephemeralApiKey) : null);

  const reportMasked = formatEndpointReport({
    ...opts,
    keyMasked,
    useKeyPlaceholder: false,
    rawKeyOverride: null,
  });

  const reportTemplateWithKeyPlaceholder =
    keyMasked !== null
      ? formatEndpointReport({
          ...opts,
          keyMasked,
          useKeyPlaceholder: true,
          rawKeyOverride: null,
        })
      : null;

  return { reportMasked, reportTemplateWithKeyPlaceholder };
}
