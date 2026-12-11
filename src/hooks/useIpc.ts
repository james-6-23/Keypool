/**
 * Every IPC call the UI makes goes through a hook in this file. Components do
 * not call `getIpc()` themselves — that keeps cache keys in one place and
 * means Phase 8 changes nothing here either.
 */

import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import { getIpc } from '@/lib/ipc';
import type {
  ApiKey,
  BulkImportResult,
  CreateCustomPoolInput,
  CustomPool,
  DeleteCustomPoolResult,
  KeysAddBulkArgs,
  LogsListArgs,
  LogsListResult,
  OpenRouterModel,
  PoolListModelsInput,
  PoolModelOption,
  ProbeHistoryPage,
  ProbeHistoryQuery,
  ProbeRunDetail,
  PromotePresetToPoolInput,
  PromotePresetToPoolResult,
  ServerStatus,
  Settings,
  UpdateCustomPoolInput,
  UsageSummary,
  UsageSummaryArgs,
} from '@/lib/ipc';

export const queryKeys = {
  serverStatus: ['server', 'status'] as const,
  keys: ['keys'] as const,
  pools: ['pools'] as const,
  settings: ['settings'] as const,
  models: ['models'] as const,
  logs: (args: LogsListArgs, token: number) => ['logs', args, token] as const,
  usage: (args: UsageSummaryArgs, token: number) =>
    ['usage', args, token] as const,
  /** Prefix shared by every verification-history query. */
  probeHistoryAll: ['probeHistory'] as const,
  probeHistory: (query: ProbeHistoryQuery) =>
    ['probeHistory', 'page', query] as const,
  probeRunDetail: (id: string | null) =>
    ['probeHistory', 'detail', id] as const,
};

// --- server ----------------------------------------------------------------

/**
 * Pass a module-level `select` to subscribe to only the fields a component
 * renders: `uptimeSecs` changes on every poll, and without a selector every
 * caller re-renders with it.
 */
export function useServerStatus<T = ServerStatus>(
  select?: (status: ServerStatus) => T,
): UseQueryResult<T> {
  return useQuery({
    queryKey: queryKeys.serverStatus,
    queryFn: () => getIpc().serverStatus(),
    select,
    // Live transitions arrive over `server:status`; 5s low-frequency poll
    // keeps uptime and next-refresh clocks reconciled without re-rendering the
    // whole shell every second.
    refetchInterval: 5000,
  });
}

export function useServerToggle(): UseMutationResult<
  ServerStatus,
  Error,
  boolean
> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (start: boolean) =>
      start ? getIpc().serverStart() : getIpc().serverStop(),
    onSuccess: (status) => {
      qc.setQueryData(queryKeys.serverStatus, status);
    },
  });
}

// --- keys ------------------------------------------------------------------

/** `select` narrows the subscription, e.g. `useKeys(keys => keys.length)`. */
export function useKeys<T = ApiKey[]>(
  select?: (keys: ApiKey[]) => T,
): UseQueryResult<T> {
  return useQuery({
    queryKey: queryKeys.keys,
    queryFn: () => getIpc().keysList(),
    select,
  });
}

export function useAddKeys(): UseMutationResult<
  BulkImportResult,
  Error,
  KeysAddBulkArgs
> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: KeysAddBulkArgs) => getIpc().keysAddBulk(args),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.keys });
      void qc.invalidateQueries({ queryKey: queryKeys.serverStatus });
    },
  });
}

export function useDeleteKeys(): UseMutationResult<void, Error, string[]> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) => getIpc().keysDelete({ ids }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.keys });
      void qc.invalidateQueries({ queryKey: queryKeys.serverStatus });
    },
  });
}

export function useSetKeyEnabled(): UseMutationResult<
  ApiKey,
  Error,
  { id: string; enabled: boolean }
> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; enabled: boolean }) =>
      getIpc().keysSetEnabled(args),
    onSuccess: (updated) => {
      qc.setQueryData<ApiKey[]>(queryKeys.keys, (prev) =>
        prev?.map((k) => (k.id === updated.id ? updated : k)),
      );
      void qc.invalidateQueries({ queryKey: queryKeys.serverStatus });
    },
  });
}

