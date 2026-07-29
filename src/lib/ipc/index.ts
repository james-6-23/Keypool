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

let instance: IpcApi | null = null;

export function getIpc(): IpcApi {
  if (instance === null) {
    instance = selectIpc();
  }
  return instance;
}

/** Test-only escape hatch: swap the singleton for a controlled mock. */
export function __setIpcForTests(api: IpcApi | null): void {
  instance = api;
}

export { createMockIpc, createRealIpc };
export type { MockOptions };
