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
import { isTauri } from '@/lib/ipc';
import { useTranslation } from '@/lib/i18n';

export interface UpdateInfo {
  version: string;
  currentVersion: string;
  date: string | null;
  body: string;
}

export interface UpdateDownloadProgress {
  downloaded: number;
  total: number | null;
}

export type UpdaterStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'upToDate'
  | 'downloading'
  | 'installing'
  | 'error';

export interface UpdaterHandle {
  info: UpdateInfo;
  downloadAndInstall: (
    onProgress: (progress: UpdateDownloadProgress) => void,
    onInstalling: () => void,
  ) => Promise<void>;
}

export interface UpdaterAdapter {
  getCurrentVersion(): Promise<string>;
  check(): Promise<UpdaterHandle | null>;
  relaunch(): Promise<void>;
}

const AUTO_CHECK_KEY = 'keypool:auto-check-update';
const SKIPPED_VERSION_KEY = 'keypool:skipped-update-version';
export const SHARED_AVAILABLE_UPDATE_KEY = 'keypool:available-update-version';
const STARTUP_CHECK_DELAY_MS = 5_000;
const PERIODIC_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

function readAutoCheck(): boolean {
  try {
    return localStorage.getItem(AUTO_CHECK_KEY) !== 'false';
  } catch {
    return true;
  }
}

function readSkippedVersion(): string | null {
  try {
    return localStorage.getItem(SKIPPED_VERSION_KEY);
  } catch {
    return null;
  }
}

function writeSharedAvailableVersion(version: string | null) {
  try {
    if (version) {
      localStorage.setItem(SHARED_AVAILABLE_UPDATE_KEY, version);
    } else {
      localStorage.removeItem(SHARED_AVAILABLE_UPDATE_KEY);
    }
  } catch {
    /* ignore private mode */
  }
}

function createTauriAdapter(): UpdaterAdapter {
  return {
    async getCurrentVersion() {
      const { getVersion } = await import('@tauri-apps/api/app');
      return getVersion();
    },
    async check() {
      const [{ check }, { getVersion }] = await Promise.all([
        import('@tauri-apps/plugin-updater'),
        import('@tauri-apps/api/app'),
      ]);
      const [update, currentVersion] = await Promise.all([
        check(),
        getVersion(),
      ]);
      if (!update) return null;
      return {
        info: {
          version: update.version,
          currentVersion,
          date: update.date ?? null,
          body: update.body ?? '',
        },
        async downloadAndInstall(onProgress, onInstalling) {
          let downloaded = 0;
          let total: number | null = null;
          await update.downloadAndInstall((event) => {
            if (event.event === 'Started') {
              total = event.data.contentLength ?? null;
              downloaded = 0;
              onProgress({ downloaded, total });
            } else if (event.event === 'Progress') {
              downloaded += event.data.chunkLength;
              onProgress({ downloaded, total });
            } else if (event.event === 'Finished') {
              onInstalling();
            }
          });
        },
      };
    },
    async relaunch() {
      const { relaunch } = await import('@tauri-apps/plugin-process');
      await relaunch();
    },
  };
}

function createBrowserMockAdapter(): UpdaterAdapter {
  const previewVersion =
    typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search).get('update')
      : null;

  return {
    async getCurrentVersion() {
      return '0.2.3';
    },
    async check() {
      if (!previewVersion) return null;
      return {
        info: {
          version: previewVersion.replace(/^v/i, ''),
          currentVersion: '0.2.3',
          date: new Date().toISOString(),
          body: [
            '### ✨ 新功能',
            '- **updater**: 新增应用内检查更新、Changelog 预览与一键下载重启',
            '- **macos**: 新增 Liquid Glass 风格 Menu Bar Popover',
            '',
            '### 🐛 问题修复',
            '- **popover**: 修复四角圆角裁剪与默认焦点框问题',
          ].join('\n'),
        },
        async downloadAndInstall(onProgress, onInstalling) {
          const total = 11_800_000;
          for (let step = 1; step <= 5; step += 1) {
            await new Promise((r) => setTimeout(r, 120));
            onProgress({ downloaded: Math.round((total * step) / 5), total });
          }
          onInstalling();
          await new Promise((r) => setTimeout(r, 150));
        },
      };
    },
    async relaunch() {
      // No-op in browser preview mode.
    },
  };
}

let customAdapterForTests: UpdaterAdapter | null = null;

export function __setUpdaterAdapterForTests(
  adapter: UpdaterAdapter | null,
): void {
  customAdapterForTests = adapter;
}

function resolveAdapter(): UpdaterAdapter {
  if (customAdapterForTests) return customAdapterForTests;
  return isTauri() ? createTauriAdapter() : createBrowserMockAdapter();
}

export interface UpdaterContextValue {
  currentVersion: string;
  status: UpdaterStatus;
  available: UpdateInfo | null;
  dialogOpen: boolean;
  setDialogOpen: (open: boolean) => void;
  progress: UpdateDownloadProgress | null;
  error: string | null;
  lastCheckedAt: string | null;
  autoCheck: boolean;
  setAutoCheck: (enabled: boolean) => void;
  checkForUpdates: (options?: { silent?: boolean }) => Promise<void>;
  downloadAndInstall: () => Promise<void>;
  skipAvailableVersion: () => void;
}

const UpdaterContext = createContext<UpdaterContextValue | null>(null);

