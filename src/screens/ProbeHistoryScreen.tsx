import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  CheckSquare,
  Clock,
  ClipboardCopy,
  Columns2,
  FlaskConical,
  GitCompareArrows,
  Globe,
  History,
  LayoutGrid,
  ListChecks,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  PanelTopClose,
  PanelTopOpen,
  Pin,
  RefreshCw,
  Rows2,
  Search,
  Table2,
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
  copyTextViaBackend,
  useClearProbeHistory,
  useDeleteProbeRun,
  useInvalidateProbeHistory,
  useProbeHistory,
  useProbeRunDetail,
  useSetProbeRunPinned,
} from '@/hooks/useIpc';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { getIpc } from '@/lib/ipc';
import type {
  Language,
  ProbeHistoryOutcome,
  ProbeHistoryQuery,
  ProbeRunSummary,
  ProtocolKind,
} from '@/lib/ipc/types';
import { useTranslation } from '@/lib/i18n';
import { cn, formatNumber } from '@/lib/utils';
import {
  PROTOCOL_ORDER,
  protocolShortLabelKey,
} from '@/features/endpoint-lab/types';
import {
  buildBatchMarkdownSummary,
  HISTORY_TIME_RANGES,
  historyRangeSince,
  passRate,
  type HistoryGroupMode,
  type HistoryTimeRange,
} from '@/features/probe-history/historyFormat';
import {
  updateUiPreferences,
  useUiPreferences,
  type HistoryLayoutMode,
} from '@/lib/preferences';
import { HistoryCardsView } from '@/features/probe-history/HistoryCardsView';
import { HistoryCompareView } from '@/features/probe-history/HistoryCompareView';
import {
  HistoryRunDetail,
  type DetailDrawerNav,
} from '@/features/probe-history/HistoryRunDetail';
import { HistoryRunList } from '@/features/probe-history/HistoryRunList';
import { HistoryTableView } from '@/features/probe-history/HistoryTableView';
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

