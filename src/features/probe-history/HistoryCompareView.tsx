import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  GitCompareArrows,
  Minus,
  Plus,
  TrendingDown,
  TrendingUp,
  X,
  XCircle,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import type { ProbeModelResult, ProbeRunDetail } from '@/lib/ipc/types';
import { useTranslation } from '@/lib/i18n';
import { cn, formatDateTime } from '@/lib/utils';
import { VendorIcon } from '@/features/endpoint-lab/ProviderBrandIcon';
import {
  formatLatencyMs,
  protocolShortLabelKey,
} from '@/features/endpoint-lab/types';
import {
  compareRunDetails,
  type ModelDiffChange,
} from './historyFormat';

function RunSideBadge({
  side,
  detail,
  passRateVal,
  avgTtft,
  avgTps,
}: {
  side: 'A' | 'B';
  detail: ProbeRunDetail;
  passRateVal: number | null;
  avgTtft: number | null;
  avgTps: number | null;
}) {
  const { t } = useTranslation();
  const { run } = detail;
  return (
    <div className="surface-card rounded-2xl p-3.5">
      <div className="flex items-center gap-2">
        <span
          className={cn(
            'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md font-mono text-[11px] font-bold',
            side === 'A'
              ? 'bg-primary text-primary-foreground'
              : 'bg-violet-500 text-white',
          )}
        >
          {side}
        </span>
        <VendorIcon
          vendorHint={run.vendorHint}
          baseUrl={run.baseUrl}
          size={15}
        />
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-foreground">
          {run.host}
        </span>
        <span className="rounded-md bg-foreground/[0.06] px-1.5 py-px text-[10px] text-muted-foreground">
          {t(protocolShortLabelKey(run.protocol))}
        </span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-2 text-[10.5px] text-muted-foreground">
        <span className="tabular">
          {formatDateTime(run.startedAt ?? run.createdAt)}
        </span>
        {run.keyMasked && (
          <code className="rounded bg-foreground/[0.05] px-1.5 py-px font-mono">
            {run.keyMasked}
          </code>
        )}
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-4 border-t border-border/50 pt-2 text-[11.5px]">
        <div>
          <span className="text-muted-foreground">
            {t('history.compare.passRate')}{' '}
          </span>
          <span className="tabular font-semibold text-foreground">
            {passRateVal === null ? '—' : `${passRateVal}%`} (
            {run.modelsPassed}/{run.modelsTotal})
          </span>
        </div>
        <div>
          <span className="text-muted-foreground">
            {t('history.compare.avgTtft')}{' '}
          </span>
          <span className="tabular font-mono font-semibold text-foreground">
            {formatLatencyMs(avgTtft)}
          </span>
        </div>
        <div>
          <span className="text-muted-foreground">
            {t('history.compare.avgTps')}{' '}
          </span>
          <span className="tabular font-mono font-semibold text-foreground">
            {avgTps === null ? '—' : `${avgTps.toFixed(1)} tok/s`}
          </span>
        </div>
      </div>
    </div>
  );
}

function SideCell({ res }: { res: ProbeModelResult | null }) {
  const { t } = useTranslation();
  if (!res) {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground/55">
        <Minus className="h-3 w-3" />—
      </span>
    );
  }
  const passed = res.status === 'passed';
  return (
    <div className="min-w-0 space-y-0.5">
      <div className="flex items-center gap-1.5 text-[11.5px]">
        {passed ? (
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-status-active" />
        ) : (
          <XCircle className="h-3.5 w-3.5 shrink-0 text-status-dead" />
        )}
        <span className="tabular font-mono text-foreground/90">
          {formatLatencyMs(res.ttftMs)}
        </span>
        {res.tokensPerSec !== null && (
          <span className="tabular font-mono text-[10.5px] text-muted-foreground">
            · {res.tokensPerSec.toFixed(1)} tok/s
          </span>
        )}
      </div>
      {res.modelMismatch && res.returnedModel && (
        <div className="truncate font-mono text-[10px] text-status-cooling">
          → {res.returnedModel}
        </div>
      )}
      {!passed && (
        <div className="truncate text-[10.5px] text-status-dead/85">
          {res.httpStatus ? `HTTP ${res.httpStatus}` : t('lab.models.failed')}
        </div>
      )}
    </div>
  );
}

