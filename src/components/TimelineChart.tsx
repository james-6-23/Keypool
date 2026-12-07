import { useId, useState } from 'react';
import { cn, formatCompact, formatNumber } from '@/lib/utils';
import { currentLocale, useTranslation } from '@/lib/i18n';
import type { UsageBucket } from '@/lib/ipc';

function formatBucketTime(iso: string, spanMs: number): string {
  const date = new Date(iso);
  const locale = currentLocale();
  if (spanMs <= 36 * 3600 * 1000) {
    return date.toLocaleTimeString(locale, {
      hour: '2-digit',
      minute: '2-digit',
    });
  }
  return date.toLocaleDateString(locale, { month: 'numeric', day: 'numeric' });
}

/** Round a half-scale step up to 1 / 2 / 5 × 10ⁿ so axis ticks are whole, readable numbers. */
function niceStep(raw: number): number {
  if (raw <= 1) return 1;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const unit = raw / pow;
  const nice = unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10;
  return nice * pow;
}

/**
 * Stacked request/error columns over a usage timeline. Plain elements rather
 * than a charting dependency: one bar per bucket and a hover readout is all
 * the screen needs.
 */
export function TimelineChart({
  buckets,
  rangeTo,
  height = 168,
}: {
  buckets: readonly UsageBucket[];
  rangeTo: string;
  height?: number;
}) {
  const { t } = useTranslation();
  const [hover, setHover] = useState<number | null>(null);
  const first = buckets[0];
  if (first === undefined) return null;

  const peak = Math.max(0, ...buckets.map((b) => b.requests));
  const step = niceStep(peak / 2);
  const max = step * 2;
  const total = buckets.reduce((n, b) => n + b.requests, 0);
  const spanMs = new Date(rangeTo).getTime() - new Date(first.start).getTime();
  const bucketEnd = (index: number) => buckets[index + 1]?.start ?? rangeTo;
  const ticks = [max, step, 0];
  const labelEvery = Math.max(1, Math.ceil(buckets.length / 6));
  const active = hover === null ? null : buckets[hover];

  return (
    <div
      role="img"
      aria-label={t('usage.trend.aria', {
        total: formatNumber(total),
        peak: formatNumber(peak),
      })}
      className="flex gap-3"
    >
      <div
        className="tabular flex shrink-0 flex-col justify-between pb-5 text-right text-[10.5px] text-muted-foreground"
        style={{ height }}
        aria-hidden
      >
        {ticks.map((tick, index) => (
          <span key={index} className="-translate-y-1/2 leading-none">
            {formatCompact(tick)}
          </span>
        ))}
      </div>

      <div className="relative min-w-0 flex-1" style={{ height }}>
        <div
          className="pointer-events-none absolute inset-x-0 top-0 flex flex-col justify-between"
          style={{ bottom: 20 }}
          aria-hidden
        >
          {ticks.map((_, index) => (
            <span
              key={index}
              className={cn(
                'h-px w-full',
                index === ticks.length - 1
                  ? 'bg-border'
                  : 'bg-[linear-gradient(90deg,hsl(var(--border))_50%,transparent_50%)] bg-[length:6px_1px]',
              )}
            />
          ))}
        </div>

        <div
          className="absolute inset-x-0 top-0 flex items-end gap-[3px]"
          style={{ bottom: 20 }}
          onMouseLeave={() => setHover(null)}
          aria-hidden
        >
          {buckets.map((bucket, index) => {
            const succeeded = bucket.requests - bucket.errors;
            const isHover = hover === index;
            return (
              <div
                key={bucket.start}
                className={cn(
                  'group flex h-full min-w-0 flex-1 flex-col justify-end rounded-t-[4px] transition-colors duration-150',
                  isHover && 'bg-foreground/[0.045]',
                )}
                onMouseEnter={() => setHover(index)}
              >
                <div
                  className={cn(
                    'flex w-full flex-col justify-end overflow-hidden rounded-t-[3px] transition-opacity duration-150',
                    hover !== null && !isHover && 'opacity-45',
                  )}
                  style={{
                    height: `${(bucket.requests / max) * 100}%`,
                    minHeight: bucket.requests > 0 ? 2 : 0,
                  }}
                >
                  {bucket.errors > 0 && (
                    <span
                      className="w-full shrink-0 bg-status-dead/85"
                      style={{
                        height: `${(bucket.errors / bucket.requests) * 100}%`,
                        minHeight: 2,
                      }}
                    />
                  )}
                  {succeeded > 0 && (
                    <span className="w-full flex-1 bg-primary/75" />
                  )}
                </div>
                {bucket.requests === 0 && (
                  <span className="h-[2px] w-full rounded-full bg-foreground/[0.06]" />
                )}
              </div>
            );
          })}
        </div>

        <div
          className="absolute inset-x-0 bottom-0 flex h-4 gap-[3px] text-[10.5px] text-muted-foreground"
          aria-hidden
        >
          {buckets.map((bucket, index) => (
            <span
              key={bucket.start}
              className="tabular min-w-0 flex-1 overflow-visible whitespace-nowrap"
            >
              {index % labelEvery === 0
                ? formatBucketTime(bucket.start, spanMs)
                : ''}
            </span>
          ))}
        </div>

        {active !== null && active !== undefined && hover !== null && (
          <div
            className="pointer-events-none absolute top-0 z-10 w-max -translate-x-1/2 rounded-lg border border-border/80 bg-popover/95 px-2.5 py-2 text-[11.5px] shadow-elevated backdrop-blur-xl dark:border-white/[0.08]"
            style={{
              left: `${Math.min(88, Math.max(12, ((hover + 0.5) / buckets.length) * 100))}%`,
            }}
          >
            <div className="tabular mb-1 font-medium text-foreground">
              {formatBucketTime(active.start, spanMs)} –{' '}
              {formatBucketTime(bucketEnd(hover), spanMs)}
            </div>
            <div className="flex items-center gap-1.5 text-muted-foreground">
              <span className="h-2 w-2 rounded-[2px] bg-primary/75" />
              {t('usage.trend.success')}
              <span className="tabular ml-auto pl-3 font-medium text-foreground">
                {formatNumber(active.requests - active.errors)}
              </span>
            </div>
            <div className="flex items-center gap-1.5 text-muted-foreground">
              <span className="h-2 w-2 rounded-[2px] bg-status-dead/85" />
              {t('usage.trend.errors')}
              <span className="tabular ml-auto pl-3 font-medium text-foreground">
                {formatNumber(active.errors)}
              </span>
            </div>
            <div className="mt-1 flex items-center gap-1.5 border-t border-border/60 pt-1 text-muted-foreground">
              <span>{t('workbench.logs.tokens')}</span>
              <span className="tabular ml-auto pl-3 font-medium text-foreground">
                {formatNumber(active.tokens)}
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** Tiny request-count area line for summary cards. */
export function Sparkline({
  buckets,
  className,
}: {
  buckets: readonly UsageBucket[];
  className?: string;
}) {
  const gradientId = useId();
  if (buckets.length < 2) return null;
  const max = Math.max(1, ...buckets.map((b) => b.requests));
  const step = 100 / (buckets.length - 1);
  const points = buckets.map(
    (b, i) => [i * step, 28 - (b.requests / max) * 26] as const,
  );
  const line = points
    .map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(2)},${y.toFixed(2)}`)
    .join(' ');
  const area = `${line} L100,30 L0,30 Z`;

  return (
    <svg
      viewBox="0 0 100 30"
      preserveAspectRatio="none"
      className={cn('overflow-visible', className)}
      aria-hidden
    >
      <defs>
        <linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity="0.28" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${gradientId})`} />
      <path
        d={line}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
