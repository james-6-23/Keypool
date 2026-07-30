import { useMemo } from 'react';
import { toast } from 'sonner';
import {
  AlertTriangle,
  Play,
  Square,
  Copy,
  Loader2,
  SignpostBig,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { OriginTag, OutcomeCell } from '@/components/FailureCell';
import { useKeys, useServerStatus, useServerToggle } from '@/hooks/useIpc';
import { completedOnly, useRecentRequests } from '@/hooks/useIpcEvents';
import { cn, formatClock, formatCompact, formatUptime } from '@/lib/utils';
import { useTranslation } from '@/lib/i18n';
import type { ErrorKind, KeyStatus } from '@/lib/ipc';

function Metric({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: 'active' | 'cooling' | 'dead' | 'disabled';
}) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1.5 px-4 py-3.5 first:pl-5 last:pr-5">
      <div className="text-[11px] font-medium text-muted-foreground">{label}</div>
      <div
        className={cn(
          'tabular text-[28px] font-semibold leading-none tracking-tight',
          tone === 'active' && 'text-status-active',
          tone === 'cooling' && 'text-status-cooling',
          tone === 'dead' && 'text-status-dead',
          tone === 'disabled' && 'text-status-disabled',
        )}
      >
        {value}
      </div>
      {hint !== undefined && (
        <div className="truncate text-[11px] text-muted-foreground/80">
          {hint}
        </div>
      )}
    </div>
  );
}

