import type {
  DiscoveredModel,
  Language,
  ProbeModelResult,
  ProbeRunDetail,
  ProbeRunSummary,
} from '@/lib/ipc/types';
import { formatEndpointReport, type ReportFormat } from '@/lib/tester/report';

export type HistoryTimeRange = 'all' | '24h' | '7d' | '30d';

export const HISTORY_TIME_RANGES: readonly HistoryTimeRange[] = [
  'all',
  '24h',
  '7d',
  '30d',
];

const HOUR_MS = 3_600_000;

/** RFC 3339 lower bound for a range, or null for "all time". */
export function historyRangeSince(
  range: HistoryTimeRange,
  now = Date.now(),
): string | null {
  switch (range) {
    case 'all':
      return null;
    case '24h':
      return new Date(now - 24 * HOUR_MS).toISOString();
    case '7d':
      return new Date(now - 7 * 24 * HOUR_MS).toISOString();
    case '30d':
      return new Date(now - 30 * 24 * HOUR_MS).toISOString();
  }
}

export interface HistoryDayGroup {
  /** `YYYY-MM-DD` in local time. */
  day: string;
  kind: 'today' | 'yesterday' | 'date';
  runs: ProbeRunSummary[];
}

function localDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Group newest-first runs by local calendar day, preserving order. */
export function groupRunsByDay(
  runs: readonly ProbeRunSummary[],
  now = Date.now(),
): HistoryDayGroup[] {
  const today = localDayKey(new Date(now));
  const yesterdayDate = new Date(now);
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  const yesterday = localDayKey(yesterdayDate);

  const groups: HistoryDayGroup[] = [];
  for (const run of runs) {
    const day = localDayKey(new Date(run.createdAt));
    let group = groups[groups.length - 1];
    if (!group || group.day !== day) {
      group = {
        day,
        kind:
          day === today ? 'today' : day === yesterday ? 'yesterday' : 'date',
        runs: [],
      };
      groups.push(group);
    }
    group.runs.push(run);
  }
  return groups;
}

/** 0–100, or null when nothing finished. */
export function passRate(passed: number, total: number): number | null {
  if (total <= 0) return null;
  return Math.round((passed / total) * 100);
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rest = Math.round(secs - mins * 60);
  return `${mins}m ${rest}s`;
}

export type ResultFilter = 'all' | 'passed' | 'failed' | 'mismatch';

export function filterResults(
  results: readonly ProbeModelResult[],
  filter: ResultFilter,
): ProbeModelResult[] {
  switch (filter) {
    case 'all':
      return [...results];
    case 'passed':
      return results.filter((r) => r.status === 'passed');
    case 'failed':
      return results.filter((r) => r.status === 'failed');
    case 'mismatch':
      return results.filter((r) => r.modelMismatch);
  }
}

/** Shareable report (masked key only) built from a recorded run. */
export function buildHistoryReport(
  detail: ProbeRunDetail,
  format: ReportFormat,
  language: Language,
): string {
  const models: DiscoveredModel[] = detail.results.map((r) => ({
    id: r.modelId,
    ownedBy: null,
    supportedProtocols: [r.protocol],
    capabilities: [],
    skipBatchByDefault: false,
  }));
  const results: Record<string, ProbeModelResult> = {};
  for (const r of detail.results) results[r.modelId] = r;
  return formatEndpointReport({
    format,
    testedOnly: true,
    keyMasked: detail.run.keyMasked,
    vendorHint: detail.run.vendorHint,
    baseUrl: detail.run.baseUrl,
    protocol: detail.run.protocol,
    models,
    results,
    testedOrder: detail.results.map((r) => r.modelId),
    language,
  });
}

/** Pretty JSON of the full record. Contains only the masked key. */
export function buildHistoryJson(detail: ProbeRunDetail): string {
  const { summaryJson: _compact, ...run } = detail.run;
  return JSON.stringify(
    { run, balance: detail.balance, results: detail.results },
    null,
    2,
  );
}
