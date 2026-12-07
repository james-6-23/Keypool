import {
  createContext,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type {
  ErrorKindFilter,
  KeyProvider,
  ProbeRunSummary,
} from '@/lib/ipc/types';
import type { KeyListView, KeyProviderFilter } from '@/lib/keyListView';
import { getUiPreferences } from '@/lib/preferences';

export type ScreenId =
  'dashboard' | 'keys' | 'lab' | 'history' | 'logs' | 'usage' | 'settings';
export type UsageRangeId = '1h' | '24h' | '7d' | '30d';

export type PendingLabAction =
  | { kind: 'consumeClipboard' }
  | { kind: 'pasteText'; text: string }
  /** Re-open a recorded run in the Lab with its models pre-selected. */
  | { kind: 'loadHistoryRun'; run: ProbeRunSummary; models: string[] };

export interface LabSessionStatus {
  hasSession: boolean;
  isProbing: boolean;
  progress: { completed: number; total: number } | null;
}

export interface KeysFilterState {
  search: string;
  view: KeyListView;
  currency: string;
  sortKey:
    | 'default'
    | 'label'
    | 'status'
    | 'creditsRemaining'
    | 'creditsUsed'
    | 'claude'
    | 'requests'
    | 'lastUsed';
  sortDir: 'asc' | 'desc';
}

export interface LogsFilterState {
  endpoint: string;
  errorKind: ErrorKindFilter | 'all';
  onlyErrors: boolean;
  keyId: string | null;
  model: string | null;
  search: string;
}

export interface UnsavedNavPrompt {
  target: ScreenId;
  onConfirm: () => void;
}

/**
 * Workbench UI state lives in a tiny external store rather than one big
 * context value. A single context meant every keystroke in a filter box and
 * every Endpoint Lab probe tick re-rendered every consumer (sidebar, TopBar,
 * command palette, all screens). Consumers now subscribe to exactly the slice
 * they read via `useWorkbench('screen', 'labStatus')` or
 * `useWorkbenchSelector(s => s.labStatus.isProbing)`; actions are stable for
 * the lifetime of the provider and never cause a re-render on their own.
 */
export interface WorkbenchState {
  screen: ScreenId;
  providerScope: KeyProviderFilter;

  // Persistent per-screen filters (survive navigation)
  keysFilter: KeysFilterState;
  logsFilter: LogsFilterState;
  usageRange: UsageRangeId;

  // Inspector & overlays
  inspectedKeyId: string | null;
  importDialogOpen: boolean;
  importDialogProvider: KeyProvider;
  commandPaletteOpen: boolean;
  // Set by the TopBar "+" next to the pool switcher. KeysScreen owns the
  // custom-pool dialog, opens it and clears the flag.
  newPoolRequested: boolean;

  // Endpoint Lab coordination (TopBar / Popover / CommandPalette -> Lab)
  pendingLabAction: PendingLabAction | null;
  labHistoryOpen: boolean;
  labResetNonce: number;
  labStatus: LabSessionStatus;

  // Verification history: the run to select when the screen opens.
  historyFocusRunId: string | null;

  // Settings unsaved-changes guard
  unsavedPrompt: UnsavedNavPrompt | null;
}

type SetStateAction<T> = T | ((prev: T) => T);
type Dispatch<T> = (action: SetStateAction<T>) => void;

export interface WorkbenchActions {
  navigate: (next: ScreenId) => void;
  setProviderScope: (next: KeyProviderFilter) => void;
  setKeysFilter: Dispatch<KeysFilterState>;
  setLogsFilter: Dispatch<LogsFilterState>;
  setUsageRange: (next: UsageRangeId) => void;

  setInspectedKeyId: (id: string | null) => void;
  openImportDialog: (provider?: KeyProvider) => void;
  closeImportDialog: () => void;
  setCommandPaletteOpen: Dispatch<boolean>;
  requestNewPool: () => void;
  clearNewPoolRequest: () => void;

  // Cross-screen drill-down helpers
  openKeysWithView: (view: KeyListView, provider?: KeyProviderFilter) => void;
  openKeyInspector: (keyId: string, provider?: KeyProvider) => void;
  openLogsForKey: (keyId: string, provider?: KeyProvider) => void;
  openLogsForModel: (model: string, provider?: KeyProviderFilter) => void;
  openLogsWithErrors: (errorKind?: ErrorKindFilter) => void;

  setPendingLabAction: (action: PendingLabAction | null) => void;
  openLabWithAction: (action: PendingLabAction) => void;
  setLabHistoryOpen: Dispatch<boolean>;
  triggerLabReset: () => void;
  setLabStatus: Dispatch<LabSessionStatus>;
  openHistoryRun: (runId: string | null) => void;
  setHistoryFocusRunId: (runId: string | null) => void;

  registerDirtyGuard: (isDirtyFn: () => boolean) => () => void;
  dismissUnsavedPrompt: () => void;
}

export type WorkbenchContextValue = WorkbenchState & WorkbenchActions;

const DEFAULT_KEYS_FILTER: KeysFilterState = {
  search: '',
  view: 'all',
  currency: 'all',
  sortKey: 'default',
  sortDir: 'desc',
};

const DEFAULT_LOGS_FILTER: LogsFilterState = {
  endpoint: 'all',
  errorKind: 'all',
  onlyErrors: false,
  keyId: null,
  model: null,
  search: '',
};

const INITIAL_STATE: WorkbenchState = {
  screen: 'dashboard',
  providerScope: 'all',
  keysFilter: DEFAULT_KEYS_FILTER,
  logsFilter: DEFAULT_LOGS_FILTER,
  usageRange: '24h',
  inspectedKeyId: null,
  importDialogOpen: false,
  importDialogProvider: 'openRouter',
  commandPaletteOpen: false,
  newPoolRequested: false,
  pendingLabAction: null,
  labHistoryOpen: false,
  labResetNonce: 0,
  labStatus: { hasSession: false, isProbing: false, progress: null },
  historyFocusRunId: null,
  unsavedPrompt: null,
};

export interface WorkbenchStore {
  getState: () => WorkbenchState;
  subscribe: (listener: () => void) => () => void;
  actions: WorkbenchActions;
}

function resolve<T>(action: SetStateAction<T>, prev: T): T {
  return typeof action === 'function' ? (action as (p: T) => T)(prev) : action;
}

export function createWorkbenchStore(
  initial: Partial<WorkbenchState> = {},
): WorkbenchStore {
  let state: WorkbenchState = {
    ...INITIAL_STATE,
    screen: initial.screen ?? getUiPreferences().defaultScreen,
    ...initial,
  };
  const listeners = new Set<() => void>();
  let dirtyGuard: (() => boolean) | null = null;

  const getState = () => state;
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const setState = (patch: Partial<WorkbenchState>) => {
    let changed = false;
    for (const key of Object.keys(patch) as Array<keyof WorkbenchState>) {
      if (!Object.is(state[key], patch[key])) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  const dispatcher =
    <K extends keyof WorkbenchState>(key: K): Dispatch<WorkbenchState[K]> =>
    (action) => {
      setState({
        [key]: resolve(action, state[key]),
      } as Partial<WorkbenchState>);
    };

  const navigateWithGuard = (next: ScreenId, afterNavigate?: () => void) => {
    if (next !== state.screen && dirtyGuard?.()) {
      setState({
        unsavedPrompt: {
          target: next,
          onConfirm: () => {
            dirtyGuard = null;
            setState({ unsavedPrompt: null, screen: next });
            afterNavigate?.();
          },
        },
      });
      return;
    }
    setState({ screen: next });
    afterNavigate?.();
  };

  const actions: WorkbenchActions = {
    navigate: (next) => navigateWithGuard(next),
    setProviderScope: (providerScope) => setState({ providerScope }),
    setKeysFilter: dispatcher('keysFilter'),
    setLogsFilter: dispatcher('logsFilter'),
    setUsageRange: (usageRange) => setState({ usageRange }),
    setInspectedKeyId: (inspectedKeyId) => setState({ inspectedKeyId }),
    openImportDialog: (provider) => {
      const importDialogProvider: KeyProvider =
        provider ??
        (state.providerScope === 'all' ? 'openRouter' : state.providerScope);
      setState({ importDialogProvider, importDialogOpen: true });
    },
    closeImportDialog: () => setState({ importDialogOpen: false }),
    setCommandPaletteOpen: dispatcher('commandPaletteOpen'),
    openKeysWithView: (view, provider) => {
      navigateWithGuard('keys', () => {
        if (provider !== undefined) {
          setState({ providerScope: provider });
        } else if (
          view === 'claudeAvailable' ||
          view === 'claudeRoutable' ||
          view === 'claudeNeedsCheck'
        ) {
          setState({ providerScope: 'openRouter' });
        }
        setState({ keysFilter: { ...state.keysFilter, view } });
      });
    },
    openKeyInspector: (keyId, provider) => {
      navigateWithGuard('keys', () => {
        if (
          provider !== undefined &&
          state.providerScope !== 'all' &&
          state.providerScope !== provider
        ) {
          setState({ providerScope: provider });
        }
        setState({ inspectedKeyId: keyId });
      });
    },
    openLogsForKey: (keyId, provider) => {
      navigateWithGuard('logs', () => {
        if (provider !== undefined) setState({ providerScope: provider });
        setState({ logsFilter: { ...DEFAULT_LOGS_FILTER, keyId } });
      });
    },
    openLogsForModel: (model, provider) => {
      navigateWithGuard('logs', () => {
        if (provider !== undefined) setState({ providerScope: provider });
        setState({ logsFilter: { ...DEFAULT_LOGS_FILTER, model } });
      });
    },
    openLogsWithErrors: (errorKind) => {
      navigateWithGuard('logs', () => {
        setState({
          logsFilter: {
            ...DEFAULT_LOGS_FILTER,
            errorKind: errorKind ?? 'all',
            onlyErrors: errorKind === undefined,
          },
        });
      });
    },
    setPendingLabAction: (pendingLabAction) => setState({ pendingLabAction }),
    openLabWithAction: (action) => {
      navigateWithGuard('lab', () => {
        setState({ pendingLabAction: action });
      });
    },
    setLabHistoryOpen: dispatcher('labHistoryOpen'),
    triggerLabReset: () => setState({ labResetNonce: state.labResetNonce + 1 }),
    requestNewPool: () => {
      navigateWithGuard('keys', () => setState({ newPoolRequested: true }));
    },
    clearNewPoolRequest: () => setState({ newPoolRequested: false }),
    setLabStatus: dispatcher('labStatus'),
    openHistoryRun: (runId) => {
      navigateWithGuard('history', () => {
        setState({ historyFocusRunId: runId, labHistoryOpen: false });
      });
    },
    setHistoryFocusRunId: (historyFocusRunId) =>
      setState({ historyFocusRunId }),
    registerDirtyGuard: (isDirtyFn) => {
      dirtyGuard = isDirtyFn;
      return () => {
        if (dirtyGuard === isDirtyFn) dirtyGuard = null;
      };
    },
    dismissUnsavedPrompt: () => setState({ unsavedPrompt: null }),
  };

  return { getState, subscribe, actions };
}

const WorkbenchContext = createContext<WorkbenchStore | null>(null);

export function WorkbenchProvider({
  children,
  store: externalStore,
}: {
  children: ReactNode;
  /** Optional pre-built store, for tests. */
  store?: WorkbenchStore;
}) {
  const [store] = useState(() => externalStore ?? createWorkbenchStore());
  return (
    <WorkbenchContext.Provider value={store}>
      {children}
    </WorkbenchContext.Provider>
  );
}

function useWorkbenchStore(): WorkbenchStore {
  const store = useContext(WorkbenchContext);
  if (!store) {
    throw new Error('useWorkbench must be used inside WorkbenchProvider');
  }
  return store;
}

/** Stable action callbacks. Never re-renders the caller. */
export function useWorkbenchActions(): WorkbenchActions {
  return useWorkbenchStore().actions;
}

/**
 * Subscribe to a derived slice of workbench state. The caller re-renders only
 * when `isEqual(previous, next)` is false (default `Object.is`), so selectors
 * may safely build new objects as long as they pass a structural comparator.
 */
export function useWorkbenchSelector<T>(
  selector: (state: WorkbenchState) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const store = useWorkbenchStore();
  const lastRef = useRef<{ value: T } | null>(null);
  const getSnapshot = () => {
    const next = selector(store.getState());
    const last = lastRef.current;
    if (last !== null && isEqual(last.value, next)) return last.value;
    lastRef.current = { value: next };
    return next;
  };
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}

function shallowEqualPick(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.is(a[key], b[key]));
}

/**
 * Stable actions plus the named state fields.
 *
 *   const wb = useWorkbench('screen', 'labStatus');
 *   wb.navigate('keys');   // actions are always present
 *   wb.screen;             // only the picked fields are present
 *
 * With no arguments every field is subscribed to (the legacy behaviour) —
 * prefer naming the fields so unrelated updates do not re-render the caller.
 */
export function useWorkbench(): WorkbenchContextValue;
export function useWorkbench<K extends keyof WorkbenchState>(
  ...keys: K[]
): WorkbenchActions & Pick<WorkbenchState, K>;
export function useWorkbench<K extends keyof WorkbenchState>(
  ...keys: K[]
): WorkbenchActions & Pick<WorkbenchState, K> {
  const store = useWorkbenchStore();
  const picked = useWorkbenchSelector(
    (state) => {
      if (keys.length === 0) return state as Pick<WorkbenchState, K>;
      const out = {} as Pick<WorkbenchState, K>;
      for (const key of keys) out[key] = state[key];
      return out;
    },
    (a, b) =>
      shallowEqualPick(
        a as unknown as Record<string, unknown>,
        b as unknown as Record<string, unknown>,
      ),
  );
  return useMemo(
    () => ({ ...store.actions, ...picked }),
    [store.actions, picked],
  );
}