function ChangeBadge({ change }: { change: ModelDiffChange }) {
  const { t } = useTranslation();
  switch (change) {
    case 'regressed':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-status-dead/12 px-2 py-0.5 text-[10.5px] font-medium text-status-dead">
          <XCircle className="h-3 w-3" />
          {t('history.compare.statusRegressed')}
        </span>
      );
    case 'recovered':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-status-active/12 px-2 py-0.5 text-[10.5px] font-medium text-status-active">
          <CheckCircle2 className="h-3 w-3" />
          {t('history.compare.statusRecovered')}
        </span>
      );
    case 'drift':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-status-cooling/15 px-2 py-0.5 text-[10.5px] font-medium text-status-cooling">
          <AlertTriangle className="h-3 w-3" />
          {t('history.compare.statusDrift')}
        </span>
      );
    case 'added':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-primary/12 px-2 py-0.5 text-[10.5px] font-medium text-primary">
          <Plus className="h-3 w-3" />
          {t('history.compare.statusAdded')}
        </span>
      );
    case 'removed':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-foreground/[0.07] px-2 py-0.5 text-[10.5px] font-medium text-muted-foreground">
          <Minus className="h-3 w-3" />
          {t('history.compare.statusRemoved')}
        </span>
      );
    case 'same':
      return (
        <span className="text-[10.5px] text-muted-foreground/70">
          {t('history.compare.statusSame')}
        </span>
      );
  }
}