export function ProbeHistoryScreen() {
  const { t, i18n } = useTranslation();
  const wb = useWorkbench('historyFocusRunId');
  const uiPrefs = useUiPreferences();
  const language: Language = i18n.language.startsWith('zh') ? 'zh-CN' : 'en';

  const layout = uiPrefs.historyLayout;
  const setLayout = useCallback((next: HistoryLayoutMode) => {
    updateUiPreferences({ historyLayout: next });
    if (next === 'split' || next === 'stacked') {
      setDrawerOpen(false);
    }
  }, []);

  const [splitWidth, setSplitWidth] = useState(uiPrefs.historySplitWidth);
  const [splitCollapsed, setSplitCollapsed] = useState(false);
  const [stackedTopHeight, setStackedTopHeight] = useState(
    uiPrefs.historyStackedHeight,
  );
  const [stackedCollapsed, setStackedCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const [isDraggingStacked, setIsDraggingStacked] = useState(false);

  useEffect(() => {
    setSplitWidth(uiPrefs.historySplitWidth);
  }, [uiPrefs.historySplitWidth]);

  useEffect(() => {
    setStackedTopHeight(uiPrefs.historyStackedHeight);
  }, [uiPrefs.historyStackedHeight]);

  const [searchInput, setSearchInput] = useState('');
  const search = useDebouncedValue(searchInput.trim(), 250);
  const [range, setRange] = useState<HistoryTimeRange>('all');
  const [outcome, setOutcome] = useState<ProbeHistoryOutcome>('all');
  const [protocol, setProtocol] = useState<ProtocolKind | 'all'>('all');
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [groupMode, setGroupMode] = useState<HistoryGroupMode>('timeline');
  const [pages, setPages] = useState(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // Compare mode state (Baseline A vs Target B)
  const [compareBaseId, setCompareBaseId] = useState<string | null>(null);
  const [compareTargetId, setCompareTargetId] = useState<string | null>(null);

  // Batch selection mode state
  const [batchMode, setBatchMode] = useState(false);
  const [batchSelectedIds, setBatchSelectedIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [batchDeleting, setBatchDeleting] = useState(false);

  const [savingPreset, setSavingPreset] = useState(false);
  const [expandAllSignal, setExpandAllSignal] = useState(0);
  const [copyReportSignal, setCopyReportSignal] = useState(0);
  const [clearTarget, setClearTarget] = useState<
    'unpinned' | 'everything' | null
  >(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);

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
    setCompareBaseId(null);
    setCompareTargetId(null);
    setSelectedId(focus);
    if (layout === 'cards' || layout === 'table') {
      setDrawerOpen(true);
    }
  }, [wb, layout]);

  useEffect(() => {
    setPages(1);
  }, [search, range, outcome, protocol, pinnedOnly]);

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

  const activePrimaryId = compareBaseId ?? selectedId;
  const detailQuery = useProbeRunDetail(activePrimaryId);
  const compareTargetQuery = useProbeRunDetail(compareTargetId);

  const pinMutation = useSetProbeRunPinned();
  const deleteMutation = useDeleteProbeRun();
  const clearMutation = useClearProbeHistory();
  const invalidateHistory = useInvalidateProbeHistory();

  const exitCompare = useCallback(() => {
    setCompareBaseId(null);
    setCompareTargetId(null);
  }, []);

  const handleSelectRun = useCallback(
    (id: string) => {
      if (compareBaseId !== null) {
        if (id === compareBaseId) {
          exitCompare();
          return;
        }
        setCompareTargetId(id);
        setDrawerOpen(false);
        return;
      }
      setSelectedId(id);
      if (layout === 'cards' || layout === 'table') {
        setDrawerOpen(true);
      }
    },
    [compareBaseId, exitCompare, layout],
  );

  const handleQuickCompare = useCallback(
    (id: string) => {
      setDrawerOpen(false);
      if (compareBaseId === null) {
        setCompareBaseId(id);
        // Auto-pick a sensible second run if we already have another selected run in split/stacked mode
        if (
          (layout === 'split' || layout === 'stacked') &&
          selectedId &&
          selectedId !== id
        ) {
          setCompareTargetId(selectedId);
        } else {
          setCompareTargetId(null);
        }
        setBatchMode(false);
        return;
      }
      if (compareBaseId === id) {
        exitCompare();
        return;
      }
      setCompareTargetId(id);
    },
    [compareBaseId, exitCompare, layout, selectedId],
  );

  const startSplitResize = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = splitWidth;
      let latest = startWidth;
      setIsDraggingSplit(true);

      const onMove = (ev: PointerEvent) => {
        latest = Math.max(
          240,
          Math.min(440, Math.round(startWidth + (ev.clientX - startX))),
        );
        setSplitWidth(latest);
      };
      const onUp = () => {
        setIsDraggingSplit(false);
        updateUiPreferences({ historySplitWidth: latest });
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [splitWidth],
  );

  const startStackedResize = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startY = e.clientY;
      const startHeight = stackedTopHeight;
      let latest = startHeight;
      setIsDraggingStacked(true);

      const onMove = (ev: PointerEvent) => {
        latest = Math.max(
          140,
          Math.min(380, Math.round(startHeight + (ev.clientY - startY))),
        );
        setStackedTopHeight(latest);
      };
      const onUp = () => {
        setIsDraggingStacked(false);
        updateUiPreferences({ historyStackedHeight: latest });
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [stackedTopHeight],
  );

  const handleToggleBatchId = useCallback((id: string) => {
    setBatchSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handlePinRun = useCallback(
    (run: ProbeRunSummary) => {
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
    },
    [pinMutation, t],
  );

  // Keyboard navigation & efficiency shortcuts: ↑/↓ (j/k), /, p, e, c, Escape
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape') {
        if (drawerOpen) {
          setDrawerOpen(false);
        } else if (compareBaseId !== null) {
          exitCompare();
        } else if (batchMode) {
          setBatchMode(false);
          setBatchSelectedIds(new Set());
        }
        return;
      }
      if (isEditableTarget(e.target)) return;

      if (e.key === '/') {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (e.key === 'p' && detailQuery.data?.run && !compareBaseId) {
        e.preventDefault();
        handlePinRun(detailQuery.data.run);
        return;
      }
      if (e.key === 'e' && detailQuery.data && !compareBaseId) {
        e.preventDefault();
        setExpandAllSignal((n) => n + 1);
        return;
      }
      if (e.key === 'c' && detailQuery.data && !compareBaseId) {
        e.preventDefault();
        setCopyReportSignal((n) => n + 1);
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
  }, [
    items,
    selectedId,
    compareBaseId,
    batchMode,
    drawerOpen,
    detailQuery.data,
    exitCompare,
    handlePinRun,
  ]);

  const resetFilters = () => {
    setSearchInput('');
    setRange('all');
    setOutcome('all');
    setProtocol('all');
    setPinnedOnly(false);
  };

  const handleRetest = (subsetModels?: string[]) => {
    const detail = detailQuery.data;
    if (!detail) return;
    const models =
      subsetModels && subsetModels.length > 0
        ? subsetModels
        : detail.results.map((r) => r.modelId);
    wb.openLabWithAction({
      kind: 'loadHistoryRun',
      run: detail.run,
      models,
    });
  };

  const handleSaveAsPreset = async () => {
    const run = detailQuery.data?.run;
    if (!run) return;
    setSavingPreset(true);
    try {
      const label = run.vendorHint
        ? `${run.vendorHint} · ${run.host}`
        : run.host;
      let auth:
        | { kind: 'historyRun'; runId: string }
        | { kind: 'preset'; presetId: string }
        | { kind: 'none' } = { kind: 'none' };
      if (run.hasKey) {
        auth = { kind: 'historyRun', runId: run.id };
      } else if (run.presetId) {
        try {
          const presets = await getIpc().testerPresetsList();
          if (presets.some((p) => p.id === run.presetId && p.hasKey)) {
            auth = { kind: 'preset', presetId: run.presetId };
          }
        } catch {
          /* fall back to keyless preset */
        }
      }
      const saved = await getIpc().testerPresetsSave({
        id: null,
        label,
        baseUrl: run.baseUrl,
        rawUrlMode: run.rawUrlMode,
        protocolHint: run.protocol,
        vendorHint: run.vendorHint,
        auth,
      });
      toast.success(
        t(
          saved.hasKey
            ? 'history.toast.presetSavedFromHistoryWithKey'
            : 'history.toast.presetSavedFromHistory',
          { label },
        ),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPreset(false);
    }
  };

  const handleDelete = () => {
    const id = selectedId;
    if (!id) return;
    const idx = items.findIndex((r) => r.id === id);
    const neighbour = items[idx + 1] ?? items[idx - 1] ?? null;
    deleteMutation.mutate(id, {
      onSuccess: () => {
        setSelectedId(neighbour?.id ?? null);
        if (compareBaseId === id || compareTargetId === id) {
          exitCompare();
        }
        toast.success(t('history.toast.deleted'));
      },
      onError: (err) => toast.error(err.message),
    });
  };

  const handleBatchExport = async () => {
    const chosen = items.filter((r) => batchSelectedIds.has(r.id));
    if (chosen.length === 0) return;
    try {
      await copyTextViaBackend(buildBatchMarkdownSummary(chosen, language));
      toast.success(t('history.toast.batchExported', { count: chosen.length }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleBatchDelete = async () => {
    const ids = [...batchSelectedIds];
    if (ids.length === 0) return;
    setBatchDeleting(true);
    try {
      const ipc = getIpc();
      await Promise.all(ids.map((id) => ipc.testerHistoryDelete({ id })));
      await invalidateHistory();
      setBatchSelectedIds(new Set());
      setBatchMode(false);
      if (selectedId && ids.includes(selectedId)) {
        setSelectedId(null);
      }
      toast.success(t('history.toast.batchDeleted', { count: ids.length }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBatchDeleting(false);
      setConfirmBatchDelete(false);
    }
  };

  const handleClear = (includePinned: boolean) => {
    clearMutation.mutate(
      { includePinned },
      {
        onSuccess: ({ deleted }) => {
          setSelectedId(null);
          exitCompare();
          setBatchSelectedIds(new Set());
          setBatchMode(false);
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

  const isCompareReady =
    compareBaseId !== null &&
    compareTargetId !== null &&
    detailQuery.data != null &&
    compareTargetQuery.data != null;

  const layoutOptions: ReadonlyArray<{
    id: HistoryLayoutMode;
    label: string;
    icon: typeof Columns2;
  }> = [
    { id: 'split', label: t('history.layout.split'), icon: Columns2 },
    { id: 'cards', label: t('history.layout.cards'), icon: LayoutGrid },
    { id: 'table', label: t('history.layout.table'), icon: Table2 },
    { id: 'stacked', label: t('history.layout.stacked'), icon: Rows2 },
  ];

  const selectedIndex = useMemo(
    () => (selectedId ? items.findIndex((r) => r.id === selectedId) : -1),
    [items, selectedId],
  );

  const drawerNav = useMemo<DetailDrawerNav | undefined>(() => {
    if (!drawerOpen || isCompareReady) return undefined;
    return {
      index: Math.max(0, selectedIndex),
      total: items.length,
      onPrev:
        selectedIndex > 0
          ? () => setSelectedId(items[selectedIndex - 1]!.id)
          : undefined,
      onNext:
        selectedIndex >= 0 && selectedIndex < items.length - 1
          ? () => setSelectedId(items[selectedIndex + 1]!.id)
          : undefined,
      onClose: () => setDrawerOpen(false),
    };
  }, [drawerOpen, isCompareReady, items, selectedIndex]);

  const renderDetailBody = (opts?: {
    compact?: boolean;
    inDrawer?: boolean;
  }) =>
    isCompareReady ? (
      <HistoryCompareView
        base={detailQuery.data!}
        target={compareTargetQuery.data!}
        onSwap={() => {
          const prevBase = compareBaseId;
          setCompareBaseId(compareTargetId);
          setCompareTargetId(prevBase);
        }}
        onExit={exitCompare}
      />
    ) : activePrimaryId === null ? (
      <div className="py-12">
        <EmptyState
          compact
          icon={<History className="h-5 w-5" />}
          title={t('history.selectPrompt')}
        />
      </div>
    ) : detailQuery.isLoading ||
      (compareTargetId !== null && compareTargetQuery.isLoading) ? (
      <div className="space-y-3 py-4">
        {opts?.inDrawer && (
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setDrawerOpen(false)}
              aria-label={t('common.close')}
              className="inline-flex h-7 w-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}
        <Skeleton className="h-10 w-2/3" />
        <Skeleton className="h-14 w-full" />
        <Skeleton className="h-44 w-full" />
      </div>
    ) : detailQuery.isError ? (
      <div className="py-8">
        {opts?.inDrawer && (
          <div className="mb-2 flex justify-end">
            <button
              type="button"
              onClick={() => setDrawerOpen(false)}
              aria-label={t('common.close')}
              className="inline-flex h-7 w-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}
        <ErrorState
          title={t('history.detailFailed')}
          description={detailQuery.error.message}
        />
      </div>
    ) : detailQuery.data ? (
      <HistoryRunDetail
        key={detailQuery.data.run.id}
        detail={detailQuery.data}
        language={language}
        compact={opts?.compact}
        drawerNav={opts?.inDrawer ? drawerNav : undefined}
        onRetest={handleRetest}
        onStartCompare={() => handleQuickCompare(detailQuery.data!.run.id)}
        onSaveAsPreset={() => void handleSaveAsPreset()}
        onTogglePinned={() => handlePinRun(detailQuery.data!.run)}
        onDelete={handleDelete}
        pinPending={pinMutation.isPending}
        savingPreset={savingPreset}
        expandAllSignal={expandAllSignal}
        copyReportSignal={copyReportSignal}
      />
    ) : (
      <div className="py-12">
        <EmptyState
          compact
          icon={<History className="h-5 w-5" />}
          title={t('history.runGone')}
        />
      </div>
    );

  const renderLoadMore = () =>
    page && items.length < page.total ? (
      <div className="p-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="w-full rounded-full"
          disabled={historyQuery.isFetching}
          onClick={() => setPages((p) => p + 1)}
        >
          {t('history.loadMore', {
            shown: items.length,
            total: page.total,
          })}
        </Button>
      </div>
    ) : null;

  const renderComparePickBanner = () =>
    compareBaseId !== null && compareTargetId === null ? (
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-primary/25 bg-primary/[0.08] px-3 py-1.5 text-[11px] text-primary">
        <span className="inline-flex items-center gap-1.5 font-medium">
          <GitCompareArrows className="h-3.5 w-3.5 shrink-0" />
          {t('history.comparePickHint')}
        </span>
        <button
          type="button"
          onClick={exitCompare}
          className="shrink-0 rounded-full px-1.5 py-0.5 text-[10.5px] font-medium hover:bg-primary/15"
        >
          {t('history.comparePickCancel')}
        </button>
      </div>
    ) : null;

  const renderBatchBar = () =>
    batchMode ? (
      <div className="flex shrink-0 items-center justify-between gap-1.5 border-b border-border/50 bg-foreground/[0.03] px-3 py-1.5 text-[11px]">
        <span className="tabular font-medium text-foreground">
          {t('history.batchSelected', {
            count: batchSelectedIds.size,
          })}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              if (batchSelectedIds.size === items.length) {
                setBatchSelectedIds(new Set());
              } else {
                setBatchSelectedIds(new Set(items.map((r) => r.id)));
              }
            }}
            className="rounded-full px-2 py-0.5 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
          >
            {t('history.batchSelectAll')}
          </button>
          <button
            type="button"
            disabled={batchSelectedIds.size === 0}
            onClick={() => void handleBatchExport()}
            className="inline-flex items-center gap-1 rounded-full bg-primary/12 px-2 py-0.5 font-medium text-primary transition-colors hover:bg-primary/20 disabled:opacity-40"
          >
            <ClipboardCopy className="h-3 w-3" />
            {t('history.batchExport')}
          </button>
          <button
            type="button"
            disabled={batchSelectedIds.size === 0}
            onClick={() => setConfirmBatchDelete(true)}
            className="inline-flex items-center gap-1 rounded-full bg-status-dead/12 px-2 py-0.5 font-medium text-status-dead transition-colors hover:bg-status-dead/20 disabled:opacity-40"
          >
            <Trash2 className="h-3 w-3" />
            {t('history.batchDelete')}
          </button>
        </div>
      </div>
    ) : null;

  const renderEmptyFiltered = () => (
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
          className="rounded-full"
          onClick={resetFilters}
        >
          {t('history.resetFilters')}
        </Button>
      }
    />
  );

  return (
    <div className="flex h-full flex-col overflow-hidden px-4 pb-3 pt-1">
      {/* Unified Multi-Layout Workbench Card (Compact KPI + Filter Fusion) */}
      <div className="surface-card relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl">
        {/* Band 1: Compact Interactive KPI Metrics + 4-Layout Mode Switcher */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-border/45 bg-foreground/[0.018] px-3.5 py-1.5 text-[12px]">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <button
              type="button"
              onClick={() => setOutcome('all')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg px-1.5 py-0.5 transition-colors hover:bg-foreground/[0.05]',
                outcome === 'all' && 'text-foreground',
              )}
            >
              <History
                className="h-3.5 w-3.5 text-muted-foreground"
                aria-hidden
              />
              <span className="text-[11px] text-muted-foreground">
                {t('history.stats.runs')}
              </span>
              <span className="tabular text-[13px] font-semibold tracking-tight text-foreground">
                {stats ? formatNumber(stats.runs) : '—'}
              </span>
              {filtersActive && (
                <span className="rounded-full bg-primary/10 px-1.5 py-px text-[10px] font-medium text-primary">
                  {t('history.stats.filtered')}
                </span>
              )}
            </button>

            <div className="h-3.5 w-px bg-border/60" aria-hidden />

            <button
              type="button"
              onClick={() =>
                setOutcome((cur) => (cur === 'hasFailed' ? 'all' : 'hasFailed'))
              }
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg px-1.5 py-0.5 transition-colors hover:bg-foreground/[0.05]',
                outcome === 'hasFailed' && 'bg-status-dead/10',
              )}
            >
              <ListChecks
                className="h-3.5 w-3.5 text-muted-foreground"
                aria-hidden
              />
              <span className="text-[11px] text-muted-foreground">
                {t('history.stats.models')}
              </span>
              <span className="tabular text-[13px] font-semibold tracking-tight text-foreground">
                {stats ? formatNumber(stats.modelsTotal) : '—'}
              </span>
              {stats && (
                <span className="tabular hidden text-[11px] text-muted-foreground lg:inline">
                  {t('history.stats.passedFailed', {
                    passed: stats.modelsPassed,
                    failed: stats.modelsFailed,
                  })}
                </span>
              )}
            </button>

            <div className="h-3.5 w-px bg-border/60" aria-hidden />

            <button
              type="button"
              title={t('history.stats.filterByAllPassed')}
              onClick={() =>
                setOutcome((cur) => (cur === 'allPassed' ? 'all' : 'allPassed'))
              }
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg px-1.5 py-0.5 transition-colors hover:bg-foreground/[0.05]',
                outcome === 'allPassed' && 'bg-status-active/10',
              )}
            >
              <CheckCircle2
                className={cn(
                  'h-3.5 w-3.5',
                  rate !== null && rate >= 80
                    ? 'text-status-active'
                    : 'text-muted-foreground',
                )}
                aria-hidden
              />
              <span className="text-[11px] text-muted-foreground">
                {t('history.stats.passRate')}
              </span>
              <span
                className={cn(
                  'tabular text-[13px] font-semibold tracking-tight',
                  rate !== null && rate >= 80
                    ? 'text-status-active'
                    : 'text-foreground',
                )}
              >
                {rate === null ? '—' : `${rate}%`}
              </span>
            </button>

            <div className="h-3.5 w-px bg-border/60" aria-hidden />

            <button
              type="button"
              title={t('history.stats.filterByMismatch')}
              onClick={() =>
                setOutcome((cur) =>
                  cur === 'hasMismatch' ? 'all' : 'hasMismatch',
                )
              }
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg px-1.5 py-0.5 transition-colors hover:bg-foreground/[0.05]',
                outcome === 'hasMismatch' && 'bg-status-cooling/15',
              )}
            >
              <AlertTriangle
                className={cn(
                  'h-3.5 w-3.5',
                  stats && stats.modelsMismatch > 0
                    ? 'text-status-cooling'
                    : 'text-muted-foreground',
                )}
                aria-hidden
              />
              <span className="text-[11px] text-muted-foreground">
                {t('history.stats.mismatches')}
              </span>
              <span
                className={cn(
                  'tabular text-[13px] font-semibold tracking-tight',
                  stats && stats.modelsMismatch > 0
                    ? 'text-status-cooling'
                    : 'text-foreground',
                )}
              >
                {stats ? formatNumber(stats.modelsMismatch) : '—'}
              </span>
            </button>
          </div>

          {/* 4-Layout Switcher + Split/Stacked Pane Collapse Toggle */}
          <div className="flex items-center gap-1.5">
            {layout === 'split' && (
              <button
                type="button"
                onClick={() => setSplitCollapsed((v) => !v)}
                aria-pressed={splitCollapsed}
                title={
                  splitCollapsed
                    ? t('history.layout.expandRail')
                    : t('history.layout.collapseRail')
                }
                aria-label={
                  splitCollapsed
                    ? t('history.layout.expandRail')
                    : t('history.layout.collapseRail')
                }
                className={cn(
                  'inline-flex h-7 w-7 items-center justify-center rounded-lg border border-transparent text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground',
                  splitCollapsed &&
                    'border-primary/30 bg-primary/10 text-primary',
                )}
              >
                {splitCollapsed ? (
                  <PanelLeftOpen className="h-3.5 w-3.5" aria-hidden />
                ) : (
                  <PanelLeftClose className="h-3.5 w-3.5" aria-hidden />
                )}
              </button>
            )}

            {layout === 'stacked' && (
              <button
                type="button"
                onClick={() => setStackedCollapsed((v) => !v)}
                aria-pressed={stackedCollapsed}
                title={
                  stackedCollapsed
                    ? t('history.layout.expandTop')
                    : t('history.layout.collapseTop')
                }
                aria-label={
                  stackedCollapsed
                    ? t('history.layout.expandTop')
                    : t('history.layout.collapseTop')
                }
                className={cn(
                  'inline-flex h-7 w-7 items-center justify-center rounded-lg border border-transparent text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground',
                  stackedCollapsed &&
                    'border-primary/30 bg-primary/10 text-primary',
                )}
              >
                {stackedCollapsed ? (
                  <PanelTopOpen className="h-3.5 w-3.5" aria-hidden />
                ) : (
                  <PanelTopClose className="h-3.5 w-3.5" aria-hidden />
                )}
              </button>
            )}

            <div
              role="group"
              aria-label={t('history.layout.switcherAria')}
              className="seg-track"
            >
              {layoutOptions.map((opt) => {
                const Icon = opt.icon;
                const active = layout === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={active}
                    data-active={active}
                    title={opt.label}
                    aria-label={opt.label}
                    onClick={() => setLayout(opt.id)}
                    className="seg-item gap-1 px-2 text-[11px]"
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
                    {/* Only the current layout spells itself out; the
                        rest are icon + tooltip to keep the band compact. */}
                    {active && (
                      <span className="hidden xl:inline">{opt.label}</span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Band 2: Unified Filter & View Toolbar (consistent controls across all 4 layouts) */}
        <div className="toolbar flex-wrap items-center gap-1.5 px-3.5 py-1.5">
          <div className="relative min-w-[10.5rem] max-w-[15rem] flex-1">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              ref={searchInputRef}
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={t('history.searchPlaceholder')}
              aria-label={t('history.searchPlaceholder')}
              className="h-[30px] rounded-full pl-8 pr-7 text-[12px]"
            />
            {searchInput && (
              <button
                type="button"
                onClick={() => setSearchInput('')}
                aria-label={t('common.clear')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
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
                className="seg-item px-2 text-[11px]"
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
              className="h-[30px] w-[7.25rem] rounded-full text-[11.5px]"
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
              className="h-[30px] w-[6.75rem] rounded-full text-[11.5px]"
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
              'h-[30px] gap-1.5 rounded-full px-2.5 text-[11.5px]',
              pinnedOnly && 'border-primary/40 bg-primary/10 text-primary',
            )}
          >
            <Pin
              className={cn('h-3 w-3', pinnedOnly && 'fill-current')}
              aria-hidden
            />
            {t('history.pinnedOnly')}
          </Button>

          <div
            className="mx-0.5 hidden h-4 w-px bg-border/55 sm:block"
            aria-hidden
          />

          {/* Consistent Grouping Toggle (Split & Cards) */}
          {(layout === 'split' || layout === 'cards') && (
            <div
              role="tablist"
              aria-label={t('history.viewModeAria')}
              className="seg-track"
            >
              <button
                type="button"
                role="tab"
                aria-selected={groupMode === 'timeline'}
                data-active={groupMode === 'timeline'}
                onClick={() => setGroupMode('timeline')}
                className="seg-item gap-1 px-2 text-[11px]"
              >
                <Clock className="h-3 w-3" aria-hidden />
                <span>{t('history.viewTimeline')}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={groupMode === 'host'}
                data-active={groupMode === 'host'}
                onClick={() => setGroupMode('host')}
                className="seg-item gap-1 px-2 text-[11px]"
              >
                <Globe className="h-3 w-3" aria-hidden />
                <span>{t('history.viewByHost')}</span>
              </button>
            </div>
          )}

          {/* Consistent Batch Selection Toggle across all 4 layouts */}
          <button
            type="button"
            aria-pressed={batchMode}
            onClick={() => {
              setBatchMode((v) => {
                const next = !v;
                if (!next) setBatchSelectedIds(new Set());
                if (next) exitCompare();
                return next;
              });
            }}
            className={cn(
              'inline-flex h-[30px] items-center gap-1 rounded-full border border-transparent px-2.5 text-[11.5px] font-medium transition-colors',
              batchMode
                ? 'border-primary/35 bg-primary/12 text-primary'
                : 'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground',
            )}
          >
            <CheckSquare className="h-3 w-3" aria-hidden />
            <span>{t('history.batchMode')}</span>
          </button>

          <div className="ml-auto flex items-center gap-1">
            {filtersActive && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={resetFilters}
                className="h-[30px] rounded-full px-2.5 text-[11.5px] text-muted-foreground"
              >
                {t('history.resetFilters')}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void historyQuery.refetch()}
              className="h-[30px] gap-1.5 rounded-full px-2.5 text-[11.5px]"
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
                  className="h-[30px] w-[30px] rounded-full"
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
                className="gap-1.5 rounded-full"
                onClick={() => wb.navigate('lab')}
              >
                <FlaskConical className="h-3.5 w-3.5" aria-hidden />
                {t('history.newTest')}
              </Button>
            }
          />
        ) : layout === 'split' ? (
          /* ── LAYOUT 1: RESIZABLE / COLLAPSIBLE SPLIT VIEW ── */
          <div className="flex min-h-0 flex-1">
            {!splitCollapsed && (
              <>
                <aside
                  style={{ width: `${splitWidth}px` }}
                  className="flex shrink-0 flex-col"
                >
                  {renderComparePickBanner()}
                  {renderBatchBar()}

                  <div className="min-h-0 flex-1 overflow-y-auto p-2">
                    {items.length === 0 ? (
                      renderEmptyFiltered()
                    ) : (
                      <>
                        <HistoryRunList
                          runs={items}
                          selectedId={selectedId}
                          groupMode={groupMode}
                          compareBaseId={compareBaseId}
                          compareTargetId={compareTargetId}
                          batchMode={batchMode}
                          batchSelectedIds={batchSelectedIds}
                          onSelect={handleSelectRun}
                          onToggleBatch={handleToggleBatchId}
                          onQuickPin={handlePinRun}
                          onQuickCompare={handleQuickCompare}
                        />
                        {renderLoadMore()}
                      </>
                    )}
                  </div>

                  <div className="truncate border-t border-border/50 px-3 py-1.5 text-[10.5px] text-muted-foreground/85">
                    {t('history.keyboardHint')}
                  </div>
                </aside>

                {/* Draggable Vertical Resize Handle with subtle macOS grip pill */}
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t('history.layout.resizeRail')}
                  title={t('history.layout.resizeRailHint')}
                  onPointerDown={startSplitResize}
                  onDoubleClick={() => {
                    setSplitWidth(300);
                    updateUiPreferences({ historySplitWidth: 300 });
                  }}
                  className="group relative flex w-2 shrink-0 cursor-col-resize items-center justify-center select-none"
                >
                  <span
                    className={cn(
                      'h-full w-px transition-colors',
                      isDraggingSplit
                        ? 'bg-primary'
                        : 'bg-border/55 group-hover:bg-primary/50',
                    )}
                  />
                  <span
                    aria-hidden
                    className={cn(
                      'pointer-events-none absolute h-8 w-[3px] rounded-full transition-all',
                      isDraggingSplit
                        ? 'bg-primary opacity-100'
                        : 'bg-foreground/20 opacity-45 group-hover:bg-primary/75 group-hover:opacity-100',
                    )}
                  />
                </div>
              </>
            )}

            {/* Right Detail or Compare Workspace */}
            <section
              style={{ overflowAnchor: 'none' }}
              className="min-w-0 flex-1 overflow-y-auto px-5"
              aria-live="polite"
            >
              {renderDetailBody()}
            </section>
          </div>
        ) : layout === 'stacked' ? (
          /* ── LAYOUT 4: TOP-BOTTOM STACKED FULL-WIDTH VIEW ── */
          <div className="flex min-h-0 flex-1 flex-col">
            {renderComparePickBanner()}
            {renderBatchBar()}

            {!stackedCollapsed && (
              <>
                <div
                  style={{ height: `${stackedTopHeight}px` }}
                  className="shrink-0 overflow-y-auto"
                >
                  {items.length === 0 ? (
                    renderEmptyFiltered()
                  ) : (
                    <>
                      <HistoryTableView
                        runs={items}
                        selectedId={selectedId}
                        compact
                        compareBaseId={compareBaseId}
                        compareTargetId={compareTargetId}
                        batchMode={batchMode}
                        batchSelectedIds={batchSelectedIds}
                        onSelect={handleSelectRun}
                        onToggleBatch={handleToggleBatchId}
                        onQuickPin={handlePinRun}
                        onQuickCompare={handleQuickCompare}
                      />
                      {renderLoadMore()}
                    </>
                  )}
                </div>

                {/* Horizontal Drag Resizer with visible macOS grip pill + persisted height */}
                <div
                  role="separator"
                  aria-orientation="horizontal"
                  aria-label={t('history.layout.resizeStacked')}
                  title={t('history.layout.resizeStackedHint')}
                  onPointerDown={startStackedResize}
                  onDoubleClick={() => {
                    setStackedTopHeight(224);
                    updateUiPreferences({ historyStackedHeight: 224 });
                  }}
                  className="group relative flex h-2 shrink-0 cursor-row-resize items-center justify-center select-none"
                >
                  <span
                    className={cn(
                      'h-px w-full transition-colors',
                      isDraggingStacked
                        ? 'bg-primary'
                        : 'bg-border/60 group-hover:bg-primary/50',
                    )}
                  />
                  <span
                    aria-hidden
                    className={cn(
                      'pointer-events-none absolute h-[3px] w-10 rounded-full transition-all',
                      isDraggingStacked
                        ? 'bg-primary opacity-100'
                        : 'bg-foreground/20 opacity-55 group-hover:bg-primary/75 group-hover:opacity-100',
                    )}
                  />
                </div>
              </>
            )}

            <section
              style={{ overflowAnchor: 'none' }}
              className="min-h-0 flex-1 overflow-y-auto px-5"
              aria-live="polite"
            >
              {renderDetailBody({ compact: !stackedCollapsed })}
            </section>
          </div>
        ) : (
          /* ── LAYOUT 2 & 3: BENTO CARDS OR FULL-WIDTH TABLE + INTEGRATED SLIDE-OVER DRAWER ── */
          <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
            {renderComparePickBanner()}
            {renderBatchBar()}

            {isCompareReady ? (
              <section
                className="min-h-0 flex-1 overflow-y-auto px-5"
                aria-live="polite"
              >
                {renderDetailBody()}
              </section>
            ) : (
              <div
                className={cn(
                  'min-h-0 flex-1 overflow-y-auto',
                  layout === 'cards' ? 'p-4' : '',
                )}
              >
                {items.length === 0 ? (
                  renderEmptyFiltered()
                ) : layout === 'cards' ? (
                  <>
                    <HistoryCardsView
                      runs={items}
                      selectedId={drawerOpen ? selectedId : null}
                      groupMode={groupMode}
                      compareBaseId={compareBaseId}
                      compareTargetId={compareTargetId}
                      batchMode={batchMode}
                      batchSelectedIds={batchSelectedIds}
                      onSelect={handleSelectRun}
                      onToggleBatch={handleToggleBatchId}
                      onQuickPin={handlePinRun}
                      onQuickCompare={handleQuickCompare}
                    />
                    {renderLoadMore()}
                  </>
                ) : (
                  <>
                    <HistoryTableView
                      runs={items}
                      selectedId={drawerOpen ? selectedId : null}
                      compareBaseId={compareBaseId}
                      compareTargetId={compareTargetId}
                      batchMode={batchMode}
                      batchSelectedIds={batchSelectedIds}
                      onSelect={handleSelectRun}
                      onToggleBatch={handleToggleBatchId}
                      onQuickPin={handlePinRun}
                      onQuickCompare={handleQuickCompare}
                    />
                    {renderLoadMore()}
                  </>
                )}
              </div>
            )}

            {/* Slide-Over Detail Drawer (header integrated into HistoryRunDetail — no duplicate title bar) */}
            {drawerOpen && !isCompareReady && (
              <>
                <div
                  aria-hidden
                  onClick={() => setDrawerOpen(false)}
                  className="absolute inset-0 z-20 bg-background/45 backdrop-blur-[2px] transition-opacity"
                />
                <aside
                  role="dialog"
                  aria-label={t('history.layout.detailDrawerAria')}
                  className="animate-sheet-in absolute inset-y-0 right-0 z-30 flex w-[min(820px,88%)] flex-col border-l border-border/60 bg-background/95 shadow-elevated backdrop-blur-xl"
                >
                  <div
                    style={{ overflowAnchor: 'none' }}
                    className="min-h-0 flex-1 overflow-y-auto px-5"
                  >
                    {renderDetailBody({ inDrawer: true })}
                  </div>
                </aside>
              </>
            )}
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

      <ConfirmDialog
        open={confirmBatchDelete}
        onOpenChange={setConfirmBatchDelete}
        title={t('history.confirm.batchDeleteTitle', {
          count: batchSelectedIds.size,
        })}
        description={t('history.confirm.batchDeleteDesc', {
          count: batchSelectedIds.size,
        })}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        pending={batchDeleting}
        onConfirm={() => void handleBatchDelete()}
      />
    </div>
  );
}
