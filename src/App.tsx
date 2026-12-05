import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { Toaster } from 'sonner';
import {
  Activity,
  BarChart3,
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
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { TopBar } from '@/components/layout/TopBar';
import { CommandPalette } from '@/features/command-palette/CommandPalette';
import { BulkImportDialog } from '@/screens/BulkImportDialog';
import { cn } from '@/lib/utils';
import { setLanguage, useTranslation } from '@/lib/i18n';
import { useTheme } from '@/hooks/useTheme';
import { useLanguageSync } from '@/hooks/useLanguageSync';
import { useIpcEventBridge } from '@/hooks/useIpcEvents';
import {
  useKeys,
  useServerStatus,
  useServerToggle,
  useSettings,
  useUpdateSettings,
} from '@/hooks/useIpc';
import { KeyCreditRefreshTaskProvider } from '@/hooks/useKeyCreditRefreshTask';
import { KeyProbeTaskProvider, useKeyProbeTask } from '@/hooks/useKeyProbeTask';
import { isTauri } from '@/lib/ipc';
import type { Language } from '@/lib/ipc/types';
import { LiveFeedProvider } from '@/stores/LiveFeedProvider';
import {
  WorkbenchProvider,
  useWorkbench,
  type ScreenId,
} from '@/stores/workbenchStore';
import appLogo from '../src-tauri/icons/128x128.png';

const DashboardScreen = lazy(() =>
  import('@/screens/DashboardScreen').then((m) => ({
    default: m.DashboardScreen,
  })),
);
const KeysScreen = lazy(() =>
  import('@/screens/KeysScreen').then((m) => ({ default: m.KeysScreen })),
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

export function App() {
  return (
    <WorkbenchProvider>
      <LiveFeedProvider>
        <KeyProbeTaskProvider>
          <KeyCreditRefreshTaskProvider>
            <AppShell />
          </KeyCreditRefreshTaskProvider>
        </KeyProbeTaskProvider>
      </LiveFeedProvider>
    </WorkbenchProvider>
  );
}

function AppShell() {
  const { t, i18n } = useTranslation();
  const wb = useWorkbench();
  const [sidebarPrefCollapsed, setSidebarPrefCollapsed] =
    useState(loadSidebarCollapsed);
  const narrowWindow = useNarrowWindow();
  const sidebarCollapsed = narrowWindow || sidebarPrefCollapsed;

  const [theme, toggleTheme] = useTheme();
  const status = useServerStatus();
  const toggleServer = useServerToggle();
  const keys = useKeys();
  const settings = useSettings();
  const updateSettings = useUpdateSettings();
  const probeTask = useKeyProbeTask();
  const lang = currentLanguage(i18n.language);

  useIpcEventBridge();
  useLanguageSync();

  const toggleSidebar = () => {
    const next = !sidebarPrefCollapsed;
    setSidebarPrefCollapsed(next);
    try {
      localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, String(next));
    } catch {
      /* private mode */
    }
  };

  // Global keyboard shortcuts: ⌘K command palette, ⌘1–⌘5 screens, ⌘B sidebar,
  // ⌘I import, ⌥1–⌥3 provider scope.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
        const lower = e.key.toLowerCase();
        if (lower === 'k') {
          e.preventDefault();
          wb.setCommandPaletteOpen((open) => !open);
          return;
        }
        if (lower === 'i' && !isEditableTarget(e.target)) {
          e.preventDefault();
          wb.openImportDialog();
          return;
        }
        if (lower === 'b' && !isEditableTarget(e.target)) {
          e.preventDefault();
          setSidebarPrefCollapsed((prev) => {
            const next = !prev;
            try {
              localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, String(next));
            } catch {
              /* ignore */
            }
            return next;
          });
          return;
        }
        const index = Number(e.key) - 1;
        if (index >= 0 && index < SCREEN_ORDER.length) {
          e.preventDefault();
          wb.navigate(SCREEN_ORDER[index]!);
          return;
        }
      }
      if (e.altKey && !e.metaKey && !e.ctrlKey && !isEditableTarget(e.target)) {
        if (e.code === 'Digit1') {
          e.preventDefault();
          wb.setProviderScope('all');
        } else if (e.code === 'Digit2') {
          e.preventDefault();
          wb.setProviderScope('openRouter');
        } else if (e.code === 'Digit3') {
          e.preventDefault();
          wb.setProviderScope('deepSeek');
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [wb]);

  const running = status.data?.running ?? false;
  const hasError = Boolean(status.data?.lastError);
  const port = status.data?.port ?? settings.data?.port ?? 3100;
  const totalKeys = keys.data?.length;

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
    <TooltipProvider delayDuration={250}>
      <div className="app-frame flex h-screen w-screen overflow-hidden bg-background text-foreground">
        {/* macOS-native vibrancy sidebar — streamlined 1st-level navigation */}
        <aside
          aria-label={t('app.navAria')}
          className={cn(
            'app-sidebar flex shrink-0 select-none flex-col border-r border-[hsl(var(--sidebar-border))] transition-[width] duration-200 ease-apple',
            sidebarCollapsed ? 'w-[76px]' : 'w-[208px]',
          )}
        >
          {/* Traffic-light clearance + sidebar toggle */}
          <div
            data-tauri-drag-region
            className={cn(
              'titlebar-drag flex h-[3.25rem] shrink-0 items-center',
              sidebarCollapsed ? 'justify-end px-2' : 'justify-end px-3',
            )}
          >
            {!narrowWindow && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={toggleSidebar}
                    aria-label={
                      sidebarCollapsed
                        ? t('app.expandSidebar')
                        : t('app.collapseSidebar')
                    }
                    className="titlebar-no-drag h-7 w-7 text-muted-foreground"
                  >
                    {sidebarCollapsed ? (
                      <PanelLeftOpen className="h-4 w-4" strokeWidth={1.75} />
                    ) : (
                      <PanelLeftClose className="h-4 w-4" strokeWidth={1.75} />
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">
                  {`${
                    sidebarCollapsed
                      ? t('app.expandSidebar')
                      : t('app.collapseSidebar')
                  }  ⌘B`}
                </TooltipContent>
              </Tooltip>
            )}
          </div>

          {/* Brand identity */}
          {!sidebarCollapsed && (
            <div className="mb-3 flex items-center gap-2.5 px-3.5">
              <img
                src={appLogo}
                alt="Keypool"
                className="h-7 w-7 rounded-lg shadow-soft"
              />
              <div className="min-w-0">
                <div className="truncate text-[13.5px] font-semibold leading-tight tracking-tight">
                  Keypool
                </div>
                <div className="truncate text-[11px] text-muted-foreground">
                  {t('app.tagline')}
                </div>
              </div>
            </div>
          )}

          {/* Primary navigation */}
          <nav className="flex flex-1 flex-col gap-4 overflow-y-auto px-2.5 py-1">
            {NAV_SECTIONS.map((section) => (
              <div key={section.id} className="space-y-0.5">
                {!sidebarCollapsed && (
                  <div className="px-2 pb-1 text-[10.5px] font-medium uppercase tracking-wider text-muted-foreground/80">
                    {t(`app.section.${section.id}`)}
                  </div>
                )}
                {section.items.map(({ id, icon: Icon }) => {
                  const active = wb.screen === id;
                  const label = t(`app.nav.${id}`);
                  const showProbeSpin = id === 'keys' && probeTask.isBusy;
                  return (
                    <SidebarTooltip
                      key={id}
                      collapsed={sidebarCollapsed}
                      label={label}
                    >
                      <button
                        type="button"
                        aria-current={active ? 'page' : undefined}
                        onClick={() => wb.navigate(id)}
                        className={cn(
                          'flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-[12.5px] font-medium transition-colors',
                          sidebarCollapsed && 'justify-center px-0',
                          active
                            ? 'bg-[hsl(var(--sidebar-active))] text-foreground shadow-soft'
                            : 'text-muted-foreground hover:bg-foreground/[0.045] hover:text-foreground',
                        )}
                      >
                        {showProbeSpin ? (
                          <Loader2
                            className="h-4 w-4 shrink-0 animate-spin text-primary"
                            aria-hidden
                          />
                        ) : (
                          <Icon
                            className="h-4 w-4 shrink-0"
                            strokeWidth={active ? 2 : 1.75}
                            aria-hidden
                          />
                        )}
                        {!sidebarCollapsed && (
                          <>
                            <span className="truncate">{label}</span>
                            {id === 'keys' && totalKeys !== undefined && (
                              <span className="tabular ml-auto text-[11px] text-muted-foreground">
                                {totalKeys}
                              </span>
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

          {/* Compact interactive footer: live proxy status pill + language + theme */}
          <div className="space-y-1.5 border-t border-[hsl(var(--sidebar-border))] p-2.5">
            <SidebarTooltip
              collapsed={sidebarCollapsed}
              label={proxyStatusLabel}
            >
              <button
                type="button"
                aria-label={t('app.proxyStatusAria')}
                onClick={() => toggleServer.mutate(!running)}
                disabled={toggleServer.isPending}
                className={cn(
                  'flex h-8 w-full items-center gap-2 rounded-lg border border-border/60 bg-card/70 px-2.5 text-[11.5px] font-medium transition-colors hover:bg-card',
                  sidebarCollapsed && 'justify-center px-0',
                )}
              >
                <span
                  className={cn(
                    'h-2 w-2 shrink-0 rounded-full',
                    hasError
                      ? 'bg-status-dead'
                      : running
                        ? 'bg-status-active shadow-[0_0_8px_hsl(var(--status-active)/0.6)]'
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
                        className="ml-auto rounded bg-primary/15 px-1.5 py-0.5 text-[9.5px] font-semibold uppercase text-primary"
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
                  'h-7 flex-1 gap-1.5 text-[11.5px] text-muted-foreground',
                  sidebarCollapsed && 'w-full px-0',
                )}
              >
                <Languages className="h-3.5 w-3.5" aria-hidden />
                {!sidebarCollapsed && (
                  <span>
                    {lang === 'zh-CN' ? t('app.langZh') : t('app.langEn')}
                  </span>
                )}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={toggleTheme}
                aria-label={
                  theme === 'dark' ? t('app.toLight') : t('app.toDark')
                }
                className="h-7 w-7 shrink-0 text-muted-foreground"
              >
                {theme === 'dark' ? (
                  <Sun className="h-3.5 w-3.5" aria-hidden />
                ) : (
                  <Moon className="h-3.5 w-3.5" aria-hidden />
                )}
              </Button>
            </div>
          </div>
        </aside>

        {/* Main workbench column */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
          <TopBar />

          <main className="workbench-canvas min-h-0 flex-1 overflow-hidden">
            <Suspense fallback={<ScreenFallback />}>
              <div key={wb.screen} className="animate-page-in h-full">
                {wb.screen === 'dashboard' && <DashboardScreen />}
                {wb.screen === 'keys' && <KeysScreen />}
                {wb.screen === 'logs' && <LogsScreen />}
                {wb.screen === 'usage' && <UsageScreen />}
                {wb.screen === 'settings' && <SettingsScreen />}
              </div>
            </Suspense>
          </main>
        </div>

        {/* Global overlays */}
        <CommandPalette />
        <BulkImportDialog
          open={wb.importDialogOpen}
          onOpenChange={(open) => {
            if (!open) wb.closeImportDialog();
          }}
          defaultProvider={wb.importDialogProvider}
          hideTrigger
        />
        <ConfirmDialog
          open={wb.unsavedPrompt !== null}
          onOpenChange={(open) => {
            if (!open) wb.dismissUnsavedPrompt();
          }}
          title={t('workbench.confirm.unsavedTitle')}
          description={t('workbench.confirm.unsavedDesc')}
          confirmLabel={t('workbench.confirm.discardAndLeave')}
          cancelLabel={t('workbench.confirm.stay')}
          destructive
          onConfirm={() => wb.unsavedPrompt?.onConfirm()}
        />

        <Toaster
          position="bottom-right"
          theme={theme}
          richColors
          closeButton
        />
      </div>
    </TooltipProvider>
  );
}