export function HistoryCompareView({
  base,
  target,
  onSwap,
  onExit,
}: {
  base: ProbeRunDetail;
  target: ProbeRunDetail;
  onSwap: () => void;
  onExit: () => void;
}) {
  const { t } = useTranslation();
  const [onlyDiff, setOnlyDiff] = useState(false);

  const comparison = useMemo(
    () => compareRunDetails(base, target),
    [base, target],
  );

  const visibleRows = useMemo(
    () =>
      onlyDiff
        ? comparison.rows.filter(
            (r) =>
              r.change !== 'same' ||
              (r.ttftDeltaMs !== null && Math.abs(r.ttftDeltaMs) >= 150),
          )
        : comparison.rows,
    [comparison.rows, onlyDiff],
  );

  return (
    <div className="space-y-4 pb-4">
      {/* Sticky compare header */}
      <header className="sticky top-0 z-10 -mx-5 flex flex-wrap items-center justify-between gap-2 border-b border-border/50 bg-background/85 px-5 py-3 backdrop-blur-md">
        <div className="flex items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/12 text-primary">
            <GitCompareArrows className="h-4 w-4" aria-hidden />
          </span>
          <h2 className="text-[14.5px] font-semibold tracking-tight text-foreground">
            {t('history.compare.title')}
          </h2>
        </div>

        <div className="flex items-center gap-2">
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-muted-foreground select-none">
            <Switch
              checked={onlyDiff}
              onCheckedChange={setOnlyDiff}
              aria-label={t('history.compare.onlyDiff')}
            />
            <span>{t('history.compare.onlyDiff')}</span>
          </label>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onSwap}
            className="h-[30px] gap-1.5 rounded-full px-2.5 text-[11.5px]"
          >
            <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden />
            {t('history.compare.swap')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onExit}
            className="h-[30px] gap-1 rounded-full px-2.5 text-[11.5px] text-muted-foreground hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" aria-hidden />
            {t('history.compare.exit')}
          </Button>
        </div>
      </header>

      {/* A vs B Summary Cards */}
      <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
        <RunSideBadge
          side="A"
          detail={base}
          passRateVal={comparison.basePassRate}
          avgTtft={comparison.baseAvgTtft}
          avgTps={comparison.baseAvgTps}
        />
        <RunSideBadge
          side="B"
          detail={target}
          passRateVal={comparison.targetPassRate}
          avgTtft={comparison.targetAvgTtft}
          avgTps={comparison.targetAvgTps}
        />
      </div>

      {/* Change summary pills */}
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        {comparison.counts.regressed > 0 && (
          <span className="rounded-full bg-status-dead/12 px-2.5 py-0.5 font-medium text-status-dead">
            {t('history.compare.regressed', {
              count: comparison.counts.regressed,
            })}
          </span>
        )}
        {comparison.counts.drift > 0 && (
          <span className="rounded-full bg-status-cooling/15 px-2.5 py-0.5 font-medium text-status-cooling">
            {t('history.compare.drift', { count: comparison.counts.drift })}
          </span>
        )}
        {comparison.counts.recovered > 0 && (
          <span className="rounded-full bg-status-active/12 px-2.5 py-0.5 font-medium text-status-active">
            {t('history.compare.recovered', {
              count: comparison.counts.recovered,
            })}
          </span>
        )}
        {comparison.counts.added > 0 && (
          <span className="rounded-full bg-primary/12 px-2.5 py-0.5 font-medium text-primary">
            {t('history.compare.added', { count: comparison.counts.added })}
          </span>
        )}
        {comparison.counts.removed > 0 && (
          <span className="rounded-full bg-foreground/[0.07] px-2.5 py-0.5 font-medium text-muted-foreground">
            {t('history.compare.removed', {
              count: comparison.counts.removed,
            })}
          </span>
        )}
      </div>

      {/* Model diff matrix */}
      {visibleRows.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border/70 py-10 text-center text-[12px] text-muted-foreground">
          {t('history.compare.noDiff')}
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl border border-border/60 bg-card/55 divide-y divide-border/45">
          <div className="grid grid-cols-[minmax(160px,1.4fr)_minmax(110px,0.9fr)_minmax(110px,0.9fr)_minmax(110px,0.85fr)_minmax(90px,0.7fr)] items-center gap-3 bg-foreground/[0.03] px-3.5 py-2 text-[10.5px] font-medium text-muted-foreground">
            <span>{t('history.detail.resultsTitle')}</span>
            <span>{t('history.compare.baseline')}</span>
            <span>{t('history.compare.target')}</span>
            <span>TTFT Δ</span>
            <span className="text-right">{t('lab.drawer.status')}</span>
          </div>

          {visibleRows.map((row) => {
            const faster =
              row.ttftDeltaMs !== null && row.ttftDeltaMs < -20;
            const slower =
              row.ttftDeltaMs !== null && row.ttftDeltaMs > 20;
            return (
              <div
                key={row.modelId}
                className={cn(
                  'grid grid-cols-[minmax(160px,1.4fr)_minmax(110px,0.9fr)_minmax(110px,0.9fr)_minmax(110px,0.85fr)_minmax(90px,0.7fr)] items-center gap-3 px-3.5 py-2.5 text-[12px]',
                  row.change === 'regressed' && 'bg-status-dead/[0.03]',
                  row.change === 'drift' && 'bg-status-cooling/[0.03]',
                  row.change === 'recovered' && 'bg-status-active/[0.03]',
                )}
              >
                <code className="truncate font-mono text-[12px] font-medium text-foreground">
                  {row.modelId}
                </code>
                <SideCell res={row.base} />
                <SideCell res={row.target} />
                <div className="tabular font-mono text-[11px]">
                  {row.ttftDeltaMs !== null ? (
                    <span
                      className={cn(
                        'inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 font-medium',
                        faster && 'bg-status-active/12 text-status-active',
                        slower && 'bg-status-dead/10 text-status-dead',
                        !faster && !slower && 'text-muted-foreground',
                      )}
                    >
                      {faster ? (
                        <TrendingDown className="h-3 w-3" />
                      ) : slower ? (
                        <TrendingUp className="h-3 w-3" />
                      ) : null}
                      {row.ttftDeltaMs > 0 ? '+' : ''}
                      {Math.round(row.ttftDeltaMs)}ms
                    </span>
                  ) : (
                    <span className="text-muted-foreground/50">—</span>
                  )}
                </div>
                <div className="flex justify-end">
                  <ChangeBadge change={row.change} />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
