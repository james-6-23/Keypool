import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getIpc } from '@/lib/ipc';
import type { ApiKey, RequestLog, ServerStatus, Settings } from '@/lib/ipc';
import { queryKeys } from './useIpc';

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
      ipc.listen('settings:updated', (settings: Settings) => {
        qc.setQueryData(queryKeys.settings, settings);
      }),
    );

    return () => {
      cancelled = true;
      for (const un of unlisteners) un();
    };
  }, [qc]);
}

/**
 * Rolling in-memory buffer of the most recent `request:done` payloads.
 *
 * Kept out of the query cache on purpose: the Logs screen paginates by
 * cursor, and prepending live rows would shift every subsequent page under
 * the user. This buffer feeds the Dashboard strip, where live updates are
 * what you actually want.
 */
export function useRecentRequests(capacity = 40): RequestLog[] {
  const [recent, setRecent] = useState<RequestLog[]>([]);

  useEffect(() => {
    const ipc = getIpc();
    let unlisten: (() => void) | null = null;
    let cancelled = false;

    void ipc
      .listen('request:done', (log: RequestLog) => {
        setRecent((prev) => [log, ...prev].slice(0, capacity));
      })
      .then((un) => {
        if (cancelled) un();
        else unlisten = un;
      });

    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [capacity]);

  return recent;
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