export function DashboardScreen() {
  const { t } = useTranslation();
  const status = useServerStatus();
  const keys = useKeys();
  const toggle = useServerToggle();
  const recent = useRecentRequests(40);

  const counts = useMemo(() => {
    const base: Record<KeyStatus, number> = {
      active: 0,
      cooling: 0,
      dead: 0,
      disabled: 0,
    };
    for (const key of keys.data ?? []) base[key.status] += 1;
    return base;
  }, [keys.data]);

  /**
   * The point of `origin`/`errorKind` (CONTRACT.md v2): tell the user whether
   * the problem is their key pool or OpenRouter, because the two need opposite
   * responses. Looks only at the live buffer, so it reflects right now.
   */
  const proxyTrouble = useMemo((): {
    title: string;
    detail: string;
    tone: 'client' | 'proxy';
  } | null => {
    const window = completedOnly(recent).slice(0, 12);
    if (window.length < 3) return null;

    const count = (kind: ErrorKind) =>
      window.filter((l) => l.errorKind === kind).length;

    /**
     * Checked first, and on a threshold of one: a misconfigured client
     * produces nothing but these, and before v3.3 that situation rendered as
     * an empty dashboard — pointing the user at "nothing is arriving" when
     * the truth is "everything is arriving and being turned away". Naming the
     * offending path is the whole fix.
     */
    const misses = window.filter((l) => l.errorKind === 'notRouted');
    if (misses.length > 0) {
      const paths = [
        ...new Set(misses.map((l) => `${l.method} ${l.endpoint}`)),
      ];
      const shown = paths.slice(0, 3).join(', ');
      const more = paths.length > 3 ? `, +${paths.length - 3} more` : '';
      return {
        title: t('dashboard.banner.notRouted.title'),
        detail: t('dashboard.banner.notRouted.detail', {
          count: misses.length,
          total: window.length,
          paths: `${shown}${more}`,
        }),
        tone: 'client',
      };
    }

    if (count('noKeys') > 0) {
      return {
        title: t('dashboard.banner.noKeys.title'),
        detail: t('dashboard.banner.noKeys.detail'),
        tone: 'proxy',
      };
    }
    if (count('connectFailed') >= 2) {
      return {
        title: t('dashboard.banner.connectFailed.title'),
        detail: t('dashboard.banner.connectFailed.detail'),
        tone: 'proxy',
      };
    }
    if (count('retriesExhausted') >= 2) {
      return {
        title: t('dashboard.banner.retriesExhausted.title'),
        detail: t('dashboard.banner.retriesExhausted.detail'),
        tone: 'proxy',
      };
    }
    if (count('streamTruncated') >= 2) {
      return {
        title: t('dashboard.banner.streamTruncated.title'),
        detail: t('dashboard.banner.streamTruncated.detail'),
        tone: 'proxy',
      };
    }
    if (count('badRequest') >= 2) {
      return {
        title: t('dashboard.banner.badRequest.title'),
        detail: t('dashboard.banner.badRequest.detail'),
        tone: 'proxy',
      };
    }
    return null;
  }, [recent, t]);

  const running = status.data?.running ?? false;
  const port = status.data?.port ?? 3100;
  const baseUrl = `http://127.0.0.1:${port}`;

  const copyBase = (value: string) => {
    void navigator.clipboard.writeText(value).then(
      () => toast.success(t('dashboard.copied'), { description: value }),
      () => toast.error(t('dashboard.copyFailed')),
    );
  };

  const onToggle = () => {
    toggle.mutate(!running, {
      onSuccess: (next) => {
        toast.success(
          next.running
            ? t('dashboard.toast.started')
            : t('dashboard.toast.stopped'),
          {
            description: next.running
              ? `Listening on 127.0.0.1:${next.port}`
              : t('dashboard.toast.stoppedHint'),
          },
        );
      },
      onError: (error: Error) => {
        toast.error(t('dashboard.toast.toggleFailed'), {
          description: error.message,
        });
      },
    });
  };

  return (
    <div className="page-shell">
      <div className="page-inner">
        <header>
          <h1 className="page-title">{t('app.nav.dashboard')}</h1>
          <p className="page-subtitle">
            {running
              ? t('dashboard.up', {
                  uptime: formatUptime(status.data?.uptimeSecs ?? 0),
                })
              : 'proxy is not accepting connections'}
          </p>
        </header>

        {/* Hero: server control */}
        <section
          className={cn(
            'inset-group relative overflow-hidden',
            running &&
              'ring-1 ring-status-active/20 dark:ring-status-active/25',
          )}
        >
          {running && (
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-status-active/50 to-transparent"
            />
          )}
          <div className="flex flex-wrap items-center gap-5 px-5 py-5">
            <div className="flex min-w-0 items-center gap-4">
              <div
                className={cn(
                  'relative flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl',
                  running
                    ? 'bg-status-active/12 text-status-active'
                    : 'bg-muted text-muted-foreground',
                )}
              >
                {running && (
                  <span className="absolute inset-0 animate-ping rounded-2xl bg-status-active/15" />
                )}
                <span
                  className={cn(
                    'relative h-2.5 w-2.5 rounded-full',
                    running ? 'bg-status-active' : 'bg-status-disabled',
                  )}
                />
              </div>
              <div className="min-w-0">
                <div className="text-[17px] font-semibold tracking-tight">
                  {running ? t('dashboard.running') : t('dashboard.stopped')}
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  <code className="rounded-lg bg-muted/80 px-2 py-1 font-mono text-[12px] tracking-tight text-foreground/80">
                    {baseUrl}
                  </code>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 rounded-full"
                    onClick={() => copyBase(baseUrl)}
                    aria-label={t('dashboard.copyAria')}
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            </div>

            <Button
              className="ml-auto min-w-[7rem] rounded-xl px-5"
              size="lg"
              variant={running ? 'outline' : 'default'}
              onClick={onToggle}
              disabled={toggle.isPending}
            >
              {toggle.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : running ? (
                <Square className="h-3.5 w-3.5" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              {running ? t('dashboard.stop') : t('dashboard.start')}
            </Button>
          </div>
        </section>

        {status.data?.lastError != null && (
          <div className="rounded-2xl border border-destructive/25 bg-destructive/10 px-4 py-3 text-[13px] text-destructive">
            {status.data.lastError}
          </div>
        )}

        {proxyTrouble !== null && (
          <div
            data-testid="proxy-trouble-banner"
            className={cn(
              'flex items-start gap-3 rounded-2xl border px-4 py-3.5 text-[13px]',
              proxyTrouble.tone === 'client'
                ? 'border-primary/20 bg-primary/10'
                : 'border-status-cooling/25 bg-status-cooling/10',
            )}
          >
            {proxyTrouble.tone === 'client' ? (
              <SignpostBig className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
            ) : (
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-cooling" />
            )}
            <div className="min-w-0">
              <div
                className={cn(
                  'font-semibold tracking-tight',
                  proxyTrouble.tone === 'client'
                    ? 'text-primary'
                    : 'text-status-cooling',
                )}
              >
                {proxyTrouble.title}
              </div>
              <div className="mt-1 leading-relaxed text-muted-foreground">
                {proxyTrouble.detail}
              </div>
            </div>
          </div>
        )}

        {/* Metrics strip — one group, hairline dividers */}
        <section className="inset-group">
          <div className="flex divide-x divide-border/50 overflow-x-auto">
            <Metric
              label={t('dashboard.stat.total')}
              value={String(status.data?.totalKeys ?? 0)}
              hint={t('dashboard.hint.inPool')}
            />
            <Metric
              label={t('keyStatus.active.label')}
              value={String(counts.active)}
              tone="active"
              hint={t('dashboard.hint.inRotation')}
            />
            <Metric
              label={t('keyStatus.cooling.label')}
              value={String(counts.cooling)}
              tone="cooling"
              hint={t('dashboard.hint.benched')}
            />
            <Metric
              label={t('keyStatus.dead.label')}
              value={String(counts.dead)}
              tone="dead"
              hint={t('dashboard.hint.needsProbe')}
            />
            <Metric
              label={t('keyStatus.disabled.label')}
              value={String(counts.disabled)}
              tone="disabled"
              hint={t('dashboard.hint.turnedOff')}
            />
          </div>
        </section>

        {/* Live activity */}
        <section className="inset-group">
          <div className="flex items-center justify-between border-b border-border/45 px-5 py-3">
            <h2 className="text-[13px] font-semibold tracking-tight">
              {t('dashboard.recent')}
            </h2>
            <span className="tabular text-[11px] text-muted-foreground">
              {t('dashboard.liveCount', { count: recent.length })}
            </span>
          </div>

          {recent.length === 0 ? (
            <div className="px-5 py-10 text-center text-[13px] leading-relaxed text-muted-foreground">
              {running ? t('dashboard.waiting') : t('dashboard.stoppedIdle')}
            </div>
          ) : (
            <div className="max-h-[22rem] overflow-y-auto">
              <table className="w-full text-[12.5px]">
                <tbody>
                  {recent.map((row) => {
                    // In-flight rows come from `request:started`; they have
                    // no outcome yet. Rows that arrived via `done` with no
                    // paired `started` render as normal completed rows.
                    const inFlight = row.state === 'inFlight';
                    const head = inFlight ? row.started : row.log;
                    return (
                      <tr
                        key={row.id}
                        className={cn(
                          'inset-row transition-colors hover:bg-black/[0.02] dark:hover:bg-white/[0.03]',
                          inFlight && 'bg-primary/[0.04]',
                        )}
                        data-testid="live-request-row"
                      >
                        <td className="tabular w-[4.25rem] py-2.5 pl-5 text-muted-foreground">
                          {formatClock(head.ts)}
                        </td>
                        <td className="w-14 py-2.5">
                          {inFlight ? (
                            <span
                              className="flex items-center gap-1 text-muted-foreground"
                              title={t('dashboard.inFlightTitle')}
                            >
                              <Loader2 className="h-3 w-3 animate-spin" />
                            </span>
                          ) : (
                            <OutcomeCell log={row.log} />
                          )}
                        </td>
                        <td className="w-[5.5rem] py-2.5">
                          {inFlight ? (
                            <span className="text-2xs text-muted-foreground">
                              {t('dashboard.inFlight')}
                            </span>
                          ) : (
                            <OriginTag log={row.log} />
                          )}
                        </td>
                        <td className="max-w-[10rem] truncate py-2.5 font-mono text-[11px] text-muted-foreground">
                          {head.endpoint}
                        </td>
                        <td className="max-w-[9rem] truncate py-2.5 pr-2">
                          {head.model ?? (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                        <td className="w-28 truncate py-2.5 font-mono text-[11px] text-muted-foreground">
                          {head.keyMasked ?? '—'}
                        </td>
                        <td className="tabular w-16 py-2.5 pr-2 text-right text-muted-foreground">
                          {inFlight ? '—' : `${row.log.latencyMs}ms`}
                        </td>
                        <td className="tabular w-16 py-2.5 pr-5 text-right text-muted-foreground">
                          {inFlight ||
                          (row.log.promptTokens === null &&
                            row.log.completionTokens === null)
                            ? '—'
                            : formatCompact(
                                (row.log.promptTokens ?? 0) +
                                  (row.log.completionTokens ?? 0),
                              )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