export function useSetKeyLabel(): UseMutationResult<
  ApiKey,
  Error,
  { id: string; label: string }
> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; label: string }) =>
      getIpc().keysSetLabel(args),
    onSuccess: (updated) => {
      qc.setQueryData<ApiKey[]>(queryKeys.keys, (prev) =>
        prev?.map((k) => (k.id === updated.id ? updated : k)),
      );
    },
  });
}

export type ProbeKeysInput =
  | string[]
  | { ids?: string[]; model?: string }
  | undefined;

export function useProbeKeys(): UseMutationResult<
  ApiKey[],
  Error,
  ProbeKeysInput
> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ProbeKeysInput) => {
      if (input === undefined) return getIpc().keysProbe({});
      if (Array.isArray(input)) return getIpc().keysProbe({ ids: input });
      return getIpc().keysProbe(input);
    },
    onSuccess: (updated) => {
      const updates = new Map(updated.map((key) => [key.id, key]));
      qc.setQueryData<ApiKey[]>(queryKeys.keys, (prev) =>
        prev?.map((key) => updates.get(key.id) ?? key),
      );
      void qc.invalidateQueries({ queryKey: queryKeys.serverStatus });
    },
  });
}

export function useRefreshKeyCredits(): UseMutationResult<
  ApiKey[],
  Error,
  string[]
> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) => getIpc().keysRefreshCredits({ ids }),
    onSuccess: (updated) => {
      const updates = new Map(updated.map((key) => [key.id, key]));
      qc.setQueryData<ApiKey[]>(queryKeys.keys, (prev) =>
        prev?.map((key) => updates.get(key.id) ?? key),
      );
    },
  });
}

export function useCopyKey(): UseMutationResult<void, Error, string> {
  return useMutation({
    mutationFn: (id: string) => getIpc().keysCopy({ id }),
  });
}

/**
 * One plaintext key for the eye toggle. A mutation, not a query, on purpose:
 * the secret must never be cached by react-query or survive the component.
 */
export function useRevealKey(): UseMutationResult<string, Error, string> {
  return useMutation({
    mutationFn: (id: string) => getIpc().keysReveal({ id }),
  });
}

export function useCopyKeys(): UseMutationResult<void, Error, string[]> {
  return useMutation({
    mutationFn: (ids: string[]) => getIpc().keysCopyBulk({ ids }),
  });
}

// --- custom pools ----------------------------------------------------------

export function usePools<T = CustomPool[]>(
  select?: (pools: CustomPool[]) => T,
): UseQueryResult<T> {
  return useQuery({
    queryKey: queryKeys.pools,
    queryFn: () => getIpc().poolsList(),
    select,
  });
}

export function useCreatePool(): UseMutationResult<
  CustomPool,
  Error,
  CreateCustomPoolInput
> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateCustomPoolInput) => getIpc().poolsCreate(input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.pools });
    },
  });
}

export function useUpdatePool(): UseMutationResult<
  CustomPool,
  Error,
  UpdateCustomPoolInput
> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateCustomPoolInput) => getIpc().poolsUpdate(input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.pools });
    },
  });
}

export function useDeletePool(): UseMutationResult<
  DeleteCustomPoolResult,
  Error,
  string
> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (slug: string) => getIpc().poolsDelete({ slug }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.pools });
      void qc.invalidateQueries({ queryKey: queryKeys.keys });
      void qc.invalidateQueries({ queryKey: queryKeys.serverStatus });
    },
  });
}

export function usePromotePresetToPool(): UseMutationResult<
  PromotePresetToPoolResult,
  Error,
  PromotePresetToPoolInput
> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: PromotePresetToPoolInput) =>
      getIpc().poolsPromoteFromPreset(input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.pools });
      void qc.invalidateQueries({ queryKey: queryKeys.keys });
      void qc.invalidateQueries({ queryKey: queryKeys.serverStatus });
    },
  });
}

export function usePoolModelsList(): UseMutationResult<
  PoolModelOption[],
  Error,
  PoolListModelsInput
> {
  return useMutation({
    mutationFn: (input: PoolListModelsInput) => getIpc().poolsListModels(input),
  });
}

// --- settings --------------------------------------------------------------

