import type {
  BalanceSnapshot,
  DiscoveredModel,
  Language,
  ProbeModelResult,
  ProbeRunDetail,
  ProbeRunSummary,
} from '@/lib/ipc/types';
import { formatEndpointReport, type ReportFormat } from '@/lib/tester/report';

export type HistoryTimeRange = 'all' | '24h' | '7d' | '30d';
export type HistoryGroupMode = 'timeline' | 'host';

export const HISTORY_TIME_RANGES: readonly HistoryTimeRange[] = [
  'all',
  '24h',
  '7d',
  '30d',
];

const HOUR_MS = 3_600_000;
const UNLIMITED_QUOTA_THRESHOLD = 10_000_000;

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

export interface HistoryHostGroup {
  host: string;
  vendorHint: string | null;
  baseUrl: string;
  runs: ProbeRunSummary[];
  /** Pass rates (0–100 or null) of up to 6 most recent runs, oldest → newest. */
  trend: Array<number | null>;
  latestPassRate: number | null;
  pinnedCount: number;
}

/** Group newest-first runs by endpoint host, ordered by most recently tested host. */
export function groupRunsByHost(
  runs: readonly ProbeRunSummary[],
): HistoryHostGroup[] {
  const map = new Map<string, ProbeRunSummary[]>();
  for (const run of runs) {
    const existing = map.get(run.host);
    if (existing) existing.push(run);
    else map.set(run.host, [run]);
  }
  const groups: HistoryHostGroup[] = [];
  for (const [host, hostRuns] of map) {
    const first = hostRuns[0]!;
    const trend = hostRuns
      .slice(0, 6)
      .reverse()
      .map((r) => passRate(r.modelsPassed, r.modelsTotal));
    groups.push({
      host,
      vendorHint: first.vendorHint,
      baseUrl: first.baseUrl,
      runs: hostRuns,
      trend,
      latestPassRate: passRate(first.modelsPassed, first.modelsTotal),
      pinnedCount: hostRuns.filter((r) => r.pinned).length,
    });
  }
  return groups;
}

