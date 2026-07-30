import { useState } from 'react';
import { Toaster } from 'sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import {
  Activity,
  BarChart3,
  KeyRound,
  Languages,
  Moon,
  ScrollText,
  Settings2,
  Sun,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { setLanguage, useTranslation } from '@/lib/i18n';
import { useTheme } from '@/hooks/useTheme';
import { useLanguageSync } from '@/hooks/useLanguageSync';
import { useIpcEventBridge } from '@/hooks/useIpcEvents';
import { useSettings, useUpdateSettings } from '@/hooks/useIpc';
import { isTauri } from '@/lib/ipc';
import type { Language } from '@/lib/ipc/types';
import { DashboardScreen } from '@/screens/DashboardScreen';
import { KeysScreen } from '@/screens/KeysScreen';
import { LogsScreen } from '@/screens/LogsScreen';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { UsageScreen } from '@/screens/UsageScreen';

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

export function App() {
  const { t, i18n } = useTranslation();
  const [screen, setScreen] = useState<ScreenId>('dashboard');
  const [theme, toggleTheme] = useTheme();
  const settings = useSettings();
  const updateSettings = useUpdateSettings();
  useLanguageSync();
  useIpcEventBridge();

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

  return (
    <TooltipProvider delayDuration={300}>
      <div className="flex h-full bg-background">
        {/*
          Sidebar + transparent titlebar: traffic lights sit over the sidebar
          top. Drag lives on the sidebar header strip; interactive controls
          are no-drag.
        */}
        <aside
          className="titlebar-drag flex w-[188px] shrink-0 flex-col border-r border-[hsl(var(--sidebar-border))]"
          style={{ background: 'hsl(var(--sidebar))' }}
        >
          <div className="flex h-[52px] items-end px-4 pb-2 pl-[78px]">
            <span className="select-none text-[13px] font-semibold tracking-tight text-foreground/85">
              Keypool
            </span>
          </div>

          <nav
            className="titlebar-no-drag flex flex-1 flex-col gap-0.5 px-2.5 pt-1"
            aria-label={t('app.navAria')}
          >
            {NAV.map(({ id, icon: Icon }) => {
              const active = screen === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setScreen(id)}
                  aria-current={active ? 'page' : undefined}
                  className={cn(
                    'flex items-center gap-2.5 rounded-[10px] px-2.5 py-[7px] text-left text-[13px] font-medium transition-all duration-150 ease-apple',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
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
                    <Icon
                      className="h-3.5 w-3.5"
                      strokeWidth={active ? 2.25 : 2}
                    />
                  </span>
                  {t(`app.nav.${id}`)}
                </button>
              );
            })}
          </nav>

          <div className="titlebar-no-drag flex items-center gap-1 border-t border-[hsl(var(--sidebar-border))] px-3 py-2.5">
            {!isTauri() && (
              <span
                className="rounded-full bg-status-cooling/12 px-2 py-0.5 text-2xs font-medium text-status-cooling"
                title={t('app.mockTitle')}
              >
                {t('app.mockBadge')}
              </span>
            )}
            <div className="ml-auto flex items-center gap-0.5">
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
        </aside>

        <main className="min-w-0 flex-1 overflow-hidden bg-background">
          {screen === 'dashboard' && <DashboardScreen />}
          {screen === 'keys' && <KeysScreen />}
          {screen === 'logs' && <LogsScreen />}
          {screen === 'usage' && <UsageScreen />}
          {screen === 'settings' && (
            // Remount when language changes so the form's language field
            // stays in lockstep with the sidebar toggle.
            <SettingsScreen key={settings.data?.language ?? lang} />
          )}
        </main>
      </div>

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
    </TooltipProvider>
  );
}
