import { useMemo, useState } from 'react';
import { BarChart3, KeyRound, RefreshCw, Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  EmptyState,
  ErrorState,
  LoadingState,
} from '@/components/EmptyState';
import { useUsageSummary } from '@/hooks/useIpc';
import { cn, formatCompact, formatNumber } from '@/lib/utils';
import { useTranslation } from '@/lib/i18n';
import type { UsageSummaryArgs } from '@/lib/ipc';

/** `value` is state, not display — only the label is looked up. */
const RANGES = [
  { value: '1h', hours: 1 },
  { value: '24h', hours: 24 },
  { value: '7d', hours: 24 * 7 },
  { value: '30d', hours: 24 * 30 },
] as const;

type RangeValue = (typeof RANGES)[number]['value'];

/**
 * A horizontal bar sized relative to the largest row. Deliberately plain CSS
 * rather than a charting dependency — this is one bar per row and the pinned
 * dependency set has no chart library.
 */
function Bar({ value, max }: { value: number; max: number }) {
  const pct = max === 0 ? 0 : Math.max(4, Math.round((value / max) * 100));
  return (
    <div className="usage-bar-track">
      <div className="usage-bar-fill" style={{ width: `${pct}%` }} />
    </div>
  );
}

function Stat({
  title,
  value,
  hint,
  tone,
  accent,
}: {
  title: string;
  value: string;
  hint?: string;
  tone?: 'good' | 'bad';
  accent?: 'primary' | 'active' | 'dead' | 'muted';
}) {
  return (
    <div className="relative flex min-w-0 flex-1 flex-col gap-1.5 px-4 py-3.5 first:pl-5 last:pr-5">
      {accent !== undefined && (
        <span
          aria-hidden
          className={cn(
            'absolute inset-x-4 top-0 h-0.5 rounded-full opacity-80',
            accent === 'primary' && 'bg-primary/70',
            accent === 'active' && 'bg-status-active/70',
            accent === 'dead' && 'bg-status-dead/70',
            accent === 'muted' && 'bg-muted-foreground/25',
          )}
        />
      )}
      <div className="text-[11px] font-medium text-muted-foreground">{title}</div>
      <div
        className={cn(
          'tabular text-[28px] font-semibold leading-none tracking-tight',
          tone === 'good' && 'text-status-active',
          tone === 'bad' && 'text-status-dead',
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

export function UsageScreen() {
  const { t } = useTranslation();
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
      <div className="shrink-0 border-b border-border/50 px-5 pb-3 pt-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h1 className="page-title">{t('app.nav.usage')}</h1>
            <p className="page-subtitle">
              {data === undefined
                ? t('common.none')
                : t('usage.inRange', {
                    count: data.totalRequests,
                    formatted: formatNumber(data.totalRequests),
                  })}
            </p>
          </div>
          <div className="flex items-center gap-2 pt-1">
            <Select
              value={range}
              onValueChange={(v) => setRange(v as RangeValue)}
            >
              <SelectTrigger
                className="w-36 rounded-full border-border/60 bg-card shadow-none"
                aria-label={t('usage.rangeAria')}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RANGES.map((r) => (
                  <SelectItem key={r.value} value={r.value}>
                    {t(`usage.range.${r.value}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              variant="ghost"
              size="icon"
              className="rounded-full"
              onClick={() => setRefreshToken((n) => n + 1)}
              aria-label={t('usage.refreshAria')}
            >
              <RefreshCw
                className={cn('h-3.5 w-3.5', usage.isFetching && 'animate-spin')}
              />
            </Button>
          </div>
        </div>
      </div>

      <div className="page-shell min-h-0 flex-1">
        <div className="page-inner !pt-5">
          {usage.isLoading ? (
            <div className="inset-group">
              <LoadingState label={t('usage.loading')} />
            </div>
          ) : usage.isError ? (
            <div className="inset-group">
              <ErrorState
                title={t('usage.loadFailed')}
                description={(usage.error as Error).message}
              />
            </div>
          ) : data === undefined || data.totalRequests === 0 ? (
            <div className="inset-group">
              <EmptyState
                icon={<BarChart3 className="h-5 w-5" strokeWidth={1.75} />}
                title={t('usage.empty')}
                description={t('usage.emptyHint')}
              />
            </div>
          ) : (
            <>
              <section className="inset-group">
                <div className="flex divide-x divide-border/50 overflow-x-auto">
                  <Stat
                    title={t('usage.stat.requests')}
                    value={formatNumber(data.totalRequests)}
                    hint={t('usage.stat.inRange')}
                    accent="primary"
                  />
                  <Stat
                    title={t('usage.stat.tokens')}
                    value={formatCompact(data.totalTokens)}
                    hint={
                      data.totalTokens === 0
                        ? t('usage.stat.tokensPending')
                        : t('usage.stat.total', {
                            formatted: formatNumber(data.totalTokens),
                          })
                    }
                    accent="muted"
                  />
                  <Stat
                    title={t('usage.stat.errorRate')}
                    value={`${(data.errorRate * 100).toFixed(1)}%`}
                    tone={data.errorRate > 0.1 ? 'bad' : 'good'}
                    hint={t('usage.stat.failed', {
                      count: Math.round(data.errorRate * data.totalRequests),
                    })}
                    accent={data.errorRate > 0.1 ? 'dead' : 'active'}
                  />
                  <Stat
                    title={t('usage.stat.keysUsed')}
                    value={String(data.byKey.length)}
                    hint={t('usage.stat.distinct')}
                    accent="primary"
                  />
                </div>
              </section>

              <div className="grid gap-4 lg:grid-cols-2">
                <Card className="overflow-hidden">
                  <CardHeader className="border-b border-border/45">
                    <CardTitle className="flex items-center gap-1.5">
                      <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
                      {t('usage.byKey')}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="px-0 pb-0">
                    <table className="w-full text-[12.5px]">
                      <thead className="table-head">
                        <tr className="border-b border-border/45">
                          <th className="px-5 py-2 text-left font-semibold">
                            {t('usage.col.key')}
                          </th>
                          <th className="w-24 px-2 py-2 text-right font-semibold">
                            {t('usage.col.requests')}
                          </th>
                          <th className="w-20 px-5 py-2 text-right font-semibold">
                            {t('usage.col.tokens')}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.byKey.slice(0, 20).map((row) => (
                          <tr
                            key={row.keyId}
                            className="border-b border-border/40 last:border-0 hover:bg-black/[0.02] dark:hover:bg-white/[0.03]"
                          >
                            <td className="max-w-0 px-5 py-2.5">
                              <div className="truncate font-mono text-[11px]">
                                {row.keyMasked}
                              </div>
                              <div className="mt-2">
                                <Bar
                                  value={row.requests}
                                  max={maxKeyRequests}
                                />
                              </div>
                            </td>
                            <td className="tabular px-2 py-2.5 text-right align-top text-muted-foreground">
                              {formatNumber(row.requests)}
                            </td>
                            <td className="tabular px-5 py-2.5 text-right align-top text-muted-foreground">
                              {formatCompact(row.tokens)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {data.byKey.length > 20 && (
                      <div className="px-5 py-2.5 text-2xs text-muted-foreground">
                        {t('usage.moreKeys', {
                          count: data.byKey.length - 20,
                        })}
                      </div>
                    )}
                  </CardContent>
                </Card>

                <Card className="overflow-hidden">
                  <CardHeader className="border-b border-border/45">
                    <CardTitle className="flex items-center gap-1.5">
                      <Sparkles className="h-3.5 w-3.5 text-muted-foreground" />
                      {t('usage.byModel')}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="px-0 pb-0">
                    <table className="w-full text-[12.5px]">
                      <thead className="table-head">
                        <tr className="border-b border-border/45">
                          <th className="px-5 py-2 text-left font-semibold">
                            {t('usage.col.model')}
                          </th>
                          <th className="w-24 px-2 py-2 text-right font-semibold">
                            {t('usage.col.requests')}
                          </th>
                          <th className="w-20 px-5 py-2 text-right font-semibold">
                            {t('usage.col.tokens')}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.byModel.map((row) => (
                          <tr
                            key={row.model}
                            className="border-b border-border/40 last:border-0 hover:bg-black/[0.02] dark:hover:bg-white/[0.03]"
                          >
                            <td className="max-w-0 px-5 py-2.5">
                              <div className="truncate">{row.model}</div>
                              <div className="mt-2">
                                <Bar
                                  value={row.requests}
                                  max={maxModelRequests}
                                />
                              </div>
                            </td>
                            <td className="tabular px-2 py-2.5 text-right align-top text-muted-foreground">
                              {formatNumber(row.requests)}
                            </td>
                            <td className="tabular px-5 py-2.5 text-right align-top text-muted-foreground">
                              {formatCompact(row.tokens)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </CardContent>
                </Card>
              </div>

              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {t('usage.attributionNote')}
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