export function useSettings<T = Settings>(
  select?: (settings: Settings) => T,
): UseQueryResult<T> {
  return useQuery({
    queryKey: queryKeys.settings,
    queryFn: () => getIpc().settingsGet(),
    select,
  });
}

export function useOpenRouterModels(): UseQueryResult<OpenRouterModel[]> {
  return useQuery({
    queryKey: queryKeys.models,
    queryFn: () => getIpc().modelsList(),
    staleTime: 5 * 60 * 1000,
  });
}

export function useUpdateSettings(): UseMutationResult<
  Settings,
  Error,
  Partial<Settings>
> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: Partial<Settings>) => getIpc().settingsUpdate(patch),
    onSuccess: (settings, patch) => {
      qc.setQueryData(queryKeys.settings, settings);
      void qc.invalidateQueries({ queryKey: queryKeys.serverStatus });
      if (patch.upstreamBase !== undefined) {
        void qc.invalidateQueries({ queryKey: queryKeys.models });
      }
    },
  });
}

// --- logs ------------------------------------------------------------------

/**
 * `refreshToken` participates in the cache key but is deliberately NOT sent to
 * the backend. Bumping it is how the Logs screen takes a fresh snapshot
 * without polluting the command payload with a field the contract has no
 * knowledge of.
 */
export function useLogs(
  args: LogsListArgs,
  refreshToken = 0,
): UseQueryResult<LogsListResult> {
  return useQuery({
    queryKey: queryKeys.logs(args, refreshToken),
    queryFn: () => getIpc().logsList(args),
    placeholderData: (prev) => prev,
  });
}

// --- usage -----------------------------------------------------------------

export function useUsageSummary(
  args: UsageSummaryArgs,
  refreshToken = 0,
): UseQueryResult<UsageSummary> {
  return useQuery({
    queryKey: queryKeys.usage(args, refreshToken),
    queryFn: () => getIpc().usageSummary(args),
    placeholderData: (prev) => prev,
  });
}

// --- verification history ---------------------------------------------------

export function useProbeHistory(
  query: ProbeHistoryQuery,
): UseQueryResult<ProbeHistoryPage> {
  return useQuery({
    queryKey: queryKeys.probeHistory(query),
    queryFn: () => getIpc().testerHistoryQuery(query),
    placeholderData: (prev) => prev,
  });
}

export function useProbeRunDetail(
  id: string | null,
): UseQueryResult<ProbeRunDetail | null> {
  return useQuery({
    queryKey: queryKeys.probeRunDetail(id),
    queryFn: () => (id ? getIpc().testerHistoryGet({ id }) : null),
    enabled: id !== null,
    // A recorded run never changes except for its pin.
    staleTime: 60_000,
  });
}

/** Refetch every history list and detail (after a run, pin, delete…). */
export function useInvalidateProbeHistory(): () => Promise<void> {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: queryKeys.probeHistoryAll });
}

export function useSetProbeRunPinned(): UseMutationResult<
  { ok: boolean },
  Error,
  { id: string; pinned: boolean }
> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input) => getIpc().testerHistorySetPinned(input),
    onSettled: () =>
      qc.invalidateQueries({ queryKey: queryKeys.probeHistoryAll }),
  });
}

export function useDeleteProbeRun(): UseMutationResult<
  { ok: true },
  Error,
  string
> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id) => getIpc().testerHistoryDelete({ id }),
    onSettled: () =>
      qc.invalidateQueries({ queryKey: queryKeys.probeHistoryAll }),
  });
}

export function useClearProbeHistory(): UseMutationResult<
  { deleted: number },
  Error,
  { includePinned: boolean }
> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input) => getIpc().testerHistoryClear(input),
    onSettled: () =>
      qc.invalidateQueries({ queryKey: queryKeys.probeHistoryAll }),
  });
}

/**
 * Copy text through the Rust clipboard (same path as the Lab report copy).
 * Only ever pass text that is already safe to share — no plaintext keys.
 */
export function copyTextViaBackend(text: string): Promise<{ ok: true }> {
  return getIpc().testerCopyReport({
    reportMasked: text,
    reportTemplateWithKeyPlaceholder: null,
    includeFullKey: false,
    auth: { kind: 'none' },
  });
}
