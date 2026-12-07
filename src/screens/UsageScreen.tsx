import { useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  ArrowUpRight,
  RefreshCw,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { AnimatedNumber } from '@/components/AnimatedNumber';
import { EmptyState } from '@/components/EmptyState';
import { TableSkeleton } from '@/components/Skeleton';
import { TimelineChart } from '@/components/TimelineChart';
import { useKeys, useUsageSummary } from '@/hooks/useIpc';
import { useTranslation } from '@/lib/i18n';
import {
  useWorkbench,
  type UsageRangeId,
} from '@/stores/workbenchStore';
import { cn, formatCompact, formatNumber } from '@/lib/utils';

const RANGES: ReadonlyArray<{
  id: UsageRangeId;
  ms: number;
  buckets: number;
}> = [
  { id: '1h', ms: 60 * 60 * 1000, buckets: 12 },
  { id: '24h', ms: 24 * 60 * 60 * 1000, buckets: 24 },
  { id: '7d', ms: 7 * 24 * 60 * 60 * 1000, buckets: 28 },
  { id: '30d', ms: 30 * 24 * 60 * 60 * 1000, buckets: 30 },
];

export function UsageScreen() {
  const { t } = useTranslation();
  const wb = useWorkbench('providerScope', 'usageRange');
  const keysQuery = useKeys();

  const [anchor, setAnchor] = useState(() => Date.now());
  const [refreshToken, setRefreshToken] = useState(0);
  const [showAllKeys, setShowAllKeys] = useState(false);

  const rangeSpec = RANGES.find((r) => r.id === wb.usageRange) ?? RANGES[1]!;

  const args = useMemo(
    () => ({
      rangeFrom: new Date(anchor - rangeSpec.ms).toISOString(),
      rangeTo: new Date(anchor).toISOString(),
      buckets: rangeSpec.buckets,
      provider: wb.providerScope === 'all' ? undefined : wb.providerScope,
    }),
    [anchor, rangeSpec, wb.providerScope],
  );

  const usage = useUsageSummary(args, refreshToken);
  const keyById = useMemo(
    () => new Map((keysQuery.data ?? []).map((k) => [k.id, k])),
    [keysQuery.data],
  );

  const refresh = () => {
    setAnchor(Date.now());
    setRefreshToken((n) => n + 1);
  };

  const data = usage.data;

  // When nearly all traffic sits in the newest slice of a long range the
  // chart is a flat line with one spike; offer the shorter range instead.
  const zoomHint = useMemo(() => {
    if (!data) return null;
    const rangeIndex = RANGES.findIndex((r) => r.id === rangeSpec.id);
    const shorter = rangeIndex > 0 ? RANGES[rangeIndex - 1] : undefined;
    if (!shorter) return null;
    const total = data.timeline.reduce((n, b) => n + b.requests, 0);
    if (total === 0) return null;
    const busy = data.timeline.filter((b) => b.requests > 0).length;
    if (busy > Math.ceil(data.timeline.length / 4)) return null;
    const cutoff = new Date(data.rangeTo).getTime() - shorter.ms;
    const recent = data.timeline
      .filter((b) => new Date(b.start).getTime() >= cutoff - 1)
      .reduce((n, b) => n + b.requests, 0);
    return recent / total >= 0.8 ? shorter : null;
  }, [data, rangeSpec.id]);
  const visibleByKey = showAllKeys
    ? (data?.byKey ?? [])
    : (data?.byKey ?? []).slice(0, 20);
  const maxKeyReq = Math.max(1, ...(data?.byKey.map((k) => k.requests) ?? [1]));
  const maxModelReq = Math.max(
    1,
    ...(data?.byModel.map((m) => m.requests) ?? [1]),
  );

  return (
    <div className="page-shell">
      <div className="page-inner">
        {/* Range selector & refresh bar */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="seg-track" role="tablist">
            {RANGES.map((r) => (
              <button
                key={r.id}
                type="button"
                role="tab"
                aria-selected={wb.usageRange === r.id}
                data-active={wb.usageRange === r.id}
                onClick={() => wb.setUsageRange(r.id)}
                className="seg-item"
              >
                {t(`usage.range.${r.id}`)}
              </button>
            ))}
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={refresh}
            className="h-8 gap-1.5 text-[12px]"
          >
            <RefreshCw
              className={cn('h-3.5 w-3.5', usage.isFetching && 'animate-spin')}
              aria-hidden
            />
            <span>{t('common.refresh')}</span>
          </Button>
        </div>

        {usage.isLoading ? (
          <TableSkeleton label={t('usage.loading')} rows={6} />
        ) : usage.isError ? (
          <div className="panel flex flex-col items-center justify-center gap-2 py-12 text-center">
            <AlertCircle className="h-6 w-6 text-status-dead" />
            <p className="text-[13px] font-medium">{usage.error.message}</p>
            <Button type="button" size="sm" variant="outline" onClick={refresh}>
              {t('common.refresh')}
            </Button>
          </div>
        ) : !data ? null : (
          <>
            {/* 4 KPI cards (now powered by real Phase 10 token counts) */}
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <div className="panel p-4">
                <div className="text-[11.5px] text-muted-foreground">
                  {t('usage.kpi.requests')}
                </div>
                <div className="tabular mt-1 text-[22px] font-semibold tracking-tight">
                  <AnimatedNumber value={data.totalRequests} />
                </div>
              </div>
              <div className="panel p-4">
                <div className="text-[11.5px] text-muted-foreground">
                  {t('usage.kpi.tokens')}
                </div>
                <div className="tabular mt-1 text-[22px] font-semibold tracking-tight text-primary">
                  {formatCompact(data.totalTokens)}
                </div>
              </div>
              <div className="panel p-4">
                <div className="text-[11.5px] text-muted-foreground">
                  {t('usage.kpi.errorRate')}
                </div>
                <div
                  className={cn(
                    'tabular mt-1 text-[22px] font-semibold tracking-tight',
                    data.errorRate > 0.1
                      ? 'text-status-dead'
                      : data.errorRate > 0.02
                        ? 'text-status-cooling'
                        : 'text-foreground',
                  )}
                >
                  {(data.errorRate * 100).toFixed(1)}%
                </div>
              </div>
              <div className="panel p-4">
                <div className="text-[11.5px] text-muted-foreground">
                  {t('usage.kpi.keysUsed')}
                </div>
                <div className="tabular mt-1 text-[22px] font-semibold tracking-tight">
                  <AnimatedNumber value={data.byKey.length} />
                </div>
              </div>
            </div>

            {/* Timeline Chart */}
            <section className="panel">
              <div className="panel-header">
                <span className="panel-title">{t('usage.timeline.title')}</span>
                {zoomHint ? (
                  <button
                    type="button"
                    onClick={() => wb.setUsageRange(zoomHint.id)}
                    className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2.5 py-1 text-[11.5px] font-medium text-primary transition-colors hover:bg-primary/[0.16]"
                  >
                    {t('usage.timeline.zoomHint', {
                      range: t(`usage.range.${zoomHint.id}`),
                    })}
                    <ArrowRight className="h-3 w-3" aria-hidden />
                  </button>
                ) : (
                  <div className="flex items-center gap-3 text-[11.5px] text-muted-foreground">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="h-2 w-2 rounded-[2px] bg-primary/75" />
                      {t('usage.trend.success')}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="h-2 w-2 rounded-[2px] bg-status-dead/85" />
                      {t('usage.trend.errors')}
                    </span>
                  </div>
                )}
              </div>
              <div className="p-4">
                <TimelineChart
                  buckets={data.timeline}
                  rangeTo={data.rangeTo}
                />
              </div>
            </section>

            {/* Interactive Ranked Breakdowns: By Key + By Model */}
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <section className="panel flex flex-col">
                <div className="panel-header">
                  <span className="panel-title">{t('usage.byKey.title')}</span>
                  <span className="tabular text-[11.5px] text-muted-foreground">
                    {data.byKey.length}
                  </span>
                </div>
                {data.byKey.length === 0 ? (
                  <EmptyState
                    title={t('usage.empty.title')}
                    description={t('usage.empty.desc')}
                  />
                ) : (
                  <div className="divide-y divide-border/60">
                    {visibleByKey.map((row) => {
                      const meta = keyById.get(row.keyId);
                      return (
                        <button
                          key={row.keyId}
                          type="button"
                          onClick={() => wb.openKeyInspector(row.keyId)}
                          className="row-hover flex w-full flex-col gap-1.5 px-4 py-2.5 text-left"
                        >
                          <div className="flex items-center justify-between gap-2 text-[12px]">
                            <span className="min-w-0 truncate font-medium">
                              {meta?.label || row.keyMasked}
                              {meta?.label && (
                                <span className="ml-1.5 font-mono text-[11px] font-normal text-muted-foreground">
                                  {row.keyMasked}
                                </span>
                              )}
                            </span>
                            <span className="tabular flex shrink-0 items-center gap-3 text-[11.5px] text-muted-foreground">
                              <span>{formatCompact(row.tokens)} tok</span>
                              <strong className="text-foreground">
                                {formatNumber(row.requests)}
                              </strong>
                              <ArrowUpRight className="h-3 w-3 opacity-50" />
                            </span>
                          </div>
                          <div className="usage-bar-track">
                            <div
                              className="usage-bar-fill"
                              style={{
                                width: `${(row.requests / maxKeyReq) * 100}%`,
                              }}
                            />
                          </div>
                        </button>
                      );
                    })}
                    {data.byKey.length > 20 && (
                      <div className="px-4 py-2 text-center">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 text-[11.5px]"
                          onClick={() => setShowAllKeys((v) => !v)}
                        >
                          {showAllKeys
                            ? t('workbench.usage.showTopKeys')
                            : t('workbench.usage.showAllKeys', {
                                count: data.byKey.length,
                              })}
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              </section>

              <section className="panel flex flex-col">
                <div className="panel-header">
                  <span className="panel-title">
                    {t('usage.byModel.title')}
                  </span>
                  <span className="tabular text-[11.5px] text-muted-foreground">
                    {data.byModel.length}
                  </span>
                </div>
                {data.byModel.length === 0 ? (
                  <EmptyState
                    title={t('usage.empty.title')}
                    description={t('usage.empty.desc')}
                  />
                ) : (
                  <div className="divide-y divide-border/60">
                    {data.byModel.map((row) => (
                      <button
                        key={row.model}
                        type="button"
                        onClick={() =>
                          wb.openLogsForModel(row.model, wb.providerScope)
                        }
                        className="row-hover flex w-full flex-col gap-1.5 px-4 py-2.5 text-left"
                      >
                        <div className="flex items-center justify-between gap-2 text-[12px]">
                          <span className="min-w-0 truncate font-mono text-[11.5px]">
                            {row.model}
                          </span>
                          <span className="tabular flex shrink-0 items-center gap-3 text-[11.5px] text-muted-foreground">
                            <span>{formatCompact(row.tokens)} tok</span>
                            <strong className="text-foreground">
                              {formatNumber(row.requests)}
                            </strong>
                            <ArrowUpRight className="h-3 w-3 opacity-50" />
                          </span>
                        </div>
                        <div className="usage-bar-track">
                          <div
                            className="usage-bar-fill"
                            style={{
                              width: `${(row.requests / maxModelReq) * 100}%`,
                            }}
                          />
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
