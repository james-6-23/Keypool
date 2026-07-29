import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
  __setIpcForTests,
  createMockIpc,
  type IpcApi,
  type RequestLog,
  type RequestStarted,
} from '@/lib/ipc';
import { useRecentRequests, completedOnly } from './useIpcEvents';

/**
 * A hand-driven IPC stub. The seeded mock emits on a timer, which is useless
 * for asserting a precise event ordering, so these tests push events by hand.
 */
function makeControllableIpc() {
  const base = createMockIpc({ liveEvents: false, latency: 0 });
  const handlers = new Map<string, Set<(p: never) => void>>();

  const ipc: IpcApi = {
    ...base,
    listen: async (event, handler) => {
      const set = handlers.get(event) ?? new Set();
      set.add(handler as (p: never) => void);
      handlers.set(event, set);
      return () => set.delete(handler as (p: never) => void);
    },
  };

  const emit = (event: string, payload: unknown) => {
    for (const handler of handlers.get(event) ?? []) {
      (handler as (p: unknown) => void)(payload);
    }
  };

  return { ipc, emit };
}

function startedEvent(id: string): RequestStarted {
  return {
    id,
    ts: new Date().toISOString(),
    endpoint: '/v1/messages',
    model: 'anthropic/claude-sonnet-4',
    keyId: 'key-1',
    keyMasked: 'sk-or-v1-aaa...bbbb',
    streamed: true,
  };
}

function doneEvent(id: string, over: Partial<RequestLog> = {}): RequestLog {
  return {
    id,
    ts: new Date().toISOString(),
    endpoint: '/v1/messages',
    method: 'POST',
    model: 'anthropic/claude-sonnet-4',
    keyId: 'key-1',
    keyMasked: 'sk-or-v1-aaa...bbbb',
    attemptedKeyIds: ['key-1'],
    origin: 'upstream',
    errorKind: null,
    statusCode: 200,
    clientStatus: 200,
    latencyMs: 300,
    totalMs: 300,
    streamed: true,
    promptTokens: 10,
    completionTokens: 20,
    retryCount: 0,
    error: null,
    ...over,
  };
}

describe('useRecentRequests — request:started / request:done pairing', () => {
  let harness: ReturnType<typeof makeControllableIpc>;

  beforeEach(() => {
    harness = makeControllableIpc();
    __setIpcForTests(harness.ipc);
  });

  afterEach(() => {
    __setIpcForTests(null);
  });

  it('inserts an in-flight row on request:started', async () => {
    const { result } = renderHook(() => useRecentRequests());
    await waitFor(() => expect(result.current).toEqual([]));

    act(() => harness.emit('request:started', startedEvent('r1')));

    await waitFor(() => expect(result.current).toHaveLength(1));
    expect(result.current[0]?.state).toBe('inFlight');
    expect(completedOnly(result.current)).toEqual([]);
  });

  it('completes that row on the paired request:done, without duplicating', async () => {
    const { result } = renderHook(() => useRecentRequests());
    await waitFor(() => expect(result.current).toEqual([]));

    act(() => harness.emit('request:started', startedEvent('r1')));
    await waitFor(() => expect(result.current).toHaveLength(1));

    act(() => harness.emit('request:done', doneEvent('r1')));
    await waitFor(() => expect(result.current[0]?.state).toBe('done'));

    expect(result.current).toHaveLength(1);
    expect(completedOnly(result.current)).toHaveLength(1);
  });

  /**
   * The regression this whole file exists for. CONTRACT.md §3.3: the three
   * proxy-origin failures emit `done` with no preceding `started`. An
   * implementation that only completes already-open rows drops them silently —
   * and they are the failures users most need to see.
   */
  it.each(['noKeys', 'connectFailed', 'badRequest'] as const)(
    'inserts a %s failure that arrives as done with no started',
    async (errorKind) => {
      const { result } = renderHook(() => useRecentRequests());
      await waitFor(() => expect(result.current).toEqual([]));

      act(() =>
        harness.emit(
          'request:done',
          doneEvent('orphan', {
            origin: 'proxy',
            errorKind,
            statusCode: null,
            clientStatus: errorKind === 'noKeys' ? 503 : 502,
            keyId: null,
            keyMasked: null,
            attemptedKeyIds: [],
            error: 'something went wrong',
          }),
        ),
      );

      await waitFor(() => expect(result.current).toHaveLength(1));
      expect(result.current[0]?.state).toBe('done');
      expect(completedOnly(result.current)[0]?.errorKind).toBe(errorKind);
    },
  );

  it('keeps unpaired failures alongside normal paired traffic', async () => {
    const { result } = renderHook(() => useRecentRequests());
    await waitFor(() => expect(result.current).toEqual([]));

    act(() => harness.emit('request:started', startedEvent('r1')));
    act(() =>
      harness.emit(
        'request:done',
        doneEvent('orphan', { origin: 'proxy', errorKind: 'noKeys' }),
      ),
    );
    act(() => harness.emit('request:done', doneEvent('r1')));

    await waitFor(() => expect(result.current).toHaveLength(2));
    const ids = result.current.map((r) => r.id).sort();
    expect(ids).toEqual(['orphan', 'r1']);
    expect(result.current.every((r) => r.state === 'done')).toBe(true);
  });

  it('caps the buffer at its capacity', async () => {
    const { result } = renderHook(() => useRecentRequests(3));
    await waitFor(() => expect(result.current).toEqual([]));

    for (let i = 0; i < 6; i += 1) {
      act(() => harness.emit('request:done', doneEvent(`r${i}`)));
    }

    await waitFor(() => expect(result.current).toHaveLength(3));
    // Newest first.
    expect(result.current[0]?.id).toBe('r5');
  });

  it('does not double-insert if started arrives twice for one id', async () => {
    const { result } = renderHook(() => useRecentRequests());
    await waitFor(() => expect(result.current).toEqual([]));

    act(() => harness.emit('request:started', startedEvent('r1')));
    act(() => harness.emit('request:started', startedEvent('r1')));

    await waitFor(() => expect(result.current).toHaveLength(1));
  });
});
