import { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Claude, OpenRouter } from '@lobehub/icons';
import { toast } from 'sonner';
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  Copy,
  Loader2,
  Power,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { StatusBadge } from '@/components/StatusBadge';
import { BulkImportDialog } from './BulkImportDialog';
import {
  useCopyKey,
  useDeleteKeys,
  useKeys,
  useProbeKeys,
  useSetKeyEnabled,
  useSetKeyLabel,
} from '@/hooks/useIpc';
import { cn, formatRelative } from '@/lib/utils';
import { useTranslation } from '@/lib/i18n';
import { DEFAULT_CLAUDE_PROBE_MODEL } from '@/lib/openRouterModels';
import type { ApiKey, KeyStatus } from '@/lib/ipc';

const ROW_HEIGHT = 40;
const PAGE_SIZE = 50;

const STATUS_FILTERS = [
  'all',
  'active',
  'cooling',
  'dead',
  'disabled',
] as const;
type StatusFilter = (typeof STATUS_FILTERS)[number];

/** Sort options shown in the toolbar (value is stable; labels come from i18n). */
const SORT_OPTIONS = [
  'default',
  'remaining-desc',
  'remaining-asc',
  'used-desc',
  'total-desc',
  'status',
  'fails-desc',
  'lastUsed-desc',
  'label-asc',
  'key-asc',
] as const;
type SortOption = (typeof SORT_OPTIONS)[number];

/** Presentation-only: sort preference lives in localStorage, not Settings. */
const SORT_STORAGE_KEY = 'keypool:keys-sort';

function isSortOption(value: string): value is SortOption {
  return (SORT_OPTIONS as readonly string[]).includes(value);
}

function loadSavedSort(): SortOption {
  try {
    const raw = localStorage.getItem(SORT_STORAGE_KEY);
    if (raw !== null && isSortOption(raw)) return raw;
  } catch {
    // private mode / blocked storage — fall through to default
  }
  return 'default';
}

function saveSort(sort: SortOption): void {
  try {
    localStorage.setItem(SORT_STORAGE_KEY, sort);
  } catch {
    // ignore quota / private mode
  }
}

const STATUS_RANK: Record<KeyStatus, number> = {
  active: 0,
  cooling: 1,
  dead: 2,
  disabled: 3,
};

/** Column widths shared by the header and the virtualized rows. */
const COLS =
  'grid grid-cols-[2rem_minmax(9rem,1fr)_6rem_6rem_6.5rem_4.25rem_4.25rem_4.25rem_2.75rem_minmax(5rem,0.8fr)_5rem_6rem] items-center gap-2 px-3';

function compareNullableNumber(
  a: number | null,
  b: number | null,
  dir: 1 | -1,
): number {
  // Nulls always sort last, regardless of direction.
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return (a - b) * dir;
}

function sortKeys(list: ApiKey[], sort: SortOption): ApiKey[] {
  if (sort === 'default') return list;
  const out = [...list];
  out.sort((a, b) => {
    switch (sort) {
      case 'remaining-desc':
        return compareNullableNumber(
          a.creditsRemaining,
          b.creditsRemaining,
          -1,
        );
      case 'remaining-asc':
        return compareNullableNumber(a.creditsRemaining, b.creditsRemaining, 1);
      case 'used-desc':
        return compareNullableNumber(a.creditsUsed, b.creditsUsed, -1);
      case 'total-desc':
        return compareNullableNumber(a.creditsTotal, b.creditsTotal, -1);
      case 'status':
        return STATUS_RANK[a.status] - STATUS_RANK[b.status];
      case 'fails-desc':
        return b.consecutiveFailures - a.consecutiveFailures;
      case 'lastUsed-desc': {
        const at = a.lastUsedAt ? Date.parse(a.lastUsedAt) : 0;
        const bt = b.lastUsedAt ? Date.parse(b.lastUsedAt) : 0;
        return bt - at;
      }
      case 'label-asc':
        return a.label.localeCompare(b.label);
      case 'key-asc':
        return a.keyMasked.localeCompare(b.keyMasked);
      default:
        return 0;
    }
  });
  return out;
}

