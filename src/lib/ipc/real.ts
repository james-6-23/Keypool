/**
 * Thin wrapper over the Tauri IPC bridge. Every method is a direct mapping to
 * a command in CONTRACT.md §3.2 — no logic lives here, deliberately. If this
 * file ever grows a conditional, that logic belongs in a hook instead.
 *
 * It must stay in sync with `IpcApi`.
 */

import { Channel, invoke } from '@tauri-apps/api/core';
import { listen as tauriListen } from '@tauri-apps/api/event';
import type {
  ApiKey,
  BulkImportResult,
  CatalogModel,
  ChatStreamEvent,
  CreateCustomPoolInput,
  CustomPool,
  DeleteCustomPoolResult,
  DetectedEndpoint,
  EndpointPresetSummary,
  IpcApi,
  IpcEventMap,
  IpcEventName,
  KeysAddBulkArgs,
  KeysCopyBulkArgs,
  KeysDeleteArgs,
  KeysProbeArgs,
  KeysRefreshCreditsArgs,
  KeysSetEnabledArgs,
  KeysSetLabelArgs,
  LogsListArgs,
  LogsListResult,
  ModelsCatalogMeta,
  ModelsCatalogRecommendations,
  OpenRouterModel,
  ParsedEndpointInput,
  PoolListModelsInput,
  PoolModelOption,
  ProbeRunSummary,
  PromotePresetToPoolInput,
  PromotePresetToPoolResult,
  ServerStatus,
  Settings,
  TesterCancelProbeArgs,
  TesterChatStreamArgs,
  TesterClipboardPeek,
  TesterCopyReportArgs,
  TesterDetectEndpointArgs,
  ProbeHistoryPage,
  ProbeHistoryQuery,
  ProbeRunDetail,
  TesterHistoryClearArgs,
  TesterHistoryDeleteArgs,
  TesterHistoryGetArgs,
  TesterHistoryListArgs,
  TesterHistorySetPinnedArgs,
  TesterModelsCatalogLookupArgs,
  TesterModelsCatalogRecommendArgs,
  TesterModelsCatalogRefreshArgs,
  TesterModelsCatalogSearchArgs,
  TesterParseInputArgs,
  TesterPresetDeleteArgs,
  TesterPresetSaveArgs,
  TesterProbeModelsArgs,
  TesterProbeModelsResult,
  UnlistenFn,
  UpdateCustomPoolInput,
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
    keysReveal: (args: { id: string }) => invoke<string>('keys_reveal', args),
    keysCopyBulk: (args: KeysCopyBulkArgs) =>
      invoke<void>('keys_copy_bulk', args),
    keysRefreshCredits: (args: KeysRefreshCreditsArgs) =>
      invoke<ApiKey[]>('keys_refresh_credits', args),
    keysProbe: (args: KeysProbeArgs) => invoke<ApiKey[]>('keys_probe', args),

    poolsList: () => invoke<CustomPool[]>('pools_list'),
    poolsCreate: (input: CreateCustomPoolInput) =>
      invoke<CustomPool>('pools_create', { input }),
    poolsUpdate: (input: UpdateCustomPoolInput) =>
      invoke<CustomPool>('pools_update', { input }),
    poolsDelete: (args: { slug: string }) =>
      invoke<DeleteCustomPoolResult>('pools_delete', args),
    poolsPromoteFromPreset: (input: PromotePresetToPoolInput) =>
      invoke<PromotePresetToPoolResult>('pools_promote_from_preset', { input }),
    poolsListModels: (input: PoolListModelsInput) =>
      invoke<PoolModelOption[]>('pools_list_models', { input }),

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
        action: args?.action ?? null,
      }),
    windowHidePopover: () => invoke<void>('window_hide_popover'),
    appQuit: () => invoke<void>('app_quit'),

    // Endpoint Lab — CONTRACT.md §3.4.2 (all parameterized commands wrap `{ input }`)
    testerParseInput: (input: TesterParseInputArgs) =>
      invoke<ParsedEndpointInput>('tester_parse_input', { input }),
    testerDetectEndpoint: (input: TesterDetectEndpointArgs) =>
      invoke<DetectedEndpoint>('tester_detect_endpoint', { input }),
    testerProbeModels: (input: TesterProbeModelsArgs) =>
      invoke<TesterProbeModelsResult>('tester_probe_models', { input }),
    testerCancelProbe: (input: TesterCancelProbeArgs) =>
      invoke<{ cancelled: boolean }>('tester_cancel_probe', { input }),
    testerChatStream: (
      input: TesterChatStreamArgs,
      onEvent: (event: ChatStreamEvent) => void,
    ) => {
      const channel = new Channel<ChatStreamEvent>();
      channel.onmessage = onEvent;
      return invoke<{ runId: string }>('tester_chat_stream', {
        input,
        onEvent: channel,
      });
    },
    testerPeekClipboard: () =>
      invoke<TesterClipboardPeek>('tester_peek_clipboard'),
    testerConsumeClipboard: () =>
      invoke<ParsedEndpointInput | null>('tester_consume_clipboard'),
    testerCopyReport: (input: TesterCopyReportArgs) =>
      invoke<{ ok: true }>('tester_copy_report', { input }),
    testerPresetsList: () =>
      invoke<EndpointPresetSummary[]>('tester_presets_list'),
    testerPresetsSave: (input: TesterPresetSaveArgs) =>
      invoke<EndpointPresetSummary>('tester_presets_save', { input }),
    testerPresetsDelete: (input: TesterPresetDeleteArgs) =>
      invoke<{ ok: true }>('tester_presets_delete', { input }),
    testerHistoryList: (input: TesterHistoryListArgs) =>
      invoke<ProbeRunSummary[]>('tester_history_list', { input }),
    testerHistoryDelete: (input: TesterHistoryDeleteArgs) =>
      invoke<{ ok: true }>('tester_history_delete', { input }),
    testerHistoryQuery: (input: ProbeHistoryQuery) =>
      invoke<ProbeHistoryPage>('tester_history_query', { input }),
    testerHistoryGet: (input: TesterHistoryGetArgs) =>
      invoke<ProbeRunDetail | null>('tester_history_get', { input }),
    testerHistorySetPinned: (input: TesterHistorySetPinnedArgs) =>
      invoke<{ ok: boolean }>('tester_history_set_pinned', { input }),
    testerHistoryClear: (input: TesterHistoryClearArgs) =>
      invoke<{ deleted: number }>('tester_history_clear', { input }),
    testerModelsCatalogRecommend: (input: TesterModelsCatalogRecommendArgs) =>
      invoke<ModelsCatalogRecommendations>('tester_models_catalog_recommend', {
        input,
      }),
    testerModelsCatalogSearch: (input: TesterModelsCatalogSearchArgs) =>
      invoke<CatalogModel[]>('tester_models_catalog_search', { input }),
    testerModelsCatalogLookup: (input: TesterModelsCatalogLookupArgs) =>
      invoke<CatalogModel | null>('tester_models_catalog_lookup', { input }),
    testerModelsCatalogRefresh: (input?: TesterModelsCatalogRefreshArgs) =>
      invoke<ModelsCatalogMeta>('tester_models_catalog_refresh', {
        input: input ?? { force: true },
      }),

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
