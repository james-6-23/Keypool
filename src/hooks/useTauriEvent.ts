import { useEffect, useLayoutEffect, useRef } from 'react';
import { getIpc } from '@/lib/ipc';
import type { IpcEventMap, IpcEventName } from '@/lib/ipc';

/**
 * Subscribe to a backend event for the lifetime of the component.
 *
 * - The handler is held in a ref, so passing an inline closure does NOT tear
 *   down and re-register the listener on every render — the subscription only
 *   changes when `name` or `enabled` does.
 * - `listen()` is async: if the component unmounts before it resolves, the
 *   late unlisten function is invoked immediately instead of leaking.
 * - Events delivered after cleanup (between unmount and the unlisten taking
 *   effect) are dropped.
 * - A rejected `listen()` is reported, not left as an unhandled rejection.
 */
export function useTauriEvent<E extends IpcEventName>(
  name: E,
  handler: (payload: IpcEventMap[E]) => void,
  enabled = true,
): void {
  const handlerRef = useRef(handler);
  useLayoutEffect(() => {
    handlerRef.current = handler;
  });

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;

    getIpc()
      .listen(name, (payload) => {
        if (!cancelled) handlerRef.current(payload);
      })
      .then((un) => {
        if (cancelled) un();
        else unlisten = un;
      })
      .catch((error: unknown) => {
        console.warn(`[ipc] failed to listen for "${name}"`, error);
      });

    return () => {
      cancelled = true;
      if (unlisten) {
        unlisten();
        unlisten = null;
      }
    };
  }, [name, enabled]);
}
