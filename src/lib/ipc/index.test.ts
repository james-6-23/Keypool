import { describe, expect, it } from 'vitest';
import { isTauri, selectIpc } from './index';

/**
 * The adapter must pick the mock in a plain browser and the real Tauri bridge
 * inside a Tauri webview. Getting this wrong means Phase 8 silently ships mock
 * data, so it is worth testing the rule directly rather than via a component.
 */
describe('isTauri', () => {
  it('is false for a window with no Tauri globals', () => {
    expect(isTauri({})).toBe(false);
  });

  it('is false when the global is present but undefined', () => {
    expect(isTauri({ __TAURI_INTERNALS__: undefined })).toBe(false);
  });

  it('is true when Tauri has injected its internals', () => {
    expect(isTauri({ __TAURI_INTERNALS__: { invoke: () => {} } })).toBe(true);
  });

  it('is false for non-object inputs', () => {
    expect(isTauri(null)).toBe(false);
    expect(isTauri(undefined)).toBe(false);
    expect(isTauri('window')).toBe(false);
  });

  it('is false in the jsdom test environment', () => {
    expect(isTauri(globalThis)).toBe(false);
  });
});

describe('selectIpc', () => {
  it('returns a working mock outside Tauri', async () => {
    const ipc = selectIpc({}, { liveEvents: false, latency: 0 });
    const keys = await ipc.keysList();
    expect(keys.length).toBeGreaterThan(0);
  });

  it('exposes every command in CONTRACT.md §3.2', () => {
    const ipc = selectIpc({}, { liveEvents: false, latency: 0 });
    for (const method of [
      'serverStatus',
      'serverStart',
      'serverStop',
      'keysList',
      'keysAddBulk',
      'keysDelete',
      'keysSetEnabled',
      'keysSetLabel',
      'keysCopy',
      'keysCopyBulk',
      'keysRefreshCredits',
      'keysProbe',
      'settingsGet',
      'modelsList',
      'settingsUpdate',
      'logsList',
      'usageSummary',
      'testerParseInput',
      'testerDetectEndpoint',
      'testerProbeModels',
      'testerCancelProbe',
      'testerChatStream',
      'testerPeekClipboard',
      'testerConsumeClipboard',
      'testerCopyReport',
      'testerPresetsList',
      'testerPresetsSave',
      'testerPresetsDelete',
      'testerHistoryList',
      'testerHistoryDelete',
      'listen',
    ] as const) {
      expect(typeof ipc[method]).toBe('function');
    }
  });

  it('builds the real adapter when Tauri internals are present', () => {
    // createRealIpc only closes over invoke; it does not call it at build time.
    const ipc = selectIpc({ __TAURI_INTERNALS__: {} });
    expect(typeof ipc.keysList).toBe('function');
  });
});
