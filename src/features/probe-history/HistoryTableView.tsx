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
import { formatDuration, partitionPinnedRuns, passRate } from './historyFormat';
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

  const { sortedRuns, pinnedCount } = useMemo(() => {
    if (sortKey === 'time' && sortDir === 'desc') {
      const { pinned, unpinned } = partitionPinnedRuns(runs);
      const hasPinnedBoundary = pinned.length > 0 && unpinned.length > 0;
      return {
        sortedRuns: hasPinnedBoundary ? [...pinned, ...unpinned] : runs,
        pinnedCount: hasPinnedBoundary ? pinned.length : 0,
      };
    }
    const factor = sortDir === 'asc' ? 1 : -1;
    const sorted = [...runs].sort((a, b) => {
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
    return { sortedRuns: sorted, pinnedCount: 0 };
  }, [runs, sortKey, sortDir]);

  const roleFor = (id: string): 'A' | 'B' | null =>
    compareBaseId === id ? 'A' : compareTargetId === id ? 'B' : null;

  const renderSortBtn = (
    key: TableSortKey,
    label: string,
    alignRight = false,
  ) => {
    const active = sortKey === key;
    return (
      <button
        type="button"
        onClick={() => toggleSort(key)}
        aria-pressed={active}
        className={cn(
          'inline-flex items-center gap-1 text-[11px] font-medium transition-colors hover:text-foreground',
          alignRight && 'ml-auto justify-end',
          active ? 'text-foreground' : 'text-muted-foreground',
        )}
      >
        <span>{label}</span>
        {active &&
          (sortDir === 'asc' ? (
            <ArrowUp className="h-3 w-3 text-primary" aria-hidden />
          ) : (
            <ArrowDown className="h-3 w-3 text-primary" aria-hidden />
          ))}
      </button>
    );
  };

  return (
    <div className="history-table-wrap flex min-h-0 flex-col">
      {/* Sticky Sortable Header (Container-Query Responsive Columns) */}
      <div
        data-batch={batchMode ? 'true' : undefined}
        className="history-table-grid sticky top-0 z-10 items-center gap-2.5 border-b border-border/50 bg-card/90 px-3 py-1.5 text-[11px] font-medium text-muted-foreground backdrop-blur-md"
      >
        {batchMode && <span />}
        <div>{renderSortBtn('host', t('history.table.host'))}</div>
        <div>{t('history.table.protocolProfile')}</div>
        <div className="history-table-col-key">{t('history.table.key')}</div>
        <div>{renderSortBtn('passRate', t('history.table.passRate'))}</div>
        <div className="history-table-col-duration text-right">
          {renderSortBtn('duration', t('history.table.duration'), true)}
        </div>
        <div className="text-right">
          {renderSortBtn('time', t('history.table.time'), true)}
        </div>
        <div className="text-right">{t('history.table.actions')}</div>
      </div>

      {/* Rows */}
      <div
        role="listbox"
        aria-label={t('history.listAria')}
        className="space-y-0.5 px-1.5 py-1"
      >
        {sortedRuns.map((run, idx) => {
          const selected = run.id === selectedId;
          const compareRole = roleFor(run.id);
          const rate = passRate(run.modelsPassed, run.modelsTotal);
          const allOk = run.modelsTotal > 0 && run.modelsFailed === 0;
          const allFail = run.modelsTotal > 0 && run.modelsPassed === 0;
          const dateShort = new Date(run.createdAt).toLocaleDateString(
            i18n.language,
            { month: 'numeric', day: 'numeric' },
          );
          const isLastPinned = pinnedCount > 0 && idx === pinnedCount - 1;

          return (
            <div key={run.id}>
              <div
                role="option"
                tabIndex={0}
                aria-selected={selected}
                data-run-id={run.id}
                data-batch={batchMode ? 'true' : undefined}
                onClick={() =>
                  batchMode ? onToggleBatch(run.id) : onSelect(run.id)
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    if (batchMode) onToggleBatch(run.id);
                    else onSelect(run.id);
                  }
                }}
                className={cn(
                  'history-table-grid group relative cursor-pointer items-center gap-2.5 rounded-xl px-2 text-[12px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70',
                  compact ? 'py-1.5' : 'py-2',
                  selected || compareRole !== null
                    ? 'bg-primary/[0.085] shadow-[inset_0_0_0_1px_hsl(var(--primary)/0.28)]'
                    : run.pinned && pinnedCount > 0
                      ? 'bg-primary/[0.025] hover:bg-primary/[0.055]'
                      : 'hover:bg-foreground/[0.035] dark:hover:bg-white/[0.04]',
                )}
              >
                {/* Subtle left accent bar for selected or pinned rows */}
                {(selected || (run.pinned && pinnedCount > 0)) &&
                  !batchMode && (
                    <span
                      aria-hidden
                      className={cn(
                        'pointer-events-none absolute left-[3px] top-1/2 w-[2.5px] -translate-y-1/2 rounded-full transition-all',
                        selected
                          ? 'h-5 bg-primary/90 shadow-[0_0_6px_hsl(var(--primary)/0.5)]'
                          : 'h-3 bg-primary/45',
                      )}
                    />
                  )}

                {batchMode && (
                  <div
                    className="flex items-center justify-center"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <Checkbox
                      checked={batchSelectedIds.has(run.id)}
                      onCheckedChange={() => onToggleBatch(run.id)}
                      aria-label={run.host}
                    />
                  </div>
                )}

                {/* Host + Brand + Compare/Pin */}
                <div className="flex min-w-0 items-center gap-2">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-background/80 ring-1 ring-border/50">
                    <VendorIcon
                      vendorHint={run.vendorHint}
                      baseUrl={run.baseUrl}
                      size={13}
                    />
                  </span>
                  <span className="min-w-0 truncate font-semibold tracking-tight text-foreground">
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
                </div>

                {/* Protocol · Profile (clean typographic style, matching Cards & Split) */}
                <div className="flex min-w-0 items-center gap-1.5 overflow-hidden text-[11px] leading-tight text-muted-foreground">
                  <span className="shrink-0 font-medium text-foreground/80">
                    {t(protocolShortLabelKey(run.protocol))}
                  </span>
                  {run.profile && (
                    <>
                      <span className="shrink-0 opacity-35" aria-hidden>
                        ·
                      </span>
                      <span className="truncate font-medium text-primary/90">
                        {t(`lab.profile.${run.profile}`)}
                      </span>
                    </>
                  )}
                </div>

                {/* Masked Key (hidden below 860px container width) */}
                <div className="history-table-col-key min-w-0 items-center gap-1 font-mono text-[11px] text-muted-foreground">
                  {run.keyMasked ? (
                    <>
                      <KeyRound className="h-3 w-3 shrink-0 opacity-60" />
                      <span className="truncate">{run.keyMasked}</span>
                    </>
                  ) : (
                    <span className="opacity-45">—</span>
                  )}
                </div>

                {/* Pass Rate + Sleek Bar + Anomaly Badges */}
                <div className="flex items-center gap-2">
                  <span
                    className={cn(
                      'tabular w-9 shrink-0 text-right font-mono text-[11.5px] font-semibold',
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
                    <span
                      title={t('history.mismatchCount', {
                        count: run.modelsMismatch,
                      })}
                      className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-status-cooling/15 px-1.5 py-[1px] font-mono text-[10px] font-semibold text-status-cooling"
                    >
                      <AlertTriangle className="h-2.5 w-2.5" aria-hidden />
                      <span>{run.modelsMismatch}</span>
                    </span>
                  )}
                  {run.cancelled && (
                    <Ban
                      className="h-3 w-3 shrink-0 text-muted-foreground"
                      aria-label={t('history.cancelled')}
                    />
                  )}
                </div>

                {/* Duration (right-aligned, hidden below 680px container width) */}
                <div className="history-table-col-duration tabular text-right font-mono text-[11px] text-muted-foreground">
                  {formatDuration(run.durationMs)}
                </div>

                {/* Timestamp (right-aligned) */}
                <div className="tabular truncate text-right font-mono text-[11px] text-muted-foreground">
                  {dateShort} {formatClock(run.createdAt).slice(0, 5)}
                </div>

                {/* Quick Actions */}
                <div
                  className="flex items-center justify-end gap-0.5 opacity-55 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100"
                  onClick={(e) => e.stopPropagation()}
                >
                  {onQuickPin && (
                    <button
                      type="button"
                      onClick={() => onQuickPin(run)}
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
                      onClick={() => onQuickCompare(run.id)}
                      title={t('history.quickCompare')}
                      aria-label={t('history.quickCompare')}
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

              {/* Subtle divider separating pinned block from timeline rows */}
              {isLastPinned && (
                <div
                  className="my-1.5 border-t border-dashed border-primary/25"
                  aria-hidden
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
