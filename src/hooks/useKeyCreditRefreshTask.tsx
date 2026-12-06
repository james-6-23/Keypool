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
import { useKeys, useRefreshKeyCredits } from './useIpc';

export type CreditRefreshSource = 'all' | 'selection' | 'row';

export interface KeyCreditRefreshRun {
  id: number;
  source: CreditRefreshSource;
  targetIds: readonly string[];
  pendingIds: ReadonlySet<string>;
}

interface InternalCreditRefreshRun extends KeyCreditRefreshRun {
  /** Key objects at run start (cache objects are replaced, never mutated). */
  creditSnapshots: ReadonlyMap<string, ApiKey>;
}

interface KeyCreditRefreshProgress {
  completed: number;
  total: number;
}

interface KeyCreditRefreshTaskContextValue {
  /** The most actionable active run (a batch takes precedence over a row). */
  run: KeyCreditRefreshRun | null;
  /** Every active run, retained so individual rows can keep their own spinner. */
  runs: readonly KeyCreditRefreshRun[];
  pendingIds: ReadonlySet<string>;
  progress: KeyCreditRefreshProgress | null;
  isBusy: boolean;
  refreshCredits: (ids: string[], source: CreditRefreshSource) => void;
}

const KeyCreditRefreshTaskContext =
  createContext<KeyCreditRefreshTaskContextValue | null>(null);

/** Field-wise, allocation-free; unchanged cache objects short-circuit on identity. */
function creditsChanged(before: ApiKey, after: ApiKey): boolean {
  if (before === after) return false;
  return (
    before.creditsRemaining !== after.creditsRemaining ||
    before.creditsUsed !== after.creditsUsed ||
    before.creditsTotal !== after.creditsTotal ||
    before.creditsCheckedAt !== after.creditsCheckedAt ||
    before.creditsError !== after.creditsError ||
    before.creditsAttemptedAt !== after.creditsAttemptedAt
  );
}

/**
 * Keeps credit-refresh work alive above KeysScreen.
 *
 * A quota refresh can take a while and the backend emits a full `key:updated`
 * event for every finished key. Holding the work here lets the app show one
 * truthful task progress indicator even after the user switches screens, while
 * still retaining a spinner only on the rows that were actually requested.
 */
export function KeyCreditRefreshTaskProvider({
  children,
}: {
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const keys = useKeys();
  const { mutateAsync: mutateRefreshCredits } = useRefreshKeyCredits();
  const [internalRuns, setInternalRuns] = useState<
    readonly InternalCreditRefreshRun[]
  >([]);
  const runsRef = useRef(new Map<number, InternalCreditRefreshRun>());
  const nextRunId = useRef(0);

  const syncRuns = useCallback(() => {
    setInternalRuns([...runsRef.current.values()]);
  }, []);

  useEffect(() => {
    if (keys.data === undefined || runsRef.current.size === 0) return;

    let changed = false;
    for (const [runId, activeRun] of runsRef.current) {
      let pendingIds: Set<string> | null = null;
      for (const key of keys.data) {
        if (!activeRun.pendingIds.has(key.id)) continue;
        const before = activeRun.creditSnapshots.get(key.id);
        if (before !== undefined && creditsChanged(before, key)) {
          pendingIds ??= new Set(activeRun.pendingIds);
          pendingIds.delete(key.id);
        }
      }
      if (pendingIds !== null) {
        changed = true;
        runsRef.current.set(runId, { ...activeRun, pendingIds });
      }
    }

    if (changed) syncRuns();
  }, [keys.data, syncRuns]);

  const refreshCredits = useCallback(
    (ids: string[], source: CreditRefreshSource) => {
      const activeRuns = [...runsRef.current.values()];
      const alreadyPending = new Set(
        activeRuns.flatMap((run) => [...run.pendingIds]),
      );
      const targetIds = [...new Set(ids)].filter(
        (id) => !alreadyPending.has(id),
      );
      if (targetIds.length === 0) return;

      // Keep batch actions serialized. Independent row actions remain allowed
      // so refreshing one key never turns unrelated rows into "refreshing".
      const hasBatch = activeRuns.some((run) => run.source !== 'row');
      if (source !== 'row' ? activeRuns.length > 0 : hasBatch) return;

      const targetIdSet = new Set(targetIds);
      const creditSnapshots = new Map(
        (keys.data ?? [])
          .filter((key) => targetIdSet.has(key.id))
          .map((key) => [key.id, key] as const),
      );
      const run: InternalCreditRefreshRun = {
        id: ++nextRunId.current,
        source,
        targetIds,
        pendingIds: targetIdSet,
        creditSnapshots,
      };
      runsRef.current.set(run.id, run);
      syncRuns();

      void mutateRefreshCredits(targetIds)
        .then((updated) => {
          const failed =
            updated.filter((key) => key.creditsError !== null).length +
            Math.max(0, targetIds.length - updated.length);

          if (source === 'row') {
            const result = updated[0];
            if (result === undefined || result.creditsError !== null) {
              toast.error(t('keys.toast.creditsRefreshFailed'), {
                description: result?.creditsError ?? undefined,
              });
              return;
            }
            toast.success(t('keys.toast.creditsRefreshed'));
            return;
          }

          if (failed === 0) {
            toast.success(
              t('keys.toast.creditsBatchRefreshed', {
                count: updated.length,
              }),
            );
          } else {
            toast.warning(t('keys.toast.creditsBatchPartial'), {
              description: t('keys.toast.creditsBatchPartialHint', {
                success: targetIds.length - failed,
                failed,
              }),
            });
          }
        })
        .catch((error: unknown) => {
          toast.error(t('keys.toast.creditsRefreshFailed'), {
            description: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          if (!runsRef.current.delete(run.id)) return;
          syncRuns();
        });
    },
    [keys.data, mutateRefreshCredits, syncRuns, t],
  );

  const value = useMemo<KeyCreditRefreshTaskContextValue>(() => {
    const pendingIds = new Set<string>();
    for (const run of internalRuns) {
      for (const id of run.pendingIds) pendingIds.add(id);
    }

    const total = internalRuns.reduce(
      (sum, run) => sum + run.targetIds.length,
      0,
    );
    const pending = pendingIds.size;
    const run =
      internalRuns.find((candidate) => candidate.source !== 'row') ??
      internalRuns[0] ??
      null;

    return {
      run,
      runs: internalRuns,
      pendingIds,
      progress:
        total === 0
          ? null
          : {
              completed: total - pending,
              total,
            },
      isBusy: internalRuns.length > 0,
      refreshCredits,
    };
  }, [internalRuns, refreshCredits]);

  return (
    <KeyCreditRefreshTaskContext.Provider value={value}>
      {children}
    </KeyCreditRefreshTaskContext.Provider>
  );
}

export function useKeyCreditRefreshTask(): KeyCreditRefreshTaskContextValue {
  const value = useContext(KeyCreditRefreshTaskContext);
  if (value === null) {
    throw new Error(
      'useKeyCreditRefreshTask must be used inside KeyCreditRefreshTaskProvider',
    );
  }
  return value;
}
