import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { ErrorKindFilter, KeyProvider } from '@/lib/ipc/types';
import type { KeyListView, KeyProviderFilter } from '@/lib/keyListView';

export type ScreenId =
  | 'dashboard'
  | 'keys'
  | 'lab'
  | 'logs'
  | 'usage'
  | 'settings';
export type UsageRangeId = '1h' | '24h' | '7d' | '30d';

export type PendingLabAction =
  | { kind: 'consumeClipboard' }
  | { kind: 'pasteText'; text: string };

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

interface WorkbenchContextValue {
  screen: ScreenId;
  navigate: (next: ScreenId) => void;
  providerScope: KeyProviderFilter;
  setProviderScope: (next: KeyProviderFilter) => void;

  // Persistent per-screen filters (survive navigation)
  keysFilter: KeysFilterState;
  setKeysFilter: React.Dispatch<React.SetStateAction<KeysFilterState>>;
  logsFilter: LogsFilterState;
  setLogsFilter: React.Dispatch<React.SetStateAction<LogsFilterState>>;
  usageRange: UsageRangeId;
  setUsageRange: (next: UsageRangeId) => void;

  // Inspector & overlays
  inspectedKeyId: string | null;
  setInspectedKeyId: (id: string | null) => void;
  importDialogOpen: boolean;
  importDialogProvider: KeyProvider;
  openImportDialog: (provider?: KeyProvider) => void;
  closeImportDialog: () => void;
  commandPaletteOpen: boolean;
  setCommandPaletteOpen: React.Dispatch<React.SetStateAction<boolean>>;

  // Cross-screen drill-down helpers
  openKeysWithView: (view: KeyListView, provider?: KeyProviderFilter) => void;
  openKeyInspector: (keyId: string, provider?: KeyProvider) => void;
  openLogsForKey: (keyId: string, provider?: KeyProvider) => void;
  openLogsForModel: (model: string, provider?: KeyProviderFilter) => void;
  openLogsWithErrors: (errorKind?: ErrorKindFilter) => void;

  // Endpoint Lab coordination (TopBar / Popover / CommandPalette -> Lab)
  pendingLabAction: PendingLabAction | null;
  setPendingLabAction: (action: PendingLabAction | null) => void;
  openLabWithAction: (action: PendingLabAction) => void;
  labHistoryOpen: boolean;
  setLabHistoryOpen: React.Dispatch<React.SetStateAction<boolean>>;
  labResetNonce: number;
  triggerLabReset: () => void;
  labStatus: LabSessionStatus;
  setLabStatus: React.Dispatch<React.SetStateAction<LabSessionStatus>>;

  // Settings unsaved-changes guard
  registerDirtyGuard: (isDirtyFn: () => boolean) => () => void;
  unsavedPrompt: UnsavedNavPrompt | null;
  dismissUnsavedPrompt: () => void;
}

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

const WorkbenchContext = createContext<WorkbenchContextValue | null>(null);

