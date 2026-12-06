import { memo, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  ChevronDown,
  ChevronRight,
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
import {
  formatDuration,
  groupRunsByDay,
  groupRunsByHost,
  partitionPinnedRuns,
  type HistoryGroupMode,
} from './historyFormat';

/** Pass / fail proportion bar; grey when nothing was recorded. */
export function PassBar({
  passed,
  failed,
  total,
  className,
}: {
  passed: number;
  failed: number;
  total: number;
  className?: string;
}) {
  const safeTotal = Math.max(total, passed + failed, 1);
  return (
    <div
      className={cn(
        'flex h-1.5 overflow-hidden rounded-full bg-foreground/[0.07]',
        className,
      )}
      aria-hidden
    >
      <span
        className="h-full bg-status-active transition-all duration-300"
        style={{ width: `${(passed / safeTotal) * 100}%` }}
      />
      <span
        className="h-full bg-status-dead/80 transition-all duration-300"
        style={{ width: `${(failed / safeTotal) * 100}%` }}
      />
    </div>
  );
}

function trendDotClass(rate: number | null): string {
  if (rate === null) return 'bg-muted-foreground/30';
  if (rate >= 90) return 'bg-status-active';
  if (rate >= 50) return 'bg-status-cooling';
  return 'bg-status-dead';
}

const RunRow = memo(function RunRow({
  run,
  selected,
  compareRole,
  batchMode,
  batchChecked,
  hideHostTitle,
  onSelect,
  onToggleBatch,
  onQuickPin,
  onQuickCompare,
}: {
  run: ProbeRunSummary;
  selected: boolean;
  compareRole: 'A' | 'B' | null;
  batchMode: boolean;
  batchChecked: boolean;
  hideHostTitle?: boolean;
  onSelect: (id: string) => void;
  onToggleBatch: (id: string) => void;
  onQuickPin?: (run: ProbeRunSummary) => void;
  onQuickCompare?: (id: string) => void;
}) {
  const { t } = useTranslation();

  return (
    <div
      className={cn(
        'group relative rounded-xl border transition-all duration-150',
        selected || compareRole !== null
          ? 'border-primary/35 bg-primary/[0.075] shadow-soft'
          : 'border-transparent hover:border-border/50 hover:bg-foreground/[0.03]',
      )}
    >
      {/* Left accent rail for active selection */}
      {selected && !batchMode && (
        <span
          className="pointer-events-none absolute bottom-2 left-0 top-2 w-[3px] rounded-r-full bg-primary"
          aria-hidden
        />
      )}

      <div className="flex items-start gap-2 px-2.5 py-2">
        {batchMode && (
          <div className="pt-0.5">
            <Checkbox
              checked={batchChecked}
              onCheckedChange={() => onToggleBatch(run.id)}
              aria-label={run.host}
            />
          </div>
        )}

        <button
          type="button"
          role="option"
          aria-selected={selected}
          data-run-id={run.id}
          onClick={() => (batchMode ? onToggleBatch(run.id) : onSelect(run.id))}
          className="min-w-0 flex-1 text-left focus-visible:outline-none"
        >
          <div className="flex items-center gap-2">
            {!hideHostTitle && (
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-background/70 ring-1 ring-border/50">
                <VendorIcon
                  vendorHint={run.vendorHint}
                  baseUrl={run.baseUrl}
                  size={13}
                />
              </span>
            )}
            <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold tracking-tight text-foreground">
              {hideHostTitle
                ? run.keyMasked ?? t('history.detail.noKey')
                : run.host}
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
            <span className="tabular shrink-0 text-[10.5px] text-muted-foreground group-hover:opacity-0">
              {formatClock(run.createdAt).slice(0, 5)}
            </span>
          </div>

          {/* Compact meta badges: protocol, profile, masked key, warnings */}
          <div
            className={cn(
              'mt-1 flex flex-wrap items-center gap-1 text-[10px]',
              !hideHostTitle && 'pl-7',
            )}
          >
            <span className="rounded-md bg-foreground/[0.06] px-1.5 py-[1px] font-medium text-muted-foreground">
              {t(protocolShortLabelKey(run.protocol))}
            </span>
            {run.profile && (
              <span className="rounded-md bg-primary/10 px-1.5 py-[1px] font-medium text-primary">
                {t(`lab.profile.${run.profile}`)}
              </span>
            )}
            {!hideHostTitle && run.keyMasked && (
              <span className="inline-flex max-w-[110px] items-center gap-0.5 truncate rounded-md bg-foreground/[0.045] px-1.5 py-[1px] font-mono text-muted-foreground">
                <KeyRound className="h-2.5 w-2.5 shrink-0 opacity-65" />
                <span className="truncate">{run.keyMasked}</span>
              </span>
            )}
            {run.modelsMismatch > 0 && (
              <span className="inline-flex items-center gap-0.5 rounded-md bg-status-cooling/15 px-1.5 py-[1px] font-medium text-status-cooling">
                <AlertTriangle className="h-2.5 w-2.5" aria-hidden />
                {t('history.mismatchCount', { count: run.modelsMismatch })}
              </span>
            )}
            {run.cancelled && (
              <span className="inline-flex items-center gap-0.5 rounded-md bg-foreground/[0.06] px-1.5 py-[1px] text-muted-foreground">
                <Ban className="h-2.5 w-2.5" aria-hidden />
                {t('history.cancelled')}
              </span>
            )}
          </div>

          <div
            className={cn(
              'mt-1.5 flex items-center gap-2',
              !hideHostTitle && 'pl-7',
            )}
          >
            <PassBar
              passed={run.modelsPassed}
              failed={run.modelsFailed}
              total={run.modelsTotal}
              className="flex-1"
            />
            <span className="tabular shrink-0 text-[10.5px] text-muted-foreground">
              <span
                className={cn(
                  'font-semibold',
                  run.modelsFailed === 0 && run.modelsPassed > 0
                    ? 'text-status-active'
                    : run.modelsPassed === 0 && run.modelsFailed > 0
                      ? 'text-status-dead'
                      : 'text-foreground/85',
                )}
              >
                {run.modelsPassed}
              </span>
              /{run.modelsTotal}
              {run.durationMs !== null && (
                <span className="ml-1 opacity-75">
                  · {formatDuration(run.durationMs)}
                </span>
              )}
            </span>
          </div>
        </button>
      </div>

      {/* Hover quick actions (hidden in batch mode) */}
      {!batchMode && (onQuickPin || onQuickCompare) && (
        <div className="pointer-events-none absolute right-2 top-1.5 flex items-center gap-0.5 rounded-lg border border-border/60 bg-background/90 p-0.5 opacity-0 shadow-sm backdrop-blur-md transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
          {onQuickPin && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onQuickPin(run);
              }}
              title={
                run.pinned ? t('history.detail.unpin') : t('history.detail.pin')
              }
              aria-label={
                run.pinned ? t('history.detail.unpin') : t('history.detail.pin')
              }
              className={cn(
                'flex h-5 w-5 items-center justify-center rounded-md transition-colors hover:bg-foreground/[0.08]',
                run.pinned ? 'text-primary' : 'text-muted-foreground',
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
              title={t('history.quickCompare')}
              aria-label={t('history.quickCompare')}
              className={cn(
                'flex h-5 w-5 items-center justify-center rounded-md transition-colors hover:bg-foreground/[0.08]',
                compareRole !== null
                  ? 'text-primary'
                  : 'text-muted-foreground',
              )}
            >
              <GitCompareArrows className="h-3 w-3" aria-hidden />
            </button>
          )}
        </div>
      )}
    </div>
  );
});

