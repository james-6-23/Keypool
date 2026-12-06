import { ChevronRight } from 'lucide-react';
import type { RequestLog, UsageSummary } from '@/lib/ipc';
import type { LiveRequest } from '@/hooks/useIpcEvents';
import { useTranslation } from '@/lib/i18n';
import { cn } from '@/lib/utils';

interface PopoverActivityProps {
  usage: UsageSummary | undefined;
  liveRequests: readonly LiveRequest[];
  seedLogs: readonly RequestLog[];
  onOpenLogs: () => void;
  onOpenUsage: () => void;
}

function formatCompactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(0)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatLatency(ms: number): string {
  if (ms >= 10_000) return `${(ms / 1000).toFixed(0)}s`;
  if (ms >= 1_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

function shortModelName(model: string | null, endpoint: string): string {
  if (model && model.trim() !== '') {
    const slash = model.lastIndexOf('/');
    return slash >= 0 ? model.slice(slash + 1) : model;
  }
  return endpoint;
}

function statusTone(log: RequestLog): 'ok' | 'warn' | 'err' {
  if (log.errorKind === null && log.clientStatus >= 200 && log.clientStatus < 300) {
    return 'ok';
  }
  if (log.clientStatus >= 400 && log.clientStatus < 500) {
    return 'warn';
  }
  return 'err';
}

export function PopoverActivity({
  usage,
  liveRequests,
  seedLogs,
  onOpenLogs,
  onOpenUsage,
}: PopoverActivityProps) {
  const { t } = useTranslation();

  const totalRequests = usage?.totalRequests ?? 0;
  const totalTokens = usage?.totalTokens ?? 0;
  const successRate =
    usage === undefined || usage.totalRequests === 0
      ? null
      : Math.max(0, (1 - usage.errorRate) * 100);

  // Merge live WebSocket/Tauri events with initial SQLite snapshot, deduplicated by id.
  const rows: LiveRequest[] = [];
  const seen = new Set<string>();
  for (const item of liveRequests) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    rows.push(item);
    if (rows.length >= 3) break;
  }
  if (rows.length < 3) {
    for (const log of seedLogs) {
      if (seen.has(log.id)) continue;
      seen.add(log.id);
      rows.push({ state: 'done', id: log.id, log });
      if (rows.length >= 3) break;
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {/* 24h compact metric strip */}
      <button
        type="button"
        onClick={onOpenUsage}
        className="popover-card grid grid-cols-3 divide-x divide-border/50 rounded-xl py-2 text-center transition-colors hover:border-foreground/20 hover:bg-foreground/[0.04]"
      >
        <div className="px-2">
          <div className="text-[10px] text-muted-foreground">
            {t('popover.requests24h')}
          </div>
          <div className="mt-0.5 font-mono text-[13px] font-semibold tabular-nums text-foreground">
            {formatCompactCount(totalRequests)}
          </div>
        </div>
        <div className="px-2">
          <div className="text-[10px] text-muted-foreground">
            {t('popover.successRate')}
          </div>
          <div
            className={cn(
              'mt-0.5 font-mono text-[13px] font-semibold tabular-nums',
              successRate === null
                ? 'text-muted-foreground'
                : successRate >= 98
                  ? 'text-[hsl(var(--status-active))]'
                  : successRate >= 90
                    ? 'text-[hsl(var(--status-cooling))]'
                    : 'text-[hsl(var(--status-dead))]',
            )}
          >
            {successRate === null ? '—' : `${successRate.toFixed(1)}%`}
          </div>
        </div>
        <div className="px-2">
          <div className="text-[10px] text-muted-foreground">
            {t('popover.tokens24h')}
          </div>
          <div className="mt-0.5 font-mono text-[13px] font-semibold tabular-nums text-foreground">
            {formatCompactCount(totalTokens)}
          </div>
        </div>
      </button>

      {/* Mini live request feed */}
      <section
        aria-label={t('popover.recentActivity')}
        className="popover-card flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl"
      >
        <div className="flex items-center justify-between border-b border-border/45 px-3 py-1.5">
          <span className="text-[11px] font-medium text-muted-foreground">
            {t('popover.recentActivity')}
          </span>
          <button
            type="button"
            onClick={onOpenLogs}
            className="inline-flex items-center gap-0.5 text-[11px] font-medium text-primary/90 transition-colors hover:text-primary"
          >
            {t('popover.viewAllLogs')}
            <ChevronRight className="h-3 w-3" />
          </button>
        </div>

        <div className="flex flex-1 flex-col divide-y divide-border/40">
          {rows.length === 0 ? (
            <div className="flex flex-1 items-center justify-center px-3 py-4 text-[11.5px] text-muted-foreground">
              {t('popover.noRecentRequests')}
            </div>
          ) : (
            rows.map((row) => {
              if (row.state === 'inFlight') {
                return (
                  <button
                    key={row.id}
                    type="button"
                    onClick={onOpenLogs}
                    className="flex h-[32px] items-center justify-between gap-2 px-3 text-left transition-colors hover:bg-foreground/[0.04]"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        aria-hidden="true"
                        className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-primary"
                      />
                      <span className="truncate font-mono text-[11.5px] text-foreground">
                        {shortModelName(row.started.model, row.started.endpoint)}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] text-primary">
                      <span>{t('popover.streaming')}</span>
                    </span>
                  </button>
                );
              }

              const { log } = row;
              const tone = statusTone(log);
              const badgeText =
                log.errorKind !== null && log.origin === 'proxy'
                  ? log.errorKind
                  : String(log.clientStatus);

              return (
                <button
                  key={row.id}
                  type="button"
                  onClick={onOpenLogs}
                  className="flex h-[32px] items-center justify-between gap-2 px-3 text-left transition-colors hover:bg-foreground/[0.04]"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden="true"
                      className={cn(
                        'h-1.5 w-1.5 shrink-0 rounded-full',
                        tone === 'ok'
                          ? 'bg-[hsl(var(--status-active))]'
                          : tone === 'warn'
                            ? 'bg-[hsl(var(--status-cooling))]'
                            : 'bg-[hsl(var(--status-dead))]',
                      )}
                    />
                    <span className="truncate font-mono text-[11.5px] text-foreground/90">
                      {shortModelName(log.model, log.endpoint)}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2 font-mono text-[10.5px] tabular-nums">
                    <span className="text-muted-foreground">
                      {formatLatency(log.totalMs || log.latencyMs)}
                    </span>
                    <span
                      className={cn(
                        'min-w-[2.25rem] text-right font-medium',
                        tone === 'ok'
                          ? 'text-[hsl(var(--status-active))]'
                          : tone === 'warn'
                            ? 'text-[hsl(var(--status-cooling))]'
                            : 'text-[hsl(var(--status-dead))]',
                      )}
                    >
                      {badgeText}
                    </span>
                  </span>
                </button>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
