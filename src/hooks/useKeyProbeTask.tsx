import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { toast } from 'sonner';
import { useTranslation } from '@/lib/i18n';
import type { ApiKey } from '@/lib/ipc';
import { useKeys, useProbeKeys } from './useIpc';

export type ProbeSource = 'all' | 'selection' | 'row';

export interface KeyProbeRun {
  source: ProbeSource;
  targetIds: readonly string[];
  pendingIds: ReadonlySet<string>;
  model?: string;
}

interface InternalProbeRun extends KeyProbeRun {
  id: number;
  /** The key objects as they were when the run started (cache objects are replaced, never mutated). */
  completionSnapshots: ReadonlyMap<string, ApiKey>;
}

interface KeyProbeProgress {
  completed: number;
  total: number;
}

interface KeyProbeTaskContextValue {
  run: KeyProbeRun | null;
  progress: KeyProbeProgress | null;
  isBusy: boolean;
  runProbe: (ids: string[], source: ProbeSource, model?: string) => void;
}

const KeyProbeTaskContext = createContext<KeyProbeTaskContextValue | null>(
  null,
);

function shallowEqualRecord(
  a: Record<string, number>,
  b: Record<string, number>,
): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((k) => Object.is(a[k], b[k]));
}

/**
 * Has a probe visibly completed for this key since `before` was captured?
 * Field-wise and allocation-free (this runs for every pending key on every
 * batched `key:updated` flush); unchanged objects short-circuit on identity.
 */
export function probeCompletionChanged(before: ApiKey, after: ApiKey): boolean {
  if (before === after) return false;
  if (after.provider === 'openRouter') {
    const beforeLatest = before.modelProbes?.[0];
    const afterLatest = after.modelProbes?.[0];
    return (
      before.claudeUsable !== after.claudeUsable ||
      before.claudeError !== after.claudeError ||
      before.claudeCheckedAt !== after.claudeCheckedAt ||
      before.claudeModel !== after.claudeModel ||
      (before.modelProbes?.length ?? 0) !== (after.modelProbes?.length ?? 0) ||
      beforeLatest?.model !== afterLatest?.model ||
      beforeLatest?.checkedAt !== afterLatest?.checkedAt ||
      beforeLatest?.usable !== afterLatest?.usable
    );
  }
  return (
    before.status !== after.status ||
    before.cooldownUntil !== after.cooldownUntil ||
    before.consecutiveFailures !== after.consecutiveFailures ||
    before.lastError !== after.lastError ||
    before.creditsRemaining !== after.creditsRemaining ||
    before.creditsCurrency !== after.creditsCurrency ||
    before.creditsCheckedAt !== after.creditsCheckedAt ||
    before.creditsError !== after.creditsError ||
    before.creditsAttemptedAt !== after.creditsAttemptedAt ||
    !shallowEqualRecord(
      before.creditsByCurrency ?? {},
      after.creditsByCurrency ?? {},
    )
  );
}

/**
 * Owns the single manual-probe task above individual screens.
 *
 * KeysScreen is conditionally mounted by App, so keeping this state inside the
 * screen loses progress whenever the user checks Settings or Dashboard. The
 * provider stays mounted for the lifetime of the app and folds per-key backend
 * events from the shared query cache into one persistent task.
 */
export function KeyProbeTaskProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const keys = useKeys();
  const { mutate: mutateProbe, isPending: probePending } = useProbeKeys();
  const [internalRun, setInternalRun] = useState<InternalProbeRun | null>(null);
  const runRef = useRef<InternalProbeRun | null>(null);
  const nextRunId = useRef(0);

  useEffect(() => {
    const activeRun = runRef.current;
    if (activeRun === null || keys.data === undefined) return;

    let pendingIds: Set<string> | null = null;
    for (const key of keys.data) {
      if (!activeRun.pendingIds.has(key.id)) continue;
      const before = activeRun.completionSnapshots.get(key.id);
      if (before !== undefined && probeCompletionChanged(before, key)) {
        pendingIds ??= new Set(activeRun.pendingIds);
        pendingIds.delete(key.id);
      }
    }

    if (pendingIds === null) return;
    const nextRun: InternalProbeRun = { ...activeRun, pendingIds };
    runRef.current = nextRun;
    setInternalRun(nextRun);
  }, [keys.data]);

  const runProbe = useCallback(
    (ids: string[], source: ProbeSource, model?: string) => {
      const targetIds = [...new Set(ids)];
      // Ref-based gating also blocks a second rapid click before React has
      // painted the disabled controls.
      if (targetIds.length === 0 || runRef.current !== null) return;

      const targetIdSet = new Set(targetIds);
      const completionSnapshots = new Map(
        (keys.data ?? [])
          .filter((key) => targetIdSet.has(key.id))
          .map((key) => [key.id, key] as const),
      );
      const trimmedModel = model?.trim() || undefined;
      const run: InternalProbeRun = {
        id: ++nextRunId.current,
        source,
        targetIds,
        pendingIds: targetIdSet,
        model: trimmedModel,
        completionSnapshots,
      };
      runRef.current = run;
      setInternalRun(run);

      mutateProbe(
        trimmedModel ? { ids: targetIds, model: trimmedModel } : targetIds,
        {
          onSuccess: (updated) => {
            const active = updated.filter(
              (key) => key.status === 'active',
            ).length;
            if (trimmedModel) {
              const usable = updated.filter((key) =>
                key.modelProbes?.some(
                  (p) => p.model === trimmedModel && p.usable,
                ),
              ).length;
              toast.success(
                t('keys.toast.probed', { count: updated.length }),
                {
                  description: t('keys.toast.probedModelHint', {
                    active,
                    usable,
                    model: trimmedModel,
                  }),
                },
              );
            } else {
              const usable = updated.filter(
                (key) =>
                  key.modelProbes?.[0]?.usable === true ||
                  key.claudeUsable === true,
              ).length;
              toast.success(
                t('keys.toast.probed', { count: updated.length }),
                {
                  description: t('keys.toast.probedHint', {
                    active,
                    claude: usable,
                  }),
                },
              );
            }
          },
          onError: (error: Error) =>
          toast.error(t('keys.toast.probeFailed'), {
            description: error.message,
          }),
        onSettled: () => {
          if (runRef.current?.id !== run.id) return;
          runRef.current = null;
          setInternalRun(null);
        },
      });
    },
    [keys.data, mutateProbe, t],
  );

  const value = useMemo<KeyProbeTaskContextValue>(() => {
    const progress =
      internalRun === null
        ? null
        : {
            completed:
              internalRun.targetIds.length - internalRun.pendingIds.size,
            total: internalRun.targetIds.length,
          };
    return {
      run: internalRun,
      progress,
      isBusy: internalRun !== null || probePending,
      runProbe,
    };
  }, [internalRun, probePending, runProbe]);

  return (
    <KeyProbeTaskContext.Provider value={value}>
      {children}
    </KeyProbeTaskContext.Provider>
  );
}

export function useKeyProbeTask(): KeyProbeTaskContextValue {
  const value = useContext(KeyProbeTaskContext);
  if (value === null) {
    throw new Error('useKeyProbeTask must be used inside KeyProbeTaskProvider');
  }
  return value;
}