export function WorkbenchProvider({ children }: { children: ReactNode }) {
  const [screen, setScreen] = useState<ScreenId>('dashboard');
  const [providerScope, setProviderScope] = useState<KeyProviderFilter>('all');
  const [keysFilter, setKeysFilter] =
    useState<KeysFilterState>(DEFAULT_KEYS_FILTER);
  const [logsFilter, setLogsFilter] =
    useState<LogsFilterState>(DEFAULT_LOGS_FILTER);
  const [usageRange, setUsageRange] = useState<UsageRangeId>('24h');

  const [inspectedKeyId, setInspectedKeyId] = useState<string | null>(null);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [importDialogProvider, setImportDialogProvider] =
    useState<KeyProvider>('openRouter');
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [pendingLabAction, setPendingLabAction] =
    useState<PendingLabAction | null>(null);
  const [labHistoryOpen, setLabHistoryOpen] = useState(false);
  const [labResetNonce, setLabResetNonce] = useState(0);
  const [labStatus, setLabStatus] = useState<LabSessionStatus>({
    hasSession: false,
    isProbing: false,
    progress: null,
  });

  const dirtyGuardRef = useRef<(() => boolean) | null>(null);
  const [unsavedPrompt, setUnsavedPrompt] = useState<UnsavedNavPrompt | null>(
    null,
  );

  const registerDirtyGuard = useCallback((isDirtyFn: () => boolean) => {
    dirtyGuardRef.current = isDirtyFn;
    return () => {
      if (dirtyGuardRef.current === isDirtyFn) {
        dirtyGuardRef.current = null;
      }
    };
  }, []);

  const navigateWithGuard = useCallback(
    (next: ScreenId, afterNavigate?: () => void) => {
      if (next !== screen && dirtyGuardRef.current?.()) {
        setUnsavedPrompt({
          target: next,
          onConfirm: () => {
            dirtyGuardRef.current = null;
            setUnsavedPrompt(null);
            setScreen(next);
            afterNavigate?.();
          },
        });
        return;
      }
      setScreen(next);
      afterNavigate?.();
    },
    [screen],
  );

  const navigate = useCallback(
    (next: ScreenId) => {
      navigateWithGuard(next);
    },
    [navigateWithGuard],
  );

  const openImportDialog = useCallback(
    (provider?: KeyProvider) => {
      const targetProvider: KeyProvider =
        provider ?? (providerScope === 'deepSeek' ? 'deepSeek' : 'openRouter');
      setImportDialogProvider(targetProvider);
      setImportDialogOpen(true);
    },
    [providerScope],
  );

  const closeImportDialog = useCallback(() => {
    setImportDialogOpen(false);
  }, []);

  const openKeysWithView = useCallback(
    (view: KeyListView, provider?: KeyProviderFilter) => {
      navigateWithGuard('keys', () => {
        if (provider !== undefined) {
          setProviderScope(provider);
        } else if (
          view === 'claudeAvailable' ||
          view === 'claudeRoutable' ||
          view === 'claudeNeedsCheck'
        ) {
          setProviderScope('openRouter');
        }
        setKeysFilter((prev) => ({ ...prev, view }));
      });
    },
    [navigateWithGuard],
  );

  const openKeyInspector = useCallback(
    (keyId: string, provider?: KeyProvider) => {
      navigateWithGuard('keys', () => {
        if (
          provider !== undefined &&
          providerScope !== 'all' &&
          providerScope !== provider
        ) {
          setProviderScope(provider);
        }
        setInspectedKeyId(keyId);
      });
    },
    [navigateWithGuard, providerScope],
  );

  const openLogsForKey = useCallback(
    (keyId: string, provider?: KeyProvider) => {
      navigateWithGuard('logs', () => {
        if (provider !== undefined) setProviderScope(provider);
        setLogsFilter({
          ...DEFAULT_LOGS_FILTER,
          keyId,
        });
      });
    },
    [navigateWithGuard],
  );

  const openLogsForModel = useCallback(
    (model: string, provider?: KeyProviderFilter) => {
      navigateWithGuard('logs', () => {
        if (provider !== undefined) setProviderScope(provider);
        setLogsFilter({
          ...DEFAULT_LOGS_FILTER,
          model,
        });
      });
    },
    [navigateWithGuard],
  );

  const openLogsWithErrors = useCallback(
    (errorKind?: ErrorKindFilter) => {
      navigateWithGuard('logs', () => {
        setLogsFilter({
          ...DEFAULT_LOGS_FILTER,
          errorKind: errorKind ?? 'all',
          onlyErrors: errorKind === undefined,
        });
      });
    },
    [navigateWithGuard],
  );

  const dismissUnsavedPrompt = useCallback(() => {
    setUnsavedPrompt(null);
  }, []);

  const openLabWithAction = useCallback(
    (action: PendingLabAction) => {
      navigateWithGuard('lab', () => {
        setPendingLabAction(action);
      });
    },
    [navigateWithGuard],
  );

  const triggerLabReset = useCallback(() => {
    setLabResetNonce((n) => n + 1);
  }, []);

  const value = useMemo<WorkbenchContextValue>(
    () => ({
      screen,
      navigate,
      providerScope,
      setProviderScope,
      keysFilter,
      setKeysFilter,
      logsFilter,
      setLogsFilter,
      usageRange,
      setUsageRange,
      inspectedKeyId,
      setInspectedKeyId,
      importDialogOpen,
      importDialogProvider,
      openImportDialog,
      closeImportDialog,
      commandPaletteOpen,
      setCommandPaletteOpen,
      openKeysWithView,
      openKeyInspector,
      openLogsForKey,
      openLogsForModel,
      openLogsWithErrors,
      pendingLabAction,
      setPendingLabAction,
      openLabWithAction,
      labHistoryOpen,
      setLabHistoryOpen,
      labResetNonce,
      triggerLabReset,
      labStatus,
      setLabStatus,
      registerDirtyGuard,
      unsavedPrompt,
      dismissUnsavedPrompt,
    }),
    [
      screen,
      navigate,
      providerScope,
      keysFilter,
      logsFilter,
      usageRange,
      inspectedKeyId,
      importDialogOpen,
      importDialogProvider,
      openImportDialog,
      closeImportDialog,
      commandPaletteOpen,
      openKeysWithView,
      openKeyInspector,
      openLogsForKey,
      openLogsForModel,
      openLogsWithErrors,
      pendingLabAction,
      openLabWithAction,
      labHistoryOpen,
      labResetNonce,
      triggerLabReset,
      labStatus,
      registerDirtyGuard,
      unsavedPrompt,
      dismissUnsavedPrompt,
    ],
  );

  return (
    <WorkbenchContext.Provider value={value}>
      {children}
    </WorkbenchContext.Provider>
  );
}

export function useWorkbench(): WorkbenchContextValue {
  const ctx = useContext(WorkbenchContext);
  if (!ctx) {
    throw new Error('useWorkbench must be used inside WorkbenchProvider');
  }
  return ctx;
}
