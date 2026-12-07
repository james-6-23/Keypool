import { describe, expect, it } from 'vitest';
import type { ProbeModelResult, ProbeRunSummary } from '@/lib/ipc/types';
import {
  buildBatchMarkdownSummary,
  buildHistoryJson,
  buildHistoryReport,
  compareRunDetails,
  filterResults,
  formatDuration,
  groupRunsByDay,
  groupRunsByHost,
  historyRangeSince,
  partitionPinnedRuns,
  passRate,
  queryModelResults,
} from './historyFormat';

function run(id: string, createdAt: string): ProbeRunSummary {
  return {
    id,
    presetId: null,
    host: 'relay.example.com',
    baseUrl: 'https://relay.example.com/v1',
    protocol: 'openaiChat',
    vendorHint: null,
    keyMasked: 'sk-abcd...wxyz',
    hasKey: false,
    modelsTotal: 2,
    modelsPassed: 1,
    modelsFailed: 1,
    summaryJson: '{"models":[]}',
    createdAt,
    profile: 'identity',
    customPrompt: null,
    language: 'en',
    concurrency: 3,
    activeCapabilities: [],
    rawUrlMode: false,
    startedAt: null,
    durationMs: 1200,
    cancelled: false,
    modelsMismatch: 1,
    pinned: false,
    hasDetails: true,
  };
}

function result(
  modelId: string,
  overrides: Partial<ProbeModelResult> = {},
): ProbeModelResult {
  return {
    modelId,
    protocol: 'openaiChat',
    status: 'passed',
    ttftMs: 100,
    totalMs: 500,
    outputTokens: 10,
    inputTokens: 5,
    tokensPerSec: 20,
    replyPreview: 'hi',
    fullReply: 'hi there',
    returnedModel: modelId,
    modelMismatch: false,
    repetitionWarning: false,
    httpStatus: 200,
    errorCategory: null,
    errorDetail: null,
    suggestedProtocol: null,
    activeProbes: [],
    responseHeaders: {},
    ...overrides,
  };
}

