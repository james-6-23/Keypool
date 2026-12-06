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

function formatTargetLabel(
  model: string | null,
  endpoint: string,
  method?: string,
): string {
  if (model && model.trim() !== '') {
    const slash = model.lastIndexOf('/');
    return slash >= 0 ? model.slice(slash + 1) : model;
  }
  return method ? `${method} ${endpoint}` : endpoint;
}

function statusTone(log: RequestLog): 'ok' | 'warn' | 'err' {
  if (
    log.errorKind === null &&
    log.clientStatus >= 200 &&
    log.clientStatus < 300
  ) {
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

  // Merge live events with initial SQLite snapshot, deduplicated by id.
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
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      {/* 24h compact metric strip with inset dividers */}
      <button
        type="button"
        onClick={onOpenUsage}
        className="popover-card grid shrink-0 grid-cols-3 rounded-[13px] py-2 text-center outline-none transition-all duration-150 hover:border-foreground/15 hover:bg-white/85 active:scale-[0.99] focus-visible:ring-2 focus-visible:ring-ring/60 dark:hover:bg-white/[0.11]"
      >
        <div className="relative px-2">
          <div className="text-[10.5px] text-muted-foreground">
            {t('popover.requests24h')}
          </div>
          <div className="mt-0.5 font-mono text-[14.5px] font-semibold leading-tight tabular-nums text-foreground">
            {formatCompactCount(totalRequests)}
          </div>
          <span
            aria-hidden="true"
            className="absolute right-0 top-1.5 bottom-1.5 w-px bg-border/55"
          />
        </div>
        <div className="relative px-2">
          <div className="text-[10.5px] text-muted-foreground">
            {t('popover.successRate')}
          </div>
          <div
            className={cn(
              'mt-0.5 font-mono text-[14.5px] font-semibold leading-tight tabular-nums',
              successRate === null
                ? 'text-muted-foreground/70'
                : successRate >= 98
                  ? 'text-[hsl(var(--status-active))]'
                  : successRate >= 90
                    ? 'text-[hsl(var(--status-cooling))]'
                    : 'text-[hsl(var(--status-dead))]',
            )}
          >
            {successRate === null ? '—' : `${successRate.toFixed(1)}%`}
          </div>
          <span
            aria-hidden="true"
            className="absolute right-0 top-1.5 bottom-1.5 w-px bg-border/55"
          />
        </div>
        <div className="px-2">
          <div className="text-[10.5px] text-muted-foreground">
            {t('popover.tokens24h')}
          </div>
          <div className="mt-0.5 font-mono text-[14.5px] font-semibold leading-tight tabular-nums text-foreground">
            {formatCompactCount(totalTokens)}
          </div>
        </div>
      </button>

      {/* Mini live request feed */}
      <section
        aria-label={t('popover.recentActivity')}
        className="popover-card flex min-h-0 flex-1 flex-col overflow-hidden rounded-[13px]"
      >
        <div className="flex h-[30px] shrink-0 items-center justify-between border-b border-border/45 px-3">
          <span className="text-[11px] font-medium text-muted-foreground">
            {t('popover.recentActivity')}
          </span>
          <button
            type="button"
            onClick={onOpenLogs}
            className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[11px] font-medium text-primary/90 outline-none transition-colors hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            {t('popover.viewAllLogs')}
            <ChevronRight className="h-3 w-3" />
          </button>
        </div>

        <div className="flex flex-1 flex-col divide-y divide-border/35">
          {rows.length === 0 ? (
            <div className="flex flex-1 items-center justify-center px-3 text-[11.5px] text-muted-foreground/80">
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
                    className="flex h-[34px] shrink-0 items-center justify-between gap-2 px-3 text-left outline-none transition-colors hover:bg-foreground/[0.045] focus-visible:bg-foreground/[0.06]"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        aria-hidden="true"
                        className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-primary"
                      />
                      <span className="truncate font-mono text-[11.5px] text-foreground">
                        {formatTargetLabel(
                          row.started.model,
                          row.started.endpoint,
                          row.started.method,
                        )}
                      </span>
                    </span>
                    <span className="shrink-0 rounded-full bg-primary/12 px-1.5 py-0.5 font-mono text-[10px] font-medium text-primary">
                      {t('popover.streaming')}
                    </span>
                  </button>
                );
              }

              const { log } = row;
              const tone = statusTone(log);
              const badgeText =
                log.errorKind !== null && log.origin === 'proxy'
                  ? t(`logs.outcome.${log.errorKind}`, {
                      defaultValue: log.errorKind,
                    })
                  : String(log.clientStatus);

              return (
                <button
                  key={row.id}
                  type="button"
                  onClick={onOpenLogs}
                  className="flex h-[34px] shrink-0 items-center justify-between gap-2 px-3 text-left outline-none transition-colors hover:bg-foreground/[0.045] focus-visible:bg-foreground/[0.06]"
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
                      {formatTargetLabel(log.model, log.endpoint, log.method)}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] tabular-nums">
                    <span className="text-muted-foreground/85">
                      {formatLatency(log.totalMs || log.latencyMs)}
                    </span>
                    <span
                      className={cn(
                        'rounded-md px-1.5 py-[1px] font-sans text-[10px] font-medium',
                        tone === 'ok'
                          ? 'bg-[hsl(var(--status-active)/0.12)] font-mono text-[hsl(var(--status-active))]'
                          : tone === 'warn'
                            ? 'bg-[hsl(var(--status-cooling)/0.13)] text-[hsl(var(--status-cooling))]'
                            : 'bg-[hsl(var(--status-dead)/0.13)] text-[hsl(var(--status-dead))]',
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
