import { describe, expect, it } from 'vitest';
import type { ProbeModelResult, ProbeRunSummary } from '@/lib/ipc/types';
import {
  buildHistoryJson,
  buildHistoryReport,
  filterResults,
  formatDuration,
  groupRunsByDay,
  historyRangeSince,
  passRate,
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
        result('gpt-4o', { modelMismatch: true, returnedModel: 'gpt-4o-mini' }),
      ],
      balance: null,
    };
    const report = buildHistoryReport(detail, 'telegram', 'en');
    expect(report).toContain('Key: sk-abcd...wxyz');
    expect(report).toContain('returned: gpt-4o-mini');

    const json = JSON.parse(buildHistoryJson(detail));
    expect(json.run.summaryJson).toBeUndefined();
    expect(json.run.keyMasked).toBe('sk-abcd...wxyz');
    expect(json.results[0].returnedModel).toBe('gpt-4o-mini');
  });
});
