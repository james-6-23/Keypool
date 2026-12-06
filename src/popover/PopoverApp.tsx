import { useEffect, useMemo, useState } from 'react';
import { Toaster } from 'sonner';
import { useIpcEventBridge } from '@/hooks/useIpcEvents';
import {
  useKeys,
  useLogs,
  useServerStatus,
  useServerToggle,
  useSettings,
  useUsageSummary,
} from '@/hooks/useIpc';
import {
  KeyCreditRefreshTaskProvider,
  useKeyCreditRefreshTask,
} from '@/hooks/useKeyCreditRefreshTask';
import {
  KeyProbeTaskProvider,
  useKeyProbeTask,
} from '@/hooks/useKeyProbeTask';
import { useLanguageSync } from '@/hooks/useLanguageSync';
import { useTheme } from '@/hooks/useTheme';
import { useSharedAvailableUpdateVersion } from '@/hooks/useUpdater';
import { getIpc, isTauri, type KeyProvider } from '@/lib/ipc';
import { LiveFeedProvider, useLiveFeed } from '@/stores/LiveFeedProvider';
import { PopoverActivity } from './PopoverActivity';
import { PopoverHeader } from './PopoverHeader';
import { PopoverPoolCards } from './PopoverPoolCards';
import { PopoverQuickActions } from './PopoverQuickActions';

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

function PopoverContent() {
  useIpcEventBridge();
  useLanguageSync();
  const [theme, toggleTheme] = useTheme();
  const [refreshTick, setRefreshTick] = useState(0);

  const status = useServerStatus();
  const serverToggle = useServerToggle();
  const keysQuery = useKeys();
  const settings = useSettings();
  const probeTask = useKeyProbeTask();
  const creditTask = useKeyCreditRefreshTask();
  const liveRequests = useLiveFeed();
  const availableUpdateVersion = useSharedAvailableUpdateVersion();

  // Re-snapshot 24h metrics + recent logs whenever the popover becomes focused,
  // and clear any automatic WebKit first-control focus ring on open.
  useEffect(() => {
    const clearAutoFocus = () => {
      if (
        document.activeElement instanceof HTMLElement &&
        document.activeElement !== document.body
      ) {
        document.activeElement.blur();
      }
    };
    clearAutoFocus();
    const onFocus = () => {
      clearAutoFocus();
      setRefreshTick((n) => n + 1);
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  const usageRange = useMemo(() => {
    void refreshTick;
    const now = Date.now();
    return {
      rangeFrom: new Date(now - TWENTY_FOUR_HOURS_MS).toISOString(),
      rangeTo: new Date(now).toISOString(),
      buckets: 24,
    };
  }, [refreshTick]);

  const usageQuery = useUsageSummary(usageRange, refreshTick);
  const recentLogsQuery = useLogs({ limit: 3 }, refreshTick);

  const keys = keysQuery.data ?? [];
  const port = status.data?.port ?? settings.data?.port ?? 3100;
  const proxyApiKey = settings.data?.proxyApiKey ?? '';
  const claudeProbeModel = settings.data?.claudeProbeModel ?? '';

  const openMain = (
    screen?: 'dashboard' | 'keys' | 'logs' | 'usage' | 'settings',
    provider?: KeyProvider,
  ) => {
    void getIpc().windowOpenMain({
      ...(screen ? { screen } : {}),
      ...(provider ? { provider } : {}),
    });
  };

  const hidePopover = () => {
    void getIpc().windowHidePopover();
  };

  const quitApp = () => {
    void getIpc().appQuit();
  };

  // Keyboard shortcuts while the popover is focused: Esc, ⌘O, ⌘,, ⌘Q
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        hidePopover();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
        const lower = e.key.toLowerCase();
        if (lower === 'o') {
          e.preventDefault();
          openMain('dashboard');
        } else if (e.key === ',') {
          e.preventDefault();
          openMain('settings');
        } else if (lower === 'q') {
          e.preventDefault();
          quitApp();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const inTauri = isTauri();

  // Explicitly clip with `rounded-[18px] overflow-hidden` in BOTH Tauri and
  // browser preview so WebView pixels align 1:1 with macOS `windowEffects.radius = 18`.
  const surface = (
    <div
      className={
        inTauri
          ? 'popover-surface flex h-screen w-screen flex-col overflow-hidden rounded-[18px] text-foreground select-none'
          : 'popover-surface popover-preview-frame flex h-[456px] w-[360px] flex-col overflow-hidden rounded-[18px] text-foreground select-none'
      }
    >
      <PopoverHeader
        status={status.data}
        port={port}
        toggling={serverToggle.isPending}
        onToggleServer={(next) => serverToggle.mutate(next)}
        theme={theme}
        onToggleTheme={toggleTheme}
        availableUpdateVersion={availableUpdateVersion}
        onOpenUpdate={() => openMain('settings')}
      />

      <main className="flex min-h-0 flex-1 flex-col gap-2.5 px-3 pb-2.5">
        <PopoverPoolCards
          keys={keys}
          claudeProbeModel={claudeProbeModel}
          onOpenPool={(provider) => openMain('keys', provider)}
        />

        <PopoverActivity
          usage={usageQuery.data}
          liveRequests={liveRequests}
          seedLogs={recentLogsQuery.data?.items ?? []}
          onOpenLogs={() => openMain('logs')}
          onOpenUsage={() => openMain('usage')}
        />
      </main>

      <PopoverQuickActions
        port={port}
        proxyApiKey={proxyApiKey}
        keyCount={keys.length}
        probeBusy={probeTask.isBusy}
        probeProgress={probeTask.progress}
        creditsBusy={creditTask.isBusy}
        creditsProgress={creditTask.progress}
        onProbeAll={() =>
          probeTask.runProbe(
            keys.map((k) => k.id),
            'all',
          )
        }
        onRefreshCredits={() =>
          creditTask.refreshCredits(
            keys.map((k) => k.id),
            'all',
          )
        }
        onOpenMain={() => openMain('dashboard')}
        onOpenSettings={() => openMain('settings')}
        onQuit={quitApp}
      />

      <Toaster
        position="top-center"
        theme={theme}
        toastOptions={{
          className: 'text-[11.5px] py-2 px-3',
        }}
      />
    </div>
  );

  if (inTauri) {
    return surface;
  }

  return (
    <div className="popover-preview-stage flex h-screen w-screen items-center justify-center p-6">
      {surface}
    </div>
  );
}

export function PopoverApp() {
  return (
    <KeyProbeTaskProvider>
      <KeyCreditRefreshTaskProvider>
        <LiveFeedProvider>
          <PopoverContent />
        </LiveFeedProvider>
      </KeyCreditRefreshTaskProvider>
    </KeyProbeTaskProvider>
  );
}
