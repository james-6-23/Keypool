import { beforeEach, describe, expect, it } from 'vitest';
import { createMockIpc, keyVerdict } from './mock';
import type { ApiKey, IpcApi, KeyStatus, LogsListResult } from './types';

function freshIpc(): IpcApi {
  return createMockIpc({ liveEvents: false, latency: 0 });
}

describe('keyVerdict — CONTRACT.md §2.2', () => {
  it('kills the key only for genuine auth/credit failures', () => {
    expect(keyVerdict(401)).toBe('dead');
    expect(keyVerdict(402)).toBe('dead');
  });

  it('does NOT kill the key on 403 (the pool-burn bug)', () => {
    // OpenRouter's 403 is content moderation — a property of the *request*.
    // Treating it as revocation lets one bad prompt walk the retry loop and
    // kill retryMax keys, and dead keys never auto-recover (§2.3).
    expect(keyVerdict(403)).toBe('none');
  });

  it('cools on rate limit, separately from server errors', () => {
    expect(keyVerdict(429)).toBe('coolRateLimit');
    for (const code of [408, 500, 502, 503, 504]) {
      expect(keyVerdict(code)).toBe('coolServer');
    }
  });

  it('leaves the key alone for request-shaped 4xx', () => {
    for (const code of [400, 404, 413, 422]) {
      expect(keyVerdict(code)).toBe('none');
    }
  });

  it('leaves the key alone for anything not enumerated', () => {
    for (const code of [301, 302, 418, 501, 505, 507]) {
      expect(keyVerdict(code)).toBe('none');
    }
  });
});