export function KeysScreen() {
  const { t } = useTranslation();
  const keys = useKeys();
  const setEnabled = useSetKeyEnabled();
  const setLabel = useSetKeyLabel();
  const probe = useProbeKeys();
  const remove = useDeleteKeys();
  const copyKey = useCopyKey();

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [sort, setSort] = useState<SortOption>(() => loadSavedSort());
  const [page, setPage] = useState(0);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [probing, setProbing] = useState<Set<string>>(new Set());
  /** Ids from the last import, highlighted briefly so they are findable. */
  const [justImported, setJustImported] = useState<Set<string>>(new Set());
  const [editingLabel, setEditingLabel] = useState<string | null>(null);

  const parentRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const base = (keys.data ?? []).filter((key) => {
      if (statusFilter !== 'all' && key.status !== statusFilter) return false;
      if (needle === '') return true;
      return (
        key.keyMasked.toLowerCase().includes(needle) ||
        key.label.toLowerCase().includes(needle)
      );
    });
    return sortKeys(base, sort);
  }, [keys.data, statusFilter, search, sort]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);

  const pageItems = useMemo(() => {
    const start = safePage * PAGE_SIZE;
    return filtered.slice(start, start + PAGE_SIZE);
  }, [filtered, safePage]);

  // Reset to first page when the filtered set changes shape.
  useEffect(() => {
    setPage(0);
  }, [statusFilter, search, sort]);

  useEffect(() => {
    if (page > pageCount - 1) setPage(Math.max(0, pageCount - 1));
  }, [page, pageCount]);

  // `added` ids from BulkImportResult let us point at exactly what landed.
  useEffect(() => {
    if (justImported.size === 0) return;
    const timer = window.setTimeout(() => setJustImported(new Set()), 6000);
    return () => window.clearTimeout(timer);
  }, [justImported]);

  // Drop selections for rows that no longer exist (deleted, or filtered away).
  useEffect(() => {
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      const live = new Set((keys.data ?? []).map((k) => k.id));
      const next = new Set([...prev].filter((id) => live.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [keys.data]);

  const rowVirtualizer = useVirtualizer({
    count: pageItems.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 8,
  });

  // Scroll to top when the page changes so the user doesn't land mid-list.
  useEffect(() => {
    const el = parentRef.current;
    if (el && typeof el.scrollTo === 'function') {
      el.scrollTo({ top: 0 });
    } else if (el) {
      el.scrollTop = 0;
    }
  }, [safePage]);

  const pageIds = useMemo(() => pageItems.map((k) => k.id), [pageItems]);
  const filteredIds = useMemo(() => filtered.map((k) => k.id), [filtered]);
  const selectedOnPage = pageIds.filter((id) => selected.has(id));
  const allPageSelected =
    pageIds.length > 0 && selectedOnPage.length === pageIds.length;

  const toggleAllPage = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allPageSelected) {
        for (const id of pageIds) next.delete(id);
      } else {
        for (const id of pageIds) next.add(id);
      }
      return next;
    });
  };

  const toggleOne = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const runProbe = (ids: string[]) => {
    setProbing(new Set(ids));
    probe.mutate(ids, {
      onSuccess: (updated) => {
        const active = updated.filter((k) => k.status === 'active').length;
        const claude = updated.filter((k) => k.claudeUsable === true).length;
        toast.success(t('keys.toast.probed', { count: updated.length }), {
          description: t('keys.toast.probedHint', { active, claude }),
        });
      },
      onError: (error: Error) =>
        toast.error(t('keys.toast.probeFailed'), {
          description: error.message,
        }),
      onSettled: () => setProbing(new Set()),
    });
  };

  const runDelete = (ids: string[]) => {
    remove.mutate(ids, {
      onSuccess: () => {
        toast.success(t('keys.toast.deleted', { count: ids.length }));
        setSelected(new Set());
      },
      onError: (error: Error) =>
        toast.error(t('keys.toast.deleteFailed'), {
          description: error.message,
        }),
    });
  };

  const toggleEnabled = (key: ApiKey) => {
    const enabling = key.status === 'disabled';
    setEnabled.mutate(
      { id: key.id, enabled: enabling },
      {
        onError: (error: Error) =>
          toast.error(t('keys.toast.toggleFailed'), {
            description: error.message,
          }),
      },
    );
  };

  const runCopy = (id: string) => {
    copyKey.mutate(id, {
      onSuccess: () => toast.success(t('keys.toast.copied')),
      onError: (error: Error) =>
        toast.error(t('keys.toast.copyFailed'), {
          description: error.message,
        }),
    });
  };

  const rangeStart = filtered.length === 0 ? 0 : safePage * PAGE_SIZE + 1;
  const rangeEnd = Math.min((safePage + 1) * PAGE_SIZE, filtered.length);
  const selectedCount = [...selected].filter((id) =>
    filteredIds.includes(id),
  ).length;

  return (
    <div className="flex h-full flex-col">
      <div className="shrink-0 border-b border-border/50 px-5 pb-3 pt-5">
        <h1 className="page-title flex items-center gap-2">
          <span
            className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#6566F1]/10 text-[#6566F1]"
            aria-hidden
          >
            <OpenRouter size={17} />
          </span>
          {t('app.nav.keys')}
        </h1>
        <p className="page-subtitle">
          {t('keys.countOf', {
            shown: filtered.length,
            total: keys.data?.length ?? 0,
          })}
        </p>
      </div>

      {/* Toolbar */}
      <div className="toolbar">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('keys.searchPlaceholder')}
            aria-label={t('keys.searchAria')}
            className="h-8 w-56 rounded-full border-border/60 bg-card pl-8 shadow-none"
          />
          {search !== '' && (
            <button
              type="button"
              onClick={() => setSearch('')}
              aria-label={t('keys.clearSearchAria')}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-muted-foreground hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        <Select
          value={statusFilter}
          onValueChange={(v) => setStatusFilter(v as StatusFilter)}
        >
          <SelectTrigger
            className="w-32 rounded-full border-border/60 bg-card shadow-none"
            aria-label={t('keys.filterAria')}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STATUS_FILTERS.map((value) => (
              <SelectItem key={value} value={value}>
                {value === 'all'
                  ? t('keys.allStatuses')
                  : t(`keyStatus.${value}.label`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select
          value={sort}
          onValueChange={(v) => {
            const next = v as SortOption;
            setSort(next);
            saveSort(next);
          }}
        >
          <SelectTrigger
            className="w-40 rounded-full border-border/60 bg-card shadow-none"
            aria-label={t('keys.sortAria')}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SORT_OPTIONS.map((value) => (
              <SelectItem key={value} value={value}>
                {t(`keys.sort.${value}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <div className="ml-auto flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => runProbe(filteredIds)}
            disabled={probe.isPending || filteredIds.length === 0}
          >
            {probe.isPending && selectedCount === 0 ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Activity className="h-3.5 w-3.5" />
            )}
            {t('keys.probeAll')}
          </Button>
          <BulkImportDialog
            onImported={(ids) => setJustImported(new Set(ids))}
          />
        </div>
      </div>

      {/* Bulk action bar */}
      {selectedCount > 0 && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border/50 bg-primary/[0.06] px-4 py-2">
          <span className="tabular text-[12px] font-semibold text-primary">
            {t('keys.selected', { count: selectedCount })}
          </span>
          <Button
            variant="outline"
            size="xs"
            onClick={() =>
              runProbe([...selected].filter((id) => filteredIds.includes(id)))
            }
            disabled={probe.isPending}
          >
            <Activity className="h-3 w-3" />
            {t('keys.probe')}
          </Button>
          <Button
            variant="destructive"
            size="xs"
            onClick={() =>
              runDelete([...selected].filter((id) => filteredIds.includes(id)))
            }
            disabled={remove.isPending}
          >
            <Trash2 className="h-3 w-3" />
            {t('keys.delete')}
          </Button>
          <Button
            variant="ghost"
            size="xs"
            onClick={() => setSelected(new Set())}
          >
            {t('keys.clear')}
          </Button>
        </div>
      )}

      {/* Header row */}
      <div
        className={cn(
          COLS,
          'table-head shrink-0 border-b border-border/50 bg-muted/25 py-2',
        )}
      >
        <Checkbox
          checked={allPageSelected}
          indeterminate={selectedOnPage.length > 0 && !allPageSelected}
          onCheckedChange={toggleAllPage}
          aria-label={t('keys.selectAllAria')}
          disabled={pageIds.length === 0}
        />
        <span>Key</span>
        <span>{t('keys.col.label')}</span>
        <span>{t('keys.col.status')}</span>
        <span
          className="flex items-center gap-1"
          aria-label={t('keys.col.claude')}
        >
          <Claude.Color size={13} aria-hidden />
          <span>{t('keys.col.claude')}</span>
        </span>
        <span className="text-right">{t('keys.col.remaining')}</span>
        <span className="text-right">{t('keys.col.used')}</span>
        <span className="text-right">{t('keys.col.total')}</span>
        <span className="text-right">{t('keys.col.fails')}</span>
        <span>{t('keys.col.lastError')}</span>
        <span>{t('keys.col.lastUsed')}</span>
        <span className="text-right">{t('keys.col.actions')}</span>
      </div>

      {/* Virtualized body (current page only) */}
      <div ref={parentRef} className="min-h-0 flex-1 overflow-y-auto">
        {keys.isLoading ? (
          <div className="flex items-center justify-center gap-2 p-8 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading keys…
          </div>
        ) : keys.isError ? (
          <div className="p-8 text-center text-sm text-destructive">
            {(keys.error as Error).message}
          </div>
        ) : pageItems.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted-foreground">
            {(keys.data?.length ?? 0) === 0
              ? t('keys.emptyPool')
              : t('keys.emptyFilter')}
          </div>
        ) : (
          <div
            style={{
              height: rowVirtualizer.getTotalSize(),
              position: 'relative',
            }}
          >
            {rowVirtualizer.getVirtualItems().map((virtualRow) => {
              const key = pageItems[virtualRow.index];
              if (!key) return null;
              const isSelected = selected.has(key.id);
              const isProbing = probing.has(key.id);
              const isNew = justImported.has(key.id);
              return (
                <div
                  key={key.id}
                  className={cn(
                    COLS,
                    'absolute left-0 top-0 w-full border-b border-border/40 text-xs hover:bg-black/[0.02] dark:hover:bg-white/[0.03]',
                    isSelected && 'bg-primary/[0.06]',
                    isNew && 'bg-status-active/10',
                  )}
                  style={{
                    height: ROW_HEIGHT,
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                  data-testid="key-row"
                >
                  <Checkbox
                    checked={isSelected}
                    onCheckedChange={() => toggleOne(key.id)}
                    aria-label={`Select ${key.keyMasked}`}
                  />

                  <span className="flex min-w-0 items-center gap-1">
                    <span
                      className="min-w-0 truncate font-mono text-2xs"
                      title={key.keyMasked}
                    >
                      {key.keyMasked}
                    </span>
                    <button
                      type="button"
                      title={t('keys.copyKey')}
                      aria-label={t('keys.copyKey')}
                      onClick={() => runCopy(key.id)}
                      className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Copy className="h-3 w-3" />
                    </button>
                  </span>

                  {editingLabel === key.id ? (
                    <Input
                      autoFocus
                      defaultValue={key.label}
                      aria-label={t('keys.labelFor', { mask: key.keyMasked })}
                      className="h-6 px-1 text-xs"
                      onBlur={(e) => {
                        const next = e.target.value.trim();
                        setEditingLabel(null);
                        if (next !== key.label) {
                          setLabel.mutate(
                            { id: key.id, label: next },
                            {
                              onError: (error: Error) =>
                                toast.error(t('keys.toast.labelFailed'), {
                                  description: error.message,
                                }),
                            },
                          );
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') e.currentTarget.blur();
                        if (e.key === 'Escape') {
                          e.currentTarget.value = key.label;
                          e.currentTarget.blur();
                        }
                      }}
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => setEditingLabel(key.id)}
                      aria-label={t('keys.editLabelFor', {
                        mask: key.keyMasked,
                      })}
                      className={cn(
                        'truncate rounded px-1 py-0.5 text-left hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        key.label === '' && 'text-muted-foreground',
                      )}
                    >
                      {key.label === '' ? t('keys.addLabel') : key.label}
                    </button>
                  )}

                  <span>
                    <StatusBadge
                      status={key.status}
                      cooldownUntil={key.cooldownUntil}
                    />
                  </span>

                  <ClaudeStatusCell apiKey={key} />

                  <CreditsCell
                    value={key.creditsRemaining}
                    emphasize
                    checkedAt={key.creditsCheckedAt}
                  />
                  <CreditsCell value={key.creditsUsed} />
                  <CreditsCell value={key.creditsTotal} />

                  <span
                    className={cn(
                      'tabular text-right',
                      key.consecutiveFailures > 0
                        ? 'text-status-cooling'
                        : 'text-muted-foreground',
                    )}
                  >
                    {key.consecutiveFailures}
                  </span>

                  {key.lastError === null ? (
                    <span className="text-muted-foreground">—</span>
                  ) : (
                    <span
                      className="cursor-help truncate text-muted-foreground"
                      title={key.lastError}
                    >
                      {key.lastError}
                    </span>
                  )}

                  <span className="truncate text-muted-foreground">
                    {formatRelative(t, key.lastUsedAt)}
                  </span>

                  <span className="flex items-center justify-end gap-0.5">
                    <RowAction
                      label={
                        key.status === 'disabled'
                          ? t('keys.enableKey')
                          : t('keys.disableKey')
                      }
                      onClick={() => toggleEnabled(key)}
                    >
                      <Power
                        className={cn(
                          'h-3.5 w-3.5',
                          key.status === 'disabled'
                            ? 'text-muted-foreground'
                            : 'text-status-active',
                        )}
                      />
                    </RowAction>

                    <RowAction
                      label={t('keys.probeThis')}
                      onClick={() => runProbe([key.id])}
                      disabled={isProbing}
                    >
                      {isProbing ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Activity className="h-3.5 w-3.5" />
                      )}
                    </RowAction>

                    <RowAction
                      label={t('keys.deleteKey')}
                      onClick={() => runDelete([key.id])}
                      destructive
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </RowAction>
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Pagination */}
      <div className="flex shrink-0 items-center gap-3 border-t border-border/50 px-4 py-2">
        <span className="tabular text-[12px] text-muted-foreground">
          {t('keys.pageRange', {
            range: filtered.length === 0 ? '0' : `${rangeStart}–${rangeEnd}`,
            total: filtered.length,
            page: safePage + 1,
            pages: pageCount,
          })}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <Button
            variant="outline"
            size="xs"
            onClick={() => setPage((p) => Math.max(0, p - 1))}
            disabled={safePage === 0}
          >
            <ChevronLeft className="h-3 w-3" />
            {t('keys.prev')}
          </Button>
          <Button
            variant="outline"
            size="xs"
            onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
            disabled={safePage >= pageCount - 1}
          >
            {t('keys.next')}
            <ChevronRight className="h-3 w-3" />
          </Button>
        </div>
      </div>
    </div>
  );
}

function ClaudeStatusCell({ apiKey }: { apiKey: ApiKey }) {
  const { t } = useTranslation();
  const state =
    apiKey.claudeUsable === null
      ? 'unchecked'
      : apiKey.claudeUsable
        ? 'available'
        : 'unavailable';
  const label = t(`keys.claude.${state}`);
  const checkedModel = apiKey.claudeModel ?? DEFAULT_CLAUDE_PROBE_MODEL;
  const title =
    apiKey.claudeCheckedAt === null
      ? t('keys.claude.uncheckedHelp')
      : [
          t('keys.claude.checkedHelp', {
            model: checkedModel,
            time: new Date(apiKey.claudeCheckedAt).toLocaleString(),
          }),
          apiKey.claudeError,
        ]
          .filter(Boolean)
          .join('\n');

  return (
    <span
      aria-label={t('keys.claude.aria', { status: label })}
      title={title}
      className={cn(
        'inline-flex min-w-0 w-fit items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none',
        state === 'available' &&
          'border-status-active/20 bg-status-active/10 text-status-active',
        state === 'unavailable' &&
          'border-status-dead/20 bg-status-dead/10 text-status-dead',
        state === 'unchecked' &&
          'border-border/60 bg-muted/40 text-muted-foreground',
      )}
    >
      <Claude.Color
        size={12}
        aria-hidden
        className={cn(
          'shrink-0',
          state === 'unchecked' && 'grayscale opacity-50',
        )}
      />
      <span className="truncate">{label}</span>
    </span>
  );
}

/** OpenRouter USD balance cell — null until the key has been probed. */
function CreditsCell({
  value,
  emphasize = false,
  checkedAt = null,
}: {
  value: number | null;
  emphasize?: boolean;
  checkedAt?: string | null;
}) {
  if (value === null) {
    return <span className="text-right text-muted-foreground">—</span>;
  }
  const low = emphasize && value > 0 && value < 5;
  const empty = emphasize && value <= 0;
  return (
    <span
      className={cn(
        'tabular text-right font-medium',
        empty && 'text-status-dead',
        low && 'text-status-cooling',
        !empty && !low && emphasize && 'text-status-active',
        !emphasize && 'font-normal text-muted-foreground',
      )}
      title={
        checkedAt !== null ? new Date(checkedAt).toLocaleString() : undefined
      }
    >
      {value.toFixed(2)}
    </span>
  );
}

function RowAction({
  label,
  onClick,
  disabled = false,
  destructive = false,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  destructive?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={cn(
        'rounded p-1 hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40',
        destructive && 'hover:text-destructive',
      )}
    >
      {children}
    </button>
  );
}

export type { KeyStatus };