/** Separate pinned runs to float at the top of the timeline without hiding unpinned ones. */
export function partitionPinnedRuns(runs: readonly ProbeRunSummary[]): {
  pinned: ProbeRunSummary[];
  unpinned: ProbeRunSummary[];
} {
  const pinned: ProbeRunSummary[] = [];
  const unpinned: ProbeRunSummary[] = [];
  for (const r of runs) {
    if (r.pinned) pinned.push(r);
    else unpinned.push(r);
  }
  return { pinned, unpinned };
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

export function isUnlimitedBalance(balance: BalanceSnapshot): boolean {
  return (
    (balance.totalUsd !== null &&
      balance.totalUsd >= UNLIMITED_QUOTA_THRESHOLD) ||
    (balance.remainingUsd !== null &&
      balance.remainingUsd >= UNLIMITED_QUOTA_THRESHOLD)
  );
}

export type ResultFilter = 'all' | 'passed' | 'failed' | 'mismatch';
export type ResultSort = 'order' | 'ttftAsc' | 'tpsDesc' | 'issuesFirst';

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

export function sortResults(
  results: readonly ProbeModelResult[],
  sortBy: ResultSort,
): ProbeModelResult[] {
  const copy = [...results];
  if (sortBy === 'order') return copy;
  if (sortBy === 'ttftAsc') {
    return copy.sort((a, b) => {
      const aVal = a.status === 'passed' ? (a.ttftMs ?? a.totalMs) : Infinity;
      const bVal = b.status === 'passed' ? (b.ttftMs ?? b.totalMs) : Infinity;
      return aVal - bVal;
    });
  }
  if (sortBy === 'tpsDesc') {
    return copy.sort((a, b) => {
      const aVal = a.status === 'passed' ? (a.tokensPerSec ?? -1) : -2;
      const bVal = b.status === 'passed' ? (b.tokensPerSec ?? -1) : -2;
      return bVal - aVal;
    });
  }
  // issuesFirst: failed -> mismatch/repetition -> passed
  const score = (r: ProbeModelResult) => {
    if (r.status === 'failed') return 0;
    if (r.modelMismatch || r.repetitionWarning) return 1;
    return 2;
  };
  return copy.sort((a, b) => score(a) - score(b));
}

export function queryModelResults(
  results: readonly ProbeModelResult[],
  filter: ResultFilter,
  search: string,
  sortBy: ResultSort,
): ProbeModelResult[] {
  const q = search.trim().toLowerCase();
  const filtered = filterResults(results, filter).filter((r) => {
    if (!q) return true;
    return (
      r.modelId.toLowerCase().includes(q) ||
      (r.returnedModel?.toLowerCase().includes(q) ?? false) ||
      (r.replyPreview?.toLowerCase().includes(q) ?? false) ||
      (r.errorDetail?.toLowerCase().includes(q) ?? false)
    );
  });
  return sortResults(filtered, sortBy);
}

export type ModelDiffChange =
  | 'regressed'
  | 'recovered'
  | 'drift'
  | 'added'
  | 'removed'
  | 'same';

export interface ModelDiffRow {
  modelId: string;
  base: ProbeModelResult | null;
  target: ProbeModelResult | null;
  change: ModelDiffChange;
  /** `target.ttftMs - base.ttftMs` (negative means target is faster). */
  ttftDeltaMs: number | null;
  /** `target.tokensPerSec - base.tokensPerSec` (positive means target is faster). */
  tpsDelta: number | null;
}

export interface RunComparison {
  basePassRate: number | null;
  targetPassRate: number | null;
  baseAvgTtft: number | null;
  targetAvgTtft: number | null;
  baseAvgTps: number | null;
  targetAvgTps: number | null;
  rows: ModelDiffRow[];
  counts: Record<ModelDiffChange, number>;
}

function avgNum(values: Array<number | null>): number | null {
  const nums = values.filter((v): v is number => v !== null);
  if (nums.length === 0) return null;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

/** Compare two recorded runs (`base` = A, `target` = B) model by model. */
export function compareRunDetails(
  base: ProbeRunDetail,
  target: ProbeRunDetail,
): RunComparison {
  const baseMap = new Map<string, ProbeModelResult>();
  for (const r of base.results) {
    if (!baseMap.has(r.modelId)) baseMap.set(r.modelId, r);
  }
  const targetMap = new Map<string, ProbeModelResult>();
  for (const r of target.results) {
    if (!targetMap.has(r.modelId)) targetMap.set(r.modelId, r);
  }

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const r of target.results) {
    if (!seen.has(r.modelId)) {
      seen.add(r.modelId);
      orderedIds.push(r.modelId);
    }
  }
  for (const r of base.results) {
    if (!seen.has(r.modelId)) {
      seen.add(r.modelId);
      orderedIds.push(r.modelId);
    }
  }

  const counts: Record<ModelDiffChange, number> = {
    regressed: 0,
    recovered: 0,
    drift: 0,
    added: 0,
    removed: 0,
    same: 0,
  };

  const rows: ModelDiffRow[] = orderedIds.map((modelId) => {
    const a = baseMap.get(modelId) ?? null;
    const b = targetMap.get(modelId) ?? null;
    let change: ModelDiffChange = 'same';
    if (a && !b) {
      change = 'removed';
    } else if (!a && b) {
      change = 'added';
    } else if (a && b) {
      if (a.status === 'passed' && b.status === 'failed') {
        change = 'regressed';
      } else if (a.status === 'failed' && b.status === 'passed') {
        change = 'recovered';
      } else if (
        a.modelMismatch !== b.modelMismatch ||
        (a.returnedModel && b.returnedModel && a.returnedModel !== b.returnedModel)
      ) {
        change = 'drift';
      }
    }
    counts[change] += 1;

    const ttftDeltaMs =
      a?.status === 'passed' &&
      b?.status === 'passed' &&
      a.ttftMs !== null &&
      b.ttftMs !== null
        ? b.ttftMs - a.ttftMs
        : null;
    const tpsDelta =
      a?.status === 'passed' &&
      b?.status === 'passed' &&
      a.tokensPerSec !== null &&
      b.tokensPerSec !== null
        ? b.tokensPerSec - a.tokensPerSec
        : null;

    return { modelId, base: a, target: b, change, ttftDeltaMs, tpsDelta };
  });

  // Sort significant changes to the top for instant scanning
  const priority: Record<ModelDiffChange, number> = {
    regressed: 0,
    drift: 1,
    recovered: 2,
    added: 3,
    removed: 4,
    same: 5,
  };
  rows.sort((x, y) => priority[x.change] - priority[y.change]);

  const basePassed = base.results.filter((r) => r.status === 'passed');
  const targetPassed = target.results.filter((r) => r.status === 'passed');

  return {
    basePassRate: passRate(base.run.modelsPassed, base.run.modelsTotal),
    targetPassRate: passRate(target.run.modelsPassed, target.run.modelsTotal),
    baseAvgTtft: avgNum(basePassed.map((r) => r.ttftMs)),
    targetAvgTtft: avgNum(targetPassed.map((r) => r.ttftMs)),
    baseAvgTps: avgNum(basePassed.map((r) => r.tokensPerSec)),
    targetAvgTps: avgNum(targetPassed.map((r) => r.tokensPerSec)),
    rows,
    counts,
  };
}

/** Shareable report (masked key only) built from a recorded run, preserving verified capabilities. */
export function buildHistoryReport(
  detail: ProbeRunDetail,
  format: ReportFormat,
  language: Language,
): string {
  const models: DiscoveredModel[] = detail.results.map((r) => ({
    id: r.modelId,
    ownedBy: null,
    supportedProtocols: [r.protocol],
    capabilities: r.activeProbes.map((ap) => ({
      capability: ap.capability,
      source: ap.passed ? 'verified' : 'failed',
      detail: ap.detail,
    })),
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

/** Batch Markdown summary table for multiple selected history runs (masked keys only). */
export function buildBatchMarkdownSummary(
  runs: readonly ProbeRunSummary[],
  language: Language,
): string {
  const zh = language === 'zh-CN';
  const lines: string[] = [
    zh
      ? `### Keypool 验真历史汇总（共 ${runs.length} 条）`
      : `### Keypool Verification History Summary (${runs.length} runs)`,
    '',
    zh
      ? '| 站点 | 协议 | Key（脱敏） | 通过 / 总数 | 通过率 | 假模型 | 耗时 | 时间 |'
      : '| Host | Protocol | Key (masked) | Passed / Total | Pass Rate | Mismatches | Duration | Time |',
    '| --- | --- | --- | ---: | ---: | ---: | ---: | --- |',
  ];
  for (const r of runs) {
    const rate = passRate(r.modelsPassed, r.modelsTotal);
    lines.push(
      `| ${r.host} | ${r.protocol} | \`${r.keyMasked ?? '—'}\` | ${r.modelsPassed}/${r.modelsTotal} | ${rate === null ? '—' : `${rate}%`} | ${r.modelsMismatch} | ${formatDuration(r.durationMs)} | ${r.createdAt} |`,
    );
  }
  return lines.join('\n');
}