describe('mock ipc', () => {
  let ipc: IpcApi;

  beforeEach(() => {
    ipc = freshIpc();
  });

  it('seeds 12 keys covering all four KeyStatus values', async () => {
    const keys = await ipc.keysList();
    expect(keys).toHaveLength(12);
    const statuses = new Set<KeyStatus>(keys.map((k) => k.status));
    expect([...statuses].sort()).toEqual([
      'active',
      'cooling',
      'dead',
      'disabled',
    ]);
  });

  it('gives cooling keys a cooldownUntil and others none', async () => {
    const keys = await ipc.keysList();
    for (const key of keys) {
      if (key.status === 'cooling') {
        expect(key.cooldownUntil).not.toBeNull();
      } else {
        expect(key.cooldownUntil).toBeNull();
      }
    }
  });

  it('seeds request logs newest-first', async () => {
    const { items, total } = await ipc.logsList({ limit: 500 });
    expect(total).toBe(200);
    const timestamps = items.map((l) => l.ts);
    const sorted = [...timestamps].sort((a, b) => b.localeCompare(a));
    expect(timestamps).toEqual(sorted);
  });

  it('paginates logs by cursor without repeating the boundary row', async () => {
    const first = await ipc.logsList({ limit: 10 });
    expect(first.items).toHaveLength(10);
    expect(first.nextBefore).not.toBeNull();

    const second = await ipc.logsList({
      limit: 10,
      before: first.nextBefore ?? undefined,
    });
    expect(second.items).toHaveLength(10);

    const firstIds = new Set(first.items.map((l) => l.id));
    // No overlap: the cursor is strictly-less-than.
    expect(second.items.some((l) => firstIds.has(l.id))).toBe(false);
    // And the second page is strictly older.
    expect(second.items[0]!.ts <= first.items.at(-1)!.ts).toBe(true);
  });

  it('reports nextBefore === null on the last page', async () => {
    const all = await ipc.logsList({ limit: 500 });
    expect(all.items).toHaveLength(200);
    expect(all.nextBefore).toBeNull();
  });

  it('walks every log exactly once by following the cursor', async () => {
    const seen: string[] = [];
    let before: string | undefined;
    for (let guard = 0; guard < 50; guard += 1) {
      const page: LogsListResult = await ipc.logsList({ limit: 40, before });
      seen.push(...page.items.map((l) => l.id));
      if (page.nextBefore === null) break;
      before = page.nextBefore;
    }
    expect(seen).toHaveLength(200);
    expect(new Set(seen).size).toBe(200);
  });

  it('filters logs by endpoint', async () => {
    const { items } = await ipc.logsList({
      limit: 500,
      endpoint: '/v1/messages',
    });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((l) => l.endpoint === '/v1/messages')).toBe(true);
  });

  it('filters logs to errors only, using errorKind not the status code', async () => {
    const { items } = await ipc.logsList({ limit: 500, onlyErrors: true });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((l) => l.errorKind !== null)).toBe(true);
  });

  it('keeps statusCode null and origin proxy for proxy-side failures', async () => {
    const { items } = await ipc.logsList({ limit: 500 });
    const proxyFailures = items.filter((l) => l.origin === 'proxy');
    expect(proxyFailures.length).toBeGreaterThan(0);
    for (const log of proxyFailures) {
      // §1: upstream never responded, so its status must be null...
      expect(log.statusCode).toBeNull();
      // ...but the client still got a concrete code.
      expect(typeof log.clientStatus).toBe('number');
      expect(log.errorKind).not.toBe('upstreamStatus');
    }
  });

  it('passes upstream errors through with statusCode === clientStatus', async () => {
    const { items } = await ipc.logsList({ limit: 500 });
    const upstreamErrors = items.filter(
      (l) => l.errorKind === 'upstreamStatus',
    );
    expect(upstreamErrors.length).toBeGreaterThan(0);
    for (const log of upstreamErrors) {
      expect(log.origin).toBe('upstream');
      expect(log.statusCode).toBe(log.clientStatus);
    }
  });

  it('records no attempted keys when the pool was empty', async () => {
    const { items } = await ipc.logsList({ limit: 500 });
    for (const log of items.filter((l) => l.errorKind === 'noKeys')) {
      expect(log.attemptedKeyIds).toEqual([]);
      expect(log.keyId).toBeNull();
      expect(log.clientStatus).toBe(503);
    }
  });

  it('always records the final key last in attemptedKeyIds', async () => {
    const { items } = await ipc.logsList({ limit: 500 });
    for (const log of items.filter((l) => l.keyId !== null)) {
      expect(log.attemptedKeyIds.at(-1)).toBe(log.keyId);
    }
  });

  it('records totalMs, equal to latencyMs before Phase 10', async () => {
    const { items } = await ipc.logsList({ limit: 500 });
    expect(items.length).toBeGreaterThan(0);
    for (const log of items) {
      expect(typeof log.totalMs).toBe('number');
      expect(log.totalMs).toBe(log.latencyMs);
    }
  });

  it('marks streamTruncated, which is otherwise identical to success', async () => {
    const { items } = await ipc.logsList({ limit: 500 });
    const truncated = items.filter((l) => l.errorKind === 'streamTruncated');
    expect(truncated.length).toBeGreaterThan(0);
    for (const log of truncated) {
      // Every other field looks exactly like a successful request. errorKind
      // is the ONLY thing distinguishing them — which is why it exists.
      expect(log.statusCode).toBe(200);
      expect(log.clientStatus).toBe(200);
      expect(log.origin).toBe('upstream');
      expect(log.error).not.toBeNull();
    }
  });

  it('treats badRequest as proxy-origin and keyless', async () => {
    const { items } = await ipc.logsList({ limit: 500 });
    const rejected = items.filter((l) => l.errorKind === 'badRequest');
    expect(rejected.length).toBeGreaterThan(0);
    for (const log of rejected) {
      expect(log.origin).toBe('proxy');
      expect(log.statusCode).toBeNull();
      expect(log.keyId).toBeNull();
      expect(log.attemptedKeyIds).toEqual([]);
    }
  });

  it('counts every non-null errorKind as an error, including truncation', async () => {
    const all = await ipc.logsList({ limit: 500 });
    const errors = await ipc.logsList({ limit: 500, onlyErrors: true });
    const expected = all.items.filter((l) => l.errorKind !== null);
    expect(errors.items).toHaveLength(expected.length);
    // A truncated stream is a 200 but still an error — a status-code-based
    // filter would miss it entirely.
    expect(errors.items.some((l) => l.clientStatus === 200)).toBe(true);
  });

  it('never repeats a key within one attempt chain', async () => {
    // The proxy rotates to a *different* key on each retry, so a chain that
    // lists the same id twice is not a state the backend can produce.
    const { items } = await ipc.logsList({ limit: 500 });
    const withRetries = items.filter((l) => l.attemptedKeyIds.length > 1);
    expect(withRetries.length).toBeGreaterThan(0);
    for (const log of withRetries) {
      expect(new Set(log.attemptedKeyIds).size).toBe(
        log.attemptedKeyIds.length,
      );
    }
  });

  it('adds keys and reports the BulkImportResult shape', async () => {
    const a = `sk-or-v1-${'1'.repeat(64)}`;
    const b = `sk-or-v1-${'2'.repeat(64)}`;
    const result = await ipc.keysAddBulk({
      raw: [a, b, a, 'garbage'].join('\n'),
    });
    expect(result.added).toHaveLength(2);
    expect(result.duplicatesInPaste).toBe(1);
    expect(result.duplicatesExisting).toBe(0);
    // Physical line 3, 0-based.
    expect(result.invalid).toEqual([{ line: 3, reason: 'badPrefix' }]);
    expect(await ipc.keysList()).toHaveLength(14);
  });

  it('separates pool duplicates from paste duplicates', async () => {
    const a = `sk-or-v1-${'3'.repeat(64)}`;
    const first = await ipc.keysAddBulk({ raw: a });
    expect(first.added).toHaveLength(1);

    // Re-importing the same key twice: one already in the pool, one repeated
    // in the paste. The two counts must not be conflated.
    const second = await ipc.keysAddBulk({ raw: `${a}\n${a}` });
    expect(second.added).toEqual([]);
    expect(second.duplicatesExisting).toBe(1);
    expect(second.duplicatesInPaste).toBe(1);
    expect(second.invalid).toEqual([]);
  });

  it('returns ids for added keys that resolve against the pool', async () => {
    const a = `sk-or-v1-${'7'.repeat(64)}`;
    const { added } = await ipc.keysAddBulk({ raw: a });
    const pool = await ipc.keysList();
    expect(added).toHaveLength(1);
    expect(pool.some((k) => k.id === added[0])).toBe(true);
  });

  it('sets a key label', async () => {
    const before = await ipc.keysList();
    const target = before[0] as ApiKey;
    const updated = await ipc.keysSetLabel({
      id: target.id,
      label: 'production',
    });
    expect(updated.label).toBe('production');
    const after = await ipc.keysList();
    expect(after.find((k) => k.id === target.id)?.label).toBe('production');
  });

  it('rejects labelling a key that no longer exists', async () => {
    await expect(ipc.keysSetLabel({ id: 'nope', label: 'x' })).rejects.toThrow(
      /no longer exists/i,
    );
  });

  it('deletes keys by id', async () => {
    const before = await ipc.keysList();
    const doomed = before.slice(0, 3).map((k) => k.id);
    await ipc.keysDelete({ ids: doomed });
    const after = await ipc.keysList();
    expect(after).toHaveLength(before.length - 3);
    expect(after.some((k) => doomed.includes(k.id))).toBe(false);
  });

  it('toggles a key between active and disabled', async () => {
    const keys = await ipc.keysList();
    const target = keys.find((k) => k.status === 'active') as ApiKey;
    const off = await ipc.keysSetEnabled({ id: target.id, enabled: false });
    expect(off.status).toBe('disabled');
    const on = await ipc.keysSetEnabled({ id: target.id, enabled: true });
    expect(on.status).toBe('active');
  });

  it('rejects enabling a key that no longer exists', async () => {
    await expect(
      ipc.keysSetEnabled({ id: 'nope', enabled: true }),
    ).rejects.toThrow(/no longer exists/i);
  });

  it('probes every key when ids is omitted', async () => {
    const results = await ipc.keysProbe({});
    expect(results).toHaveLength(12);
  });

  it('probes only the requested ids', async () => {
    const keys = await ipc.keysList();
    const ids = keys.slice(0, 2).map((k) => k.id);
    const results = await ipc.keysProbe({ ids });
    expect(results.map((r) => r.id).sort()).toEqual([...ids].sort());
  });

  it('round-trips settings and rejects an out-of-range port', async () => {
    const initial = await ipc.settingsGet();
    expect(initial.port).toBe(3100);
    expect(initial.upstreamBase).toBe('https://openrouter.ai/api');

    const updated = await ipc.settingsUpdate({ port: 4000, retryMax: 5 });
    expect(updated.port).toBe(4000);
    expect(updated.retryMax).toBe(5);
    // Untouched fields survive a partial update.
    expect(updated.probeIntervalSecs).toBe(60);

    await expect(ipc.settingsUpdate({ port: 80 })).rejects.toThrow(/1024/);
  });

  it('reflects the configured port in server status', async () => {
    await ipc.settingsUpdate({ port: 5555 });
    expect((await ipc.serverStatus()).port).toBe(5555);
  });

  it('starts and stops the server', async () => {
    const stopped = await ipc.serverStop();
    expect(stopped.running).toBe(false);
    expect(stopped.uptimeSecs).toBe(0);
    const started = await ipc.serverStart();
    expect(started.running).toBe(true);
  });

  it('keeps activeKeys in step with the pool', async () => {
    const keys = await ipc.keysList();
    const before = await ipc.serverStatus();
    const active = keys.filter((k) => k.status === 'active');
    expect(before.activeKeys).toBe(active.length);
    expect(before.totalKeys).toBe(keys.length);

    await ipc.keysSetEnabled({
      id: (active[0] as ApiKey).id,
      enabled: false,
    });
    expect((await ipc.serverStatus()).activeKeys).toBe(active.length - 1);
  });

  it('emits key:updated to listeners and stops after unlisten', async () => {
    const seen: ApiKey[] = [];
    const unlisten = await ipc.listen('key:updated', (k) => seen.push(k));

    const keys = await ipc.keysList();
    const target = keys[0] as ApiKey;
    await ipc.keysSetEnabled({ id: target.id, enabled: false });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.id).toBe(target.id);

    unlisten();
    await ipc.keysSetEnabled({ id: target.id, enabled: true });
    expect(seen).toHaveLength(1);
  });

  it('summarises usage over a range', async () => {
    const summary = await ipc.usageSummary({
      rangeFrom: new Date(0).toISOString(),
      rangeTo: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(summary.totalRequests).toBe(200);
    expect(summary.errorRate).toBeGreaterThan(0);
    expect(summary.errorRate).toBeLessThan(1);
    expect(summary.byKey.length).toBeGreaterThan(0);
    expect(summary.byModel.length).toBeGreaterThan(0);
  });

  it('is deterministic for a given seed', async () => {
    const one = await createMockIpc({
      liveEvents: false,
      latency: 0,
      seed: 42,
    }).keysList();
    const two = await createMockIpc({
      liveEvents: false,
      latency: 0,
      seed: 42,
    }).keysList();
    expect(one.map((k) => k.keyMasked)).toEqual(two.map((k) => k.keyMasked));
  });
});
