import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockIpc, keyVerdict } from './mock';
import { allowedMethodFor, isKnownEndpoint } from './types';
import type {
  ApiKey,
  CustomPool,
  IpcApi,
  KeyImportProgress,
  KeyStatus,
  LogsListArgs,
  LogsListResult,
} from './types';

function freshIpc(): IpcApi {
  return createMockIpc({ liveEvents: false, latency: 0 });
}

/**
 * A larger seeded sample, for assertions about outcomes that are only a
 * percent or two of traffic. Asserting those against 200 rows makes the test
 * depend on where the RNG lands rather than on the rule being tested.
 */
function bigSample(): IpcApi {
  return createMockIpc({ liveEvents: false, latency: 0, logCount: 3000 });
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

  it('copies full keys as newline-delimited text in the requested order', async () => {
    const first = 'sk-or-v1-firstcopy12345678';
    const second = 'sk-or-v1-secondcopy87654321';
    const imported = await ipc.keysAddBulk({
      raw: `${first}\n${second}`,
      provider: 'openRouter',
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    expect(imported.added).toHaveLength(2);
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      'clipboard',
    );
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    try {
      await ipc.keysCopyBulk({
        ids: [imported.added[1] as string, imported.added[0] as string],
      });
    } finally {
      if (originalClipboard === undefined) {
        Reflect.deleteProperty(navigator, 'clipboard');
      } else {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      }
    }

    expect(writeText).toHaveBeenCalledOnce();
    expect(writeText).toHaveBeenCalledWith(`${second}\n${first}`);
  });

  it('recognizes the OpenRouter Responses endpoint and its POST method', () => {
    expect(isKnownEndpoint('/v1/responses')).toBe(true);
    expect(allowedMethodFor('/v1/responses')).toBe('POST');
  });

  it('recognizes the DeepSeek Responses endpoint and its POST method', () => {
    expect(isKnownEndpoint('/deepseek/v1/responses')).toBe(true);
    expect(allowedMethodFor('/deepseek/v1/responses')).toBe('POST');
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

  it('returns an opaque cursor, not a bare timestamp', async () => {
    const { nextBefore } = await ipc.logsList({ limit: 10 });
    expect(nextBefore).not.toBeNull();
    // If this ever parses as a date, someone has reverted to a raw `ts` and
    // the timestamp-tie bug is back.
    expect(Number.isNaN(Date.parse(nextBefore as string))).toBe(true);
  });

  it('rejects a cursor the frontend made up from a ts', async () => {
    const { items } = await ipc.logsList({ limit: 10 });
    const fabricated = items.at(-1)!.ts;
    // Fails loudly rather than silently skipping rows — which is the whole
    // reason §3.2 made the cursor opaque.
    await expect(
      ipc.logsList({ limit: 10, before: fabricated }),
    ).rejects.toThrow(/cursor/i);
  });

  it('does not drop the second of two rows sharing a timestamp', async () => {
    // The exact bug cited in §3.2: paging on `ts <` skips a tied row. With 300
    // logs in a 200-log window the mock generates ties, so walking the whole
    // set by cursor must still see every id exactly once.
    const dense = createMockIpc({
      liveEvents: false,
      latency: 0,
      logCount: 300,
    });
    const all = await dense.logsList({ limit: 1000 });
    const tsCounts = new Map<string, number>();
    for (const l of all.items) {
      tsCounts.set(l.ts, (tsCounts.get(l.ts) ?? 0) + 1);
    }
    const hasTies = [...tsCounts.values()].some((n) => n > 1);

    const seen: string[] = [];
    let before: string | undefined;
    for (let guard = 0; guard < 200; guard += 1) {
      const page: LogsListResult = await dense.logsList({ limit: 7, before });
      seen.push(...page.items.map((l) => l.id));
      if (page.nextBefore === null) break;
      before = page.nextBefore;
    }

    expect(seen).toHaveLength(all.items.length);
    expect(new Set(seen).size).toBe(all.items.length);
    // Only meaningful if ties actually occurred in the seed.
    expect(hasTies).toBe(true);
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

  it('carries a method on every log', async () => {
    const { items } = await ipc.logsList({ limit: 500 });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((l) => l.method.length > 0)).toBe(true);
  });

  it('logs router rejections with an off-route path and no key', async () => {
    const { items } = await bigSample().logsList({ limit: 5000 });
    const misrouted = items.filter((l) => l.errorKind === 'notRouted');
    expect(misrouted.length).toBeGreaterThan(0);
    for (const log of misrouted) {
      // Either the path is one we do not serve, or it is a real path reached
      // with the wrong method — the 405 case, which is why `method` exists.
      const wrongPath = !isKnownEndpoint(log.endpoint);
      const wrongMethod = log.clientStatus === 405;
      expect(wrongPath || wrongMethod).toBe(true);
      expect(log.origin).toBe('proxy');
      expect(log.statusCode).toBeNull();
      expect([404, 405]).toContain(log.clientStatus);
      // Turned away by the router, so no key was ever selected.
      expect(log.keyId).toBeNull();
      expect(log.attemptedKeyIds).toEqual([]);
    }
  });

  it('a misconfigured client produces nothing but notRouted', async () => {
    // The scenario the field exists for: a wrong base URL is not an occasional
    // blip, it is 100% of that client's traffic — and before v3.3 it rendered
    // as an empty dashboard.
    const bad = createMockIpc({
      liveEvents: false,
      latency: 0,
      misrouted: true,
    });
    const { items } = await bad.logsList({ limit: 500 });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((l) => l.errorKind === 'notRouted')).toBe(true);
    expect(
      items.every(
        (l) => !isKnownEndpoint(l.endpoint) || l.clientStatus === 405,
      ),
    ).toBe(true);
    // Every one of them is an error, so the dashboard cannot read as idle.
    const errors = await bad.logsList({ limit: 500, onlyErrors: true });
    expect(errors.total).toBe(items.length);
  });

  it('filters by errorKind — the axis endpoint cannot express', async () => {
    const sample = bigSample();
    const { items, total } = await sample.logsList({
      limit: 5000,
      errorKind: 'notRouted',
    });
    expect(items.length).toBeGreaterThan(0);
    expect(total).toBe(items.length);
    expect(items.every((l) => l.errorKind === 'notRouted')).toBe(true);
  });

  it('treats errorKind: "success" as successes only, and narrows', async () => {
    const sample = bigSample();
    const all = await sample.logsList({ limit: 5000 });
    const ok = await sample.logsList({ limit: 5000, errorKind: 'success' });
    expect(ok.items.length).toBeGreaterThan(0);
    expect(ok.items.every((l) => l.errorKind === null)).toBe(true);
    // Must genuinely narrow — if 'success' were ignored these would match.
    expect(ok.total).toBeLessThan(all.total);
  });

  /**
   * The reason `ErrorKindFilter` exists rather than reusing `ErrorKind`.
   *
   * Rust's `Option<T>` deserialises a missing field and an explicit `null`
   * identically to `None`, so "no filter" and "successes only" cannot be
   * distinguished by presence once the args have crossed the IPC boundary.
   * This test round-trips the args through JSON — the way `invoke` does — and
   * asserts the two queries remain distinguishable afterwards. A `key in args`
   * implementation passes in-process and fails here, which is the whole point:
   * it would otherwise have stayed green until Phase 8.
   */
  it('survives JSON serialisation of the args', async () => {
    const sample = bigSample();

    const roundTrip = (args: LogsListArgs): LogsListArgs =>
      JSON.parse(JSON.stringify(args)) as LogsListArgs;

    const noFilter = roundTrip({ limit: 5000 });
    const successOnly = roundTrip({ limit: 5000, errorKind: 'success' });

    // The distinguishing field must still be there after the round trip.
    expect('errorKind' in noFilter).toBe(false);
    expect(successOnly.errorKind).toBe('success');

    const a = await sample.logsList(noFilter);
    const b = await sample.logsList(successOnly);
    expect(b.total).toBeLessThan(a.total);
    expect(b.items.every((l) => l.errorKind === null)).toBe(true);
  });

  it('paginates correctly under an errorKind filter', async () => {
    const sample = bigSample();
    const seen: string[] = [];
    let before: string | undefined;
    for (let guard = 0; guard < 200; guard += 1) {
      const page: LogsListResult = await sample.logsList({
        limit: 5,
        errorKind: 'notRouted',
        before,
      });
      expect(page.items.every((l) => l.errorKind === 'notRouted')).toBe(true);
      seen.push(...page.items.map((l) => l.id));
      if (page.nextBefore === null) break;
      before = page.nextBefore;
    }
    const { total } = await sample.logsList({
      limit: 5000,
      errorKind: 'notRouted',
    });
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
  });

  it('relays a real upstream status when retries burn keys (§1)', async () => {
    // v3.4: three rate-limited keys produce a genuine 429, not a synthesised
    // 502. A 429 tells a client to back off; a 502 only says "gateway broken".
    const { items } = await bigSample().logsList({ limit: 5000 });
    const relayed = items.filter(
      (l) => l.errorKind === 'upstreamStatus' && l.attemptedKeyIds.length > 1,
    );
    expect(relayed.length).toBeGreaterThan(0);
    for (const log of relayed) {
      expect(log.origin).toBe('upstream');
      // Honest: we really did receive this response.
      expect(log.statusCode).not.toBeNull();
      expect(log.statusCode).toBe(log.clientStatus);
      // The burn survives, which is what makes this better than a 502.
      expect(log.retryCount).toBeGreaterThan(0);
    }
  });

  it('reserves retriesExhausted for attempts that never got a head', async () => {
    const { items } = await bigSample().logsList({ limit: 5000 });
    const exhausted = items.filter((l) => l.errorKind === 'retriesExhausted');
    expect(exhausted.length).toBeGreaterThan(0);
    for (const log of exhausted) {
      // Had any attempt reached a head, we would have relayed it instead.
      expect(log.statusCode).toBeNull();
      expect(log.origin).toBe('proxy');
      // More than one attempt — a single failure is connectFailed.
      expect(log.attemptedKeyIds.length).toBeGreaterThan(1);
    }
  });

  it('distinguishes 404 from 405 within notRouted', async () => {
    const { items } = await bigSample().logsList({
      limit: 5000,
      errorKind: 'notRouted',
    });
    const statuses = new Set(items.map((l) => l.clientStatus));
    // Both flavours must occur — the UI has to render them differently.
    expect(statuses.has(404)).toBe(true);
    expect(statuses.has(405)).toBe(true);
    // 405 is the case where the path is right and only the verb is wrong.
    for (const log of items.filter((l) => l.clientStatus === 405)) {
      expect(isKnownEndpoint(log.endpoint)).toBe(true);
      // ...so the UI can always name the verb they should have sent, which is
      // exactly what §1's worked example asks it to be able to say.
      const allowed = allowedMethodFor(log.endpoint);
      expect(allowed).not.toBeNull();
      expect(allowed).not.toBe(log.method);
    }
  });

  it('has a method to suggest for a 405 but not for a 404', async () => {
    const { items } = await bigSample().logsList({
      limit: 5000,
      errorKind: 'notRouted',
    });
    const notFound = items.filter((l) => l.clientStatus === 404);
    expect(notFound.length).toBeGreaterThan(0);
    for (const log of notFound) {
      expect(allowedMethodFor(log.endpoint)).toBeNull();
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
    // Large sample on purpose: streamTruncated is ~1% of traffic, so asserting
    // on 200 seeded rows makes the test depend on where the RNG happens to
    // land rather than on the rule. A previous version of this broke the
    // moment an unrelated rng() call shifted the stream.
    const { items } = await bigSample().logsList({ limit: 5000 });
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
    const { items } = await bigSample().logsList({ limit: 5000 });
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
    const sample = bigSample();
    const all = await sample.logsList({ limit: 5000 });
    const errors = await sample.logsList({ limit: 5000, onlyErrors: true });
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
    expect(result.unauthorizedRemoved).toBe(0);
    expect(result.duplicatesInPaste).toBe(1);
    expect(result.duplicatesExisting).toBe(0);
    // Physical line 3, 0-based.
    expect(result.invalid).toEqual([{ line: 3, reason: 'badPrefix' }]);
    expect(await ipc.keysList()).toHaveLength(14);
  });

  it('streams count-only import progress across credits and Claude stages', async () => {
    const progress: KeyImportProgress[] = [];
    const unlisten = await ipc.listen('keys:import-progress', (event) => {
      progress.push(event);
    });
    const a = `sk-or-v1-${'4'.repeat(64)}`;
    const b = `sk-or-v1-${'5'.repeat(64)}`;

    await ipc.keysAddBulk({ raw: `${a}\n${b}` });
    unlisten();

    expect(progress.map((event) => event.phase)).toEqual([
      'credits',
      'credits',
      'credits',
      'claude',
      'claude',
      'claude',
      'complete',
    ]);
    expect(progress.map((event) => event.completed)).toEqual([
      0, 1, 2, 2, 3, 4, 4,
    ]);
    expect(progress[0]).toMatchObject({
      phaseCompleted: 0,
      phaseTotal: 2,
      total: 4,
    });
    expect(JSON.stringify(progress)).not.toContain('sk-or-v1-');
  });

  it('imports DeepSeek keys with a balance-only progress stage', async () => {
    const progress: KeyImportProgress[] = [];
    const unlisten = await ipc.listen('keys:import-progress', (event) => {
      progress.push(event);
    });
    const secret = `sk-${'d'.repeat(32)}`;

    const result = await ipc.keysAddBulk({
      raw: secret,
      provider: 'deepSeek',
    });
    unlisten();

    expect(result.added).toHaveLength(1);
    expect(progress.map((event) => event.phase)).toEqual([
      'credits',
      'credits',
      'complete',
    ]);
    expect(progress.every((event) => event.provider === 'deepSeek')).toBe(true);
    expect(progress.map((event) => event.total)).toEqual([1, 1, 1]);

    const imported = (await ipc.keysList()).find(
      (key) => key.id === result.added[0],
    );
    expect(imported).toMatchObject({
      provider: 'deepSeek',
      creditsTotal: null,
      creditsUsed: null,
      creditsCurrency: 'USD',
      creditsByCurrency: {
        CNY: expect.any(Number),
        USD: expect.any(Number),
      },
      claudeUsable: null,
      claudeCheckedAt: null,
    });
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

  it('refreshes only the requested key credits', async () => {
    const keys = await ipc.keysList();
    const target = keys[0] as ApiKey;
    const before = {
      status: target.status,
      cooldownUntil: target.cooldownUntil,
      consecutiveFailures: target.consecutiveFailures,
      lastError: target.lastError,
      claudeUsable: target.claudeUsable,
      claudeError: target.claudeError,
      claudeCheckedAt: target.claudeCheckedAt,
      claudeModel: target.claudeModel,
    };

    const [updated] = await ipc.keysRefreshCredits({ ids: [target.id] });

    expect(updated).toBeDefined();
    if (updated === undefined) throw new Error('expected one refreshed key');
    expect(updated.id).toBe(target.id);
    expect(updated.creditsTotal).not.toBeNull();
    expect(updated.creditsUsed).not.toBeNull();
    expect(updated.creditsRemaining).not.toBeNull();
    expect(updated.creditsCheckedAt).not.toBeNull();
    expect(updated.creditsError).toBeNull();
    expect({
      status: updated.status,
      cooldownUntil: updated.cooldownUntil,
      consecutiveFailures: updated.consecutiveFailures,
      lastError: updated.lastError,
      claudeUsable: updated.claudeUsable,
      claudeError: updated.claudeError,
      claudeCheckedAt: updated.claudeCheckedAt,
      claudeModel: updated.claudeModel,
    }).toEqual(before);
  });

  it('refreshes selected credits, supports all, and preserves an empty selection', async () => {
    const keys = await ipc.keysList();
    const selected = keys.slice(0, 2).map((key) => key.id);

    const selectedResults = await ipc.keysRefreshCredits({ ids: selected });
    expect(selectedResults.map((key) => key.id)).toEqual(selected);

    const allResults = await ipc.keysRefreshCredits({});
    expect(allResults).toHaveLength(keys.length);

    await expect(ipc.keysRefreshCredits({ ids: [] })).resolves.toEqual([]);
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

    // Probing an OpenRouter key with a non-Claude model records it in modelProbes
    // without overwriting its existing Claude availability verdict.
    const refreshedKeys = await ipc.keysList();
    const openRouterKey = refreshedKeys.find(
      (k) => k.provider === 'openRouter',
    )!;
    const beforeClaudeUsable = openRouterKey.claudeUsable;
    const beforeClaudeModel = openRouterKey.claudeModel;
    const [gptProbed] = await ipc.keysProbe({
      ids: [openRouterKey.id],
      model: 'openai/gpt-4o-mini',
    });
    expect(gptProbed!.claudeUsable).toBe(beforeClaudeUsable);
    expect(gptProbed!.claudeModel).toBe(beforeClaudeModel);
    expect(
      gptProbed!.modelProbes?.some((p) => p.model === 'openai/gpt-4o-mini'),
    ).toBe(true);
  });

  it('round-trips settings and rejects an out-of-range port', async () => {
    const initial = await ipc.settingsGet();
    expect(initial.port).toBe(3100);
    expect(initial.upstreamBase).toBe('https://openrouter.ai/api');
    expect(initial.proxyApiKey).toBe('');
    expect(initial.claudeProbeModel).toBe('anthropic/claude-haiku-4.5');
    expect(initial.hideDockIcon).toBe(false);

    const updated = await ipc.settingsUpdate({
      port: 4000,
      retryMax: 5,
      proxyApiKey: 'sk-kp-0123456789abcdef',
      claudeProbeModel: 'anthropic/claude-sonnet-4',
      openrouterProbeModel: 'openai/gpt-4o-mini',
      hideDockIcon: true,
    });
    expect(updated.port).toBe(4000);
    expect(updated.retryMax).toBe(5);
    expect(updated.proxyApiKey).toBe('sk-kp-0123456789abcdef');
    expect(updated.claudeProbeModel).toBe('anthropic/claude-sonnet-4');
    expect(updated.openrouterProbeModel).toBe('openai/gpt-4o-mini');
    expect(updated.hideDockIcon).toBe(true);
    // Untouched fields survive a partial update.
    expect(updated.probeIntervalSecs).toBe(60);

    await expect(ipc.settingsUpdate({ port: 80 })).rejects.toThrow(/1024/);
    await expect(
      ipc.settingsUpdate({ claudeProbeModel: 'openai/gpt-4o' }),
    ).rejects.toThrow(/anthropic\/claude-/);
    await expect(
      ipc.settingsUpdate({ openrouterProbeModel: 'not-a-valid-model' }),
    ).rejects.toThrow(/vendor\/model/i);
    await expect(
      ipc.settingsUpdate({ proxyApiKey: 'too short' }),
    ).rejects.toThrow(/8–128/);
  });

  it('returns the upstream model catalogue without pre-filtering it', async () => {
    const models = await ipc.modelsList();
    expect(models.some((model) => model.id === 'openai/gpt-4o')).toBe(true);
    expect(
      models.some((model) => model.id === 'anthropic/claude-haiku-4.5'),
    ).toBe(true);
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

  it('splits the usage range into a zero-filled timeline', async () => {
    const to = Date.now() + 60_000;
    const from = to - 24 * 3600 * 1000;
    const summary = await ipc.usageSummary({
      rangeFrom: new Date(from).toISOString(),
      rangeTo: new Date(to).toISOString(),
      buckets: 12,
    });
    expect(summary.timeline).toHaveLength(12);
    expect(summary.timeline[0]?.start).toBe(new Date(from).toISOString());
    expect(summary.timeline.reduce((n, b) => n + b.requests, 0)).toBe(
      summary.totalRequests,
    );
    expect(
      (
        await ipc.usageSummary({
          rangeFrom: new Date(from).toISOString(),
          rangeTo: new Date(to).toISOString(),
        })
      ).timeline,
    ).toHaveLength(24);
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

  describe('custom pools CRUD & promote from preset', () => {
    it('creates, lists, updates, and deletes custom pools while emitting pools:changed', async () => {
      const events: CustomPool[][] = [];
      const unlisten = await ipc.listen('pools:changed', (pools) => {
        events.push(pools);
      });

      const created = await ipc.poolsCreate({
        slug: 'new-api',
        displayName: 'New API Main',
        baseUrl: 'https://relay.example.com/',
        protocolPreset: 'dualRelay',
        balanceMode: 'newApi',
        livenessMode: 'modelsEndpoint',
      });

      expect(created).toMatchObject({
        slug: 'new-api',
        displayName: 'New API Main',
        baseUrl: 'https://relay.example.com',
        protocolPreset: 'dualRelay',
        balanceMode: 'newApi',
        livenessMode: 'modelsEndpoint',
      });
      expect(await ipc.poolsList()).toHaveLength(1);
      expect(events).toHaveLength(1);
      expect(events[0]?.[0]?.slug).toBe('new-api');

      // Duplicate slug rejected
      await expect(
        ipc.poolsCreate({
          slug: 'new-api',
          displayName: 'Dup',
          baseUrl: 'https://other.example.com',
          protocolPreset: 'openAiCompatible',
        }),
      ).rejects.toThrow(/already exists/i);

      // Update hot-reloads fields without changing slug
      const updated = await ipc.poolsUpdate({
        slug: 'new-api',
        displayName: 'New API Updated',
        baseUrl: 'https://relay2.example.com',
        protocolPreset: 'openAiCompatible',
        openaiAuthScheme: 'xApiKey',
        balanceMode: 'none',
        livenessMode: 'oneTokenModel',
        livenessModel: 'gpt-4o-mini',
      });
      expect(updated.displayName).toBe('New API Updated');
      expect(updated.openaiAuthScheme).toBe('xApiKey');
      expect(updated.livenessModel).toBe('gpt-4o-mini');

      // Import keys and confirm same secret can exist across two different custom pools
      await ipc.poolsCreate({
        slug: 'ollama-local',
        displayName: 'Local Ollama',
        baseUrl: 'http://127.0.0.1:11434',
        protocolPreset: 'openAiCompatible',
      });
      const firstImport = await ipc.keysAddBulk({
        raw: 'ollama',
        provider: 'custom:new-api',
      });
      const secondImport = await ipc.keysAddBulk({
        raw: 'ollama',
        provider: 'custom:ollama-local',
      });
      expect(firstImport.added).toHaveLength(1);
      expect(secondImport.added).toHaveLength(1);

      // Deleting pool cascades its keys while keeping other pools' keys and preserving all logs
      const logsBefore = (await ipc.logsList({ limit: 500 })).total;
      const deleted = await ipc.poolsDelete({ slug: 'new-api' });
      expect(deleted).toEqual({ slug: 'new-api', deletedKeys: 1 });
      const remainingKeys = await ipc.keysList();
      expect(
        remainingKeys.some((k) => k.provider === 'custom:new-api'),
      ).toBe(false);
      expect(
        remainingKeys.some((k) => k.provider === 'custom:ollama-local'),
      ).toBe(true);
      expect((await ipc.logsList({ limit: 500 })).total).toBe(logsBefore);

      unlisten();
    });

    it('promotes a saved preset to a custom pool without leaking plaintext and enforces host binding', async () => {
      // Mismatched host must be rejected for preset auth
      await expect(
        ipc.poolsPromoteFromPreset({
          pool: {
            slug: 'evil-relay',
            displayName: 'Evil Relay',
            baseUrl: 'https://evil.example.com',
            protocolPreset: 'openAiCompatible',
          },
          auth: { kind: 'preset', presetId: 'preset-newapi-demo' },
        }),
      ).rejects.toThrow(/host/i);

      // Matching host succeeds and imports preset secret inside backend
      const promoted = await ipc.poolsPromoteFromPreset({
        pool: {
          slug: 'jojocode',
          displayName: 'New API · Jojocode',
          baseUrl: 'https://jojocode.com',
          protocolPreset: 'dualRelay',
          balanceMode: 'newApi',
        },
        auth: { kind: 'preset', presetId: 'preset-newapi-demo' },
        keyLabel: 'Main relay key',
      });

      expect(promoted.pool.slug).toBe('jojocode');
      expect(promoted.importedKeys).toBe(1);
      expect(JSON.stringify(promoted)).not.toContain(
        'sk-z8kGcmFwTESTmockKEY0000000000000000000000hmlc',
      );

      const keys = await ipc.keysList();
      const imported = keys.find((k) => k.provider === 'custom:jojocode');
      expect(imported).toBeDefined();
      expect(imported?.label).toBe('Main relay key');
    });
  });
});