export function HistoryRunList({
  runs,
  selectedId,
  groupMode = 'timeline',
  compareBaseId = null,
  compareTargetId = null,
  batchMode = false,
  batchSelectedIds,
  onSelect,
  onToggleBatch,
  onQuickPin,
  onQuickCompare,
}: {
  runs: readonly ProbeRunSummary[];
  selectedId: string | null;
  groupMode?: HistoryGroupMode;
  compareBaseId?: string | null;
  compareTargetId?: string | null;
  batchMode?: boolean;
  batchSelectedIds?: ReadonlySet<string>;
  onSelect: (id: string) => void;
  onToggleBatch?: (id: string) => void;
  onQuickPin?: (run: ProbeRunSummary) => void;
  onQuickCompare?: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [collapsedHosts, setCollapsedHosts] = useState<Set<string>>(
    () => new Set(),
  );

  const dateFormatter = new Intl.DateTimeFormat(
    i18n.language.startsWith('zh') ? 'zh-CN' : 'en-US',
    { month: 'short', day: 'numeric', weekday: 'short' },
  );

  const roleFor = (id: string): 'A' | 'B' | null => {
    if (compareBaseId === id) return 'A';
    if (compareTargetId === id) return 'B';
    return null;
  };

  const toggleBatch = onToggleBatch ?? (() => {});

  if (groupMode === 'host') {
    const hostGroups = groupRunsByHost(runs);
    return (
      <div
        role="listbox"
        aria-label={t('history.listAria')}
        className="space-y-2"
      >
        {hostGroups.map((group) => {
          const isCollapsed = collapsedHosts.has(group.host);
          return (
            <section
              key={group.host}
              className="overflow-hidden rounded-xl border border-border/55 bg-background/35"
            >
              <button
                type="button"
                onClick={() =>
                  setCollapsedHosts((prev) => {
                    const next = new Set(prev);
                    if (next.has(group.host)) next.delete(group.host);
                    else next.add(group.host);
                    return next;
                  })
                }
                className="flex w-full items-center gap-2 px-2.5 py-2 text-left transition-colors hover:bg-foreground/[0.035]"
              >
                {isCollapsed ? (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-background/80 ring-1 ring-border/50">
                  <VendorIcon
                    vendorHint={group.vendorHint}
                    baseUrl={group.baseUrl}
                    size={13}
                  />
                </span>
                <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-foreground">
                  {group.host}
                </span>
                {/* Trend dots (oldest -> newest) */}
                <span
                  className="flex shrink-0 items-center gap-0.5"
                  aria-hidden
                >
                  {group.trend.map((rate, i) => (
                    <span
                      key={i}
                      className={cn(
                        'h-1.5 w-1.5 rounded-full',
                        trendDotClass(rate),
                      )}
                    />
                  ))}
                </span>
                <span className="tabular shrink-0 rounded-full bg-foreground/[0.06] px-1.5 py-px text-[10px] font-medium text-muted-foreground">
                  {t('history.runsCount', { count: group.runs.length })}
                </span>
              </button>

              {!isCollapsed && (
                <div className="space-y-1 border-t border-border/45 p-1.5">
                  {group.runs.map((run) => (
                    <RunRow
                      key={run.id}
                      run={run}
                      selected={run.id === selectedId}
                      compareRole={roleFor(run.id)}
                      batchMode={batchMode}
                      batchChecked={batchSelectedIds?.has(run.id) ?? false}
                      hideHostTitle
                      onSelect={onSelect}
                      onToggleBatch={toggleBatch}
                      onQuickPin={onQuickPin}
                      onQuickCompare={onQuickCompare}
                    />
                  ))}
                </div>
              )}
            </section>
          );
        })}
      </div>
    );
  }

  // Timeline mode: float pinned runs in their own top group when both pinned and unpinned exist
  const { pinned, unpinned } = partitionPinnedRuns(runs);
  const separatePinned = pinned.length > 0 && unpinned.length > 0;
  const dayGroups = groupRunsByDay(separatePinned ? unpinned : runs);

  return (
    <div
      role="listbox"
      aria-label={t('history.listAria')}
      className="space-y-3"
    >
      {separatePinned && (
        <section className="space-y-1">
          <h3 className="sticky top-0 z-[1] flex items-center justify-between rounded-lg bg-background/80 px-2 py-1 text-[10.5px] font-medium tracking-wide text-primary/90 backdrop-blur-md">
            <span className="inline-flex items-center gap-1">
              <Pin className="h-2.5 w-2.5 fill-current" aria-hidden />
              {t('history.pinnedSection')}
            </span>
            <span className="tabular text-muted-foreground">
              {t('history.runsCount', { count: pinned.length })}
            </span>
          </h3>
          {pinned.map((run) => (
            <RunRow
              key={run.id}
              run={run}
              selected={run.id === selectedId}
              compareRole={roleFor(run.id)}
              batchMode={batchMode}
              batchChecked={batchSelectedIds?.has(run.id) ?? false}
              onSelect={onSelect}
              onToggleBatch={toggleBatch}
              onQuickPin={onQuickPin}
              onQuickCompare={onQuickCompare}
            />
          ))}
        </section>
      )}

      {dayGroups.map((group) => (
        <section key={group.day} className="space-y-1">
          <h3 className="sticky top-0 z-[1] flex items-center justify-between rounded-lg bg-background/80 px-2 py-1 text-[10.5px] font-medium uppercase tracking-wider text-muted-foreground/80 backdrop-blur-md">
            <span>
              {group.kind === 'today'
                ? t('history.today')
                : group.kind === 'yesterday'
                  ? t('history.yesterday')
                  : dateFormatter.format(new Date(`${group.day}T00:00:00`))}
            </span>
            <span className="tabular normal-case tracking-normal">
              {t('history.runsCount', { count: group.runs.length })}
            </span>
          </h3>
          {group.runs.map((run) => (
            <RunRow
              key={run.id}
              run={run}
              selected={run.id === selectedId}
              compareRole={roleFor(run.id)}
              batchMode={batchMode}
              batchChecked={batchSelectedIds?.has(run.id) ?? false}
              onSelect={onSelect}
              onToggleBatch={toggleBatch}
              onQuickPin={onQuickPin}
              onQuickCompare={onQuickCompare}
            />
          ))}
        </section>
      ))}
    </div>
  );
}
