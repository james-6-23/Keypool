/**
 * Thin wrapper over the Tauri IPC bridge. Every method is a direct mapping to
 * a command in CONTRACT.md §3.2 — no logic lives here, deliberately. If this
 * file ever grows a conditional, that logic belongs in a hook instead.
 *
 * Unused until Phase 8. It must still typecheck and stay in sync with `IpcApi`.
 */

import { invoke } from '@tauri-apps/api/core';
import { listen as tauriListen } from '@tauri-apps/api/event';
import type {
  ApiKey,
  IpcApi,
  IpcEventMap,
  IpcEventName,
  BulkImportResult,
  KeysAddBulkArgs,
  KeysCopyBulkArgs,
  KeysDeleteArgs,
  KeysProbeArgs,
  KeysRefreshCreditsArgs,
  KeysSetEnabledArgs,
  KeysSetLabelArgs,
  LogsListArgs,
  LogsListResult,
  OpenRouterModel,
  ServerStatus,
  Settings,
  UnlistenFn,
  UsageSummary,
  UsageSummaryArgs,
  WindowOpenMainArgs,
} from './types';

export function createRealIpc(): IpcApi {
  return {
    serverStatus: () => invoke<ServerStatus>('server_status'),
    serverStart: () => invoke<ServerStatus>('server_start'),
    serverStop: () => invoke<ServerStatus>('server_stop'),

    keysList: () => invoke<ApiKey[]>('keys_list'),
    keysAddBulk: (args: KeysAddBulkArgs) =>
      invoke<BulkImportResult>('keys_add_bulk', args),
    keysDelete: (args: KeysDeleteArgs) => invoke<void>('keys_delete', args),
    keysSetEnabled: (args: KeysSetEnabledArgs) =>
      invoke<ApiKey>('keys_set_enabled', args),
    keysSetLabel: (args: KeysSetLabelArgs) =>
      invoke<ApiKey>('keys_set_label', args),
    keysCopy: (args: { id: string }) => invoke<void>('keys_copy', args),
    keysCopyBulk: (args: KeysCopyBulkArgs) =>
      invoke<void>('keys_copy_bulk', args),
    keysRefreshCredits: (args: KeysRefreshCreditsArgs) =>
      invoke<ApiKey[]>('keys_refresh_credits', args),
    keysProbe: (args: KeysProbeArgs) => invoke<ApiKey[]>('keys_probe', args),

    settingsGet: () => invoke<Settings>('settings_get'),
    modelsList: () => invoke<OpenRouterModel[]>('models_list'),
    // Wrapped in `{ patch }` per CONTRACT.md §3.2: an invoke payload's keys map
    // to a command's parameter names, so a bare partial would need one Rust
    // parameter per setting. The other fifteen commands are flat.
    settingsUpdate: (patch: Partial<Settings>) =>
      invoke<Settings>('settings_update', { patch }),

    logsList: (args: LogsListArgs) => invoke<LogsListResult>('logs_list', args),
    usageSummary: (args: UsageSummaryArgs) =>
      invoke<UsageSummary>('usage_summary', args),

    windowOpenMain: (args?: WindowOpenMainArgs) =>
      invoke<void>('window_open_main', {
        screen: args?.screen ?? null,
        provider: args?.provider ?? null,
      }),
    windowHidePopover: () => invoke<void>('window_hide_popover'),
    appQuit: () => invoke<void>('app_quit'),

    listen: async <E extends IpcEventName>(
      event: E,
      handler: (payload: IpcEventMap[E]) => void,
    ): Promise<UnlistenFn> => {
      const unlisten = await tauriListen<IpcEventMap[E]>(event, (e) => {
        handler(e.payload);
      });
      return unlisten;
    },
  };
}
