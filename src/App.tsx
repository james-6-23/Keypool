import { useState } from 'react';
import { Toaster } from 'sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import {
  Activity,
  BarChart3,
  KeyRound,
  Moon,
  ScrollText,
  Settings2,
  Sun,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { useTheme } from '@/hooks/useTheme';
import { useIpcEventBridge } from '@/hooks/useIpcEvents';
import { isTauri } from '@/lib/ipc';
import { DashboardScreen } from '@/screens/DashboardScreen';
import { KeysScreen } from '@/screens/KeysScreen';
import { LogsScreen } from '@/screens/LogsScreen';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { UsageScreen } from '@/screens/UsageScreen';

type ScreenId = 'dashboard' | 'keys' | 'logs' | 'usage' | 'settings';

const NAV: ReadonlyArray<{
  id: ScreenId;
  label: string;
  icon: typeof Activity;
}> = [
  { id: 'dashboard', label: 'Dashboard', icon: Activity },
  { id: 'keys', label: 'Keys', icon: KeyRound },
  { id: 'logs', label: 'Logs', icon: ScrollText },
  { id: 'usage', label: 'Usage', icon: BarChart3 },
  { id: 'settings', label: 'Settings', icon: Settings2 },
];

export function App() {
  const [screen, setScreen] = useState<ScreenId>('dashboard');
  const [theme, toggleTheme] = useTheme();
  useIpcEventBridge();

  return (
    <TooltipProvider delayDuration={300}>
      <div className="flex h-full flex-col bg-background">
        <header className="flex h-11 shrink-0 items-center gap-1 border-b px-3">
          <span className="mr-3 select-none font-mono text-sm font-semibold tracking-tight">
            or-proxy
          </span>

          <nav className="flex items-center gap-0.5" aria-label="Main">
            {NAV.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setScreen(id)}
                aria-current={screen === id ? 'page' : undefined}
                className={cn(
                  'flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  screen === id
                    ? 'bg-secondary text-foreground'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                <Icon className="h-3.5 w-3.5" />
                {label}
              </button>
            ))}
          </nav>

          <div className="ml-auto flex items-center gap-2">
            {!isTauri() && (
              <span
                className="rounded border border-status-cooling/40 bg-status-cooling/10 px-1.5 py-0.5 text-2xs font-medium text-status-cooling"
                title="No Tauri backend detected — all data is from src/lib/ipc/mock.ts"
              >
                MOCK DATA
              </span>
            )}
            <Button
              variant="ghost"
              size="icon"
              onClick={toggleTheme}
              aria-label={
                theme === 'dark'
                  ? 'Switch to light mode'
                  : 'Switch to dark mode'
              }
            >
              {theme === 'dark' ? (
                <Sun className="h-4 w-4" />
              ) : (
                <Moon className="h-4 w-4" />
              )}
            </Button>
          </div>
        </header>

        <main className="min-h-0 flex-1 overflow-hidden">
          {screen === 'dashboard' && <DashboardScreen />}
          {screen === 'keys' && <KeysScreen />}
          {screen === 'logs' && <LogsScreen />}
          {screen === 'usage' && <UsageScreen />}
          {screen === 'settings' && <SettingsScreen />}
        </main>
      </div>

      <Toaster
        theme={theme}
        position="bottom-right"
        richColors
        closeButton
        toastOptions={{ style: { fontSize: '13px' } }}
      />
    </TooltipProvider>
  );
}
