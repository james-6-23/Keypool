import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { DeepSeek, OpenRouter } from '@lobehub/icons';
import { Toaster } from 'sonner';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { BackgroundTaskCenter } from '@/components/BackgroundTaskCenter';
import {
  Activity,
  BarChart3,
  ChevronDown,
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
import { cn } from '@/lib/utils';
import { setLanguage, useTranslation } from '@/lib/i18n';
import { useTheme } from '@/hooks/useTheme';
import { useLanguageSync } from '@/hooks/useLanguageSync';
import { useIpcEventBridge } from '@/hooks/useIpcEvents';
import { useServerStatus, useSettings, useUpdateSettings } from '@/hooks/useIpc';
import { KeyCreditRefreshTaskProvider } from '@/hooks/useKeyCreditRefreshTask';
import { KeyProbeTaskProvider, useKeyProbeTask } from '@/hooks/useKeyProbeTask';
import { isTauri } from '@/lib/ipc';
import type {
  KeyListView,
  KeyListViewIntent,
  KeyProviderFilter,
} from '@/lib/keyListView';
import type { Language } from '@/lib/ipc/types';
import appLogo from '../src-tauri/icons/128x128.png';
const DashboardScreen = lazy(() =>
  import('@/screens/DashboardScreen').then((module) => ({
    default: module.DashboardScreen,
  })),
);
const KeysScreen = lazy(() =>
  import('@/screens/KeysScreen').then((module) => ({
    default: module.KeysScreen,
  })),
);
const LogsScreen = lazy(() =>
  import('@/screens/LogsScreen').then((module) => ({
    default: module.LogsScreen,
  })),
);
const SettingsScreen = lazy(() =>
  import('@/screens/SettingsScreen').then((module) => ({
    default: module.SettingsScreen,
  })),
);
const UsageScreen = lazy(() =>
  import('@/screens/UsageScreen').then((module) => ({
    default: module.UsageScreen,
  })),
);

type ScreenId = 'dashboard' | 'keys' | 'logs' | 'usage' | 'settings';

/** `id` is the route key and stays untranslated; only the label is looked up. */
const NAV: ReadonlyArray<{ id: ScreenId; icon: typeof Activity }> = [
  { id: 'dashboard', icon: Activity },
  { id: 'keys', icon: KeyRound },
  { id: 'logs', icon: ScrollText },
  { id: 'usage', icon: BarChart3 },
  { id: 'settings', icon: Settings2 },
];

function currentLanguage(lng: string): Language {
  return lng === 'zh-CN' || lng.startsWith('zh') ? 'zh-CN' : 'en';
}

function providerForKeyView(view: KeyListView): KeyProviderFilter {
  switch (view) {
    case 'claudeAvailable':
    case 'claudeRoutable':
    case 'claudeNeedsCheck':
      return 'openRouter';
    default:
      return 'all';
  }
}

const SIDEBAR_COLLAPSED_STORAGE_KEY = 'keypool:sidebar-collapsed';

function loadSidebarCollapsed() {
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function SidebarToggle({
  collapsed,
  label,
  onClick,
}: {
  collapsed: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={onClick}
          aria-label={label}
          title={label}
          className="h-7 w-7 rounded-full text-muted-foreground hover:text-foreground"
        >
          {collapsed ? (
            <PanelLeftOpen className="h-4 w-4" strokeWidth={2} />
          ) : (
            <PanelLeftClose className="h-4 w-4" strokeWidth={2} />
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}

function AppShell() {
  const { t, i18n } = useTranslation();
  const [screen, setScreen] = useState<ScreenId>('dashboard');
  const [keyViewIntent, setKeyViewIntent] = useState<KeyListViewIntent | null>(
    null,
  );
  const [keyProviderFilter, setKeyProviderFilter] =
    useState<KeyProviderFilter>('all');
  const [keysExpanded, setKeysExpanded] = useState(true);
  const [importIntent, setImportIntent] = useState<number | null>(null);
  const nextKeyViewIntentId = useRef(0);
  const nextImportIntentId = useRef(0);
  const [sidebarCollapsed, setSidebarCollapsed] =
    useState(loadSidebarCollapsed);
  const [theme, toggleTheme] = useTheme();
  const settings = useSettings();
  const updateSettings = useUpdateSettings();
  const serverStatus = useServerStatus();
  const probeTask = useKeyProbeTask();
  useLanguageSync();
  useIpcEventBridge();

  const proxyRunning = serverStatus.data?.running ?? false;
  const proxyPort = serverStatus.data?.port ?? settings.data?.port ?? 3100;
  const proxyHasError =
    serverStatus.data?.lastError != null &&
    serverStatus.data.lastError.length > 0;
  const proxyStatusLabel = proxyHasError
    ? t('app.proxyErrorPort', { port: proxyPort })
    : proxyRunning
      ? t('app.proxyRunningPort', { port: proxyPort })
      : t('app.proxyStoppedPort', { port: proxyPort });

  useEffect(() => {
    try {
      localStorage.setItem(
        SIDEBAR_COLLAPSED_STORAGE_KEY,
        String(sidebarCollapsed),
      );
    } catch {
      // This presentation preference should never block the app.
    }
  }, [sidebarCollapsed]);

  const lang = currentLanguage(i18n.language);

  const switchLanguage = (next: Language) => {
    if (next === lang) return;
    // UI first — no "save settings" step for language.
    setLanguage(next);
    updateSettings.mutate({ language: next });
  };

  const toggleLanguage = () => {
    switchLanguage(lang === 'zh-CN' ? 'en' : 'zh-CN');
  };

  const sidebarToggleLabel = t(
    sidebarCollapsed ? 'app.expandSidebar' : 'app.collapseSidebar',
  );
  const toggleSidebar = () => setSidebarCollapsed((collapsed) => !collapsed);
  const openKeyView = (view: KeyListView) => {
    setKeyProviderFilter(providerForKeyView(view));
    setKeysExpanded(true);
    nextKeyViewIntentId.current += 1;
    setKeyViewIntent({ id: nextKeyViewIntentId.current, view });
    setScreen('keys');
  };
  const openKeyImport = () => {
    setKeyProviderFilter('all');
    setKeysExpanded(true);
    nextImportIntentId.current += 1;
    setKeyViewIntent({ id: ++nextKeyViewIntentId.current, view: 'all' });
    setImportIntent(nextImportIntentId.current);
    setScreen('keys');
  };
  const openKeyProvider = (provider: KeyProviderFilter) => {
    setKeyProviderFilter(provider);
    setKeysExpanded(true);
    setScreen('keys');
  };

  return (
    <>
      <div className="flex h-full bg-background">
        {/*
          Sidebar + transparent titlebar: traffic lights sit over the sidebar
          top. Drag lives on the sidebar header strip; interactive controls
          are no-drag.
        */}
        <aside
          className={cn(
            'titlebar-drag flex shrink-0 flex-col border-r border-[hsl(var(--sidebar-border))] transition-[width] duration-200 ease-apple',
            sidebarCollapsed ? 'w-[68px]' : 'w-[188px]',
          )}
          style={{ background: 'hsl(var(--sidebar))' }}
        >
          <div
            className={cn(
              'relative flex h-[64px] items-center pt-5',
              sidebarCollapsed ? 'justify-center px-2' : 'px-4 pl-[72px]',
            )}
          >
            <img
              src={appLogo}
              alt=""
              aria-hidden="true"
              draggable={false}
              className="pointer-events-none absolute bottom-1 left-5 h-9 w-9 select-none object-contain"
            />
            {!sidebarCollapsed && (
              <span className="select-none text-[16px] font-semibold leading-none tracking-tight text-foreground/85">
                Keypool
              </span>
            )}
            {!sidebarCollapsed && (
              <div className="titlebar-no-drag ml-auto">
                <SidebarToggle
                  collapsed={sidebarCollapsed}
                  label={sidebarToggleLabel}
                  onClick={toggleSidebar}
                />
              </div>
            )}
          </div>

          {sidebarCollapsed && (
            <div className="titlebar-no-drag flex shrink-0 justify-center px-2 pb-1">
              <SidebarToggle
                collapsed={sidebarCollapsed}
                label={sidebarToggleLabel}
                onClick={toggleSidebar}
              />
            </div>
          )}

          <nav
            className={cn(
              'titlebar-no-drag flex flex-1 flex-col gap-0.5 pt-1',
              sidebarCollapsed ? 'items-center px-2' : 'px-2.5',
            )}
            aria-label={t('app.navAria')}
          >
            {NAV.map(({ id, icon: Icon }) => {
              const active = screen === id;
              const backgroundProbe =
                id === 'keys' && screen !== 'keys' && probeTask.isBusy;
              const probeLabel =
                backgroundProbe && probeTask.progress !== null
                  ? t('app.keysProbeProgress', {
                      completed: probeTask.progress.completed,
                      total: probeTask.progress.total,
                    })
                  : undefined;
              const navLabel = probeLabel ?? t(`app.nav.${id}`);
              const navItem = (
                <button
                  type="button"
                  onClick={() => {
                    if (id !== 'keys') {
                      setScreen(id);
                      return;
                    }

                    setKeyProviderFilter('all');
                    setScreen('keys');
                    if (sidebarCollapsed) {
                      setKeysExpanded(true);
                      return;
                    }

                    setKeysExpanded((expanded) =>
                      screen === 'keys' ? !expanded : true,
                    );
                  }}
                  aria-current={active ? 'page' : undefined}
                  aria-expanded={
                    id === 'keys' && !sidebarCollapsed
                      ? keysExpanded
                      : undefined
                  }
                  aria-controls={
                    id === 'keys' && !sidebarCollapsed
                      ? 'key-provider-navigation'
                      : undefined
                  }
                  aria-label={navLabel}
                  title={sidebarCollapsed ? undefined : navLabel}
                  className={cn(
                    'flex w-full items-center rounded-[10px] text-left text-[13px] font-medium transition-all duration-150 ease-apple',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    sidebarCollapsed
                      ? 'h-10 w-10 justify-center px-0'
                      : 'gap-2.5 px-2.5 py-[7px]',
                    active
                      ? 'bg-[hsl(var(--sidebar-active))] text-foreground shadow-soft'
                      : 'text-muted-foreground hover:bg-black/[0.04] hover:text-foreground dark:hover:bg-white/[0.05]',
                  )}
                >
                  <span
                    className={cn(
                      'flex h-6 w-6 items-center justify-center rounded-md',
                      active
                        ? 'bg-primary/12 text-primary'
                        : 'bg-black/[0.04] text-muted-foreground dark:bg-white/[0.06]',
                    )}
                  >
                    {backgroundProbe ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
                    ) : (
                      <Icon
                        className="h-3.5 w-3.5"
                        strokeWidth={active ? 2.25 : 2}
                      />
                    )}
                  </span>
                  {!sidebarCollapsed && <span>{t(`app.nav.${id}`)}</span>}
                  {!sidebarCollapsed &&
                    backgroundProbe &&
                    probeTask.progress !== null && (
                      <span className="ml-auto tabular text-2xs text-primary">
                        {probeTask.progress.completed}/
                        {probeTask.progress.total}
                      </span>
                    )}
                  {!sidebarCollapsed && id === 'keys' && (
                    <ChevronDown
                      className={cn(
                        'h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150',
                        !backgroundProbe && 'ml-auto',
                        !keysExpanded && '-rotate-90',
                      )}
                      aria-hidden
                    />
                  )}
                </button>
              );

              if (!sidebarCollapsed) {
                if (id === 'keys') {
                  const providers: ReadonlyArray<{
                    id: KeyProviderFilter;
                    label: string;
                    icon: ReactNode;
                  }> = [
                    {
                      id: 'openRouter',
                      label: t('providers.openRouter'),
                      icon: <OpenRouter size={13} />,
                    },
                    {
                      id: 'deepSeek',
                      label: t('providers.deepSeek'),
                      icon: <DeepSeek.Color size={13} />,
                    },
                  ];

                  return (
                    <div key={id} className="w-full">
                      {navItem}
                      {keysExpanded && (
                        <div
                          id="key-provider-navigation"
                          role="group"
                          aria-label={t('app.keyPoolsAria')}
                          className="mt-0.5 space-y-0.5 pl-8"
                        >
                          {providers.map((provider) => {
                            const selected =
                              active && keyProviderFilter === provider.id;
                            return (
                              <button
                                key={provider.id}
                                type="button"
                                onClick={() => openKeyProvider(provider.id)}
                                aria-current={selected ? 'page' : undefined}
                                className={cn(
                                  'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] font-medium transition-colors',
                                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                                  selected
                                    ? 'bg-primary/10 text-primary'
                                    : 'text-muted-foreground hover:bg-black/[0.04] hover:text-foreground dark:hover:bg-white/[0.05]',
                                )}
                              >
                                <span
                                  className="flex h-4 w-4 shrink-0 items-center justify-center"
                                  aria-hidden
                                >
                                  {provider.icon}
                                </span>
                                <span className="truncate">
                                  {provider.label}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                }

                return <div key={id}>{navItem}</div>;
              }

              return (
                <Tooltip key={id}>
                  <TooltipTrigger asChild>{navItem}</TooltipTrigger>
                  <TooltipContent side="right">{navLabel}</TooltipContent>
                </Tooltip>
              );
            })}
          </nav>

          <div
            className={cn(
              'titlebar-no-drag flex flex-col gap-1.5 border-t border-[hsl(var(--sidebar-border))] py-2.5',
              sidebarCollapsed ? 'items-center px-2' : 'px-3',
            )}
          >
            <Tooltip>
              <TooltipTrigger asChild>
                <div
                  className={cn(
                    'flex items-center gap-1.5 rounded-full text-2xs font-medium',
                    sidebarCollapsed
                      ? 'h-8 w-8 justify-center'
                      : 'w-full px-1 py-0.5',
                    proxyHasError
                      ? 'text-status-dead'
                      : proxyRunning
                        ? 'text-status-active'
                        : 'text-muted-foreground',
                  )}
                  role="status"
                  aria-label={`${t('app.proxyStatusAria')}: ${proxyStatusLabel}`}
                  data-testid="sidebar-proxy-status"
                >
                  <span className="relative flex h-2 w-2 shrink-0">
                    {proxyRunning && !proxyHasError && (
                      <span
                        aria-hidden
                        className="absolute inset-0 animate-ping rounded-full bg-status-active/40 motion-reduce:animate-none"
                      />
                    )}
                    <span
                      aria-hidden
                      className={cn(
                        'relative h-2 w-2 rounded-full',
                        proxyHasError
                          ? 'bg-status-dead'
                          : proxyRunning
                            ? 'bg-status-active'
                            : 'bg-status-disabled',
                      )}
                    />
                  </span>
                  {!sidebarCollapsed && (
                    <span className="tabular truncate">
                      {proxyStatusLabel}
                    </span>
                  )}
                </div>
              </TooltipTrigger>
              <TooltipContent
                side={sidebarCollapsed ? 'right' : 'top'}
              >
                {proxyStatusLabel}
              </TooltipContent>
            </Tooltip>

            <div
              className={cn(
                'flex gap-1',
                sidebarCollapsed ? 'flex-col items-center' : 'items-center',
              )}
            >
              {!isTauri() && !sidebarCollapsed && (
                <span
                  className="rounded-full bg-status-cooling/12 px-2 py-0.5 text-2xs font-medium text-status-cooling"
                  title={t('app.mockTitle')}
                >
                  {t('app.mockBadge')}
                </span>
              )}
              <div
                className={cn(
                  'flex gap-0.5',
                  sidebarCollapsed
                    ? 'flex-col items-center'
                    : 'ml-auto items-center',
                )}
              >
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={toggleLanguage}
                  disabled={updateSettings.isPending}
                  aria-label={t('app.langAria')}
                  title={
                    lang === 'zh-CN'
                      ? `${t('app.langZh')} → ${t('app.langEn')}`
                      : `${t('app.langEn')} → ${t('app.langZh')}`
                  }
                  className="h-8 w-8 rounded-full text-muted-foreground"
                >
                  <Languages className="h-3.5 w-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={toggleTheme}
                  aria-label={
                    theme === 'dark' ? t('app.toLight') : t('app.toDark')
                  }
                  className="h-8 w-8 rounded-full"
                >
                  {theme === 'dark' ? (
                    <Sun className="h-3.5 w-3.5" />
                  ) : (
                    <Moon className="h-3.5 w-3.5" />
                  )}
                </Button>
              </div>
            </div>
          </div>
        </aside>

        <main className="min-w-0 flex-1 overflow-hidden bg-background">
          <Suspense
            fallback={
              <div
                role="status"
                className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground"
              >
                <Loader2
                  className="h-4 w-4 animate-spin motion-reduce:animate-none"
                  aria-hidden
                />
                {t('app.loadingScreen')}
              </div>
            }
          >
            {screen === 'dashboard' && (
              <DashboardScreen
                onOpenKeys={openKeyView}
                onOpenImport={openKeyImport}
                onOpenSettings={() => setScreen('settings')}
              />
            )}
            {screen === 'keys' && (
              <KeysScreen
                viewIntent={keyViewIntent}
                providerFilter={keyProviderFilter}
                importIntent={importIntent}
                onImportIntentHandled={(id) => {
                  setImportIntent((current) =>
                    current === id ? null : current,
                  );
                }}
              />
            )}
            {screen === 'logs' && <LogsScreen />}
            {screen === 'usage' && <UsageScreen />}
            {screen === 'settings' && (
              // Remount when language changes so the form's language field
              // stays in lockstep with the sidebar toggle.
              <SettingsScreen key={settings.data?.language ?? lang} />
            )}
          </Suspense>
        </main>
      </div>

      <BackgroundTaskCenter />
      <Toaster
        theme={theme}
        position="top-right"
        richColors
        closeButton
        offset={16}
        toastOptions={{
          style: {
            fontSize: '13px',
            borderRadius: '14px',
            boxShadow: 'var(--shadow-lg)',
          },
        }}
      />
    </>
  );
}

export function App() {
  return (
    <TooltipProvider delayDuration={300}>
      <KeyProbeTaskProvider>
        <KeyCreditRefreshTaskProvider>
          <AppShell />
        </KeyCreditRefreshTaskProvider>
      </KeyProbeTaskProvider>
    </TooltipProvider>
  );
}
