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
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { OriginTag, OutcomeCell } from '@/components/FailureCell';
import { useKeys, useServerStatus, useServerToggle } from '@/hooks/useIpc';
import { completedOnly, useRecentRequests } from '@/hooks/useIpcEvents';
import { cn, formatClock, formatCompact, formatUptime } from '@/lib/utils';
import type { ErrorKind, KeyStatus } from '@/lib/ipc';

function Stat({
  title,
  value,
  hint,
  tone,
}: {
  title: string;
  value: string;
  hint?: string;
  tone?: 'active' | 'cooling' | 'dead' | 'disabled';
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>
        <div
          className={cn(
            'tabular text-2xl font-semibold leading-none',
            tone === 'active' && 'text-status-active',
            tone === 'cooling' && 'text-status-cooling',
            tone === 'dead' && 'text-status-dead',
            tone === 'disabled' && 'text-status-disabled',
          )}
        >
          {value}
        </div>
        {hint !== undefined && (
          <div className="mt-1 text-xs text-muted-foreground">{hint}</div>
        )}
      </CardContent>
    </Card>
  );
}

export function DashboardScreen() {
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
        title: 'Requests are hitting paths this proxy does not serve',
        detail: `${misses.length} of the last ${window.length} were turned away before any key was used — ${shown}${more}. That is a client base-URL mistake, not a key or upstream problem: point your client at the base URL above with no extra path segments, since Claude Code and OpenAI clients append their own.`,
        tone: 'client',
      };
    }

    if (count('noKeys') > 0) {
      return {
        title: 'Requests are being rejected — no usable keys',
        detail:
          'The pool has nothing active, so requests fail before reaching OpenRouter. Import more keys, re-enable disabled ones, or wait for cooling keys to recover.',
        tone: 'proxy',
      };
    }
    if (count('connectFailed') >= 2) {
      return {
        title: 'Cannot reach OpenRouter',
        detail:
          'Several requests failed before getting a response. Your keys are fine — this is the network or the upstream.',
        tone: 'proxy',
      };
    }
    if (count('retriesExhausted') >= 2) {
      return {
        title: 'Requests are burning through keys',
        detail:
          'Multiple requests tried every retry and still failed. Check the Keys screen for a wave of cooling or dead keys.',
        tone: 'proxy',
      };
    }
    if (count('streamTruncated') >= 2) {
      return {
        title: 'Streams are dying partway through',
        detail:
          'Several responses started fine and then cut off. Retrying is impossible once a stream has begun, so clients saw partial output. Usually an upstream or network problem.',
        tone: 'proxy',
      };
    }
    if (count('badRequest') >= 2) {
      return {
        title: 'The proxy is rejecting requests',
        detail:
          'Requests are being refused before reaching OpenRouter — usually an oversized body. Check what your client is sending.',
        tone: 'proxy',
      };
    }
    return null;
  }, [recent]);

  const running = status.data?.running ?? false;
  const port = status.data?.port ?? 3100;
  const baseUrl = `http://127.0.0.1:${port}`;

  const copyBase = (value: string) => {
    void navigator.clipboard.writeText(value).then(
      () => toast.success('Copied', { description: value }),
      () => toast.error('Could not copy to clipboard'),
    );
  };

  const onToggle = () => {
    toggle.mutate(!running, {
      onSuccess: (next) => {
        toast.success(next.running ? 'Proxy started' : 'Proxy stopped', {
          description: next.running
            ? `Listening on 127.0.0.1:${next.port}`
            : 'No longer accepting connections.',
        });
      },
      onError: (error: Error) => {
        toast.error('Could not change server state', {
          description: error.message,
        });
      },
    });
  };

  return (
    <div className="h-full overflow-y-auto p-4">
      <div className="mx-auto flex max-w-5xl flex-col gap-4">
        {/* Server control */}
        <Card>
          <CardContent className="flex flex-wrap items-center gap-4 px-4 py-4">
            <div className="flex items-center gap-3">
              <span className="relative flex h-3 w-3" aria-hidden="true">
                {running && (
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-status-active opacity-60" />
                )}
                <span
                  className={cn(
                    'relative inline-flex h-3 w-3 rounded-full',
                    running ? 'bg-status-active' : 'bg-status-disabled',
                  )}
                />
              </span>
              <div>
                <div className="text-base font-semibold leading-tight">
                  {running ? 'Running' : 'Stopped'}
                </div>
                <div className="tabular text-xs text-muted-foreground">
                  {running
                    ? `up ${formatUptime(status.data?.uptimeSecs ?? 0)}`
                    : 'proxy is not accepting connections'}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <code className="rounded border bg-muted px-2 py-1 font-mono text-xs">
                {baseUrl}
              </code>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => copyBase(baseUrl)}
                aria-label="Copy base URL"
              >
                <Copy className="h-3.5 w-3.5" />
              </Button>
            </div>

            <Button
              className="ml-auto"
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
              {running ? 'Stop' : 'Start'}
            </Button>
          </CardContent>
        </Card>

        {status.data?.lastError != null && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {status.data.lastError}
          </div>
        )}

        {proxyTrouble !== null && (
          <div
            data-testid="proxy-trouble-banner"
            className={cn(
              'flex items-start gap-2 rounded-md border px-3 py-2 text-xs',
              proxyTrouble.tone === 'client'
                ? 'border-primary/40 bg-primary/10'
                : 'border-status-cooling/40 bg-status-cooling/10',
            )}
          >
            {proxyTrouble.tone === 'client' ? (
              <SignpostBig className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
            ) : (
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-cooling" />
            )}
            <div>
              <div
                className={cn(
                  'font-medium',
                  proxyTrouble.tone === 'client'
                    ? 'text-primary'
                    : 'text-status-cooling',
                )}
              >
                {proxyTrouble.title}
              </div>
              <div className="mt-0.5 leading-relaxed text-muted-foreground">
                {proxyTrouble.detail}
              </div>
            </div>
          </div>
        )}

        {/* Key counts */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          <Stat
            title="Total keys"
            value={String(status.data?.totalKeys ?? 0)}
            hint="in the pool"
          />
          <Stat
            title="Active"
            value={String(counts.active)}
            tone="active"
            hint="in rotation"
          />
          <Stat
            title="Cooling"
            value={String(counts.cooling)}
            tone="cooling"
            hint="temporarily benched"
          />
          <Stat
            title="Dead"
            value={String(counts.dead)}
            tone="dead"
            hint="needs manual probe"
          />
          <Stat
            title="Disabled"
            value={String(counts.disabled)}
            tone="disabled"
            hint="turned off by you"
          />
        </div>

        {/* Live request strip */}
        <Card className="min-h-0">
          <CardHeader className="flex-row items-center justify-between">
            <CardTitle>Recent requests</CardTitle>
            <span className="text-2xs text-muted-foreground">
              live · {recent.length} since this screen opened
            </span>
          </CardHeader>
          <CardContent className="px-0 pb-0">
            {recent.length === 0 ? (
              <div className="px-4 pb-4 text-xs text-muted-foreground">
                {running
                  ? 'Waiting for traffic. Point a client at the base URL above.'
                  : 'Server is stopped, so nothing is being proxied.'}
              </div>
            ) : (
              <div className="max-h-[19rem] overflow-y-auto border-t">
                <table className="w-full text-xs">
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
                            'border-b last:border-0 hover:bg-accent/40',
                            inFlight && 'bg-primary/5',
                          )}
                          data-testid="live-request-row"
                        >
                          <td className="tabular w-16 py-1.5 pl-4 text-muted-foreground">
                            {formatClock(head.ts)}
                          </td>
                          <td className="w-14 py-1.5">
                            {inFlight ? (
                              <span
                                className="flex items-center gap-1 text-muted-foreground"
                                title="Response head received, body still streaming"
                              >
                                <Loader2 className="h-3 w-3 animate-spin" />
                              </span>
                            ) : (
                              <OutcomeCell log={row.log} />
                            )}
                          </td>
                          <td className="w-20 py-1.5">
                            {inFlight ? (
                              <span className="text-2xs text-muted-foreground">
                                in flight
                              </span>
                            ) : (
                              <OriginTag log={row.log} />
                            )}
                          </td>
                          <td className="w-40 truncate py-1.5 font-mono text-2xs text-muted-foreground">
                            {head.endpoint}
                          </td>
                          <td className="truncate py-1.5 pr-2">
                            {head.model ?? (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </td>
                          <td className="w-28 truncate py-1.5 font-mono text-2xs text-muted-foreground">
                            {head.keyMasked ?? '—'}
                          </td>
                          <td className="tabular w-16 py-1.5 pr-2 text-right text-muted-foreground">
                            {inFlight ? '—' : `${row.log.latencyMs}ms`}
                          </td>
                          <td className="tabular w-16 py-1.5 pr-4 text-right text-muted-foreground">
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
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
