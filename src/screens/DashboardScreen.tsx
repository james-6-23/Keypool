import { useMemo } from 'react';
import { toast } from 'sonner';
import { Play, Square, Copy, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { StatusCode } from '@/components/StatusCode';
import { useKeys, useServerStatus, useServerToggle } from '@/hooks/useIpc';
import { useRecentRequests } from '@/hooks/useIpcEvents';
import { cn, formatClock, formatCompact, formatUptime } from '@/lib/utils';
import type { KeyStatus } from '@/lib/ipc';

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
                    {recent.map((log) => (
                      <tr
                        key={log.id}
                        className="border-b last:border-0 hover:bg-accent/40"
                      >
                        <td className="tabular w-16 py-1.5 pl-4 text-muted-foreground">
                          {formatClock(log.ts)}
                        </td>
                        <td className="w-12 py-1.5">
                          <StatusCode code={log.statusCode} />
                        </td>
                        <td className="w-40 truncate py-1.5 font-mono text-2xs text-muted-foreground">
                          {log.endpoint}
                        </td>
                        <td className="truncate py-1.5 pr-2">
                          {log.model ?? (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                        <td className="w-28 truncate py-1.5 font-mono text-2xs text-muted-foreground">
                          {log.keyMasked ?? '—'}
                        </td>
                        <td className="tabular w-16 py-1.5 pr-2 text-right text-muted-foreground">
                          {log.latencyMs}ms
                        </td>
                        <td className="tabular w-16 py-1.5 pr-4 text-right text-muted-foreground">
                          {log.promptTokens === null &&
                          log.completionTokens === null
                            ? '—'
                            : formatCompact(
                                (log.promptTokens ?? 0) +
                                  (log.completionTokens ?? 0),
                              )}
                        </td>
                      </tr>
                    ))}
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