export function UpdaterProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const [currentVersion, setCurrentVersion] = useState('0.2.3');
  const [status, setStatus] = useState<UpdaterStatus>('idle');
  const [available, setAvailable] = useState<UpdateInfo | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [progress, setProgress] = useState<UpdateDownloadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastCheckedAt, setLastCheckedAt] = useState<string | null>(null);
  const [autoCheck, setAutoCheckState] = useState<boolean>(readAutoCheck);
  const [skippedVersion, setSkippedVersion] = useState<string | null>(
    readSkippedVersion,
  );

  const handleRef = useRef<UpdaterHandle | null>(null);
  const busyRef = useRef(false);

  useEffect(() => {
    let active = true;
    void resolveAdapter()
      .getCurrentVersion()
      .then((ver) => {
        if (active && ver) setCurrentVersion(ver);
      })
      .catch(() => {
        /* fallback keeps default version */
      });
    return () => {
      active = false;
    };
  }, []);

  const setAutoCheck = useCallback((enabled: boolean) => {
    setAutoCheckState(enabled);
    try {
      localStorage.setItem(AUTO_CHECK_KEY, String(enabled));
    } catch {
      /* ignore */
    }
  }, []);

  const checkForUpdates = useCallback(
    async ({ silent = false }: { silent?: boolean } = {}) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setError(null);
      if (!silent) {
        setStatus('checking');
      }

      try {
        const adapter = resolveAdapter();
        const found = await adapter.check();
        setLastCheckedAt(new Date().toISOString());

        if (!found) {
          handleRef.current = null;
          setAvailable(null);
          writeSharedAvailableVersion(null);
          setStatus('upToDate');
          if (!silent) {
            toast.success(
              t('updater.upToDateToast', { version: currentVersion }),
            );
          }
          return;
        }

        handleRef.current = found;
        setAvailable(found.info);
        setStatus('available');

        const isSkipped = silent && skippedVersion === found.info.version;
        writeSharedAvailableVersion(isSkipped ? null : found.info.version);

        if (!silent) {
          setDialogOpen(true);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        setStatus('error');
        if (!silent) {
          toast.error(t('updater.checkFailed'), {
            description: message,
          });
        }
      } finally {
        busyRef.current = false;
      }
    },
    [currentVersion, skippedVersion, t],
  );

  const downloadAndInstall = useCallback(async () => {
    const handle = handleRef.current;
    if (!handle || busyRef.current) return;
    busyRef.current = true;
    setError(null);
    setStatus('downloading');
    setProgress({ downloaded: 0, total: null });

    try {
      await handle.downloadAndInstall(
        (nextProgress) => setProgress(nextProgress),
        () => setStatus('installing'),
      );
      writeSharedAvailableVersion(null);
      await resolveAdapter().relaunch();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      setStatus('error');
      toast.error(t('updater.installFailed'), {
        description: message,
      });
    } finally {
      busyRef.current = false;
    }
  }, [t]);

  const skipAvailableVersion = useCallback(() => {
    if (!available) return;
    setSkippedVersion(available.version);
    writeSharedAvailableVersion(null);
    try {
      localStorage.setItem(SKIPPED_VERSION_KEY, available.version);
    } catch {
      /* ignore */
    }
    setDialogOpen(false);
  }, [available]);

  // Automatic silent check on launch + every 6 hours while running in Tauri
  // (or when `?update=` preview param is set in browser).
  useEffect(() => {
    const hasPreviewParam =
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).has('update');
    if (!autoCheck || (!isTauri() && !hasPreviewParam)) return;

    const timer = window.setTimeout(() => {
      void checkForUpdates({ silent: true });
    }, hasPreviewParam ? 200 : STARTUP_CHECK_DELAY_MS);

    const interval = window.setInterval(() => {
      void checkForUpdates({ silent: true });
    }, PERIODIC_CHECK_INTERVAL_MS);

    return () => {
      window.clearTimeout(timer);
      window.clearInterval(interval);
    };
  }, [autoCheck, checkForUpdates]);

  const value = useMemo<UpdaterContextValue>(
    () => ({
      currentVersion,
      status,
      available,
      dialogOpen,
      setDialogOpen,
      progress,
      error,
      lastCheckedAt,
      autoCheck,
      setAutoCheck,
      checkForUpdates,
      downloadAndInstall,
      skipAvailableVersion,
    }),
    [
      currentVersion,
      status,
      available,
      dialogOpen,
      progress,
      error,
      lastCheckedAt,
      autoCheck,
      setAutoCheck,
      checkForUpdates,
      downloadAndInstall,
      skipAvailableVersion,
    ],
  );

  return (
    <UpdaterContext.Provider value={value}>{children}</UpdaterContext.Provider>
  );
}

export function useUpdater(): UpdaterContextValue {
  const ctx = useContext(UpdaterContext);
  if (!ctx) {
    throw new Error('useUpdater must be used inside UpdaterProvider');
  }
  return ctx;
}

export function useOptionalUpdater(): UpdaterContextValue | null {
  return useContext(UpdaterContext);
}

/**
 * Lightweight reader for the Menu Bar Popover window: observes the available
 * update version written by the main window via shared localStorage without
 * issuing duplicate network requests.
 */
export function useSharedAvailableUpdateVersion(): string | null {
  const [version, setVersion] = useState<string | null>(() => {
    try {
      return localStorage.getItem(SHARED_AVAILABLE_UPDATE_KEY);
    } catch {
      return null;
    }
  });

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== SHARED_AVAILABLE_UPDATE_KEY) return;
      setVersion(event.newValue);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  return version;
}
