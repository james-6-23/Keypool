import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getIpc } from '@/lib/ipc';
import type {
  ApiKey,
  KeyImportProgress,
  RequestLog,
  RequestStarted,
  ServerStatus,
  Settings,
} from '@/lib/ipc';
import { queryKeys } from './useIpc';

/**
 * Tracks the count-only event stream emitted while newly imported keys receive
 * their credit snapshot and Claude availability check. Mounted at the app root
 * so navigation and dialog lifetime cannot interrupt the progress UI.
 */
export function useKeyImportProgress(): KeyImportProgress | null {
  const [progress, setProgress] = useState<KeyImportProgress | null>(null);

  useEffect(() => {
    const ipc = getIpc();
    let unlisten: (() => void) | null = null;
    let cancelled = false;

    void ipc
      .listen('keys:import-progress', (next) => {
        setProgress((current) => {
          if (next.phase !== 'complete') return next;
          return current?.runId === next.runId ? null : current;
        });
      })
      .then((un) => {
        if (cancelled) un();
        else unlisten = un;
      });

    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, []);

  return progress;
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

  useEffect(() => {
    const ipc = getIpc();
    const unlisteners: Array<() => void> = [];
    let cancelled = false;

    const register = (p: Promise<() => void>) => {
      void p.then((un) => {
        if (cancelled) un();
        else unlisteners.push(un);
      });
    };

    register(
      ipc.listen('server:status', (status: ServerStatus) => {
        qc.setQueryData(queryKeys.serverStatus, status);
      }),
    );

    register(
      ipc.listen('key:updated', (key: ApiKey) => {
        qc.setQueryData<ApiKey[]>(queryKeys.keys, (prev) => {
          if (!prev) return prev;
          const exists = prev.some((k) => k.id === key.id);
          return exists
            ? prev.map((k) => (k.id === key.id ? key : k))
            : [...prev, key];
        });
      }),
    );

    register(
      ipc.listen('keys:deleted', ({ ids }) => {
        if (ids.length === 0) return;
        const removed = new Set(ids);
        qc.setQueryData<ApiKey[]>(queryKeys.keys, (prev) =>
          prev ? prev.filter((k) => !removed.has(k.id)) : prev,
        );
      }),
    );

    let usageTimer: number | null = null;
    register(
      ipc.listen('request:done', () => {
        if (usageTimer !== null) return;
        usageTimer = window.setTimeout(() => {
          usageTimer = null;
          void qc.invalidateQueries({ queryKey: ['usage'] });
        }, 2000);
      }),
    );

    register(
      ipc.listen('settings:updated', (settings: Settings) => {
        qc.setQueryData(queryKeys.settings, settings);
      }),
    );

    return () => {
      cancelled = true;
      if (usageTimer !== null) window.clearTimeout(usageTimer);
      for (const un of unlisteners) un();
    };
  }, [qc]);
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

  useEffect(() => {
    const ipc = getIpc();
    const unlisteners: Array<() => void> = [];
    let cancelled = false;

    const register = (p: Promise<() => void>) => {
      void p.then((un) => {
        if (cancelled) un();
        else unlisteners.push(un);
      });
    };

    register(
      ipc.listen('request:started', (started: RequestStarted) => {
        setRecent((prev) =>
          [
            { state: 'inFlight' as const, id: started.id, started },
            ...prev.filter((r) => r.id !== started.id),
          ].slice(0, capacity),
        );
      }),
    );

    register(
      ipc.listen('request:done', (log: RequestLog) => {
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
      }),
    );

    return () => {
      cancelled = true;
      for (const un of unlisteners) un();
    };
  }, [capacity]);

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

  useEffect(() => {
    const ipc = getIpc();
    let unlisten: (() => void) | null = null;
    let cancelled = false;

    void ipc
      .listen('request:done', () => {
        setCount((c) => c + 1);
      })
      .then((un) => {
        if (cancelled) un();
        else unlisten = un;
      });

    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, []);

  return count;
}
