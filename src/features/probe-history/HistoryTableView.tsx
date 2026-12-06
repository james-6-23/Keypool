import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Ban,
  GitCompareArrows,
  KeyRound,
  Pin,
} from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import type { ProbeRunSummary } from '@/lib/ipc/types';
import { useTranslation } from '@/lib/i18n';
import { cn, formatClock } from '@/lib/utils';
import { VendorIcon } from '@/features/endpoint-lab/ProviderBrandIcon';
import { protocolShortLabelKey } from '@/features/endpoint-lab/types';
import { formatDuration, passRate } from './historyFormat';
import { PassBar } from './HistoryRunList';

type TableSortKey = 'time' | 'host' | 'passRate' | 'duration';

export function HistoryTableView({
  runs,
  selectedId,
  compact = false,
  compareBaseId = null,
  compareTargetId = null,
  batchMode = false,
  batchSelectedIds = new Set(),
  onSelect,
  onToggleBatch,
  onQuickPin,
  onQuickCompare,
}: {
  runs: ProbeRunSummary[];
  selectedId: string | null;
  compact?: boolean;
  compareBaseId?: string | null;
  compareTargetId?: string | null;
  batchMode?: boolean;
  batchSelectedIds?: Set<string>;
  onSelect: (id: string) => void;
  onToggleBatch: (id: string) => void;
  onQuickPin?: (run: ProbeRunSummary) => void;
  onQuickCompare?: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [sortKey, setSortKey] = useState<TableSortKey>('time');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  const toggleSort = (key: TableSortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'host' ? 'asc' : 'desc');
    }
  };

  const sortedRuns = useMemo(() => {
    if (sortKey === 'time' && sortDir === 'desc') return runs;
    const factor = sortDir === 'asc' ? 1 : -1;
    return [...runs].sort((a, b) => {
      switch (sortKey) {
        case 'host':
          return factor * a.host.localeCompare(b.host);
        case 'passRate': {
          const ra = passRate(a.modelsPassed, a.modelsTotal) ?? -1;
          const rb = passRate(b.modelsPassed, b.modelsTotal) ?? -1;
          return factor * (ra - rb);
        }
        case 'duration': {
          const da = a.durationMs ?? -1;
          const db = b.durationMs ?? -1;
          return factor * (da - db);
        }
        case 'time':
        default:
          return factor * a.createdAt.localeCompare(b.createdAt);
      }
    });
  }, [runs, sortKey, sortDir]);

  const roleFor = (id: string): 'A' | 'B' | null =>
    compareBaseId === id ? 'A' : compareTargetId === id ? 'B' : null;

  const gridClass = batchMode
    ? 'grid-cols-[26px_minmax(190px,2fr)_minmax(140px,1.2fr)_minmax(110px,1fr)_minmax(140px,1.2fr)_72px_108px_68px]'
    : 'grid-cols-[minmax(190px,2fr)_minmax(140px,1.2fr)_minmax(110px,1fr)_minmax(140px,1.2fr)_72px_108px_68px]';

  const renderSortBtn = (key: TableSortKey, label: string) => {
    const active = sortKey === key;
    return (
      <button
        type="button"
        onClick={() => toggleSort(key)}
        className={cn(
          'inline-flex items-center gap-1 text-[11px] font-medium transition-colors hover:text-foreground',
          active ? 'text-foreground' : 'text-muted-foreground',
        )}
      >
        <span>{label}</span>
        {active &&
          (sortDir === 'asc' ? (
            <ArrowUp className="h-3 w-3 text-primary" />
          ) : (
            <ArrowDown className="h-3 w-3 text-primary" />
          ))}
      </button>
    );
  };

  return (
    <div className="flex min-h-0 flex-col">
      {/* Sticky Sortable Header */}
      <div
        className={cn(
          'sticky top-0 z-10 grid items-center gap-2 border-b border-border/50 bg-card/90 px-3 py-1.5 text-[11px] font-medium text-muted-foreground backdrop-blur-md',
          gridClass,
        )}
      >
        {batchMode && <span />}
        <div>{renderSortBtn('host', t('history.table.host'))}</div>
        <div>{t('history.table.protocolProfile')}</div>
        <div>{t('history.table.key')}</div>
        <div>{renderSortBtn('passRate', t('history.table.passRate'))}</div>
        <div>{renderSortBtn('duration', t('history.table.duration'))}</div>
        <div>{renderSortBtn('time', t('history.table.time'))}</div>
        <div className="text-right">{t('history.table.actions')}</div>
      </div>

      {/* Rows */}
      <div
        role="listbox"
        aria-label={t('history.listAria')}
        className="divide-y divide-border/35 px-1.5 py-1"
      >
        {sortedRuns.map((run) => {
          const selected = run.id === selectedId;
          const compareRole = roleFor(run.id);
          const rate = passRate(run.modelsPassed, run.modelsTotal);
          const allOk = run.modelsTotal > 0 && run.modelsFailed === 0;
          const allFail = run.modelsTotal > 0 && run.modelsPassed === 0;
          const dateShort = new Date(run.createdAt).toLocaleDateString(
            i18n.language,
            { month: 'numeric', day: 'numeric' },
          );

          return (
            <div
              key={run.id}
              className={cn(
                'group relative grid items-center gap-2 rounded-lg px-1.5 text-[12px] transition-colors',
                compact ? 'py-1.5' : 'py-2',
                gridClass,
                selected || compareRole !== null
                  ? 'bg-primary/[0.085] shadow-[inset_0_0_0_1px_hsl(var(--primary)/0.25)]'
                  : 'hover:bg-foreground/[0.035] dark:hover:bg-white/[0.04]',
              )}
            >
              {batchMode && (
                <div className="flex items-center justify-center">
                  <Checkbox
                    checked={batchSelectedIds.has(run.id)}
                    onCheckedChange={() => onToggleBatch(run.id)}
                    aria-label={run.host}
                  />
                </div>
              )}

              {/* Host + Brand + Pin/Compare — acts as the accessible option trigger */}
              <button
                type="button"
                role="option"
                aria-selected={selected}
                data-run-id={run.id}
                onClick={() =>
                  batchMode ? onToggleBatch(run.id) : onSelect(run.id)
                }
                className="flex min-w-0 items-center gap-2 text-left focus-visible:outline-none"
              >
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-background/75 ring-1 ring-border/50">
                  <VendorIcon
                    vendorHint={run.vendorHint}
                    baseUrl={run.baseUrl}
                    size={13}
                  />
                </span>
                <span className="min-w-0 truncate font-semibold text-foreground">
                  {run.host}
                </span>
                {compareRole && (
                  <span
                    className={cn(
                      'inline-flex h-4 min-w-[16px] shrink-0 items-center justify-center rounded px-1 font-mono text-[10px] font-bold',
                      compareRole === 'A'
                        ? 'bg-primary text-primary-foreground'
                        : 'bg-violet-500 text-white',
                    )}
                  >
                    {compareRole}
                  </span>
                )}
                {run.pinned && (
                  <Pin
                    className="h-3 w-3 shrink-0 fill-primary/80 text-primary"
                    aria-label={t('history.pinned')}
                  />
                )}
              </button>

              {/* Protocol & Profile */}
              <div
                onClick={() =>
                  batchMode ? onToggleBatch(run.id) : onSelect(run.id)
                }
                className="flex min-w-0 cursor-pointer items-center gap-1 overflow-hidden text-[10.5px]"
              >
                <span className="shrink-0 rounded-md bg-foreground/[0.06] px-1.5 py-[1px] font-medium text-muted-foreground">
                  {t(protocolShortLabelKey(run.protocol))}
                </span>
                {run.profile && (
                  <span className="truncate rounded-md bg-primary/10 px-1.5 py-[1px] font-medium text-primary">
                    {t(`lab.profile.${run.profile}`)}
                  </span>
                )}
              </div>

              {/* Masked Key */}
              <div
                onClick={() =>
                  batchMode ? onToggleBatch(run.id) : onSelect(run.id)
                }
                className="flex min-w-0 cursor-pointer items-center gap-1 font-mono text-[11px] text-muted-foreground"
              >
                {run.keyMasked ? (
                  <>
                    <KeyRound className="h-3 w-3 shrink-0 opacity-60" />
                    <span className="truncate">{run.keyMasked}</span>
                  </>
                ) : (
                  <span className="opacity-50">—</span>
                )}
              </div>

              {/* Pass Rate + Sleek Bar + Mismatch */}
              <div
                onClick={() =>
                  batchMode ? onToggleBatch(run.id) : onSelect(run.id)
                }
                className="flex cursor-pointer items-center gap-2"
              >
                <span
                  className={cn(
                    'tabular w-9 shrink-0 font-mono text-[11.5px] font-semibold',
                    allOk
                      ? 'text-status-active'
                      : allFail
                        ? 'text-status-dead'
                        : 'text-foreground',
                  )}
                >
                  {rate === null ? '—' : `${rate}%`}
                </span>
                <PassBar
                  passed={run.modelsPassed}
                  failed={run.modelsFailed}
                  total={run.modelsTotal}
                  className="flex-1"
                />
                <span className="tabular shrink-0 font-mono text-[10.5px] text-muted-foreground">
                  {run.modelsPassed}/{run.modelsTotal}
                </span>
                {run.modelsMismatch > 0 && (
                  <AlertTriangle
                    className="h-3 w-3 shrink-0 text-status-cooling"
                    aria-label={t('history.mismatchCount', {
                      count: run.modelsMismatch,
                    })}
                  />
                )}
                {run.cancelled && (
                  <Ban
                    className="h-3 w-3 shrink-0 text-muted-foreground"
                    aria-label={t('history.cancelled')}
                  />
                )}
              </div>

              {/* Duration */}
              <div
                onClick={() =>
                  batchMode ? onToggleBatch(run.id) : onSelect(run.id)
                }
                className="tabular cursor-pointer font-mono text-[11px] text-muted-foreground"
              >
                {formatDuration(run.durationMs)}
              </div>

              {/* Timestamp */}
              <div
                onClick={() =>
                  batchMode ? onToggleBatch(run.id) : onSelect(run.id)
                }
                className="tabular cursor-pointer truncate font-mono text-[11px] text-muted-foreground"
              >
                {dateShort} {formatClock(run.createdAt).slice(0, 5)}
              </div>

              {/* Quick Actions */}
              <div className="flex items-center justify-end gap-0.5 opacity-60 transition-opacity group-hover:opacity-100">
                {onQuickPin && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onQuickPin(run);
                    }}
                    title={
                      run.pinned
                        ? t('history.detail.unpin')
                        : t('history.detail.pin')
                    }
                    aria-label={
                      run.pinned
                        ? t('history.detail.unpin')
                        : t('history.detail.pin')
                    }
                    className={cn(
                      'flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground',
                      run.pinned && 'text-primary',
                    )}
                  >
                    <Pin
                      className={cn('h-3 w-3', run.pinned && 'fill-current')}
                      aria-hidden
                    />
                  </button>
                )}
                {onQuickCompare && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onQuickCompare(run.id);
                    }}
                    title={t('history.detail.compare')}
                    aria-label={t('history.detail.compare')}
                    className={cn(
                      'flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground',
                      compareRole !== null && 'bg-primary/15 text-primary',
                    )}
                  >
                    <GitCompareArrows className="h-3 w-3" aria-hidden />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
