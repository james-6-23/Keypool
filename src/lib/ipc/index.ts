/**
 * The only IPC module components may import.
 *
 * Picks the real Tauri bridge when running inside a Tauri webview, and the
 * in-memory mock when running in a plain browser during development
 * (`pnpm dev`, Vitest). Production builds always use the real bridge.
 *
 * The mock (and the tester fixtures it pulls in) is loaded via dynamic
 * `import()` behind an `import.meta.env.DEV` guard, so it never lands in the
 * production entry chunk. Tests that need a synchronous mock import
 * `createMockIpc` from `@/lib/ipc/mock` directly.
 */

import type { MockOptions } from './mock';
import { createRealIpc } from './real';
import type { IpcApi } from './types';

export * from './types';

/**
 * Tauri v2 injects `__TAURI_INTERNALS__` into the webview's window before any
 * app code runs. Its presence is the supported way to detect the runtime.
 */
export function isTauri(win: unknown = globalThis): boolean {
  return (
    typeof win === 'object' &&
    win !== null &&
    '__TAURI_INTERNALS__' in (win as Record<string, unknown>) &&
    (win as Record<string, unknown>)['__TAURI_INTERNALS__'] !== undefined
  );
}

/**
 * An `IpcApi` whose every method lazily loads the mock module on first call.
 * Every `IpcApi` method returns a Promise, so deferring the load is invisible
 * to callers. `then` is deliberately not proxied so the object is not
 * mistaken for a thenable.
 */
function createLazyMockIpc(mockOptions?: MockOptions): IpcApi {
  let loaded: Promise<IpcApi> | null = null;
  const load = (): Promise<IpcApi> =>
    (loaded ??= import('./mock').then((m) => m.createMockIpc(mockOptions)));
  const cache = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  return new Proxy({} as IpcApi, {
    get(_target, prop) {
      if (typeof prop !== 'string' || prop === 'then') return undefined;
      let fn = cache.get(prop);
      if (!fn) {
        fn = (...args: unknown[]) =>
          load().then((api) => {
            const method = (api as unknown as Record<string, unknown>)[prop];
            if (typeof method !== 'function') {
              throw new Error(`mock IPC has no method "${prop}"`);
            }
            return (method as (...a: unknown[]) => Promise<unknown>).apply(
              api,
              args,
            );
          });
        cache.set(prop, fn);
      }
      return fn;
    },
  });
}

/** Exported separately so the selection rule itself is unit-testable. */
export function selectIpc(
  win: unknown = globalThis,
  mockOptions?: MockOptions,
): IpcApi {
  if (isTauri(win)) return createRealIpc();
  // Statically false in production builds, so the dynamic import (and the
  // whole mock module graph) is dropped from the bundle.
  if (import.meta.env.DEV) return createLazyMockIpc(mockOptions);
  return createRealIpc();
}

/**
 * Dev affordances, ignored under Tauri:
 *   ?keys=500      reseed the pool, to exercise the virtualized table
 *   ?logs=2000     reseed the request log
 *   ?streamMs=4000 hold streamed requests open between request:started and
 *                  request:done, previewing the Phase 10 shape so the
 *                  in-flight UI is observable rather than only unit-tested
 *   ?misrouted=1   simulate a client pointed at the wrong base URL, so every
 *                  request lands on a path the proxy does not serve
 */
function mockOptionsFromUrl(): MockOptions {
  if (typeof window === 'undefined') return {};
  const params = new URLSearchParams(window.location.search);
  const options: MockOptions = {};
  const keys = Number(params.get('keys'));
  const logs = Number(params.get('logs'));
  const streamMs = Number(params.get('streamMs'));
  if (Number.isFinite(keys) && keys > 0) options.keyCount = keys;
  if (Number.isFinite(logs) && logs > 0) options.logCount = logs;
  if (Number.isFinite(streamMs) && streamMs > 0) {
    options.streamDelayMs = streamMs;
  }
  if (params.get('misrouted') !== null) options.misrouted = true;
  return options;
}

let instance: IpcApi | null = null;

export function getIpc(): IpcApi {
  if (instance === null) {
    instance = selectIpc(globalThis, mockOptionsFromUrl());
  }
  return instance;
}

/** Test-only escape hatch: swap the singleton for a controlled mock. */
export function __setIpcForTests(api: IpcApi | null): void {
  instance = api;
}

export { createRealIpc };
export type { MockOptions };