describe('historyFormat', () => {
  it('groups newest-first runs by local day with today/yesterday labels', () => {
    const now = new Date(2026, 11, 7, 15, 0, 0).getTime();
    const groups = groupRunsByDay(
      [
        run('a', new Date(2026, 11, 7, 14, 0).toISOString()),
        run('b', new Date(2026, 11, 7, 9, 0).toISOString()),
        run('c', new Date(2026, 11, 6, 23, 0).toISOString()),
        run('d', new Date(2026, 11, 1, 8, 0).toISOString()),
      ],
      now,
    );
    expect(groups.map((g) => [g.kind, g.runs.map((r) => r.id)])).toEqual([
      ['today', ['a', 'b']],
      ['yesterday', ['c']],
      ['date', ['d']],
    ]);
    expect(groups[2]!.day).toBe('2026-12-01');
  });

  it('computes range lower bounds', () => {
    const now = Date.UTC(2026, 0, 10);
    expect(historyRangeSince('all', now)).toBeNull();
    expect(historyRangeSince('24h', now)).toBe('2026-01-09T00:00:00.000Z');
    expect(historyRangeSince('7d', now)).toBe('2026-01-03T00:00:00.000Z');
  });

  it('filters results and formats numbers', () => {
    const results = [
      result('a'),
      result('b', { status: 'failed' }),
      result('c', { modelMismatch: true, returnedModel: 'c-mini' }),
    ];
    expect(filterResults(results, 'passed').map((r) => r.modelId)).toEqual([
      'a',
      'c',
    ]);
    expect(filterResults(results, 'failed').map((r) => r.modelId)).toEqual([
      'b',
    ]);
    expect(filterResults(results, 'mismatch').map((r) => r.modelId)).toEqual([
      'c',
    ]);
    expect(passRate(1, 3)).toBe(33);
    expect(passRate(0, 0)).toBeNull();
    expect(formatDuration(null)).toBe('—');
    expect(formatDuration(850)).toBe('850ms');
    expect(formatDuration(6500)).toBe('6.5s');
    expect(formatDuration(125_000)).toBe('2m 5s');
  });

  it('builds a masked report and JSON without the compact summary', () => {
    const detail = {
      run: run('a', new Date().toISOString()),
      results: [
        result('gpt-4o', {
          modelMismatch: true,
          returnedModel: 'gpt-4o-mini',
          activeProbes: [
            { capability: 'vision', passed: true, latencyMs: 120, detail: null },
            { capability: 'tools', passed: false, latencyMs: 90, detail: null },
          ],
        }),
      ],
      balance: null,
    };
    const report = buildHistoryReport(detail, 'telegram', 'en');
    expect(report).toContain('Key: sk-abcd...wxyz');
    expect(report).toContain('returned: gpt-4o-mini');
    // Verified vision capability icon is preserved while failed tools probe is omitted
    expect(report).toContain('👁');
    expect(report).not.toContain('🛠️');

    const json = JSON.parse(buildHistoryJson(detail));
    expect(json.run.summaryJson).toBeUndefined();
    expect(json.run.keyMasked).toBe('sk-abcd...wxyz');
    expect(json.results[0].returnedModel).toBe('gpt-4o-mini');
  });

  it('groups by host with trend rates, partitions pinned runs, and sorts/searches results', () => {
    const r1 = { ...run('r1', '2026-12-07T10:00:00Z'), host: 'a.com', pinned: true, modelsPassed: 2, modelsTotal: 2 };
    const r2 = { ...run('r2', '2026-12-07T09:00:00Z'), host: 'b.com', pinned: false, modelsPassed: 1, modelsTotal: 2 };
    const r3 = { ...run('r3', '2026-12-07T08:00:00Z'), host: 'a.com', pinned: false, modelsPassed: 1, modelsTotal: 2 };

    const hosts = groupRunsByHost([r1, r2, r3]);
    expect(hosts.map((h) => h.host)).toEqual(['a.com', 'b.com']);
    // Oldest -> newest trend for a.com: r3 (50%) -> r1 (100%)
    expect(hosts[0]!.trend).toEqual([50, 100]);

    const part = partitionPinnedRuns([r1, r2, r3]);
    expect(part.pinned.map((r) => r.id)).toEqual(['r1']);
    expect(part.unpinned.map((r) => r.id)).toEqual(['r2', 'r3']);

    const list = [
      result('slow', { ttftMs: 500, tokensPerSec: 15 }),
      result('fast', { ttftMs: 90, tokensPerSec: 60 }),
      result('broken', { status: 'failed', ttftMs: null, tokensPerSec: null }),
    ];
    expect(queryModelResults(list, 'all', '', 'ttftAsc').map((r) => r.modelId)).toEqual(['fast', 'slow', 'broken']);
    expect(queryModelResults(list, 'all', '', 'tpsDesc').map((r) => r.modelId)).toEqual(['fast', 'slow', 'broken']);
    expect(queryModelResults(list, 'all', '', 'issuesFirst').map((r) => r.modelId)).toEqual(['broken', 'slow', 'fast']);
    expect(queryModelResults(list, 'all', 'fa', 'order').map((r) => r.modelId)).toEqual(['fast']);
  });

  it('compares two run details accurately and formats batch Markdown summaries', () => {
    const base = {
      run: run('a', '2026-12-06T10:00:00Z'),
      balance: null,
      results: [
        result('m-regressed', { status: 'passed', ttftMs: 200 }),
        result('m-recovered', { status: 'failed', ttftMs: null }),
        result('m-drift', { returnedModel: 'm-drift', ttftMs: 300 }),
        result('m-removed', { ttftMs: 150 }),
      ],
    };
    const target = {
      run: run('b', '2026-12-07T10:00:00Z'),
      balance: null,
      results: [
        result('m-regressed', { status: 'failed', ttftMs: null }),
        result('m-recovered', { status: 'passed', ttftMs: 120 }),
        result('m-drift', { returnedModel: 'm-drift-mini', modelMismatch: true, ttftMs: 180 }),
        result('m-added', { ttftMs: 110 }),
      ],
    };

    const diff = compareRunDetails(base, target);
    expect(diff.counts).toEqual({
      regressed: 1,
      recovered: 1,
      drift: 1,
      added: 1,
      removed: 1,
      same: 0,
    });
    const driftRow = diff.rows.find((r) => r.modelId === 'm-drift')!;
    expect(driftRow.ttftDeltaMs).toBe(-120);

    const md = buildBatchMarkdownSummary([base.run, target.run], 'en');
    expect(md).toContain('Keypool Verification History Summary (2 runs)');
    expect(md).toContain('relay.example.com');
  });
});
