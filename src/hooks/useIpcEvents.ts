import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type {
  ApiKey,
  CustomPool,
  KeyImportProgress,
  RequestLog,
  RequestStarted,
  ServerStatus,
  Settings,
} from '@/lib/ipc';
import { queryKeys } from './useIpc';
import { useTauriEvent } from './useTauriEvent';

/**
 * Tracks the count-only event stream emitted while newly imported keys receive
 * their credit snapshot and Claude availability check. Mounted at the app root
 * so navigation and dialog lifetime cannot interrupt the progress UI.
 */
export function useKeyImportProgress(): KeyImportProgress | null {
  const [progress, setProgress] = useState<KeyImportProgress | null>(null);

  useTauriEvent('keys:import-progress', (next) => {
    setProgress((current) => {
      if (next.phase !== 'complete') return next;
      return current?.runId === next.runId ? null : current;
    });
  });

  return progress;
}

/** How long a deleted id is remembered so a late `key:updated` can't revive it. */
const DELETED_ID_TTL_MS = 60_000;
/** Upper bound on how long a coalesced `key:updated` batch may wait. */
const KEY_FLUSH_FALLBACK_MS = 100;

/**
 * Coalesces `key:updated` events into one cache write per frame.
 *
 * A bulk probe or credit refresh emits one event per key; folding each one
 * into the query cache individually is O(n) per event and re-renders every
 * `useKeys()` consumer n times. The batcher keeps the latest payload per id in
 * a Map and flushes once per animation frame (with a timer fallback, since
 * rAF is paused while the window is hidden).
 *
 * It also remembers recently deleted ids: the backend can emit a `key:updated`
 * for a key that finished probing after the user deleted it, and that event
 * must not re-append the key to the list.
 */
export function createKeyUpdateBatcher(
  apply: (
    updater: (prev: ApiKey[] | undefined) => ApiKey[] | undefined,
  ) => void,
  now: () => number = Date.now,
) {
  const pending = new Map<string, ApiKey>();
  const deletedAt = new Map<string, number>();
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const cancelScheduled = () => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    if (timerId !== null) clearTimeout(timerId);
    rafId = null;
    timerId = null;
  };

  const isTombstoned = (id: string) => {
    const at = deletedAt.get(id);
    if (at === undefined) return false;
    if (now() - at < DELETED_ID_TTL_MS) return true;
    deletedAt.delete(id);
    return false;
  };

  const pruneDeleted = () => {
    const cutoff = now() - DELETED_ID_TTL_MS;
    for (const [id, at] of deletedAt) {
      if (at < cutoff) deletedAt.delete(id);
    }
  };

  const flush = () => {
    cancelScheduled();
    if (pending.size === 0) return;
    const updates = new Map(pending);
    pending.clear();
    pruneDeleted();
    apply((prev) => {
      if (!prev) return prev;
      let touched = false;
      const next = prev.map((key) => {
        const update = updates.get(key.id);
        if (update === undefined) return key;
        updates.delete(key.id);
        touched = true;
        return update;
      });
      for (const [id, key] of updates) {
        if (isTombstoned(id)) continue;
        next.push(key);
        touched = true;
      }
      return touched ? next : prev;
    });
  };

  const schedule = () => {
    if (rafId !== null || timerId !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(flush);
    }
    timerId = setTimeout(flush, KEY_FLUSH_FALLBACK_MS);
  };

  return {
    update(key: ApiKey) {
      if (isTombstoned(key.id)) return;
      pending.set(key.id, key);
      schedule();
    },
    deleted(ids: readonly string[]) {
      const at = now();
      for (const id of ids) {
        deletedAt.set(id, at);
        pending.delete(id);
      }
    },
    flush,
    dispose() {
      cancelScheduled();
      pending.clear();
    },
  };
}

/**
 * Subscribes to the backend events (CONTRACT.md §3.3) and folds them into the
 * query cache. Mounted once, at the app root.
 *
 * `server:status`, `key:updated` and `settings:updated` patch the cache
 * directly — each carries the full new object, so there is no reason to
 * refetch. `request:done` is deliberately NOT folded into the logs cache; see
 * `useRecentRequests` and the note in `LogsScreen` for why.
 */
