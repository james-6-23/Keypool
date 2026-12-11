import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Toaster } from 'sonner';
import { TOAST_ICONS } from '@/components/toastIcons';
import {
  Activity,
  ArrowUpCircle,
  BarChart3,
  FlaskConical,
  History,
  KeyRound,
  Languages,
  Loader2,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  ScrollText,
  Settings2,
  Sun,
} from 'lucide-react';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { BrandLogo } from '@/components/BrandLogo';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { LaunchSplash } from '@/components/LaunchSplash';
import { ScreenErrorBoundary } from '@/components/ScreenErrorBoundary';
import { UpdateDialog } from '@/components/UpdateDialog';
import { TopBar } from '@/components/layout/TopBar';
import { CommandPalette } from '@/features/command-palette/CommandPalette';
import { BulkImportDialog } from '@/screens/BulkImportDialog';
import { cn } from '@/lib/utils';
import { setLanguage, useTranslation } from '@/lib/i18n';
import { useTheme } from '@/hooks/useTheme';
import { useLanguageSync } from '@/hooks/useLanguageSync';
import { useIpcEventBridge } from '@/hooks/useIpcEvents';
import { useTauriEvent } from '@/hooks/useTauriEvent';
import {
  useKeys,
  useServerStatus,
  useServerToggle,
  useSettings,
  useUpdateSettings,
} from '@/hooks/useIpc';
import { KeyCreditRefreshTaskProvider } from '@/hooks/useKeyCreditRefreshTask';
import { KeyProbeTaskProvider, useKeyProbeTask } from '@/hooks/useKeyProbeTask';
import { UpdaterProvider, useUpdater } from '@/hooks/useUpdater';
import { isTauri } from '@/lib/ipc';
import type { ApiKey, ServerStatus, Settings } from '@/lib/ipc';
import type { Language } from '@/lib/ipc/types';
import { LiveFeedProvider } from '@/stores/LiveFeedProvider';
import {
  WorkbenchProvider,
  useWorkbench,
  useWorkbenchActions,
  useWorkbenchSelector,
  type ScreenId,
} from '@/stores/workbenchStore';

const DashboardScreen = lazy(() =>
  import('@/screens/DashboardScreen').then((m) => ({
    default: m.DashboardScreen,
  })),
);
const KeysScreen = lazy(() =>
  import('@/screens/KeysScreen').then((m) => ({ default: m.KeysScreen })),
);
const EndpointLabScreen = lazy(() =>
  import('@/screens/EndpointLabScreen').then((m) => ({
    default: m.EndpointLabScreen,
  })),
);
const ProbeHistoryScreen = lazy(() =>
  import('@/screens/ProbeHistoryScreen').then((m) => ({
    default: m.ProbeHistoryScreen,
  })),
);
const LogsScreen = lazy(() =>
  import('@/screens/LogsScreen').then((m) => ({ default: m.LogsScreen })),
);
const UsageScreen = lazy(() =>
  import('@/screens/UsageScreen').then((m) => ({ default: m.UsageScreen })),
);
const SettingsScreen = lazy(() =>
  import('@/screens/SettingsScreen').then((m) => ({
    default: m.SettingsScreen,
  })),
);

const NAV_SECTIONS: ReadonlyArray<{
  id: 'workspace' | 'system';
  items: ReadonlyArray<{ id: ScreenId; icon: typeof Activity }>;
}> = [
  {
    id: 'workspace',
    items: [
      { id: 'dashboard', icon: Activity },
      { id: 'keys', icon: KeyRound },
      { id: 'lab', icon: FlaskConical },
      { id: 'history', icon: History },
      { id: 'logs', icon: ScrollText },
      { id: 'usage', icon: BarChart3 },
    ],
  },
  {
    id: 'system',
    items: [{ id: 'settings', icon: Settings2 }],
  },
];

const SCREEN_ORDER: readonly ScreenId[] = NAV_SECTIONS.flatMap((s) =>
  s.items.map((item) => item.id),
);

