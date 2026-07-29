import { useMemo, useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useUsageSummary } from '@/hooks/useIpc';
import { cn, formatCompact, formatNumber } from '@/lib/utils';
import type { UsageSummaryArgs } from '@/lib/ipc';

const RANGES = [
  { value: '1h', label: 'Last hour', hours: 1 },
  { value: '24h', label: 'Last 24 hours', hours: 24 },
  { value: '7d', label: 'Last 7 days', hours: 24 * 7 },
  { value: '30d', label: 'Last 30 days', hours: 24 * 30 },
] as const;

type RangeValue = (typeof RANGES)[number]['value'];

/**
 * A horizontal bar sized relative to the largest row. Deliberately plain CSS
 * rather than a charting dependency — this is one bar per row and the pinned
 * dependency set has no chart library.
 */
function Bar({ value, max }: { value: number; max: number }) {
  const pct = max === 0 ? 0 : Math.max(1, Math.round((value / max) * 100));
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
      <div
        className="h-full rounded-full bg-primary/60 transition-[width] duration-300"
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

function Stat({
  title,
  value,
  hint,
  tone,
}: {
  title: string;
  value: string;
  hint?: string;
  tone?: 'good' | 'bad';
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
            tone === 'good' && 'text-status-active',
            tone === 'bad' && 'text-status-dead',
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

export function UsageScreen() {
  const [range, setRange] = useState<RangeValue>('24h');
  const [refreshToken, setRefreshToken] = useState(0);

  const args = useMemo<UsageSummaryArgs>(() => {
    const hours = RANGES.find((r) => r.value === range)?.hours ?? 24;
    const to = new Date();
    const from = new Date(to.getTime() - hours * 3600 * 1000);
    return { rangeFrom: from.toISOString(), rangeTo: to.toISOString() };
    // refreshToken deliberately participates: it re-anchors "now".
  }, [range, refreshToken]);

  const usage = useUsageSummary(args, refreshToken);
  const data = usage.data;

  const maxKeyRequests = Math.max(
    1,
    ...(data?.byKey ?? []).map((k) => k.requests),
  );
  const maxModelRequests = Math.max(
    1,
    ...(data?.byModel ?? []).map((m) => m.requests),
  );

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-3 border-b px-3 py-2">
        <Select value={range} onValueChange={(v) => setRange(v as RangeValue)}>
          <SelectTrigger className="w-40" aria-label="Time range">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {RANGES.map((r) => (
              <SelectItem key={r.value} value={r.value}>
                {r.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <span className="text-xs text-muted-foreground">
          {data === undefined
            ? '—'
            : `${formatNumber(data.totalRequests)} requests in range`}
        </span>

        <Button
          variant="ghost"
          size="icon"
          className="ml-auto"
          onClick={() => setRefreshToken((t) => t + 1)}
          aria-label="Refresh usage"
        >
          <RefreshCw
            className={cn('h-3.5 w-3.5', usage.isFetching && 'animate-spin')}
          />
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {usage.isLoading ? (
          <div className="flex items-center justify-center gap-2 p-8 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading usage…
          </div>
        ) : usage.isError ? (
          <div className="p-8 text-center text-sm text-destructive">
            {(usage.error as Error).message}
          </div>
        ) : data === undefined || data.totalRequests === 0 ? (
          <div className="p-8 text-center text-sm text-muted-foreground">
            No requests in this range.
          </div>
        ) : (
          <div className="mx-auto flex max-w-5xl flex-col gap-4">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Stat
                title="Requests"
                value={formatNumber(data.totalRequests)}
                hint="in range"
              />
              <Stat
                title="Tokens"
                value={formatCompact(data.totalTokens)}
                hint={`${formatNumber(data.totalTokens)} total`}
              />
              <Stat
                title="Error rate"
                value={`${(data.errorRate * 100).toFixed(1)}%`}
                tone={data.errorRate > 0.1 ? 'bad' : 'good'}
                hint={`${Math.round(data.errorRate * data.totalRequests)} failed`}
              />
              <Stat
                title="Keys used"
                value={String(data.byKey.length)}
                hint="distinct in range"
              />
            </div>

            <div className="grid gap-4 lg:grid-cols-2">
              <Card>
                <CardHeader>
                  <CardTitle>By key</CardTitle>
                </CardHeader>
                <CardContent className="px-0">
                  <table className="w-full text-xs">
                    <thead className="text-2xs uppercase tracking-wide text-muted-foreground">
                      <tr className="border-b">
                        <th className="px-4 py-1 text-left font-medium">Key</th>
                        <th className="w-24 px-2 py-1 text-right font-medium">
                          Requests
                        </th>
                        <th className="w-20 px-4 py-1 text-right font-medium">
                          Tokens
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.byKey.slice(0, 20).map((row) => (
                        <tr
                          key={row.keyId}
                          className="border-b last:border-0 hover:bg-accent/40"
                        >
                          <td className="max-w-0 px-4 py-1.5">
                            <div className="truncate font-mono text-2xs">
                              {row.keyMasked}
                            </div>
                            <div className="mt-1">
                              <Bar value={row.requests} max={maxKeyRequests} />
                            </div>
                          </td>
                          <td className="tabular px-2 py-1.5 text-right align-top text-muted-foreground">
                            {formatNumber(row.requests)}
                          </td>
                          <td className="tabular px-4 py-1.5 text-right align-top text-muted-foreground">
                            {formatCompact(row.tokens)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {data.byKey.length > 20 && (
                    <div className="px-4 pt-2 text-2xs text-muted-foreground">
                      +{data.byKey.length - 20} more keys
                    </div>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>By model</CardTitle>
                </CardHeader>
                <CardContent className="px-0">
                  <table className="w-full text-xs">
                    <thead className="text-2xs uppercase tracking-wide text-muted-foreground">
                      <tr className="border-b">
                        <th className="px-4 py-1 text-left font-medium">
                          Model
                        </th>
                        <th className="w-24 px-2 py-1 text-right font-medium">
                          Requests
                        </th>
                        <th className="w-20 px-4 py-1 text-right font-medium">
                          Tokens
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.byModel.map((row) => (
                        <tr
                          key={row.model}
                          className="border-b last:border-0 hover:bg-accent/40"
                        >
                          <td className="max-w-0 px-4 py-1.5">
                            <div className="truncate">{row.model}</div>
                            <div className="mt-1">
                              <Bar
                                value={row.requests}
                                max={maxModelRequests}
                              />
                            </div>
                          </td>
                          <td className="tabular px-2 py-1.5 text-right align-top text-muted-foreground">
                            {formatNumber(row.requests)}
                          </td>
                          <td className="tabular px-4 py-1.5 text-right align-top text-muted-foreground">
                            {formatCompact(row.tokens)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </CardContent>
              </Card>
            </div>

            <p className="text-2xs leading-relaxed text-muted-foreground">
              Only requests that reached a key are attributed. Failures where
              the pool was empty have no key to bill, so they count towards the
              error rate but appear in neither table.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
