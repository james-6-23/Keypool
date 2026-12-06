import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FlaskConical,
  History,
  ListChecks,
  MoreHorizontal,
  Pin,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { EmptyState, ErrorState, LoadingState } from '@/components/EmptyState';
import { Skeleton } from '@/components/Skeleton';
import {
  useClearProbeHistory,
  useDeleteProbeRun,
  useProbeHistory,
  useProbeRunDetail,
  useSetProbeRunPinned,
} from '@/hooks/useIpc';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import type {
  Language,
  ProbeHistoryOutcome,
  ProbeHistoryQuery,
  ProtocolKind,
} from '@/lib/ipc/types';
import { useTranslation } from '@/lib/i18n';
import { cn, formatNumber } from '@/lib/utils';
import {
  PROTOCOL_ORDER,
  protocolShortLabelKey,
} from '@/features/endpoint-lab/types';
import {
  HISTORY_TIME_RANGES,
  historyRangeSince,
  passRate,
  type HistoryTimeRange,
} from '@/features/probe-history/historyFormat';
import { HistoryRunList } from '@/features/probe-history/HistoryRunList';
import { HistoryRunDetail } from '@/features/probe-history/HistoryRunDetail';
import { useWorkbench } from '@/stores/workbenchStore';

const PAGE_SIZE = 50;

const OUTCOMES: readonly ProbeHistoryOutcome[] = [
  'all',
  'allPassed',
  'hasFailed',
  'hasMismatch',
];

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
  );
}

