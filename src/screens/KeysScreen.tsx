import { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Claude, DeepSeek, OpenRouter } from '@lobehub/icons';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Copy,
  Loader2,
  Power,
  RefreshCw,
  Search,
  Stethoscope,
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
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { EmptyState } from '@/components/EmptyState';
import { TableSkeleton } from '@/components/Skeleton';
import { StatusBadge } from '@/components/StatusBadge';
import { KeyDetailSheet } from '@/screens/KeyDetailSheet';
import {
  useCopyKey,
  useCopyKeys,
  useDeleteKeys,
  useKeys,
  useSetKeyEnabled,
  useSettings,
} from '@/hooks/useIpc';
import { useKeyCreditRefreshTask } from '@/hooks/useKeyCreditRefreshTask';
import { useKeyProbeTask } from '@/hooks/useKeyProbeTask';
import {
  currencyBalances,
  formatProviderCreditsTotal,
  providerCreditsTotal,
} from '@/lib/credits';
import {
  CLAUDE_ROUTABLE_CREDITS_MINIMUM,
  creditsHttpStatus,
  isClaudeRoutable,
  isUnauthorizedCreditsKey,
  persistedClaudeProbeState,
} from '@/lib/keyHealth';
import { DEFAULT_CLAUDE_PROBE_MODEL } from '@/lib/openRouterModels';
import { useTranslation } from '@/lib/i18n';
import type { ApiKey } from '@/lib/ipc';
import type { KeyListView } from '@/lib/keyListView';
import {
  useWorkbench,
  type KeysFilterState,
} from '@/stores/workbenchStore';
import { cn, formatNumber, formatRelative } from '@/lib/utils';

const ROW_HEIGHT = 50;
const collator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

function formatMoney(value: number | null, currency: string | null): string {
  if (value === null) return '—';
  if (currency === 'USD') return `$${value.toFixed(2)}`;
  if (currency === 'CNY') return `¥${value.toFixed(2)}`;
  return currency ? `${value.toFixed(2)} ${currency}` : value.toFixed(2);
}

type SortKey = KeysFilterState['sortKey'];

function SortHeader({
  label,
  colKey,
  activeKey,
  dir,
  align = 'left',
  onSort,
  className,
}: {
  label: string;
  colKey: SortKey;
  activeKey: SortKey;
  dir: 'asc' | 'desc';
  align?: 'left' | 'right';
  onSort: (key: SortKey) => void;
  className?: string;
}) {
  const active = activeKey === colKey;
  const ariaSort = active
    ? dir === 'asc'
      ? 'ascending'
      : 'descending'
    : undefined;
  return (
    <div
      role="columnheader"
      aria-sort={ariaSort}
      className={cn(
        'flex items-center',
        align === 'right' && 'justify-end',
        className,
      )}
    >
      <button
        type="button"
        data-active={active}
        aria-description="Sortable"
        onClick={() => onSort(colKey)}
        className={cn(
          'sort-header-btn',
          align === 'right' && 'justify-end',
        )}
      >
        <span className="truncate">{label}</span>
        {active &&
          (dir === 'asc' ? (
            <ArrowUp className="h-3 w-3 shrink-0" aria-hidden />
          ) : (
            <ArrowDown className="h-3 w-3 shrink-0" aria-hidden />
          ))}
      </button>
    </div>
  );
}

interface PendingDelete {
  ids: string[];
  title: string;
  description: string;
}

