import { useState } from 'react';
import {
  AlertTriangle,
  ArrowUpCircle,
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
  availableUpdateVersion?: string | null;
  onOpenUpdate?: () => void;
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
  availableUpdateVersion,
  onOpenUpdate,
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
          <BrandLogo className="h-[30px] w-[30px] shrink-0 rounded-[8px] ring-1 ring-black/[0.08] dark:ring-white/[0.12]" />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-[13.5px] font-semibold leading-none tracking-tight text-foreground">
                Keypool
              </span>
              <span
                aria-hidden="true"
                className={cn(
                  'inline-block h-[7px] w-[7px] rounded-full',
                  lastError
                    ? 'bg-[hsl(var(--status-dead))]'
                    : running
                      ? 'bg-[hsl(var(--status-active))] shadow-[0_0_8px_hsl(var(--status-active)/0.7)]'
                      : 'bg-muted-foreground/45',
                )}
              />
              {uptime && (
                <span className="rounded-full bg-foreground/[0.055] px-1.5 py-[1px] font-mono text-[10px] tabular-nums text-muted-foreground">
                  {uptime}
                </span>
              )}
              {availableUpdateVersion && onOpenUpdate && (
                <button
                  type="button"
                  onClick={onOpenUpdate}
                  title={t('updater.availableBadge', {
                    version: availableUpdateVersion,
                  })}
                  className="inline-flex items-center gap-0.5 rounded-full bg-primary/14 px-1.5 py-[1px] font-mono text-[10px] font-semibold text-primary outline-none transition-colors hover:bg-primary/22 focus-visible:ring-2 focus-visible:ring-ring/60"
                >
                  <ArrowUpCircle className="h-2.5 w-2.5" />
                  <span>v{availableUpdateVersion}</span>
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={copyAddress}
              title={t('popover.copyAddress')}
              className="group -ml-1 mt-0.5 inline-flex items-center gap-1 rounded-md px-1 py-0.5 font-mono text-[11px] tabular-nums text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              <span>{addr}</span>
              {copiedAddr ? (
                <Check className="h-3 w-3 text-[hsl(var(--status-active))]" />
              ) : (
                <Copy className="h-2.5 w-2.5 opacity-0 transition-opacity group-hover:opacity-75" />
              )}
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={t('popover.toggleTheme')}
            title={t('popover.toggleTheme')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.07] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            {theme === 'dark' ? (
              <Sun className="h-3.5 w-3.5" strokeWidth={1.85} />
            ) : (
              <Moon className="h-3.5 w-3.5" strokeWidth={1.85} />
            )}
          </button>

          <div className="flex items-center gap-1">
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
              className="scale-[0.88] origin-right focus-visible:ring-ring/60"
            />
          </div>
        </div>
      </div>

      {lastError && (
        <div
          role="alert"
          className="mx-3 mb-2 flex items-center gap-1.5 rounded-[10px] border border-destructive/25 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{lastError}</span>
        </div>
      )}
    </header>
  );
}