function StatTile({
  icon,
  label,
  value,
  hint,
  tone,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  hint?: string;
  tone?: 'good' | 'warn';
}) {
  return (
    <div className="surface-card flex min-w-0 items-center gap-3 rounded-2xl px-4 py-3">
      <span
        className={cn(
          'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-card text-muted-foreground',
          tone === 'good' && 'text-status-active',
          tone === 'warn' && 'text-status-cooling',
        )}
        aria-hidden
      >
        {icon}
      </span>
      <div className="min-w-0">
        <div className="truncate text-[11px] text-muted-foreground">
          {label}
        </div>
        <div className="flex items-baseline gap-1.5">
          <span
            className={cn(
              'tabular text-[18px] font-semibold tracking-tight',
              tone === 'good' && 'text-status-active',
              tone === 'warn' && 'text-status-cooling',
            )}
          >
            {value}
          </span>
          {hint && (
            <span className="truncate text-[11px] text-muted-foreground">
              {hint}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

export function ProbeHistoryScreen() {
  const { t, i18n } = useTranslation();
  const wb = useWorkbench('historyFocusRunId');
  const language: Language = i18n.language.startsWith('zh') ? 'zh-CN' : 'en';

  const [searchInput, setSearchInput] = useState('');
  const search = useDebouncedValue(searchInput.trim(), 250);
  const [range, setRange] = useState<HistoryTimeRange>('all');
  const [outcome, setOutcome] = useState<ProbeHistoryOutcome>('all');
  const [protocol, setProtocol] = useState<ProtocolKind | 'all'>('all');
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [pages, setPages] = useState(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [clearTarget, setClearTarget] = useState<
    'unpinned' | 'everything' | null
  >(null);

  const filtersActive =
    search !== '' ||
    range !== 'all' ||
    outcome !== 'all' ||
    protocol !== 'all' ||
    pinnedOnly;

  // A deep link from the Lab ("view this run") wins over any filter.
  useEffect(() => {
    const focus = wb.historyFocusRunId;
    if (!focus) return;
    wb.setHistoryFocusRunId(null);
    setSearchInput('');
    setRange('all');
    setOutcome('all');
    setProtocol('all');
    setPinnedOnly(false);
    setSelectedId(focus);
  }, [wb]);

  useEffect(() => {
    setPages(1);
  }, [search, range, outcome, protocol, pinnedOnly]);

  // `since` is recomputed only when the range changes, so the query key stays
  // stable between renders.
  const since = useMemo(() => historyRangeSince(range), [range]);
  const query = useMemo<ProbeHistoryQuery>(
    () => ({
      search: search || null,
      outcome,
      protocol: protocol === 'all' ? null : protocol,
      since,
      pinnedOnly,
      limit: PAGE_SIZE * pages,
      offset: 0,
    }),
    [search, outcome, protocol, since, pinnedOnly, pages],
  );
  const historyQuery = useProbeHistory(query);
  const page = historyQuery.data;
  const items = useMemo(() => page?.items ?? [], [page]);

  // Keep a valid selection: the focused run, else the first visible one.
  useEffect(() => {
    if (items.length === 0) return;
    if (selectedId === null || !items.some((r) => r.id === selectedId)) {
      if (historyQuery.isPlaceholderData) return;
      setSelectedId(items[0]!.id);
    }
  }, [items, selectedId, historyQuery.isPlaceholderData]);

  const detailQuery = useProbeRunDetail(selectedId);
  const pinMutation = useSetProbeRunPinned();
  const deleteMutation = useDeleteProbeRun();
  const clearMutation = useClearProbeHistory();

  const select = useCallback((id: string) => setSelectedId(id), []);

  // ↑/↓ (or k/j) walk the list without leaving the keyboard.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) {
        return;
      }
      const down = e.key === 'ArrowDown' || e.key === 'j';
      const up = e.key === 'ArrowUp' || e.key === 'k';
      if (!down && !up) return;
      if (items.length === 0) return;
      e.preventDefault();
      const idx = items.findIndex((r) => r.id === selectedId);
      const next =
        items[Math.min(items.length - 1, Math.max(0, idx + (down ? 1 : -1)))];
      if (!next) return;
      setSelectedId(next.id);
      document
        .querySelector(`[data-run-id="${CSS.escape(next.id)}"]`)
        ?.scrollIntoView({ block: 'nearest' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [items, selectedId]);

  const resetFilters = () => {
    setSearchInput('');
    setRange('all');
    setOutcome('all');
    setProtocol('all');
    setPinnedOnly(false);
  };

  const handleRetest = () => {
    const detail = detailQuery.data;
    if (!detail) return;
    wb.openLabWithAction({
      kind: 'loadHistoryRun',
      run: detail.run,
      models: detail.results.map((r) => r.modelId),
    });
  };

  const handleTogglePinned = () => {
    const run = detailQuery.data?.run;
    if (!run) return;
    pinMutation.mutate(
      { id: run.id, pinned: !run.pinned },
      {
        onSuccess: () =>
          toast.success(
            run.pinned
              ? t('history.toast.unpinned')
              : t('history.toast.pinned'),
          ),
        onError: (err) => toast.error(err.message),
      },
    );
  };

  const handleDelete = () => {
    const id = selectedId;
    if (!id) return;
    const idx = items.findIndex((r) => r.id === id);
    const neighbour = items[idx + 1] ?? items[idx - 1] ?? null;
    deleteMutation.mutate(id, {
      onSuccess: () => {
        setSelectedId(neighbour?.id ?? null);
        toast.success(t('history.toast.deleted'));
      },
      onError: (err) => toast.error(err.message),
    });
  };

  const handleClear = (includePinned: boolean) => {
    clearMutation.mutate(
      { includePinned },
      {
        onSuccess: ({ deleted }) => {
          setSelectedId(null);
          toast.success(t('history.toast.cleared', { count: deleted }));
        },
        onError: (err) => toast.error(err.message),
      },
    );
  };

  const stats = page?.stats;
  const rate = stats ? passRate(stats.modelsPassed, stats.modelsTotal) : null;
  const isEmptyArchive =
    !historyQuery.isLoading &&
    page !== undefined &&
    page.total === 0 &&
    !filtersActive;

  return (
    <div className="flex h-full flex-col gap-3 overflow-hidden px-4 pb-3 pt-1">
      {/* Totals for the current filter */}
      <div className="grid shrink-0 grid-cols-2 gap-3 xl:grid-cols-4">
        <StatTile
          icon={<History className="h-4 w-4" />}
          label={t('history.stats.runs')}
          value={stats ? formatNumber(stats.runs) : '—'}
          hint={filtersActive ? t('history.stats.filtered') : undefined}
        />
        <StatTile
          icon={<ListChecks className="h-4 w-4" />}
          label={t('history.stats.models')}
          value={stats ? formatNumber(stats.modelsTotal) : '—'}
          hint={
            stats
              ? t('history.stats.passedFailed', {
                  passed: stats.modelsPassed,
                  failed: stats.modelsFailed,
                })
              : undefined
          }
        />
        <StatTile
          icon={<CheckCircle2 className="h-4 w-4" />}
          label={t('history.stats.passRate')}
          value={rate === null ? '—' : `${rate}%`}
          tone={rate !== null && rate >= 80 ? 'good' : undefined}
        />
        <StatTile
          icon={<AlertTriangle className="h-4 w-4" />}
          label={t('history.stats.mismatches')}
          value={stats ? formatNumber(stats.modelsMismatch) : '—'}
          hint={t('history.stats.mismatchHint')}
          tone={stats && stats.modelsMismatch > 0 ? 'warn' : undefined}
        />
      </div>

      <div className="surface-card flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl">
        {/* Toolbar */}
        <div className="toolbar flex-wrap gap-2 px-4 py-2.5">
          <div className="relative min-w-[12rem] max-w-[20rem] flex-1">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={t('history.searchPlaceholder')}
              aria-label={t('history.searchPlaceholder')}
              className="h-8 pl-8 pr-7 text-[12px]"
            />
            {searchInput && (
              <button
                type="button"
                onClick={() => setSearchInput('')}
                aria-label={t('common.clear')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div
            role="tablist"
            aria-label={t('history.rangeAria')}
            className="seg-track"
          >
            {HISTORY_TIME_RANGES.map((r) => (
              <button
                key={r}
                type="button"
                role="tab"
                aria-selected={range === r}
                data-active={range === r}
                onClick={() => setRange(r)}
                className="seg-item px-2.5 text-[11.5px]"
              >
                {t(`history.range.${r}`)}
              </button>
            ))}
          </div>

          <Select
            value={outcome}
            onValueChange={(v) => setOutcome(v as ProbeHistoryOutcome)}
          >
            <SelectTrigger
              className="h-8 w-[9.5rem] text-[12px]"
              aria-label={t('history.outcomeAria')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {OUTCOMES.map((o) => (
                <SelectItem key={o} value={o}>
                  {t(`history.outcome.${o}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select
            value={protocol}
            onValueChange={(v) => setProtocol(v as ProtocolKind | 'all')}
          >
            <SelectTrigger
              className="h-8 w-[8.5rem] text-[12px]"
              aria-label={t('history.protocolAria')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('history.allProtocols')}</SelectItem>
              {PROTOCOL_ORDER.map((p) => (
                <SelectItem key={p} value={p}>
                  {t(protocolShortLabelKey(p))}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-pressed={pinnedOnly}
            onClick={() => setPinnedOnly((v) => !v)}
            className={cn(
              'h-8 gap-1.5 text-[12px]',
              pinnedOnly && 'border-primary/40 bg-primary/10 text-primary',
            )}
          >
            <Pin
              className={cn('h-3.5 w-3.5', pinnedOnly && 'fill-current')}
              aria-hidden
            />
            {t('history.pinnedOnly')}
          </Button>

          <div className="ml-auto flex items-center gap-1.5">
            {filtersActive && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={resetFilters}
                className="h-8 text-[12px] text-muted-foreground"
              >
                {t('history.resetFilters')}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void historyQuery.refetch()}
              className="h-8 gap-1.5 text-[12px]"
            >
              <RefreshCw
                className={cn(
                  'h-3.5 w-3.5',
                  historyQuery.isFetching && 'animate-spin',
                )}
                aria-hidden
              />
              <span className="workbench-label-wide">
                {t('common.refresh')}
              </span>
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  className="h-8 w-8"
                  aria-label={t('history.moreActions')}
                >
                  <MoreHorizontal className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  destructive
                  onSelect={() => setClearTarget('unpinned')}
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden />
                  {t('history.clearUnpinned')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  destructive
                  onSelect={() => setClearTarget('everything')}
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden />
                  {t('history.clearAll')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {/* Body */}
        {historyQuery.isError ? (
          <ErrorState
            title={t('history.loadFailed')}
            description={historyQuery.error.message}
          />
        ) : historyQuery.isLoading ? (
          <LoadingState label={t('history.loading')} />
        ) : isEmptyArchive ? (
          <EmptyState
            icon={<History className="h-5 w-5" />}
            title={t('history.empty.title')}
            description={t('history.empty.desc')}
            action={
              <Button
                type="button"
                size="sm"
                className="gap-1.5"
                onClick={() => wb.navigate('lab')}
              >
                <FlaskConical className="h-3.5 w-3.5" aria-hidden />
                {t('history.newTest')}
              </Button>
            }
          />
        ) : (
          <div className="flex min-h-0 flex-1">
            <aside className="flex w-[19rem] shrink-0 flex-col border-r border-border/60 xl:w-[21rem]">
              <div className="min-h-0 flex-1 overflow-y-auto p-2">
                {items.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<Search className="h-5 w-5" />}
                    title={t('history.noMatch.title')}
                    description={t('history.noMatch.desc')}
                    action={
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={resetFilters}
                      >
                        {t('history.resetFilters')}
                      </Button>
                    }
                  />
                ) : (
                  <>
                    <HistoryRunList
                      runs={items}
                      selectedId={selectedId}
                      onSelect={select}
                    />
                    {page && items.length < page.total && (
                      <div className="p-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="w-full"
                          disabled={historyQuery.isFetching}
                          onClick={() => setPages((p) => p + 1)}
                        >
                          {t('history.loadMore', {
                            shown: items.length,
                            total: page.total,
                          })}
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </div>
              <div className="border-t border-border/60 px-3 py-1.5 text-[10.5px] text-muted-foreground">
                {t('history.keyboardHint')}
              </div>
            </aside>

            <section
              className="min-w-0 flex-1 overflow-y-auto px-5 py-4"
              aria-live="polite"
            >
              {selectedId === null ? (
                <EmptyState
                  compact
                  icon={<History className="h-5 w-5" />}
                  title={t('history.selectPrompt')}
                />
              ) : detailQuery.isLoading ? (
                <div className="space-y-3">
                  <Skeleton className="h-9 w-2/3" />
                  <Skeleton className="h-20 w-full" />
                  <Skeleton className="h-40 w-full" />
                </div>
              ) : detailQuery.isError ? (
                <ErrorState
                  title={t('history.detailFailed')}
                  description={detailQuery.error.message}
                />
              ) : detailQuery.data ? (
                <HistoryRunDetail
                  key={detailQuery.data.run.id}
                  detail={detailQuery.data}
                  language={language}
                  onRetest={handleRetest}
                  onTogglePinned={handleTogglePinned}
                  onDelete={handleDelete}
                  pinPending={pinMutation.isPending}
                />
              ) : (
                <EmptyState
                  compact
                  icon={<History className="h-5 w-5" />}
                  title={t('history.runGone')}
                />
              )}
            </section>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={clearTarget !== null}
        onOpenChange={(open) => {
          if (!open) setClearTarget(null);
        }}
        title={
          clearTarget === 'everything'
            ? t('history.confirm.clearAllTitle')
            : t('history.confirm.clearUnpinnedTitle')
        }
        description={
          clearTarget === 'everything'
            ? t('history.confirm.clearAllDesc')
            : t('history.confirm.clearUnpinnedDesc')
        }
        confirmLabel={t('history.confirm.clearConfirm')}
        cancelLabel={t('common.cancel')}
        pending={clearMutation.isPending}
        onConfirm={() => {
          const includePinned = clearTarget === 'everything';
          setClearTarget(null);
          handleClear(includePinned);
        }}
      />
    </div>
  );
}