export function KeysScreen() {
  const { t } = useTranslation();
  const wb = useWorkbench();
  const keysQuery = useKeys();
  const settings = useSettings();
  const deleteKeys = useDeleteKeys();
  const setKeyEnabled = useSetKeyEnabled();
  const copyKey = useCopyKey();
  const copyKeys = useCopyKeys();
  const probeTask = useKeyProbeTask();
  const creditTask = useKeyCreditRefreshTask();

  const { keysFilter, setKeysFilter, providerScope } = wb;
  const searchInputRef = useRef<HTMLInputElement>(null);
  const scrollParentRef = useRef<HTMLDivElement>(null);

  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(
    null,
  );

  const probeModel =
    settings.data?.claudeProbeModel ?? DEFAULT_CLAUDE_PROBE_MODEL;

  // `/` shortcut focuses the key search box when not typing in an input.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key === '/' &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !(e.target instanceof HTMLInputElement) &&
        !(e.target instanceof HTMLTextAreaElement)
      ) {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === 'Escape' && selected.size > 0) {
        setSelected(new Set());
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected.size]);

  const allKeys = keysQuery.data ?? [];

  const providerKeys = useMemo(() => {
    if (providerScope === 'all') return allKeys;
    return allKeys.filter((k) => k.provider === providerScope);
  }, [allKeys, providerScope]);

  const openRouterTotal = useMemo(
    () => providerCreditsTotal(allKeys, 'openRouter'),
    [allKeys],
  );
  const deepSeekTotal = useMemo(
    () => providerCreditsTotal(allKeys, 'deepSeek'),
    [allKeys],
  );

  const unauthorizedIds = useMemo(
    () => providerKeys.filter(isUnauthorizedCreditsKey).map((k) => k.id),
    [providerKeys],
  );

  const availableCurrencies = useMemo(() => {
    const set = new Set<string>();
    for (const key of providerKeys) {
      for (const cur of currencyBalances(key).keys()) set.add(cur);
    }
    return [...set].sort();
  }, [providerKeys]);

  const filteredKeys = useMemo(() => {
    const q = keysFilter.search.trim().toLowerCase();
    const list = providerKeys.filter((key) => {
      if (q) {
        const matchesText =
          key.keyMasked.toLowerCase().includes(q) ||
          key.label.toLowerCase().includes(q) ||
          (key.lastError ?? '').toLowerCase().includes(q);
        if (!matchesText) return false;
      }

      if (
        providerScope === 'deepSeek' &&
        keysFilter.currency !== 'all' &&
        !currencyBalances(key).has(keysFilter.currency)
      ) {
        return false;
      }

      switch (keysFilter.view) {
        case 'active':
          return key.status === 'active';
        case 'cooling':
          return key.status === 'cooling';
        case 'dead':
          return key.status === 'dead';
        case 'disabled':
          return key.status === 'disabled';
        case 'claudeAvailable':
          return (
            key.provider === 'openRouter' &&
            persistedClaudeProbeState(key, probeModel) === 'available'
          );
        case 'claudeRoutable':
          return isClaudeRoutable(key, probeModel);
        case 'claudeNeedsCheck':
          return (
            key.provider === 'openRouter' &&
            persistedClaudeProbeState(key, probeModel) !== 'available'
          );
        case 'creditsRefreshFailed':
          return key.creditsError !== null;
        case 'all':
        default:
          return true;
      }
    });

    if (keysFilter.sortKey === 'default') return list;

    const factor = keysFilter.sortDir === 'asc' ? 1 : -1;
    const statusOrder: Record<ApiKey['status'], number> = {
      active: 0,
      cooling: 1,
      dead: 2,
      disabled: 3,
    };

    return [...list].sort((a, b) => {
      switch (keysFilter.sortKey) {
        case 'label':
          return (
            factor *
            collator.compare(a.label || a.keyMasked, b.label || b.keyMasked)
          );
        case 'status':
          return factor * (statusOrder[a.status] - statusOrder[b.status]);
        case 'creditsRemaining': {
          const va = a.creditsRemaining ?? -Infinity;
          const vb = b.creditsRemaining ?? -Infinity;
          return factor * (va - vb);
        }
        case 'creditsUsed': {
          const va = a.creditsUsed ?? -Infinity;
          const vb = b.creditsUsed ?? -Infinity;
          return factor * (va - vb);
        }
        case 'claude': {
          const rank = (k: ApiKey) => {
            if (k.provider !== 'openRouter') return -1;
            const st = persistedClaudeProbeState(k, probeModel);
            return st === 'available' ? 2 : st === 'unavailable' ? 0 : 1;
          };
          return factor * (rank(a) - rank(b));
        }
        case 'requests':
          return factor * (a.totalRequests - b.totalRequests);
        case 'lastUsed': {
          const ta = a.lastUsedAt ? new Date(a.lastUsedAt).getTime() : 0;
          const tb = b.lastUsedAt ? new Date(b.lastUsedAt).getTime() : 0;
          return factor * (ta - tb);
        }
        default:
          return 0;
      }
    });
  }, [providerKeys, keysFilter, providerScope, probeModel]);

  // Prune selection to visible filtered keys so hidden rows are never acted on accidentally.
  const visibleIdSet = useMemo(
    () => new Set(filteredKeys.map((k) => k.id)),
    [filteredKeys],
  );
  const effectiveSelectedIds = useMemo(
    () => filteredKeys.filter((k) => selected.has(k.id)).map((k) => k.id),
    [filteredKeys, selected],
  );

  useEffect(() => {
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (visibleIdSet.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [visibleIdSet]);

  const rowVirtualizer = useVirtualizer({
    count: filteredKeys.length,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
    initialRect: { width: 1000, height: 600 },
  });

  const handleSort = (colKey: SortKey) => {
    setKeysFilter((prev) => {
      if (prev.sortKey === colKey) {
        return {
          ...prev,
          sortDir: prev.sortDir === 'asc' ? 'desc' : 'asc',
        };
      }
      return {
        ...prev,
        sortKey: colKey,
        sortDir: colKey === 'label' || colKey === 'status' ? 'asc' : 'desc',
      };
    });
  };

  const allSelected =
    filteredKeys.length > 0 &&
    effectiveSelectedIds.length === filteredKeys.length;

  const toggleAllFiltered = () => {
    if (allSelected) {
      setSelected(new Set());
    } else {
      setSelected(new Set(filteredKeys.map((k) => k.id)));
    }
  };

  const toggleRow = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const requestDeleteOne = (key: ApiKey) => {
    setPendingDelete({
      ids: [key.id],
      title: t('workbench.confirm.deleteTitle'),
      description: t('workbench.confirm.deleteOne', {
        key: key.label ? `${key.label} (${key.keyMasked})` : key.keyMasked,
      }),
    });
  };

  const requestDeleteSelected = () => {
    if (effectiveSelectedIds.length === 0) return;
    setPendingDelete({
      ids: effectiveSelectedIds,
      title: t('workbench.confirm.deleteTitle'),
      description: t('workbench.confirm.deleteMany', {
        count: effectiveSelectedIds.length,
      }),
    });
  };

  const requestDeleteUnauthorized = () => {
    if (unauthorizedIds.length === 0) return;
    setPendingDelete({
      ids: unauthorizedIds,
      title: t('workbench.confirm.deleteTitle'),
      description: t('workbench.confirm.deleteUnauthorized', {
        count: unauthorizedIds.length,
      }),
    });
  };

  const executePendingDelete = () => {
    if (!pendingDelete) return;
    const ids = pendingDelete.ids;
    deleteKeys.mutate(ids, {
      onSuccess: () => {
        toast.success(t('keys.toast.deleted', { count: ids.length }));
        if (wb.inspectedKeyId && ids.includes(wb.inspectedKeyId)) {
          wb.setInspectedKeyId(null);
        }
        setSelected((prev) => {
          const next = new Set(prev);
          for (const id of ids) next.delete(id);
          return next;
        });
        setPendingDelete(null);
      },
      onError: (err) => {
        toast.error(err.message);
      },
    });
  };

  const handleCopyOne = (key: ApiKey) => {
    copyKey.mutate(key.id, {
      onSuccess: () => toast.success(t('keys.toast.copied')),
      onError: (err) => toast.error(err.message),
    });
  };

  const handleCopyBulk = () => {
    if (effectiveSelectedIds.length === 0) return;
    copyKeys.mutate(effectiveSelectedIds, {
      onSuccess: () =>
        toast.success(
          t('keys.toast.copiedBulk', { count: effectiveSelectedIds.length }),
        ),
      onError: (err) => toast.error(err.message),
    });
  };

  const handleToggleEnabled = (key: ApiKey) => {
    const nextEnabled = key.status === 'disabled';
    setKeyEnabled.mutate(
      { id: key.id, enabled: nextEnabled },
      {
        onError: (err) => toast.error(err.message),
      },
    );
  };

  const inspectedKey = useMemo(
    () => allKeys.find((k) => k.id === wb.inspectedKeyId) ?? null,
    [allKeys, wb.inspectedKeyId],
  );

  const showClaudeCol = providerScope !== 'deepSeek';

  return (
    <div className="relative flex h-full flex-col overflow-hidden">
      {/* Summary & Filter Toolbar — search/filter/sort stay interactive even while probing */}
      <div className="toolbar gap-2 px-5 py-2.5">
        <div className="relative min-w-[12rem] max-w-[18rem] flex-1">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            ref={searchInputRef}
            value={keysFilter.search}
            onChange={(e) =>
              setKeysFilter((prev) => ({ ...prev, search: e.target.value }))
            }
            placeholder={t('keys.searchPlaceholder')}
            className="h-8 pl-8 pr-7 text-[12px]"
          />
          {keysFilter.search && (
            <button
              type="button"
              onClick={() =>
                setKeysFilter((prev) => ({ ...prev, search: '' }))
              }
              aria-label={t('common.clear')}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        <Select
          value={keysFilter.view}
          onValueChange={(value) =>
            setKeysFilter((prev) => ({ ...prev, view: value as KeyListView }))
          }
        >
          <SelectTrigger className="h-8 w-[10.5rem] text-[12px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t('keys.filter.allStatuses')}</SelectItem>
            <SelectItem value="active">{t('keyStatus.active.label')}</SelectItem>
            <SelectItem value="cooling">
              {t('keyStatus.cooling.label')}
            </SelectItem>
            <SelectItem value="dead">{t('keyStatus.dead.label')}</SelectItem>
            <SelectItem value="disabled">
              {t('keyStatus.disabled.label')}
            </SelectItem>
            {showClaudeCol && (
              <>
                <SelectItem value="claudeRoutable">
                  {t('dashboard.pool.claudeRoutable')}
                </SelectItem>
                <SelectItem value="claudeAvailable">
                  {t('dashboard.pool.claudeAvailable')}
                </SelectItem>
                <SelectItem value="claudeNeedsCheck">
                  {t('keys.view.claudeNeedsCheck')}
                </SelectItem>
              </>
            )}
            <SelectItem value="creditsRefreshFailed">
              {t('keys.view.creditsRefreshFailed')}
            </SelectItem>
          </SelectContent>
        </Select>

        {providerScope === 'deepSeek' && availableCurrencies.length > 1 && (
          <Select
            value={keysFilter.currency}
            onValueChange={(value) =>
              setKeysFilter((prev) => ({ ...prev, currency: value }))
            }
          >
            <SelectTrigger className="h-8 w-[6.5rem] text-[12px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('keys.filter.allCurrencies')}</SelectItem>
              {availableCurrencies.map((c) => (
                <SelectItem key={c} value={c}>
                  {c}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}

        {/* Provider total balance badges (visible in both All and single-provider scopes) */}
        <div className="workbench-hide-narrow items-center gap-1.5 text-[11.5px]">
          {(providerScope === 'all' || providerScope === 'openRouter') &&
            openRouterTotal.amount !== null && (
              <span className="tabular inline-flex items-center gap-1 rounded-md border border-border/70 bg-card px-2 py-1 font-medium">
                <OpenRouter size={12} />
                <span>{formatProviderCreditsTotal(openRouterTotal)}</span>
              </span>
            )}
          {(providerScope === 'all' || providerScope === 'deepSeek') &&
            deepSeekTotal.amount !== null && (
              <span className="tabular inline-flex items-center gap-1 rounded-md border border-border/70 bg-card px-2 py-1 font-medium">
                <DeepSeek.Color size={12} />
                <span>{formatProviderCreditsTotal(deepSeekTotal)}</span>
              </span>
            )}
        </div>

        <div className="ml-auto flex items-center gap-1.5">
          {unauthorizedIds.length > 0 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 border-status-dead/40 text-[12px] text-status-dead hover:bg-status-dead/10"
              onClick={requestDeleteUnauthorized}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden />
              <span>
                {t('keys.deleteUnauthorized', { count: unauthorizedIds.length })}
              </span>
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={creditTask.isBusy || filteredKeys.length === 0}
            onClick={() =>
              creditTask.refreshCredits(
                filteredKeys.map((k) => k.id),
                'all',
              )
            }
            className="h-8 gap-1.5 text-[12px]"
          >
            <RefreshCw
              className={cn(
                'h-3.5 w-3.5',
                creditTask.isBusy && 'animate-spin',
              )}
              aria-hidden
            />
            <span className="workbench-label-wide">
              {t('keys.refreshCredits')}
            </span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={probeTask.isBusy || filteredKeys.length === 0}
            onClick={() =>
              probeTask.runProbe(
                filteredKeys.map((k) => k.id),
                'all',
              )
            }
            className="h-8 gap-1.5 text-[12px]"
          >
            <Stethoscope className="h-3.5 w-3.5" aria-hidden />
            <span className="workbench-label-wide">{t('keys.probeAll')}</span>
          </Button>
        </div>
      </div>

      {/* Full-dataset Virtualized Table (no 50-row pagination) */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {keysQuery.isLoading ? (
          <div className="p-5">
            <TableSkeleton label={t('keys.loading')} rows={10} />
          </div>
        ) : keysQuery.isError ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
            <AlertCircle className="h-7 w-7 text-status-dead" />
            <p className="text-[13px] font-medium">{keysQuery.error.message}</p>
          </div>
        ) : filteredKeys.length === 0 ? (
          <EmptyState
            title={t('keys.empty.title')}
            description={t('keys.empty.desc')}
            action={
              <Button
                type="button"
                size="sm"
                onClick={() => wb.openImportDialog()}
              >
                {t('keys.import')}
              </Button>
            }
          />
        ) : (
          <>
            {/* Sortable Header Row */}
            <div
              role="row"
              className={cn(
                'grid shrink-0 items-center gap-3 border-b border-border/70 bg-background/95 px-5 py-2 text-[11px] font-medium text-muted-foreground',
                showClaudeCol
                  ? 'grid-cols-[24px_minmax(180px,2.2fr)_110px_110px_96px_76px_100px_108px]'
                  : 'grid-cols-[24px_minmax(180px,2.4fr)_110px_120px_84px_104px_108px]',
              )}
            >
              <div className="flex items-center justify-center">
                <input
                  type="checkbox"
                  checked={allSelected}
                  onChange={toggleAllFiltered}
                  aria-label={t('keys.selectAll')}
                  className="h-3.5 w-3.5 rounded border-input accent-primary"
                />
              </div>
              <SortHeader
                label={t('keys.col.key')}
                colKey="label"
                activeKey={keysFilter.sortKey}
                dir={keysFilter.sortDir}
                onSort={handleSort}
              />
              <SortHeader
                label={t('keys.col.status')}
                colKey="status"
                activeKey={keysFilter.sortKey}
                dir={keysFilter.sortDir}
                onSort={handleSort}
              />
              <SortHeader
                label={t('keys.col.remaining')}
                colKey="creditsRemaining"
                activeKey={keysFilter.sortKey}
                dir={keysFilter.sortDir}
                align="right"
                onSort={handleSort}
              />
              {showClaudeCol && (
                <SortHeader
                  label="Claude"
                  colKey="claude"
                  activeKey={keysFilter.sortKey}
                  dir={keysFilter.sortDir}
                  onSort={handleSort}
                />
              )}
              <SortHeader
                label={t('keys.col.requests')}
                colKey="requests"
                activeKey={keysFilter.sortKey}
                dir={keysFilter.sortDir}
                align="right"
                onSort={handleSort}
              />
              <SortHeader
                label={t('keys.col.lastUsed')}
                colKey="lastUsed"
                activeKey={keysFilter.sortKey}
                dir={keysFilter.sortDir}
                align="right"
                onSort={handleSort}
              />
              <div className="text-right">{t('keys.col.actions')}</div>
            </div>

            {/* Virtualized Scroll Viewport */}
            <div
              ref={scrollParentRef}
              className="min-h-0 flex-1 overflow-y-auto"
            >
              <div
                style={{
                  height: `${rowVirtualizer.getTotalSize()}px`,
                  position: 'relative',
                  width: '100%',
                }}
              >
                {(() => {
                  const virtualItems = rowVirtualizer.getVirtualItems();
                  const rendered =
                    virtualItems.length > 0
                      ? virtualItems
                      : filteredKeys.slice(0, 50).map((_, index) => ({
                          index,
                          size: ROW_HEIGHT,
                          start: index * ROW_HEIGHT,
                        }));
                  return rendered.map((virtualRow) => {
                  const key = filteredKeys[virtualRow.index]!;
                  const isSelected = selected.has(key.id);
                  const isInspected = wb.inspectedKeyId === key.id;
                  const isProbingRow =
                    probeTask.run?.pendingIds.has(key.id) ?? false;
                  const isRefreshingRow = creditTask.pendingIds.has(key.id);
                  const claudeState =
                    key.provider === 'openRouter'
                      ? isProbingRow
                        ? 'checking'
                        : persistedClaudeProbeState(key, probeModel)
                      : null;

                  const lowBalance =
                    key.provider === 'openRouter' &&
                    key.creditsRemaining !== null &&
                    key.creditsRemaining > 0 &&
                    key.creditsRemaining <= CLAUDE_ROUTABLE_CREDITS_MINIMUM;

                  return (
                    <div
                      key={key.id}
                      role="row"
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${virtualRow.size}px`,
                        transform: `translateY(${virtualRow.start}px)`,
                      }}
                      onClick={() => wb.setInspectedKeyId(key.id)}
                      className={cn(
                        'grid cursor-pointer items-center gap-3 border-b border-border/50 px-5 text-[12px] transition-colors hover:bg-foreground/[0.03]',
                        showClaudeCol
                          ? 'grid-cols-[24px_minmax(180px,2.2fr)_110px_110px_96px_76px_100px_108px]'
                          : 'grid-cols-[24px_minmax(180px,2.4fr)_110px_120px_84px_104px_108px]',
                        isSelected && 'bg-primary/[0.06]',
                        isInspected && 'bg-primary/[0.09]',
                      )}
                    >
                      <div
                        className="flex items-center justify-center"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleRow(key.id)}
                          aria-label={key.keyMasked}
                          className="h-3.5 w-3.5 rounded border-input accent-primary"
                        />
                      </div>

                      {/* Key + Label cell */}
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="shrink-0">
                          {key.provider === 'openRouter' ? (
                            <OpenRouter size={14} />
                          ) : (
                            <DeepSeek.Color size={14} />
                          )}
                        </span>
                        <div className="min-w-0 flex-1">
                          {key.label ? (
                            <>
                              <div className="truncate text-[12.5px] font-medium leading-tight text-foreground">
                                {key.label}
                              </div>
                              <div className="truncate font-mono text-[11px] leading-tight text-muted-foreground">
                                {key.keyMasked}
                              </div>
                            </>
                          ) : (
                            <div className="truncate font-mono text-[12px] text-foreground/90">
                              {key.keyMasked}
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Status */}
                      <div>
                        <StatusBadge
                          status={key.status}
                          cooldownUntil={key.cooldownUntil}
                          creditsHttpStatus={creditsHttpStatus(key.creditsError)}
                        />
                      </div>

                      {/* Remaining credits */}
                      <div className="tabular text-right">
                        {isRefreshingRow ? (
                          <Loader2 className="ml-auto h-3.5 w-3.5 animate-spin text-muted-foreground" />
                        ) : (
                          <span
                            className={cn(
                              'font-medium',
                              key.creditsRemaining !== null &&
                                key.creditsRemaining <= 0
                                ? 'text-status-dead'
                                : lowBalance
                                  ? 'text-status-cooling'
                                  : 'text-foreground',
                            )}
                          >
                            {formatMoney(
                              key.creditsRemaining,
                              key.creditsCurrency,
                            )}
                          </span>
                        )}
                      </div>

                      {/* Claude status (OpenRouter) */}
                      {showClaudeCol && (
                        <div>
                          {key.provider === 'deepSeek' ? (
                            <span className="text-[11px] text-muted-foreground/50">
                              —
                            </span>
                          ) : claudeState === 'checking' ? (
                            <span className="inline-flex items-center gap-1 text-[11px] text-primary">
                              <Loader2 className="h-3 w-3 animate-spin" />
                            </span>
                          ) : claudeState === 'available' ? (
                            <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-status-active">
                              <Claude.Color size={12} />
                              <span>{t('keys.claude.usable')}</span>
                            </span>
                          ) : claudeState === 'unavailable' ? (
                            <span className="text-[11.5px] text-status-dead">
                              {t('keys.claude.unavailable')}
                            </span>
                          ) : (
                            <span className="text-[11.5px] text-muted-foreground">
                              {t('keys.claude.unknown')}
                            </span>
                          )}
                        </div>
                      )}

                      {/* Requests */}
                      <div className="tabular text-right text-muted-foreground">
                        {formatNumber(key.totalRequests)}
                      </div>

                      {/* Last used */}
                      <div className="tabular truncate text-right text-[11.5px] text-muted-foreground">
                        {formatRelative(t, key.lastUsedAt)}
                      </div>

                      {/* Quick row actions */}
                      <div
                        className="flex items-center justify-end gap-0.5"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7 text-muted-foreground hover:text-foreground"
                          onClick={() => handleCopyOne(key)}
                          aria-label={t('keys.copyKey')}
                          title={t('keys.copyKey')}
                        >
                          <Copy className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7 text-muted-foreground hover:text-foreground"
                          onClick={() => handleToggleEnabled(key)}
                          aria-label={
                            key.status === 'disabled'
                              ? t('keys.enable')
                              : t('keys.disable')
                          }
                          title={
                            key.status === 'disabled'
                              ? t('keys.enable')
                              : t('keys.disable')
                          }
                        >
                          <Power
                            className={cn(
                              'h-3.5 w-3.5',
                              key.status === 'disabled' &&
                                'text-muted-foreground/50',
                            )}
                          />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7 text-muted-foreground hover:text-destructive"
                          onClick={() => requestDeleteOne(key)}
                          aria-label={t('common.delete')}
                          title={t('common.delete')}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>
                  );
                });
                })()}
              </div>
            </div>

            {/* Compact Status Bar */}
            <footer className="flex shrink-0 items-center justify-between border-t border-border/70 bg-background px-5 py-1.5 text-[11.5px] text-muted-foreground">
              <span className="tabular">
                {filteredKeys.length} / {providerKeys.length} {t('app.nav.keys')}
              </span>
              {effectiveSelectedIds.length > 0 && (
                <span className="tabular font-medium text-primary">
                  {t('keys.bulk.selected', {
                    count: effectiveSelectedIds.length,
                  })}
                </span>
              )}
            </footer>
          </>
        )}
      </div>

      {/* Floating Bulk Action Bar (no collision with task center — tasks live in TopBar now) */}
      {effectiveSelectedIds.length > 0 && (
        <div className="animate-rise-in fixed bottom-5 left-1/2 z-40 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-popover/95 px-3 py-1.5 shadow-float backdrop-blur-md">
          <span className="tabular px-2 text-[12px] font-semibold">
            {t('keys.bulk.selected', { count: effectiveSelectedIds.length })}
          </span>
          <div className="h-4 w-px bg-border" />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1.5 text-[12px]"
            disabled={probeTask.isBusy}
            onClick={() => probeTask.runProbe(effectiveSelectedIds, 'selection')}
          >
            <Stethoscope className="h-3.5 w-3.5" />
            <span>{t('keys.probeSelected')}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1.5 text-[12px]"
            disabled={creditTask.isBusy}
            onClick={() =>
              creditTask.refreshCredits(effectiveSelectedIds, 'selection')
            }
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>{t('keys.refreshCredits')}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1.5 text-[12px]"
            onClick={handleCopyBulk}
          >
            <Copy className="h-3.5 w-3.5" />
            <span>{t('keys.copySelected')}</span>
          </Button>
          <div className="h-4 w-px bg-border" />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1.5 text-[12px] text-destructive hover:bg-destructive/10 hover:text-destructive"
            onClick={requestDeleteSelected}
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>{t('common.delete')}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7 text-muted-foreground"
            onClick={() => setSelected(new Set())}
            aria-label={t('common.clear')}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}

      {/* Key Detail Inspector Drawer (with inline label editing & View Logs drill-down) */}
      <KeyDetailSheet
        apiKey={inspectedKey}
        onOpenChange={(open) => {
          if (!open) wb.setInspectedKeyId(null);
        }}
        probeModel={probeModel}
        isProbing={
          inspectedKey
            ? (probeTask.run?.pendingIds.has(inspectedKey.id) ?? false)
            : false
        }
        isRefreshing={
          inspectedKey ? creditTask.pendingIds.has(inspectedKey.id) : false
        }
        actionsDisabled={probeTask.isBusy || creditTask.isBusy}
        onToggleEnabled={handleToggleEnabled}
        onRefreshCredits={(key) => creditTask.refreshCredits([key.id], 'row')}
        onProbe={(key) => probeTask.runProbe([key.id], 'row')}
        onDelete={requestDeleteOne}
        onCopy={handleCopyOne}
        onViewLogs={(key) => {
          wb.setInspectedKeyId(null);
          wb.openLogsForKey(key.id, key.provider);
        }}
      />

      {/* Destructive Delete Confirmation Dialog */}
      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        title={pendingDelete?.title ?? ''}
        description={pendingDelete?.description ?? ''}
        confirmLabel={t('workbench.confirm.deleteConfirm')}
        cancelLabel={t('workbench.confirm.cancel')}
        destructive
        pending={deleteKeys.isPending}
        onConfirm={executePendingDelete}
      />
    </div>
  );
}
