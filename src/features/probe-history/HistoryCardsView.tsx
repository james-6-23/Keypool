import { memo, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  ChevronDown,
  ChevronRight,
  Clock,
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
  passRate,
  type HistoryGroupMode,
} from './historyFormat';
import { PassBar } from './HistoryRunList';

function trendDotClass(rate: number | null): string {
  if (rate === null) return 'bg-muted-foreground/30';
  if (rate >= 90) return 'bg-status-active';
  if (rate >= 50) return 'bg-status-cooling';
  return 'bg-status-dead';
}

const RunBentoCard = memo(function RunBentoCard({
  run,
  selected,
  compareRole,
  batchMode,
  batchChecked,
  hideHostTitle = false,
  showDate = false,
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
  showDate?: boolean;
  onSelect: (id: string) => void;
  onToggleBatch: (id: string) => void;
  onQuickPin?: (run: ProbeRunSummary) => void;
  onQuickCompare?: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const rate = passRate(run.modelsPassed, run.modelsTotal);
  const allOk = run.modelsTotal > 0 && run.modelsFailed === 0;
  const allFail = run.modelsTotal > 0 && run.modelsPassed === 0;

  const timeLabel = showDate
    ? `${new Date(run.createdAt).toLocaleDateString(i18n.language, {
        month: 'numeric',
        day: 'numeric',
      })} ${formatClock(run.createdAt).slice(0, 5)}`
    : formatClock(run.createdAt).slice(0, 5);

  return (
    <div
      className={cn(
        'group relative flex flex-col rounded-2xl border transition-all duration-150 ease-apple active:scale-[0.995]',
        selected || compareRole !== null
          ? 'border-primary/40 bg-primary/[0.075] shadow-[inset_0_1px_0_hsl(0_0%_100%/0.09),0_6px_22px_-12px_hsl(var(--primary)/0.45)]'
          : 'border-border/50 bg-foreground/[0.018] shadow-[inset_0_1px_0_hsl(0_0%_100%/0.05)] hover:-translate-y-[1px] hover:border-border/80 hover:bg-foreground/[0.038] hover:shadow-soft dark:bg-white/[0.025] dark:hover:bg-white/[0.045]',
      )}
    >
      <div className="flex items-start gap-2.5 p-3">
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
          {/* Row 1: Identity (Host or Key in Host Group) + Right Time Cluster (swaps to quick actions on hover) */}
          <div className="flex items-center gap-2">
            {!hideHostTitle ? (
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl border border-border/55 bg-background/80 shadow-soft dark:bg-white/[0.05]">
                <VendorIcon
                  vendorHint={run.vendorHint}
                  baseUrl={run.baseUrl}
                  size={15}
                />
              </span>
            ) : (
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-border/45 bg-background/65 text-muted-foreground dark:bg-white/[0.04]">
                <KeyRound className="h-3 w-3 opacity-75" aria-hidden />
              </span>
            )}

            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <span
                className={cn(
                  'truncate tracking-tight text-foreground',
                  hideHostTitle
                    ? 'font-mono text-[12px] font-medium'
                    : 'text-[13px] font-semibold',
                )}
              >
                {hideHostTitle
                  ? (run.keyMasked ?? t('history.detail.noKey'))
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
            </div>

            {/* Right Timestamp + Pin (cleanly fades on hover to reveal quick actions, never hiding pass rate) */}
            <div
              className={cn(
                'flex shrink-0 items-center gap-1.5 transition-opacity duration-150',
                !batchMode &&
                  (onQuickPin || onQuickCompare) &&
                  'group-focus-within:opacity-0 group-hover:opacity-0',
              )}
            >
              {run.pinned && (
                <Pin
                  className="h-3 w-3 shrink-0 fill-primary/80 text-primary"
                  aria-label={t('history.pinned')}
                />
              )}
              <span className="tabular font-mono text-[10.5px] text-muted-foreground/85">
                {timeLabel}
              </span>
            </div>
          </div>

          {/* Row 2: Clean typographic meta strip (protocol · profile · masked key + anomaly badges) */}
          <div
            className={cn(
              'mt-2 flex items-center gap-1.5 overflow-hidden text-[11px] leading-tight text-muted-foreground',
              !hideHostTitle && 'pl-9',
            )}
          >
            <span className="shrink-0 font-medium text-foreground/80">
              {t(protocolShortLabelKey(run.protocol))}
            </span>
            {run.profile && (
              <>
                <span className="shrink-0 opacity-35" aria-hidden>
                  ·
                </span>
                <span className="shrink-0 font-medium text-primary/90">
                  {t(`lab.profile.${run.profile}`)}
                </span>
              </>
            )}
            {!hideHostTitle && run.keyMasked && (
              <>
                <span className="shrink-0 opacity-35" aria-hidden>
                  ·
                </span>
                <span className="inline-flex min-w-0 items-center gap-1 truncate font-mono text-[10.5px] opacity-80">
                  <KeyRound className="h-2.5 w-2.5 shrink-0 opacity-65" />
                  <span className="truncate">{run.keyMasked}</span>
                </span>
              </>
            )}
            {run.modelsMismatch > 0 && (
              <span
                title={t('history.mismatchCount', {
                  count: run.modelsMismatch,
                })}
                className="ml-auto inline-flex shrink-0 items-center gap-0.5 rounded-full bg-status-cooling/15 px-1.5 py-[1px] font-mono text-[10px] font-semibold text-status-cooling"
              >
                <AlertTriangle className="h-2.5 w-2.5" aria-hidden />
                <span>{run.modelsMismatch}</span>
              </span>
            )}
            {run.cancelled && (
              <span
                title={t('history.cancelled')}
                className={cn(
                  'inline-flex shrink-0 items-center text-muted-foreground/80',
                  run.modelsMismatch === 0 && 'ml-auto',
                )}
              >
                <Ban className="h-3 w-3" aria-hidden />
              </span>
            )}
          </div>

          {/* Row 3: Always-Visible Pass Ratio Footer (Hairline Bar + Pass Rate + Count + Duration) */}
          <div className="mt-2.5 flex items-center gap-2.5 border-t border-border/35 pt-2">
            <PassBar
              passed={run.modelsPassed}
              failed={run.modelsFailed}
              total={run.modelsTotal}
              className="flex-1"
            />
            <div className="tabular flex shrink-0 items-baseline gap-1.5 font-mono">
              <span
                className={cn(
                  'text-[12.5px] font-semibold tracking-tight',
                  allOk
                    ? 'text-status-active'
                    : allFail
                      ? 'text-status-dead'
                      : 'text-foreground',
                )}
              >
                {rate === null ? '—' : `${rate}%`}
              </span>
              <span className="text-[10.5px] text-muted-foreground">
                {run.modelsPassed}/{run.modelsTotal}
              </span>
              {run.durationMs !== null && (
                <span className="inline-flex items-center gap-0.5 text-[10px] text-muted-foreground/75">
                  <Clock className="h-2.5 w-2.5 opacity-70" aria-hidden />
                  {formatDuration(run.durationMs)}
                </span>
              )}
            </div>
          </div>
        </button>
      </div>

      {/* Hover Quick Actions (cleanly occupy top-right timestamp slot without covering pass rate) */}
      {!batchMode && (onQuickPin || onQuickCompare) && (
        <div className="pointer-events-none absolute right-2.5 top-2.5 flex items-center gap-0.5 rounded-lg border border-border/60 bg-background/95 p-0.5 opacity-0 shadow-soft backdrop-blur-md transition-opacity duration-150 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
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
      )}
    </div>
  );
});

export function HistoryCardsView({
  runs,
  selectedId,
  groupMode = 'timeline',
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
  groupMode?: HistoryGroupMode;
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
  const [collapsedHosts, setCollapsedHosts] = useState<Set<string>>(new Set());

  const roleFor = (id: string): 'A' | 'B' | null =>
    compareBaseId === id ? 'A' : compareTargetId === id ? 'B' : null;

  const renderCard = (
    run: ProbeRunSummary,
    opts?: { hideHostTitle?: boolean; showDate?: boolean },
  ) => (
    <RunBentoCard
      key={run.id}
      run={run}
      selected={run.id === selectedId}
      compareRole={roleFor(run.id)}
      batchMode={batchMode}
      batchChecked={batchSelectedIds.has(run.id)}
      hideHostTitle={opts?.hideHostTitle}
      showDate={opts?.showDate}
      onSelect={onSelect}
      onToggleBatch={onToggleBatch}
      onQuickPin={onQuickPin}
      onQuickCompare={onQuickCompare}
    />
  );

  if (groupMode === 'host') {
    const hostGroups = groupRunsByHost(runs);
    return (
      <div
        role="listbox"
        aria-label={t('history.listAria')}
        className="space-y-3.5"
      >
        {hostGroups.map((g) => {
          const collapsed = collapsedHosts.has(g.host);
          return (
            <section
              key={g.host}
              className="rounded-2xl border border-border/45 bg-foreground/[0.015] p-3"
            >
              <button
                type="button"
                aria-expanded={!collapsed}
                onClick={() =>
                  setCollapsedHosts((prev) => {
                    const next = new Set(prev);
                    if (next.has(g.host)) next.delete(g.host);
                    else next.add(g.host);
                    return next;
                  })
                }
                className="flex w-full items-center gap-2.5 text-left"
              >
                {collapsed ? (
                  <ChevronRight className="h-4 w-4 text-muted-foreground" />
                ) : (
                  <ChevronDown className="h-4 w-4 text-muted-foreground" />
                )}
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-background/80 ring-1 ring-border/50">
                  <VendorIcon
                    vendorHint={g.vendorHint}
                    baseUrl={g.baseUrl}
                    size={14}
                  />
                </span>
                <span className="truncate text-[13px] font-semibold text-foreground">
                  {g.host}
                </span>
                <span className="tabular rounded-full bg-foreground/[0.06] px-2 py-0.5 text-[10.5px] font-medium text-muted-foreground">
                  {t('history.runsCount', { count: g.runs.length })}
                </span>
                <div className="ml-auto flex items-center gap-2">
                  <span className="inline-flex items-center gap-1" aria-hidden>
                    {g.trend.map((pt, i) => (
                      <span
                        key={i}
                        className={cn(
                          'h-2 w-2 rounded-full',
                          trendDotClass(pt),
                        )}
                      />
                    ))}
                  </span>
                  {g.latestPassRate !== null && (
                    <span
                      className={cn(
                        'tabular font-mono text-[11.5px] font-semibold',
                        g.latestPassRate >= 90
                          ? 'text-status-active'
                          : g.latestPassRate < 50
                            ? 'text-status-dead'
                            : 'text-muted-foreground',
                      )}
                    >
                      {g.latestPassRate}%
                    </span>
                  )}
                </div>
              </button>
              {!collapsed && (
                <div className="history-cards-grid mt-3">
                  {g.runs.map((run) =>
                    renderCard(run, { hideHostTitle: true, showDate: true }),
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>
    );
  }

  const { pinned, unpinned } = partitionPinnedRuns(runs);
  const separatePinned = pinned.length > 0 && unpinned.length > 0;
  const groups = groupRunsByDay(separatePinned ? unpinned : runs);

  return (
    <div
      role="listbox"
      aria-label={t('history.listAria')}
      className="space-y-4"
    >
      {separatePinned && (
        <section>
          <div className="mb-2 flex items-center justify-between px-1 text-[11px] font-semibold text-primary">
            <span className="inline-flex items-center gap-1.5">
              <Pin className="h-3 w-3 fill-current" aria-hidden />
              <span>{t('history.pinnedSection')}</span>
            </span>
            <span className="tabular font-normal opacity-80">
              {t('history.runsCount', { count: pinned.length })}
            </span>
          </div>
          <div className="history-cards-grid">
            {pinned.map((run) => renderCard(run, { showDate: true }))}
          </div>
        </section>
      )}

      {groups.map((group) => {
        const label =
          group.kind === 'today'
            ? t('history.today')
            : group.kind === 'yesterday'
              ? t('history.yesterday')
              : new Date(`${group.day}T00:00:00`).toLocaleDateString(
                  i18n.language,
                  {
                    month: 'short',
                    day: 'numeric',
                    weekday: 'short',
                  },
                );
        return (
          <section key={group.day}>
            <div className="mb-2 flex items-center justify-between px-1 text-[11px] font-medium text-muted-foreground">
              <span>{label}</span>
              <span className="tabular opacity-75">
                {t('history.runsCount', { count: group.runs.length })}
              </span>
            </div>
            <div className="history-cards-grid">
              {group.runs.map((run) => renderCard(run))}
            </div>
          </section>
        );
      })}
    </div>
  );
}