const SIDEBAR_COLLAPSED_STORAGE_KEY = 'keypool:sidebar-collapsed';
const NARROW_WINDOW_QUERY = '(max-width: 1023px)';

function loadSidebarCollapsed() {
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function currentLanguage(lng: string): Language {
  return lng === 'zh-CN' || lng.startsWith('zh') ? 'zh-CN' : 'en';
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

function useNarrowWindow(): boolean {
  const [narrow, setNarrow] = useState(
    () =>
      typeof window.matchMedia === 'function' &&
      window.matchMedia(NARROW_WINDOW_QUERY).matches,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(NARROW_WINDOW_QUERY);
    const onChange = () => setNarrow(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return narrow;
}

function SidebarTooltip({
  collapsed,
  label,
  children,
}: {
  collapsed: boolean;
  label: string;
  children: ReactNode;
}) {
  if (!collapsed) return <>{children}</>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}

function ScreenFallback() {
  const { t } = useTranslation();
  return (
    <div className="flex h-full items-center justify-center">
      <div className="flex items-center gap-2 text-[12.5px] text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        <span>{t('app.loadingScreen')}</span>
      </div>
    </div>
  );
}

/** Fields the sidebar footer renders; `uptimeSecs` is deliberately excluded. */
function selectProxyPill(status: ServerStatus) {
  return {
    running: status.running,
    hasError: Boolean(status.lastError),
    port: status.port,
  };
}
const selectKeyCount = (keys: ApiKey[]) => keys.length;
const selectSettingsPort = (settings: Settings) => settings.port;

function persistSidebarCollapsed(next: boolean) {
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, String(next));
  } catch {
    /* private mode */
  }
}

/** Always-current ref to a value, for listeners registered exactly once. */
function useLatest<T>(value: T) {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}

export function App() {
  return (
    <WorkbenchProvider>
      <LiveFeedProvider>
        <KeyProbeTaskProvider>
          <KeyCreditRefreshTaskProvider>
            <UpdaterProvider>
              <AppShell />
            </UpdaterProvider>
          </KeyCreditRefreshTaskProvider>
        </KeyProbeTaskProvider>
      </LiveFeedProvider>
    </WorkbenchProvider>
  );
}

function AppShell() {
  const { t } = useTranslation();
  // Only the fields AppShell itself renders. Lab progress, filters, the
  // palette etc. are subscribed to by the components that show them, so a
  // probe tick or a keystroke does not re-render the whole shell.
  const wb = useWorkbench(
    'screen',
    'importDialogOpen',
    'importDialogProvider',
    'unsavedPrompt',
  );
  const actions = useWorkbenchActions();
  const [sidebarPrefCollapsed, setSidebarPrefCollapsed] =
    useState(loadSidebarCollapsed);
  const narrowWindow = useNarrowWindow();
  const sidebarCollapsed = narrowWindow || sidebarPrefCollapsed;
  // Keep EndpointLabScreen mounted once visited so switching to Logs/Keys/Settings preserves active session & probes
  const [labMounted, setLabMounted] = useState<boolean>(wb.screen === 'lab');
  const [splashReplayKey, setSplashReplayKey] = useState(0);
  const { data: splashPort } = useSettings(selectSettingsPort);

  useEffect(() => {
    if (wb.screen === 'lab') {
      setLabMounted(true);
    }
  }, [wb.screen]);

  const [theme, toggleTheme] = useTheme();
  const updater = useUpdater();

  useIpcEventBridge();
  useLanguageSync();

  const toggleSidebar = () => {
    const next = !sidebarPrefCollapsed;
    setSidebarPrefCollapsed(next);
    persistSidebarCollapsed(next);
  };

  // Global keyboard shortcuts: ⌘K command palette, ⌘1–⌘7 screens, ⌘B sidebar,
  // ⌘I import, ⌘T Endpoint Lab, ⌘⇧V Lab + consume clipboard, ⌥1–⌥3 provider scope.
  // Registered once; the handler reads the latest actions through a ref.
  const actionsRef = useLatest(actions);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const wbActions = actionsRef.current;
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey) {
        if (e.key.toLowerCase() === 'v' && !isEditableTarget(e.target)) {
          e.preventDefault();
          wbActions.openLabWithAction({ kind: 'consumeClipboard' });
          return;
        }
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
        const lower = e.key.toLowerCase();
        if (lower === 'k') {
          e.preventDefault();
          wbActions.setCommandPaletteOpen((open) => !open);
          return;
        }
        if (lower === 't' && !isEditableTarget(e.target)) {
          e.preventDefault();
          wbActions.navigate('lab');
          return;
        }
        if (lower === 'i' && !isEditableTarget(e.target)) {
          e.preventDefault();
          wbActions.openImportDialog();
          return;
        }
        if (lower === 'b' && !isEditableTarget(e.target)) {
          e.preventDefault();
          setSidebarPrefCollapsed((prev) => {
            const next = !prev;
            persistSidebarCollapsed(next);
            return next;
          });
          return;
        }
        const index = Number(e.key) - 1;
        if (index >= 0 && index < SCREEN_ORDER.length) {
          e.preventDefault();
          wbActions.navigate(SCREEN_ORDER[index]!);
          return;
        }
      }
      if (e.altKey && !e.metaKey && !e.ctrlKey && !isEditableTarget(e.target)) {
        if (e.code === 'Digit1') {
          e.preventDefault();
          wbActions.setProviderScope('all');
        } else if (e.code === 'Digit2') {
          e.preventDefault();
          wbActions.setProviderScope('openRouter');
        } else if (e.code === 'Digit3') {
          e.preventDefault();
          wbActions.setProviderScope('deepSeek');
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [actionsRef]);

  // Cross-window navigation and native menu "Check for Updates…" events.
  useTauriEvent('ui:navigate', ({ screen, provider, action }) => {
    if (screen === 'lab' && action === 'consumeClipboard') {
      actions.openLabWithAction({ kind: 'consumeClipboard' });
      return;
    }
    if (screen === 'keys') {
      actions.openKeysWithView('all', provider);
      return;
    }
    if (provider) {
      actions.setProviderScope(provider);
    }
    if (screen) {
      actions.navigate(screen);
    }
  });

  useTauriEvent('ui:check-updates', () => {
    void updater.checkForUpdates({ silent: false });
  });

  return (
    <TooltipProvider delayDuration={250}>
      <div className="app-frame flex h-screen w-screen overflow-hidden text-foreground">
        {/* macOS 26/27 Liquid Glass floating sidebar island */}
        <aside
          aria-label={t('app.navAria')}
          className={cn(
            'app-sidebar my-2.5 ml-2.5 flex shrink-0 select-none flex-col rounded-[20px] transition-[width] duration-200 ease-apple',
            sidebarCollapsed ? 'w-[84px]' : 'w-[214px]',
          )}
        >
          {/* Traffic-light row (macOS lights are inset at x=24,y=31 so their
              centre lines up with this row's 29pt midline and the TopBar). */}
          <div
            data-tauri-drag-region
            className="titlebar-drag flex h-[2.75rem] shrink-0 items-center justify-end px-2.5"
          >
            {!narrowWindow && !sidebarCollapsed && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={toggleSidebar}
                    aria-label={t('app.collapseSidebar')}
                    className="titlebar-no-drag h-7 w-7 rounded-full text-muted-foreground hover:bg-foreground/[0.06]"
                  >
                    <PanelLeftClose className="h-4 w-4" strokeWidth={1.75} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">
                  {`${t('app.collapseSidebar')}  ⌘B`}
                </TooltipContent>
              </Tooltip>
            )}
          </div>

          {/* Collapsed: the toggle drops below the traffic lights so the two
              never overlap inside the narrow island. */}
          {!narrowWindow && sidebarCollapsed && (
            <div className="mb-2 flex justify-center">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={toggleSidebar}
                    aria-label={t('app.expandSidebar')}
                    className="h-7 w-7 rounded-full text-muted-foreground hover:bg-foreground/[0.06]"
                  >
                    <PanelLeftOpen className="h-4 w-4" strokeWidth={1.75} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">{`${t('app.expandSidebar')}  ⌘B`}</TooltipContent>
              </Tooltip>
            </div>
          )}

          {/* Brand identity (click to replay launch splash) */}
          {!sidebarCollapsed && (
            <button
              type="button"
              onClick={() => setSplashReplayKey((k) => k + 1)}
              title={t('app.replaySplash')}
              className="group mb-3 flex items-center gap-2.5 rounded-xl px-3.5 py-1 text-left transition-colors hover:bg-foreground/[0.045] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <BrandLogo className="h-[34px] w-[34px] shrink-0 transition-transform duration-200 group-hover:scale-[1.04]" />
              <div className="min-w-0">
                <div className="truncate text-[13.5px] font-semibold leading-tight tracking-tight">
                  Keypool
                </div>
                <div className="truncate text-[11px] text-muted-foreground">
                  {t('app.tagline')}
                </div>
              </div>
            </button>
          )}

          {/* Primary navigation */}
          <SidebarNav collapsed={sidebarCollapsed} />

          {/* Compact interactive footer: update badge + live proxy status pill + language + theme */}
          <SidebarFooter
            collapsed={sidebarCollapsed}
            theme={theme}
            onToggleTheme={toggleTheme}
          />
        </aside>

        {/* Main workbench column — the `workbench` container spans the TopBar
            too, so its container-query labels (search / import) resolve. */}
        <div className="workbench-canvas flex min-w-0 flex-1 flex-col overflow-hidden bg-transparent">
          <TopBar />

          <main className="min-h-0 flex-1 overflow-hidden">
            {labMounted && (
              <div
                className={cn(
                  'h-full',
                  wb.screen === 'lab' ? 'animate-page-in' : 'hidden',
                )}
              >
                <ScreenErrorBoundary name="lab">
                  <Suspense fallback={<ScreenFallback />}>
                    <EndpointLabScreen isActive={wb.screen === 'lab'} />
                  </Suspense>
                </ScreenErrorBoundary>
              </div>
            )}
            {wb.screen !== 'lab' && (
              <div key={wb.screen} className="animate-page-in h-full">
                <ScreenErrorBoundary name={wb.screen} resetKeys={[wb.screen]}>
                  <Suspense fallback={<ScreenFallback />}>
                    {wb.screen === 'dashboard' && <DashboardScreen />}
                    {wb.screen === 'keys' && <KeysScreen />}
                    {wb.screen === 'history' && <ProbeHistoryScreen />}
                    {wb.screen === 'logs' && <LogsScreen />}
                    {wb.screen === 'usage' && <UsageScreen />}
                    {wb.screen === 'settings' && <SettingsScreen />}
                  </Suspense>
                </ScreenErrorBoundary>
              </div>
            )}
          </main>
        </div>

        {/* Global overlays */}
        <CommandPalette />
        <UpdateDialog />
        <BulkImportDialog
          open={wb.importDialogOpen}
          onOpenChange={(open) => {
            if (!open) actions.closeImportDialog();
          }}
          defaultProvider={wb.importDialogProvider}
          hideTrigger
        />
        <ConfirmDialog
          open={wb.unsavedPrompt !== null}
          onOpenChange={(open) => {
            if (!open) actions.dismissUnsavedPrompt();
          }}
          title={t('workbench.confirm.unsavedTitle')}
          description={t('workbench.confirm.unsavedDesc')}
          confirmLabel={t('workbench.confirm.discardAndLeave')}
          cancelLabel={t('workbench.confirm.stay')}
          destructive
          onConfirm={() => wb.unsavedPrompt?.onConfirm()}
        />

        <Toaster
          position="top-center"
          theme={theme}
          className="app-toaster"
          closeButton
          icons={TOAST_ICONS}
        />

        <LaunchSplash
          replayKey={splashReplayKey}
          port={splashPort ?? 3100}
        />
      </div>
    </TooltipProvider>
  );
}

function SidebarNav({ collapsed: sidebarCollapsed }: { collapsed: boolean }) {
  const { t } = useTranslation();
  const screen = useWorkbenchSelector((st) => st.screen);
  const { navigate } = useWorkbenchActions();
  const labIsProbing = useWorkbenchSelector((st) => st.labStatus.isProbing);
  const labHasSession = useWorkbenchSelector((st) => st.labStatus.hasSession);
  const probeBusy = useKeyProbeTask().isBusy;
  const { data: totalKeys } = useKeys(selectKeyCount);

  return (
    <nav className="flex flex-1 flex-col gap-4 overflow-y-auto px-2.5 py-1">
      {NAV_SECTIONS.map((section) => (
        <div key={section.id} className="space-y-1">
          {!sidebarCollapsed && (
            <div className="px-2.5 pb-0.5 text-[10.5px] font-medium uppercase tracking-wider text-muted-foreground/75">
              {t(`app.section.${section.id}`)}
            </div>
          )}
          {section.items.map(({ id, icon: Icon }) => {
            const active = screen === id;
            const label = t(`app.nav.${id}`);
            const showProbeSpin =
              (id === 'keys' && probeBusy) || (id === 'lab' && labIsProbing);
            const showLabAliveDot =
              id === 'lab' && !active && labHasSession && !labIsProbing;
            return (
              <SidebarTooltip
                key={id}
                collapsed={sidebarCollapsed}
                label={label}
              >
                <button
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  data-active={active}
                  onClick={() => navigate(id)}
                  className={cn(
                    'sidebar-nav-item border border-transparent',
                    sidebarCollapsed && 'justify-center px-0',
                  )}
                >
                  {showProbeSpin ? (
                    <Loader2
                      className="h-4 w-4 shrink-0 animate-spin text-primary"
                      aria-hidden
                    />
                  ) : (
                    <Icon
                      className={cn(
                        'h-4 w-4 shrink-0 transition-colors',
                        active && 'text-primary',
                      )}
                      strokeWidth={active ? 2.1 : 1.75}
                      aria-hidden
                    />
                  )}
                  {!sidebarCollapsed && (
                    <>
                      <span className="truncate">{label}</span>
                      {id === 'keys' && totalKeys !== undefined && (
                        <span
                          className={cn(
                            'tabular ml-auto rounded-full px-1.5 py-0.5 text-[10.5px] font-medium',
                            active
                              ? 'bg-primary/12 text-primary'
                              : 'bg-foreground/[0.05] text-muted-foreground',
                          )}
                        >
                          {totalKeys}
                        </span>
                      )}
                      {id === 'lab' && labIsProbing && <LabProgressBadge />}
                      {showLabAliveDot && (
                        <span
                          className="ml-auto h-1.5 w-1.5 shrink-0 rounded-full bg-primary/80 shadow-[0_0_6px_hsl(var(--primary)/0.6)]"
                          aria-hidden
                        />
                      )}
                    </>
                  )}
                </button>
              </SidebarTooltip>
            );
          })}
        </div>
      ))}
    </nav>
  );
}

/** The only sidebar node that re-renders on every Lab probe tick. */
function LabProgressBadge() {
  const completed = useWorkbenchSelector(
    (st) => st.labStatus.progress?.completed ?? null,
  );
  const total = useWorkbenchSelector(
    (st) => st.labStatus.progress?.total ?? null,
  );
  if (completed === null || total === null) return null;
  return (
    <span className="tabular ml-auto rounded-full bg-primary/12 px-1.5 py-0.5 text-[10px] font-medium text-primary">
      {completed}/{total}
    </span>
  );
}

function SidebarFooter({
  collapsed: sidebarCollapsed,
  theme,
  onToggleTheme: toggleTheme,
}: {
  collapsed: boolean;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
}) {
  const { t, i18n } = useTranslation();
  const status = useServerStatus(selectProxyPill);
  const toggleServer = useServerToggle();
  const { data: settingsPort } = useSettings(selectSettingsPort);
  const updateSettings = useUpdateSettings();
  const updater = useUpdater();
  const lang = currentLanguage(i18n.language);

  const running = status.data?.running ?? false;
  const hasError = status.data?.hasError ?? false;
  const port = status.data?.port ?? settingsPort ?? 3100;

  const proxyStatusLabel = hasError
    ? t('app.proxyErrorPort', { port })
    : running
      ? t('app.proxyRunningPort', { port })
      : t('app.proxyStoppedPort', { port });

  const switchLanguage = () => {
    const next: Language = lang === 'zh-CN' ? 'en' : 'zh-CN';
    setLanguage(next);
    updateSettings.mutate({ language: next });
  };

  return (
    <div className="space-y-2 border-t border-border/40 p-2.5">
      {updater.available && (
        <SidebarTooltip
          collapsed={sidebarCollapsed}
          label={t('updater.availableBadge', {
            version: updater.available.version,
          })}
        >
          <button
            type="button"
            onClick={() => updater.setDialogOpen(true)}
            className={cn(
              'flex h-8 w-full items-center gap-2 rounded-xl border border-primary/25 bg-primary/10 px-2.5 text-[11.5px] font-medium text-primary transition-all duration-150 hover:bg-primary/15 active:scale-[0.985]',
              sidebarCollapsed && 'justify-center px-0',
            )}
          >
            <ArrowUpCircle className="h-3.5 w-3.5 shrink-0" aria-hidden />
            {!sidebarCollapsed && (
              <span className="truncate">
                {t('updater.availableBadge', {
                  version: updater.available.version,
                })}
              </span>
            )}
          </button>
        </SidebarTooltip>
      )}

      <SidebarTooltip collapsed={sidebarCollapsed} label={proxyStatusLabel}>
        <button
          type="button"
          aria-label={t('app.proxyStatusAria')}
          onClick={() => toggleServer.mutate(!running)}
          disabled={toggleServer.isPending}
          className={cn(
            'glass-pill flex h-8 w-full items-center gap-2 rounded-xl px-2.5 text-[11.5px] font-medium transition-all duration-150 hover:brightness-[1.03] active:scale-[0.985]',
            sidebarCollapsed && 'justify-center px-0',
          )}
        >
          <span
            className={cn(
              'h-2 w-2 shrink-0 rounded-full',
              hasError
                ? 'bg-status-dead shadow-[0_0_8px_hsl(var(--status-dead)/0.65)]'
                : running
                  ? 'bg-status-active shadow-[0_0_9px_hsl(var(--status-active)/0.75)]'
                  : 'bg-status-disabled',
            )}
          />
          {!sidebarCollapsed && (
            <>
              <span className="tabular truncate text-foreground/90">
                {proxyStatusLabel}
              </span>
              {!isTauri() && (
                <span
                  title={t('app.mockTitle')}
                  className="ml-auto rounded-full bg-primary/15 px-1.5 py-0.5 text-[9.5px] font-semibold uppercase text-primary"
                >
                  Mock
                </span>
              )}
            </>
          )}
        </button>
      </SidebarTooltip>

      <div
        className={cn(
          'flex items-center gap-1',
          sidebarCollapsed && 'flex-col',
        )}
      >
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={t('app.langAria')}
          onClick={switchLanguage}
          className={cn(
            'h-7 flex-1 gap-1.5 rounded-full text-[11.5px] text-muted-foreground',
            sidebarCollapsed && 'w-full px-0',
          )}
        >
          <Languages className="h-3.5 w-3.5" aria-hidden />
          {!sidebarCollapsed && (
            <span>{lang === 'zh-CN' ? t('app.langZh') : t('app.langEn')}</span>
          )}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={toggleTheme}
          aria-label={theme === 'dark' ? t('app.toLight') : t('app.toDark')}
          className="h-7 w-7 shrink-0 rounded-full text-muted-foreground"
        >
          {theme === 'dark' ? (
            <Sun className="h-3.5 w-3.5" aria-hidden />
          ) : (
            <Moon className="h-3.5 w-3.5" aria-hidden />
          )}
        </Button>
      </div>
    </div>
  );
}