export function useIpcEventBridge(): void {
  const qc = useQueryClient();
  const [batcher] = useState(() =>
    createKeyUpdateBatcher((updater) =>
      qc.setQueryData<ApiKey[]>(queryKeys.keys, updater),
    ),
  );
  const usageTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      batcher.dispose();
      if (usageTimerRef.current !== null) {
        window.clearTimeout(usageTimerRef.current);
        usageTimerRef.current = null;
      }
    },
    [batcher],
  );

  useTauriEvent('server:status', (status: ServerStatus) => {
    qc.setQueryData(queryKeys.serverStatus, status);
  });

  useTauriEvent('key:updated', (key: ApiKey) => {
    batcher.update(key);
  });

  useTauriEvent('keys:deleted', ({ ids }) => {
    if (ids.length === 0) return;
    // Land any queued updates for surviving keys first, then drop the ids.
    batcher.deleted(ids);
    batcher.flush();
    const removed = new Set(ids);
    qc.setQueryData<ApiKey[]>(queryKeys.keys, (prev) =>
      prev ? prev.filter((k) => !removed.has(k.id)) : prev,
    );
  });

  useTauriEvent('request:done', () => {
    if (usageTimerRef.current !== null) return;
    usageTimerRef.current = window.setTimeout(() => {
      usageTimerRef.current = null;
      void qc.invalidateQueries({ queryKey: ['usage'] });
    }, 2000);
  });

  useTauriEvent('settings:updated', (settings: Settings) => {
    qc.setQueryData(queryKeys.settings, settings);
  });

  useTauriEvent('pools:changed', (pools: CustomPool[]) => {
    qc.setQueryData(queryKeys.pools, pools);
    void qc.invalidateQueries({ queryKey: queryKeys.keys });
  });
}

/**
 * A row in the live request strip: either still in flight (we have a
 * `request:started` but no `request:done` yet) or finished.
 */
export type LiveRequest =
  | { state: 'inFlight'; id: string; started: RequestStarted }
  | { state: 'done'; id: string; log: RequestLog };

/**
 * Rolling in-memory buffer of live request activity, pairing `request:started`
 * with `request:done` by id.
 *
 * Kept out of the query cache on purpose: the Logs screen paginates by cursor,
 * and prepending live rows would shift every subsequent page under the user.
 * This buffer feeds the Dashboard strip, where live updates are the point.
 *
 * CRITICAL (CONTRACT.md §3.3): `request:done` can arrive with NO preceding
 * `request:started`. `started` only fires once an upstream response head
 * exists, so proxy-origin failures such as `noKeys`, `connectFailed`,
 * `badRequest`, and `unauthorized` emit `done` alone. An implementation that only completes
 * already-open rows would silently drop precisely the failures this app exists
 * to surface ("all your keys are dead", "cannot reach the selected upstream").
 * Hence the insert-on-unknown-id branch below, which is load-bearing, not
 * defensive.
 */
export function useRecentRequests(capacity = 40): LiveRequest[] {
  const [recent, setRecent] = useState<LiveRequest[]>([]);

  useTauriEvent('request:started', (started: RequestStarted) => {
    setRecent((prev) =>
      [
        { state: 'inFlight' as const, id: started.id, started },
        ...prev.filter((r) => r.id !== started.id),
      ].slice(0, capacity),
    );
  });

  useTauriEvent('request:done', (log: RequestLog) => {
    setRecent((prev) => {
      const index = prev.findIndex((r) => r.id === log.id);
      const completed = { state: 'done' as const, id: log.id, log };
      if (index === -1) {
        // No paired `started` — a proxy-origin failure. Insert it as an
        // already-complete row rather than dropping it on the floor.
        return [completed, ...prev].slice(0, capacity);
      }
      const next = [...prev];
      next[index] = completed;
      return next;
    });
  });

  return recent;
}

/** The finished rows only, for callers that need completed logs. */
export function completedOnly(rows: readonly LiveRequest[]): RequestLog[] {
  return rows.flatMap((r) => (r.state === 'done' ? [r.log] : []));
}

/** Counts `request:done` events since mount. Drives the Logs "N new" bar. */
export function useNewRequestCount(resetToken: unknown): number {
  const [count, setCount] = useState(0);

  useEffect(() => {
    setCount(0);
  }, [resetToken]);

  useTauriEvent('request:done', () => {
    setCount((c) => c + 1);
  });

  return count;
}
