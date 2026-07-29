/**
 * The only IPC module components may import.
 *
 * Picks the real Tauri bridge when running inside a Tauri webview, and the
 * in-memory mock when running in a plain browser (`pnpm dev`, Vitest).
 * Phase 8 should require zero component changes.
 */

import { createMockIpc, type MockOptions } from './mock';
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

/** Exported separately so the selection rule itself is unit-testable. */
export function selectIpc(
  win: unknown = globalThis,
  mockOptions?: MockOptions,
): IpcApi {
  return isTauri(win) ? createRealIpc() : createMockIpc(mockOptions);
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

export { createMockIpc, createRealIpc };
export type { MockOptions };
