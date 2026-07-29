import { beforeEach, describe, expect, it } from 'vitest';
import { createMockIpc } from './mock';
import type { ApiKey, IpcApi, KeyStatus } from './types';

function freshIpc(): IpcApi {
  return createMockIpc({ liveEvents: false, latency: 0 });
}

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
    const { items, total } = await ipc.logsList({ limit: 500, offset: 0 });
    expect(total).toBe(200);
    const timestamps = items.map((l) => l.ts);
    const sorted = [...timestamps].sort((a, b) => b.localeCompare(a));
    expect(timestamps).toEqual(sorted);
  });

  it('paginates logs by limit and offset', async () => {
    const first = await ipc.logsList({ limit: 10, offset: 0 });
    const second = await ipc.logsList({ limit: 10, offset: 10 });
    expect(first.items).toHaveLength(10);
    expect(second.items).toHaveLength(10);
    expect(first.items[0]?.id).not.toBe(second.items[0]?.id);
  });

  it('filters logs by endpoint', async () => {
    const { items } = await ipc.logsList({
      limit: 500,
      offset: 0,
      endpoint: '/v1/messages',
    });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((l) => l.endpoint === '/v1/messages')).toBe(true);
  });

  it('filters logs to errors only', async () => {
    const { items } = await ipc.logsList({
      limit: 500,
      offset: 0,
      onlyErrors: true,
    });
    expect(items.length).toBeGreaterThan(0);
    expect(
      items.every(
        (l) => l.error !== null || l.statusCode === null || l.statusCode >= 400,
      ),
    ).toBe(true);
  });

  it('adds keys and reports added / duplicates / invalid', async () => {
    const a = `sk-or-v1-${'1'.repeat(64)}`;
    const b = `sk-or-v1-${'2'.repeat(64)}`;
    const result = await ipc.keysAddBulk({
      raw: [a, b, a, 'garbage'].join('\n'),
    });
    expect(result).toEqual({ added: 2, duplicates: 1, invalid: 1 });
    expect(await ipc.keysList()).toHaveLength(14);
  });

  it('counts a re-import of the same key as a duplicate', async () => {
    const a = `sk-or-v1-${'3'.repeat(64)}`;
    await ipc.keysAddBulk({ raw: a });
    const second = await ipc.keysAddBulk({ raw: a });
    expect(second).toEqual({ added: 0, duplicates: 1, invalid: 0 });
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
