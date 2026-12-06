import { useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Loader2,
  Moon,
  Sun,
} from 'lucide-react';
import { BrandLogo } from '@/components/BrandLogo';
import { Switch } from '@/components/ui/switch';
import type { ServerStatus } from '@/lib/ipc';
import { useTranslation } from '@/lib/i18n';
import type { Theme } from '@/hooks/useTheme';
import { cn } from '@/lib/utils';

interface PopoverHeaderProps {
  status: ServerStatus | undefined;
  port: number;
  toggling: boolean;
  onToggleServer: (nextRunning: boolean) => void;
  theme: Theme;
  onToggleTheme: () => void;
}

function formatUptime(secs: number): string {
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function PopoverHeader({
  status,
  port,
  toggling,
  onToggleServer,
  theme,
  onToggleTheme,
}: PopoverHeaderProps) {
  const { t } = useTranslation();
  const [copiedAddr, setCopiedAddr] = useState(false);

  const running = status?.running ?? false;
  const lastError = status?.lastError ?? null;
  const addr = `127.0.0.1:${port}`;
  const uptime = running && status ? formatUptime(status.uptimeSecs) : null;

  const copyAddress = () => {
    void navigator.clipboard
      ?.writeText(`http://${addr}`)
      .then(() => {
        setCopiedAddr(true);
        window.setTimeout(() => setCopiedAddr(false), 1400);
      })
      .catch(() => {
        /* ignore clipboard rejection */
      });
  };

  return (
    <header className="shrink-0">
      <div className="flex items-center justify-between gap-2 px-3.5 pb-2.5 pt-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <BrandLogo className="h-7 w-7 shrink-0 rounded-[7px]" />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-[13.5px] font-semibold tracking-tight text-foreground">
                Keypool
              </span>
              <span
                aria-hidden="true"
                className={cn(
                  'inline-block h-1.5 w-1.5 rounded-full',
                  lastError
                    ? 'bg-[hsl(var(--status-dead))]'
                    : running
                      ? 'bg-[hsl(var(--status-active))] shadow-[0_0_8px_hsl(var(--status-active)/0.75)]'
                      : 'bg-muted-foreground/45',
                )}
              />
              {uptime && (
                <span className="text-[10.5px] tabular-nums text-muted-foreground">
                  {uptime}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={copyAddress}
              title={t('popover.copyAddress')}
              className="group -ml-1 mt-0.5 inline-flex items-center gap-1 rounded px-1 py-0.5 font-mono text-[11px] tabular-nums text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
            >
              <span>{addr}</span>
              {copiedAddr ? (
                <Check className="h-3 w-3 text-[hsl(var(--status-active))]" />
              ) : (
                <Copy className="h-2.5 w-2.5 opacity-0 transition-opacity group-hover:opacity-70" />
              )}
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={t('popover.toggleTheme')}
            title={t('popover.toggleTheme')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.07] hover:text-foreground"
          >
            {theme === 'dark' ? (
              <Sun className="h-3.5 w-3.5" strokeWidth={1.8} />
            ) : (
              <Moon className="h-3.5 w-3.5" strokeWidth={1.8} />
            )}
          </button>

          <div className="flex items-center gap-1.5">
            {toggling && (
              <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />
            )}
            <Switch
              checked={running}
              disabled={toggling}
              onCheckedChange={onToggleServer}
              aria-label={
                running ? t('popover.stopProxy') : t('popover.startProxy')
              }
            />
          </div>
        </div>
      </div>

      {lastError && (
        <div
          role="alert"
          className="mx-3 mb-2 flex items-center gap-1.5 rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{lastError}</span>
        </div>
      )}
    </header>
  );
}
