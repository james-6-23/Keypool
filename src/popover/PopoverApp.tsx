import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowRight, Zap } from 'lucide-react';
import { Toaster } from 'sonner';
import { TOAST_ICONS } from '@/components/toastIcons';
import { useIpcEventBridge } from '@/hooks/useIpcEvents';
import {
  useKeys,
  useLogs,
  usePools,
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
import {
  getIpc,
  isTauri,
  type AppScreenId,
  type KeyProvider,
  type TesterClipboardPeek,
  type UiNavigateAction,
} from '@/lib/ipc';
import { useTranslation } from '@/lib/i18n';
import { LiveFeedProvider, useLiveFeed } from '@/stores/LiveFeedProvider';
import { PopoverActivity } from './PopoverActivity';
import { PopoverHeader } from './PopoverHeader';
import { PopoverPoolCards } from './PopoverPoolCards';
import { PopoverQuickActions } from './PopoverQuickActions';

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

function PopoverContent() {
  useIpcEventBridge();
  useLanguageSync();
  const { t } = useTranslation();
  const [theme, toggleTheme] = useTheme();
  const [refreshTick, setRefreshTick] = useState(0);
  const [clipboardPeek, setClipboardPeek] =
    useState<TesterClipboardPeek | null>(null);

  const status = useServerStatus();
  const serverToggle = useServerToggle();
  const keysQuery = useKeys();
  const poolsQuery = usePools();
  const customPools = poolsQuery.data ?? [];
  const settings = useSettings();
  const probeTask = useKeyProbeTask();
  const creditTask = useKeyCreditRefreshTask();
  const liveRequests = useLiveFeed();
  const availableUpdateVersion = useSharedAvailableUpdateVersion();

  const peekClipboard = useCallback(() => {
    void getIpc()
      .testerPeekClipboard()
      .then((peek) => setClipboardPeek(peek))
      .catch(() => setClipboardPeek(null));
  }, []);

  // Re-snapshot 24h metrics + recent logs + clipboard peek whenever focused,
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
    peekClipboard();
    const onFocus = () => {
      clearAutoFocus();
      setRefreshTick((n) => n + 1);
      peekClipboard();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [peekClipboard]);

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
    screen?: AppScreenId,
    provider?: KeyProvider,
    action?: UiNavigateAction | null,
  ) => {
    void getIpc().windowOpenMain({
      ...(screen ? { screen } : {}),
      ...(provider ? { provider } : {}),
      ...(action !== undefined ? { action } : {}),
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
        {clipboardPeek?.detected && clipboardPeek.host && (
          <button
            type="button"
            onClick={() => openMain('lab', undefined, 'consumeClipboard')}
            className="popover-action-btn flex shrink-0 items-center justify-between gap-2 rounded-[11px] border-primary/35 bg-primary/[0.09] px-2.5 py-1.5 text-left text-[11.5px] font-medium text-foreground outline-none transition-all duration-150 hover:bg-primary/[0.15] active:scale-[0.99] focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <Zap className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
              <span className="truncate">
                {t('popover.clipboardBanner', { host: clipboardPeek.host })}
              </span>
            </span>
            <ArrowRight
              className="h-3.5 w-3.5 shrink-0 text-primary"
              aria-hidden
            />
          </button>
        )}

        <PopoverPoolCards
          keys={keys}
          customPools={customPools}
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
        customPools={customPools}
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
        onOpenLab={() => openMain('lab')}
        onOpenMain={() => openMain('dashboard')}
        onOpenSettings={() => openMain('settings')}
        onQuit={quitApp}
      />

      <Toaster
        position="top-center"
        theme={theme}
        className="app-toaster app-toaster-compact"
        offset={10}
        icons={TOAST_ICONS}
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
