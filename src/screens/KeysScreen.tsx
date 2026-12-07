import {
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Claude } from '@lobehub/icons';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Loader2,
  Minus,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Search,
  Stethoscope,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { PoolIcon } from '@/components/PoolIcon';
import { RevealableKeyText } from '@/components/RevealableKeyText';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { EmptyState } from '@/components/EmptyState';
import { TableSkeleton } from '@/components/Skeleton';
import { StatusBadge } from '@/components/StatusBadge';
import { KeyDetailSheet } from '@/screens/KeyDetailSheet';
import { CustomPoolDialog } from '@/screens/CustomPoolDialog';
import {
  useCopyKey,
  useCopyKeys,
  useDeleteKeys,
  useDeletePool,
  useKeys,
  usePools,
  useServerStatus,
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
  getKeyModelProbes,
  hasAnyUsableModelProbe,
  isClaudeRoutable,
  isUnauthorizedCreditsKey,
  persistedClaudeProbeState,
  persistedModelProbeState,
} from '@/lib/keyHealth';
import {
  DEFAULT_CLAUDE_PROBE_MODEL,
  QUICK_PROBE_MODELS,
  isClaudeModelId,
  isValidOpenRouterModelId,
  shortModelLabel,
} from '@/lib/openRouterModels';
import { useTranslation } from '@/lib/i18n';
import {
  customPoolSlug,
  customProviderId,
  isCustomProvider,
  type ApiKey,
  type CustomPool,
} from '@/lib/ipc';
import {
  buildProxyClientSnippet,
  defaultClientForProvider,
  findCustomPool,
  getProviderDisplayName,
} from '@/lib/providers';
import type { KeyListView } from '@/lib/keyListView';
import {
  useWorkbench,
  type KeysFilterState,
} from '@/stores/workbenchStore';
import { useUiPreferences } from '@/lib/preferences';
import { cn, formatNumber, formatRelative } from '@/lib/utils';

const COMPACT_ROW_HEIGHT = 46;
const COMFORTABLE_ROW_HEIGHT = 54;
const collator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

function formatMoney(value: number | null, currency: string | null): string {
  if (value === null) return '—';
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value).toFixed(2);
  if (currency === 'USD') return `${sign}$${abs}`;
  if (currency === 'CNY') return `${sign}¥${abs}`;
  return currency ? `${sign}${abs} ${currency}` : `${sign}${abs}`;
}

function balanceRatio(key: ApiKey): number | null {
  if (key.creditsRemaining === null) return null;
  const total =
    key.creditsTotal !== null && key.creditsTotal > 0
      ? key.creditsTotal
      : key.creditsUsed !== null && key.creditsUsed + key.creditsRemaining > 0
        ? key.creditsUsed + key.creditsRemaining
        : null;
  if (total === null || total <= 0) return null;
  return Math.max(0, Math.min(100, (key.creditsRemaining / total) * 100));
}

type SortKey = KeysFilterState['sortKey'];

function GlassCheckbox({
  checked,
  indeterminate = false,
  onChange,
  onClick,
  ariaLabel,
}: {
  checked: boolean;
  indeterminate?: boolean;
  onChange: () => void;
  onClick?: (e: MouseEvent<HTMLLabelElement>) => void;
  ariaLabel: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.indeterminate = indeterminate;
    }
  }, [indeterminate]);

  const active = checked || indeterminate;
  return (
    <label
      onClick={onClick}
      className="relative inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-foreground/[0.05]"
    >
      <input
        ref={inputRef}
        type="checkbox"
        checked={checked}
        onChange={onChange}
        aria-label={ariaLabel}
        className="peer sr-only"
      />
      <span
        aria-hidden
        className={cn(
          'flex h-[15px] w-[15px] items-center justify-center rounded-[5px] border transition-all duration-150 ease-apple peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-1',
          active
            ? 'border-primary bg-primary text-primary-foreground shadow-[0_1px_4px_hsl(var(--primary)/0.4)]'
            : 'border-foreground/25 bg-background/70 hover:border-foreground/45 dark:border-white/20 dark:bg-white/[0.04]',
        )}
      >
        {indeterminate ? (
          <Minus className="h-2.5 w-2.5" strokeWidth={3} />
        ) : checked ? (
          <Check className="h-2.5 w-2.5" strokeWidth={3} />
        ) : null}
      </span>
    </label>
  );
}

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
  align?: 'left' | 'center' | 'right';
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
        align === 'center' && 'justify-center',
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
          align === 'center' && 'justify-center',
          align === 'right' && 'justify-end',
        )}
      >
        <span className="truncate">{label}</span>
        {active &&
          (dir === 'asc' ? (
            <ArrowUp className="h-3 w-3 shrink-0 text-primary" aria-hidden />
          ) : (
            <ArrowDown className="h-3 w-3 shrink-0 text-primary" aria-hidden />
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
  const wb = useWorkbench('inspectedKeyId', 'keysFilter', 'providerScope');
  const keysQuery = useKeys();
  const poolsQuery = usePools();
  const statusQuery = useServerStatus();
  const settings = useSettings();
  const deleteKeys = useDeleteKeys();
  const deletePool = useDeletePool();
  const setKeyEnabled = useSetKeyEnabled();
  const copyKey = useCopyKey();
  const copyKeys = useCopyKeys();
  const probeTask = useKeyProbeTask();
  const creditTask = useKeyCreditRefreshTask();

  const { keysFilter, setKeysFilter, providerScope } = wb;
  const customPools = useMemo(() => poolsQuery.data ?? [], [poolsQuery.data]);
  const existingPoolSlugs = useMemo(
    () => customPools.map((p) => p.slug),
    [customPools],
  );
  const activeCustomPool = useMemo(
    () =>
      providerScope === 'all'
        ? null
        : findCustomPool(providerScope, customPools),
    [providerScope, customPools],
  );
  const port = statusQuery.data?.port ?? settings.data?.port ?? 3100;
  const proxyApiKey = settings.data?.proxyApiKey ?? '';

  const [poolDialogOpen, setPoolDialogOpen] = useState(false);
  const [editingPool, setEditingPool] = useState<CustomPool | null>(null);
  const [pendingDeletePool, setPendingDeletePool] = useState<CustomPool | null>(
    null,
  );
  const [copiedPoolRoute, setCopiedPoolRoute] = useState(false);
  const { keysTableDensity } = useUiPreferences();
  const rowHeight =
    keysTableDensity === 'comfortable'
      ? COMFORTABLE_ROW_HEIGHT
      : COMPACT_ROW_HEIGHT;
  const searchInputRef = useRef<HTMLInputElement>(null);
  const scrollParentRef = useRef<HTMLDivElement>(null);
  // Shift-click range anchor, stored by key id so background data updates
  // (probe / credit `key:updated` events) don't shift or clear it.
  const lastClickedIdRef = useRef<string | null>(null);
  const shiftPressedRef = useRef(false);

  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(
    null,
  );

  const probeModel =
    settings.data?.claudeProbeModel ?? DEFAULT_CLAUDE_PROBE_MODEL;
  const generalProbeModel =
    settings.data?.openrouterProbeModel?.trim() ?? '';
  const [customProbeModel, setCustomProbeModel] = useState('');
  const [probeMenuOpen, setProbeMenuOpen] = useState(false);
  const [bulkProbeMenuOpen, setBulkProbeMenuOpen] = useState(false);

  // `/` focuses search; `Esc` clears selection.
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
  const activeCustomTotal = useMemo(
    () =>
      activeCustomPool
        ? providerCreditsTotal(allKeys, customProviderId(activeCustomPool.slug))
        : null,
    [allKeys, activeCustomPool],
  );

  // Snap back to 'all' if the active custom pool was deleted externally.
  useEffect(() => {
    if (!poolsQuery.isSuccess || !isCustomProvider(providerScope)) return;
    const slug = customPoolSlug(providerScope);
    if (slug && !customPools.some((p) => p.slug === slug)) {
      wb.setProviderScope('all');
    }
  }, [poolsQuery.isSuccess, customPools, providerScope, wb]);

  const executePendingDeletePool = () => {
    if (!pendingDeletePool) return;
    const doomed = pendingDeletePool;
    deletePool.mutate(doomed.slug, {
      onSuccess: (res) => {
        toast.success(
          t('pools.toast.deleted', {
            name: doomed.displayName,
            count: res.deletedKeys,
          }),
        );
        if (providerScope === customProviderId(doomed.slug)) {
          wb.setProviderScope('all');
        }
        setPendingDeletePool(null);
      },
      onError: (err) => toast.error(err.message),
    });
  };

  const handleCopyPoolSnippet = async (pool: CustomPool) => {
    const provider = customProviderId(pool.slug);
    const client = defaultClientForProvider(provider, customPools);
    const snippet = buildProxyClientSnippet(provider, client, port, proxyApiKey);
    try {
      await navigator.clipboard?.writeText(snippet);
      setCopiedPoolRoute(true);
      toast.success(t('pools.toast.snippetCopied'));
      window.setTimeout(() => setCopiedPoolRoute(false), 1500);
    } catch {
      toast.error(t('dashboard.copyFailed'));
    }
  };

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

  // Live per-view counts for the quick-filter pill strip.
  const viewCounts = useMemo(() => {
    let active = 0;
    let cooling = 0;
    let dead = 0;
    let disabled = 0;
    let claudeRoutable = 0;
    let claudeAvailable = 0;
    let modelAvailable = 0;
    let claudeNeedsCheck = 0;
    let creditsRefreshFailed = 0;
    let hasNonClaudeProbes = false;

    for (const key of providerKeys) {
      if (key.status === 'active') active++;
      else if (key.status === 'cooling') cooling++;
      else if (key.status === 'dead') dead++;
      else if (key.status === 'disabled') disabled++;

      if (key.creditsError !== null) creditsRefreshFailed++;

      if (key.provider === 'openRouter') {
        const st = persistedClaudeProbeState(key, probeModel);
        if (st === 'available') claudeAvailable++;
        else claudeNeedsCheck++;
        if (isClaudeRoutable(key, probeModel)) claudeRoutable++;
        if (hasAnyUsableModelProbe(key)) modelAvailable++;
        if (
          !hasNonClaudeProbes &&
          getKeyModelProbes(key).some((p) => !isClaudeModelId(p.model))
        ) {
          hasNonClaudeProbes = true;
        }
      }
    }

    return {
      all: providerKeys.length,
      active,
      cooling,
      dead,
      disabled,
      claudeRoutable,
      claudeAvailable,
      modelAvailable,
      claudeNeedsCheck,
      creditsRefreshFailed,
      hasNonClaudeProbes,
    };
  }, [providerKeys, probeModel]);

  // The input stays bound to the live value; the (O(n)) filter runs on a
  // deferred copy so typing never waits on re-filtering a large pool.
  const deferredSearch = useDeferredValue(keysFilter.search);
  const filteredKeys = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    const list = providerKeys.filter((key) => {
      if (q) {
        const matchesText =
          key.keyMasked.toLowerCase().includes(q) ||
          key.label.toLowerCase().includes(q) ||
          (key.lastError ?? '').toLowerCase().includes(q) ||
          (key.creditsError ?? '').toLowerCase().includes(q);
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
        case 'modelAvailable':
          return (
            key.provider === 'openRouter' && hasAnyUsableModelProbe(key)
          );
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
  }, [
    providerKeys,
    deferredSearch,
    keysFilter.view,
    keysFilter.currency,
    keysFilter.sortKey,
    keysFilter.sortDir,
    providerScope,
    probeModel,
  ]);

  // Prune selection to visible filtered keys so hidden rows are never acted on accidentally.
  const visibleIdSet = useMemo(
    () => new Set(filteredKeys.map((k) => k.id)),
    [filteredKeys],
  );
  const effectiveSelectedIds = useMemo(
    () => filteredKeys.filter((k) => selected.has(k.id)).map((k) => k.id),
    [filteredKeys, selected],
  );

  // The range anchor only becomes meaningless when the list is re-filtered or
  // re-sorted — not on every data update.
  useEffect(() => {
    lastClickedIdRef.current = null;
  }, [
    keysFilter.search,
    keysFilter.view,
    keysFilter.currency,
    keysFilter.sortKey,
    keysFilter.sortDir,
    providerScope,
  ]);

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
    estimateSize: () => rowHeight,
    overscan: 12,
    initialRect: { width: 1000, height: 600 },
  });

  useEffect(() => {
    rowVirtualizer.measure();
  }, [rowHeight, rowVirtualizer]);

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

  const hasActiveFilters =
    keysFilter.view !== 'all' ||
    keysFilter.search.trim().length > 0 ||
    (providerScope === 'deepSeek' && keysFilter.currency !== 'all') ||
    keysFilter.sortKey !== 'default';

  const resetAllFilters = () => {
    setKeysFilter({
      search: '',
      view: 'all',
      currency: 'all',
      sortKey: 'default',
      sortDir: 'desc',
    });
  };

  const allSelected =
    filteredKeys.length > 0 &&
    effectiveSelectedIds.length === filteredKeys.length;
  const someSelected =
    effectiveSelectedIds.length > 0 &&
    effectiveSelectedIds.length < filteredKeys.length;

  const toggleAllFiltered = () => {
    if (allSelected) {
      setSelected(new Set());
    } else {
      setSelected(new Set(filteredKeys.map((k) => k.id)));
    }
  };

  const toggleRow = (id: string, index: number, shiftKey = false) => {
    const anchorId = lastClickedIdRef.current;
    const anchorIndex =
      anchorId === null ? -1 : filteredKeys.findIndex((k) => k.id === anchorId);
    setSelected((prev) => {
      const next = new Set(prev);
      if (shiftKey && anchorIndex !== -1) {
        const start = Math.min(anchorIndex, index);
        const end = Math.max(anchorIndex, index);
        const shouldSelect = !prev.has(id);
        for (let i = start; i <= end; i++) {
          const item = filteredKeys[i];
          if (!item) continue;
          if (shouldSelect) next.add(item.id);
          else next.delete(item.id);
        }
      } else {
        if (next.has(id)) next.delete(id);
        else next.add(id);
      }
      return next;
    });
    lastClickedIdRef.current = id;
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
      onSuccess: () => {
        setCopiedId(key.id);
        window.setTimeout(() => {
          setCopiedId((cur) => (cur === key.id ? null : cur));
        }, 1400);
        toast.success(t('keys.toast.copied'));
      },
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

  const showClaudeCol =
    providerScope === 'all' || providerScope === 'openRouter';
  const gridColsClass = showClaudeCol
    ? 'grid-cols-[26px_minmax(210px,1.9fr)_minmax(96px,0.95fr)_minmax(86px,0.8fr)_minmax(76px,0.75fr)_minmax(68px,0.65fr)_minmax(78px,0.75fr)_134px]'
    : 'grid-cols-[26px_minmax(220px,2.1fr)_minmax(96px,0.95fr)_minmax(92px,0.85fr)_minmax(72px,0.7fr)_minmax(82px,0.8fr)_108px]';

  const statusPills: ReadonlyArray<{
    id: KeyListView;
    label: string;
    count: number;
    dotClass?: string;
    alwaysShow?: boolean;
  }> = [
    {
      id: 'all',
      label: t('keys.filter.allStatuses'),
      count: viewCounts.all,
      alwaysShow: true,
    },
    {
      id: 'active',
      label: t('keyStatus.active.label'),
      count: viewCounts.active,
      dotClass: 'bg-status-active',
      alwaysShow: true,
    },
    {
      id: 'cooling',
      label: t('keyStatus.cooling.label'),
      count: viewCounts.cooling,
      dotClass: 'bg-status-cooling',
    },
    {
      id: 'dead',
      label: t('keyStatus.dead.label'),
      count: viewCounts.dead,
      dotClass: 'bg-status-dead',
    },
    {
      id: 'disabled',
      label: t('keyStatus.disabled.label'),
      count: viewCounts.disabled,
      dotClass: 'bg-status-disabled',
    },
  ];

  const capabilityPills: ReadonlyArray<{
    id: KeyListView;
    label: string;
    count: number;
    claudeIcon?: boolean;
    danger?: boolean;
    alwaysShow?: boolean;
  }> = [
    ...(showClaudeCol
      ? [
          {
            id: 'claudeRoutable' as const,
            label: t('dashboard.pool.claudeRoutable'),
            count: viewCounts.claudeRoutable,
            claudeIcon: true,
            alwaysShow: true,
          },
          {
            id: 'claudeAvailable' as const,
            label: t('dashboard.pool.claudeAvailable'),
            count: viewCounts.claudeAvailable,
            alwaysShow: true,
          },
          ...(generalProbeModel !== '' || viewCounts.hasNonClaudeProbes
            ? [
                {
                  id: 'modelAvailable' as const,
                  label: t('keys.view.modelAvailable'),
                  count: viewCounts.modelAvailable,
                  alwaysShow: true,
                },
              ]
            : []),
          {
            id: 'claudeNeedsCheck' as const,
            label: t('keys.view.claudeNeedsCheck'),
            count: viewCounts.claudeNeedsCheck,
          },
        ]
      : []),
    {
      id: 'creditsRefreshFailed' as const,
      label: t('keys.view.creditsRefreshFailed'),
      count: viewCounts.creditsRefreshFailed,
      danger: true,
    },
  ];

  const visibleStatusPills = statusPills.filter(
    (p) => p.alwaysShow || p.count > 0 || keysFilter.view === p.id,
  );
  const visibleCapPills = capabilityPills.filter(
    (p) => p.alwaysShow || p.count > 0 || keysFilter.view === p.id,
  );

  return (
    <div className="relative flex h-full flex-col overflow-hidden px-4 pb-3 pt-1">
      <div className="surface-card flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl">
        {/* Dynamic Provider Pool Tab Bar */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/45 bg-foreground/[0.02] px-4 py-2">
          <div
            role="tablist"
            aria-label={t('app.keyPoolsAria')}
            className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto"
          >
            {(
              [
                {
                  id: 'all' as const,
                  label: t('workbench.scope.all'),
                  count: allKeys.length,
                },
                {
                  id: 'openRouter' as const,
                  label: t('providers.openRouter'),
                  count: allKeys.filter((k) => k.provider === 'openRouter')
                    .length,
                },
                {
                  id: 'deepSeek' as const,
                  label: t('providers.deepSeek'),
                  count: allKeys.filter((k) => k.provider === 'deepSeek').length,
                },
              ] as const
            ).map((tab) => {
              const active = providerScope === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => wb.setProviderScope(tab.id)}
                  className={cn(
                    'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium transition-all',
                    active
                      ? 'border-primary/40 bg-primary/12 text-foreground shadow-sm'
                      : 'border-transparent bg-foreground/[0.035] text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground',
                  )}
                >
                  {tab.id !== 'all' && <PoolIcon provider={tab.id} size={13} />}
                  <span>{tab.label}</span>
                  <span
                    className={cn(
                      'tabular text-[10.5px]',
                      active ? 'text-primary' : 'text-muted-foreground/80',
                    )}
                  >
                    {tab.count}
                  </span>
                </button>
              );
            })}

            {customPools.map((pool) => {
              const pid = customProviderId(pool.slug);
              const active = providerScope === pid;
              const count = allKeys.filter((k) => k.provider === pid).length;
              return (
                <button
                  key={pool.slug}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => wb.setProviderScope(pid)}
                  className={cn(
                    'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium transition-all',
                    active
                      ? 'border-primary/40 bg-primary/12 text-foreground shadow-sm'
                      : 'border-transparent bg-foreground/[0.035] text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground',
                  )}
                >
                  <PoolIcon provider={pid} pool={pool} size={13} />
                  <span className="max-w-[10rem] truncate">
                    {pool.displayName}
                  </span>
                  <span
                    className={cn(
                      'tabular text-[10.5px]',
                      active ? 'text-primary' : 'text-muted-foreground/80',
                    )}
                  >
                    {count}
                  </span>
                </button>
              );
            })}
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 shrink-0 gap-1 rounded-full px-2.5 text-[11.5px]"
            onClick={() => {
              setEditingPool(null);
              setPoolDialogOpen(true);
            }}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden />
            <span>{t('pools.newButton')}</span>
          </Button>
        </div>

        {/* Active Custom Pool Summary & Management Bar */}
        {activeCustomPool && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/45 bg-primary/[0.035] px-4 py-2 text-[11.5px]">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                <PoolIcon pool={activeCustomPool} size={14} />
                <span>{activeCustomPool.displayName}</span>
              </span>
              <span className="rounded-full border border-primary/25 bg-primary/10 px-2 py-0.5 text-[10.5px] font-medium text-primary">
                {t(`pools.protocol.${activeCustomPool.protocolPreset}.title`)}
              </span>
              <code className="code-chip text-[11px]">
                /p/{activeCustomPool.slug}/v1
              </code>
              <span
                className="max-w-[18rem] truncate font-mono text-[11px] text-muted-foreground"
                title={activeCustomPool.baseUrl}
              >
                → {activeCustomPool.baseUrl}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1 rounded-full px-2.5 text-[11px]"
                onClick={() => void handleCopyPoolSnippet(activeCustomPool)}
              >
                {copiedPoolRoute ? (
                  <Check className="h-3 w-3 text-status-active" aria-hidden />
                ) : (
                  <Copy className="h-3 w-3" aria-hidden />
                )}
                <span>{t('pools.copyEnv')}</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1 rounded-full px-2.5 text-[11px]"
                onClick={() => {
                  setEditingPool(activeCustomPool);
                  setPoolDialogOpen(true);
                }}
              >
                <Pencil className="h-3 w-3" aria-hidden />
                <span>{t('pools.editButton')}</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1 rounded-full px-2.5 text-[11px] text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() => setPendingDeletePool(activeCustomPool)}
              >
                <Trash2 className="h-3 w-3" aria-hidden />
                <span>{t('pools.deleteButton')}</span>
              </Button>
            </div>
          </div>
        )}

        {/* Tier 1 Toolbar: Search + Provider Balance Summary + Primary Batch Actions */}
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/40 bg-foreground/[0.015] px-4 py-2.5">
          <div className="relative min-w-[13rem] max-w-[20rem] flex-1">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/80"
              aria-hidden
            />
            <Input
              ref={searchInputRef}
              value={keysFilter.search}
              onChange={(e) =>
                setKeysFilter((prev) => ({ ...prev, search: e.target.value }))
              }
              placeholder={t('keys.searchPlaceholder')}
              className="h-8 rounded-full pl-8 pr-8 text-[12px]"
            />
            {keysFilter.search ? (
              <button
                type="button"
                onClick={() =>
                  setKeysFilter((prev) => ({ ...prev, search: '' }))
                }
                aria-label={t('common.clear')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            ) : (
              <kbd className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full border border-border/60 bg-foreground/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground/80">
                /
              </kbd>
            )}
          </div>

          {/* Provider total balance glass pills */}
          <div className="workbench-hide-narrow items-center gap-1.5 text-[11.5px]">
            {(providerScope === 'all' || providerScope === 'openRouter') &&
              openRouterTotal.amount !== null && (
                <span className="glass-pill tabular inline-flex h-8 items-center gap-1.5 rounded-full px-3 font-semibold text-foreground">
                  <PoolIcon provider="openRouter" size={13} />
                  <span>{formatProviderCreditsTotal(openRouterTotal)}</span>
                </span>
              )}
            {(providerScope === 'all' || providerScope === 'deepSeek') &&
              deepSeekTotal.amount !== null && (
                <span className="glass-pill tabular inline-flex h-8 items-center gap-1.5 rounded-full px-3 font-semibold text-foreground">
                  <PoolIcon provider="deepSeek" size={13} />
                  <span>{formatProviderCreditsTotal(deepSeekTotal)}</span>
                </span>
              )}
            {activeCustomPool &&
              activeCustomTotal !== null &&
              activeCustomTotal.amount !== null && (
                <span className="glass-pill tabular inline-flex h-8 items-center gap-1.5 rounded-full px-3 font-semibold text-foreground">
                  <PoolIcon pool={activeCustomPool} size={13} />
                  <span>{formatProviderCreditsTotal(activeCustomTotal)}</span>
                </span>
              )}
          </div>

          <div className="ml-auto flex items-center gap-1.5">
            {unauthorizedIds.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 gap-1.5 border-status-dead/35 bg-status-dead/[0.06] text-[12px] text-status-dead hover:bg-status-dead/12"
                onClick={requestDeleteUnauthorized}
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden />
                <span>
                  {t('keys.deleteUnauthorized')} · {unauthorizedIds.length}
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
            {showClaudeCol ? (
              <div className="inline-flex items-center overflow-hidden rounded-[9px] border border-border/70 bg-background/60 shadow-soft">
                <button
                  type="button"
                  disabled={probeTask.isBusy || filteredKeys.length === 0}
                  onClick={() =>
                    probeTask.runProbe(
                      filteredKeys.map((k) => k.id),
                      'all',
                    )
                  }
                  className="inline-flex h-8 items-center gap-1.5 px-2.5 text-[12px] font-medium text-foreground transition-colors hover:bg-foreground/[0.05] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Stethoscope
                    className={cn(
                      'h-3.5 w-3.5',
                      probeTask.isBusy && 'animate-pulse text-primary',
                    )}
                    aria-hidden
                  />
                  <span className="workbench-label-wide">
                    {t('keys.probeAll')}
                  </span>
                </button>
                <DropdownMenu
                  open={probeMenuOpen}
                  onOpenChange={setProbeMenuOpen}
                >
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      disabled={probeTask.isBusy || filteredKeys.length === 0}
                      aria-label={t('keys.detail.probeWithModel')}
                      className="inline-flex h-8 items-center border-l border-border/60 px-1.5 text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <ChevronDown className="h-3.5 w-3.5" aria-hidden />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-72">
                    <DropdownMenuLabel className="text-[11px] font-medium text-muted-foreground">
                      {t('keys.detail.probeWithModel')}
                    </DropdownMenuLabel>
                    <DropdownMenuItem
                      onSelect={() => {
                        probeTask.runProbe(
                          filteredKeys.map((k) => k.id),
                          'all',
                        );
                      }}
                      className="justify-between text-[12px]"
                    >
                      <span className="truncate font-mono text-[11.5px]">
                        {generalProbeModel
                          ? `${shortModelLabel(probeModel)} + ${shortModelLabel(generalProbeModel)}`
                          : probeModel}
                      </span>
                      <span className="ml-2 shrink-0 text-[10px] text-muted-foreground">
                        default
                      </span>
                    </DropdownMenuItem>
                    {generalProbeModel && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          onSelect={() => {
                            probeTask.runProbe(
                              filteredKeys.map((k) => k.id),
                              'all',
                              probeModel,
                            );
                          }}
                          className="justify-between text-[12px]"
                        >
                          <span className="truncate font-mono text-[11.5px]">
                            {probeModel}
                          </span>
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onSelect={() => {
                            probeTask.runProbe(
                              filteredKeys.map((k) => k.id),
                              'all',
                              generalProbeModel,
                            );
                          }}
                          className="justify-between text-[12px]"
                        >
                          <span className="truncate font-mono text-[11.5px]">
                            {generalProbeModel}
                          </span>
                        </DropdownMenuItem>
                      </>
                    )}
                    <DropdownMenuSeparator />
                    {QUICK_PROBE_MODELS.filter(
                      (p) => p.id !== probeModel && p.id !== generalProbeModel,
                    ).map(
                      (preset) => (
                        <DropdownMenuItem
                          key={preset.id}
                          onSelect={() => {
                            probeTask.runProbe(
                              filteredKeys.map((k) => k.id),
                              'all',
                              preset.id,
                            );
                          }}
                          className="justify-between text-[12px]"
                        >
                          <span className="truncate font-mono text-[11.5px]">
                            {preset.id}
                          </span>
                        </DropdownMenuItem>
                      ),
                    )}
                    <DropdownMenuSeparator />
                    <form
                      className="flex items-center gap-1.5 p-1.5"
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                      onSubmit={(e) => {
                        e.preventDefault();
                        const trimmed = customProbeModel.trim();
                        if (!isValidOpenRouterModelId(trimmed)) return;
                        setProbeMenuOpen(false);
                        setCustomProbeModel('');
                        probeTask.runProbe(
                          filteredKeys.map((k) => k.id),
                          'all',
                          trimmed,
                        );
                      }}
                    >
                      <Input
                        value={customProbeModel}
                        onChange={(e) => setCustomProbeModel(e.target.value)}
                        placeholder={t('keys.detail.customModelPlaceholder')}
                        className="h-7 flex-1 font-mono text-[11px]"
                      />
                      <Button
                        type="submit"
                        size="sm"
                        variant="outline"
                        disabled={
                          !isValidOpenRouterModelId(customProbeModel.trim())
                        }
                        className="h-7 px-2 text-[11px]"
                      >
                        {t('keys.detail.probeCustomSubmit')}
                      </Button>
                    </form>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            ) : (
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
                <Stethoscope
                  className={cn(
                    'h-3.5 w-3.5',
                    probeTask.isBusy && 'animate-pulse text-primary',
                  )}
                  aria-hidden
                />
                <span className="workbench-label-wide">
                  {t('keys.probeAll')}
                </span>
              </Button>
            )}
          </div>
        </div>

        {/* Tier 2 Quick-Filter Pill Strip with Live Counts */}
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/45 px-4 py-2 text-[11.5px]">
          {visibleStatusPills.map((pill) => {
            const active = keysFilter.view === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                aria-pressed={active}
                onClick={() =>
                  setKeysFilter((prev) => ({ ...prev, view: pill.id }))
                }
                className={cn(
                  'inline-flex h-6 items-center gap-1.5 rounded-full border px-2.5 font-medium transition-all duration-150',
                  active
                    ? 'border-primary/40 bg-primary/12 text-foreground shadow-[inset_0_1px_0_hsl(0_0%_100%/0.45)]'
                    : 'border-transparent bg-foreground/[0.035] text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground',
                )}
              >
                {pill.dotClass && (
                  <span
                    className={cn('h-1.5 w-1.5 rounded-full', pill.dotClass)}
                    aria-hidden
                  />
                )}
                <span>{pill.label}</span>
                <span
                  className={cn(
                    'tabular text-[10.5px]',
                    active ? 'text-primary' : 'text-muted-foreground/80',
                  )}
                >
                  {pill.count}
                </span>
              </button>
            );
          })}

          {visibleCapPills.length > 0 && (
            <span className="mx-0.5 h-3.5 w-px bg-border/60" aria-hidden />
          )}

          {visibleCapPills.map((pill) => {
            const active = keysFilter.view === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                aria-pressed={active}
                onClick={() =>
                  setKeysFilter((prev) => ({
                    ...prev,
                    view: prev.view === pill.id ? 'all' : pill.id,
                  }))
                }
                className={cn(
                  'inline-flex h-6 items-center gap-1.5 rounded-full border px-2.5 font-medium transition-all duration-150',
                  active
                    ? pill.danger
                      ? 'border-status-dead/45 bg-status-dead/14 text-status-dead'
                      : 'border-primary/40 bg-primary/12 text-foreground shadow-[inset_0_1px_0_hsl(0_0%_100%/0.45)]'
                    : pill.danger
                      ? 'border-status-dead/20 bg-status-dead/[0.06] text-status-dead/90 hover:bg-status-dead/12'
                      : 'border-transparent bg-foreground/[0.035] text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground',
                )}
              >
                {pill.claudeIcon && <Claude.Color size={11} />}
                {pill.danger && (
                  <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden />
                )}
                <span>{pill.label}</span>
                <span
                  className={cn(
                    'tabular text-[10.5px]',
                    active
                      ? pill.danger
                        ? 'text-status-dead'
                        : 'text-primary'
                      : pill.danger
                        ? 'text-status-dead/80'
                        : 'text-muted-foreground/80',
                  )}
                >
                  {pill.count}
                </span>
              </button>
            );
          })}

          {providerScope === 'deepSeek' && availableCurrencies.length > 1 && (
            <>
              <span className="mx-0.5 h-3.5 w-px bg-border/60" aria-hidden />
              {availableCurrencies.map((cur) => {
                const active = keysFilter.currency === cur;
                return (
                  <button
                    key={cur}
                    type="button"
                    aria-pressed={active}
                    onClick={() =>
                      setKeysFilter((prev) => ({
                        ...prev,
                        currency: prev.currency === cur ? 'all' : cur,
                      }))
                    }
                    className={cn(
                      'inline-flex h-6 items-center rounded-full border px-2.5 font-mono text-[11px] font-medium transition-all',
                      active
                        ? 'border-primary/40 bg-primary/12 text-primary'
                        : 'border-transparent bg-foreground/[0.035] text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground',
                    )}
                  >
                    {cur}
                  </button>
                );
              })}
            </>
          )}

          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetAllFilters}
              className="ml-auto inline-flex h-6 items-center gap-1 rounded-full px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
            >
              <RotateCcw className="h-3 w-3" aria-hidden />
              <span>{t('keys.resetFilters')}</span>
            </button>
          )}
        </div>

        {/* Full-dataset Virtualized Table */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {keysQuery.isLoading ? (
            <div className="p-5">
              <TableSkeleton label={t('keys.loading')} rows={10} />
            </div>
          ) : keysQuery.isError ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
              <AlertCircle className="h-7 w-7 text-status-dead" />
              <p className="text-[13px] font-medium">
                {keysQuery.error.message}
              </p>
            </div>
          ) : filteredKeys.length === 0 ? (
            <EmptyState
              title={t('keys.empty.title')}
              description={t('keys.empty.desc')}
              action={
                hasActiveFilters && providerKeys.length > 0 ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={resetAllFilters}
                    className="gap-1.5"
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                    <span>{t('keys.resetFilters')}</span>
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => wb.openImportDialog()}
                  >
                    {t('keys.import')}
                  </Button>
                )
              }
            />
          ) : (
            <>
              {/* Sortable Header Row */}
              <div
                role="row"
                className={cn(
                  'grid shrink-0 items-center gap-2 border-b border-border/45 bg-foreground/[0.02] px-3 py-1.5 text-[11px] font-medium text-muted-foreground',
                  gridColsClass,
                )}
              >
                <div className="flex items-center justify-center">
                  <GlassCheckbox
                    checked={allSelected}
                    indeterminate={someSelected}
                    onChange={toggleAllFiltered}
                    ariaLabel={t('keys.selectAll')}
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
                  onSort={handleSort}
                />
                {showClaudeCol && (
                  <SortHeader
                    label={
                      isClaudeModelId(probeModel)
                        ? 'Claude'
                        : shortModelLabel(probeModel)
                    }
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
                  onSort={handleSort}
                />
                <SortHeader
                  label={t('keys.col.lastUsed')}
                  colKey="lastUsed"
                  activeKey={keysFilter.sortKey}
                  dir={keysFilter.sortDir}
                  onSort={handleSort}
                />
                <div className="pr-1 text-right">{t('keys.col.actions')}</div>
              </div>

              {/* Virtualized Scroll Viewport */}
              <div
                ref={scrollParentRef}
                className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden py-0.5"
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
                            size: rowHeight,
                            start: index * rowHeight,
                          }));
                    return rendered.map((virtualRow) => {
                      const key = filteredKeys[virtualRow.index]!;
                      const isSelected = selected.has(key.id);
                      const isInspected = wb.inspectedKeyId === key.id;
                      const isProbingRow =
                        probeTask.run?.pendingIds.has(key.id) ?? false;
                      const isRefreshingRow = creditTask.pendingIds.has(key.id);
                      const isCopied = copiedId === key.id;
                      const probeState =
                        key.provider === 'openRouter'
                          ? isProbingRow
                            ? 'checking'
                            : persistedModelProbeState(key, probeModel)
                          : null;
                      const keyProbes =
                        key.provider === 'openRouter'
                          ? getKeyModelProbes(key)
                          : [];
                      const extraProbeCount =
                        probeState === 'available' ||
                        probeState === 'unavailable'
                          ? Math.max(0, keyProbes.length - 1)
                          : keyProbes.length;
                      const probeIsClaude = isClaudeModelId(probeModel);

                      const lowBalance =
                        key.provider === 'openRouter' &&
                        key.creditsRemaining !== null &&
                        key.creditsRemaining > 0 &&
                        key.creditsRemaining <= CLAUDE_ROUTABLE_CREDITS_MINIMUM;
                      const ratio = balanceRatio(key);
                      const rowError = key.creditsError || key.lastError;

                      return (
                        <div
                          key={key.id}
                          style={{
                            position: 'absolute',
                            top: 0,
                            left: 0,
                            width: '100%',
                            height: `${virtualRow.size}px`,
                            transform: `translateY(${virtualRow.start}px)`,
                          }}
                          className="px-1.5 py-[1px]"
                        >
                          <div
                            role="row"
                            onClick={() => wb.setInspectedKeyId(key.id)}
                            className={cn(
                              'group relative grid h-full cursor-pointer items-center gap-2 rounded-lg px-1.5 text-[12px] transition-all duration-150',
                              gridColsClass,
                              isInspected
                                ? 'bg-primary/[0.09] shadow-[inset_0_0_0_1px_hsl(var(--primary)/0.25)]'
                                : isSelected
                                  ? 'bg-primary/[0.06] shadow-[inset_0_0_0_1px_hsl(var(--primary)/0.16)]'
                                  : 'hover:bg-foreground/[0.035] dark:hover:bg-white/[0.04]',
                            )}
                          >
                            {/* Subtle inset bottom divider between resting rows */}
                            {!isSelected && !isInspected && (
                              <span
                                aria-hidden
                                className="pointer-events-none absolute inset-x-2 -bottom-[1px] h-px bg-border/30 transition-opacity group-hover:opacity-0"
                              />
                            )}

                            {/* Checkbox with Shift+Click range selection */}
                            <div
                              className="flex items-center justify-center"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <GlassCheckbox
                                checked={isSelected}
                                onClick={(e) => {
                                  shiftPressedRef.current = e.shiftKey;
                                }}
                                onChange={() => {
                                  const shift = shiftPressedRef.current;
                                  shiftPressedRef.current = false;
                                  toggleRow(key.id, virtualRow.index, shift);
                                }}
                                ariaLabel={key.keyMasked}
                              />
                            </div>

                            {/* Key + Provider Badge + Label + Error Indicator */}
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-[8px] border border-border/50 bg-background/70 shadow-soft dark:bg-white/[0.05]">
                                <PoolIcon
                                  provider={key.provider}
                                  pools={customPools}
                                  size={14}
                                />
                              </span>
                              <RevealableKeyText keyId={key.id}>
                                <div className="flex items-center gap-1.5">
                                  {key.label ? (
                                    <span className="truncate text-[12px] font-semibold leading-tight text-foreground">
                                      {key.label}
                                    </span>
                                  ) : (
                                    <span className="truncate font-mono text-[12px] font-medium leading-tight text-foreground/95">
                                      {key.keyMasked}
                                    </span>
                                  )}
                                  {rowError && (
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <span
                                          onClick={(e) => e.stopPropagation()}
                                          className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-status-dead/12 text-status-dead"
                                        >
                                          <AlertTriangle className="h-2.5 w-2.5" />
                                        </span>
                                      </TooltipTrigger>
                                      <TooltipContent side="top">
                                        {rowError}
                                      </TooltipContent>
                                    </Tooltip>
                                  )}
                                </div>
                                {key.label ? (
                                  <div className="mt-[1px] truncate font-mono text-[10.5px] leading-tight text-muted-foreground">
                                    {key.keyMasked}
                                  </div>
                                ) : providerScope === 'all' ? (
                                  <div className="mt-[1px] truncate text-[10.5px] leading-tight text-muted-foreground/75">
                                    {getProviderDisplayName(
                                      key.provider,
                                      customPools,
                                      t,
                                    )}
                                  </div>
                                ) : null}
                              </RevealableKeyText>
                            </div>

                            {/* Status Badge */}
                            <div className="flex items-center">
                              <StatusBadge
                                status={key.status}
                                cooldownUntil={key.cooldownUntil}
                                creditsHttpStatus={creditsHttpStatus(
                                  key.creditsError,
                                )}
                              />
                            </div>

                            {/* Remaining Credits + Micro Balance Ratio Bar */}
                            <div className="flex flex-col items-start justify-center">
                              {isRefreshingRow ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
                              ) : (
                                <>
                                  <span
                                    className={cn(
                                      'tabular font-mono text-[12px] font-semibold leading-tight',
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
                                  {ratio !== null && ratio > 0 && (
                                    <div
                                      className="credit-bar-track mt-1"
                                      aria-hidden
                                    >
                                      <span
                                        className={cn(
                                          'credit-bar-fill',
                                          lowBalance || ratio < 20
                                            ? 'credit-bar-fill--low'
                                            : undefined,
                                        )}
                                        style={{
                                          width: `${Math.max(ratio, 6)}%`,
                                        }}
                                      />
                                    </div>
                                  )}
                                </>
                              )}
                            </div>

                            {/* Model Capability Pill (OpenRouter) */}
                            {showClaudeCol && (
                              <div className="flex items-center gap-1">
                                {key.provider !== 'openRouter' ? (
                                  <span className="text-[11px] text-muted-foreground/45">
                                    —
                                  </span>
                                ) : probeState === 'checking' ? (
                                  <span className="inline-flex items-center gap-1 rounded-full border border-primary/25 bg-primary/10 px-2 py-0.5 text-[10.5px] font-medium text-primary">
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  </span>
                                ) : (
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <span className="inline-flex items-center gap-1">
                                        {probeState === 'available' ? (
                                          <span className="inline-flex items-center gap-1 rounded-full border border-status-active/20 bg-status-active/10 px-2 py-[2.5px] text-[10.5px] font-medium leading-none text-status-active">
                                            {probeIsClaude ? (
                                              <Claude.Color size={10} />
                                            ) : (
                                              <CheckCircle2 className="h-2.5 w-2.5" />
                                            )}
                                            <span>
                                              {t('keys.claude.usable')}
                                            </span>
                                          </span>
                                        ) : probeState === 'unavailable' ? (
                                          <span className="inline-flex items-center gap-1 rounded-full border border-status-dead/20 bg-status-dead/10 px-2 py-[2.5px] text-[10.5px] font-medium leading-none text-status-dead">
                                            {!probeIsClaude && (
                                              <XCircle className="h-2.5 w-2.5" />
                                            )}
                                            <span>
                                              {t('keys.claude.unavailable')}
                                            </span>
                                          </span>
                                        ) : (
                                          <span className="inline-flex items-center rounded-full border border-border/50 bg-foreground/[0.04] px-2 py-[2.5px] text-[10.5px] leading-none text-muted-foreground">
                                            {t('keys.claude.unknown')}
                                          </span>
                                        )}
                                        {extraProbeCount > 0 && (
                                          <span className="tabular rounded-full bg-foreground/[0.06] px-1.5 py-[2px] font-mono text-[9.5px] text-muted-foreground">
                                            +{extraProbeCount}
                                          </span>
                                        )}
                                      </span>
                                    </TooltipTrigger>
                                    {keyProbes.length > 0 && (
                                      <TooltipContent side="top">
                                        <div className="space-y-0.5 font-mono text-[10.5px]">
                                          {keyProbes.map((p) => (
                                            <div
                                              key={p.model}
                                              className="flex items-center justify-between gap-3"
                                            >
                                              <span>{p.model}</span>
                                              <span
                                                className={
                                                  p.usable
                                                    ? 'text-status-active'
                                                    : 'text-status-dead'
                                                }
                                              >
                                                {p.usable ? '✓' : '✗'}
                                              </span>
                                            </div>
                                          ))}
                                        </div>
                                      </TooltipContent>
                                    )}
                                  </Tooltip>
                                )}
                              </div>
                            )}

                            {/* Requests */}
                            <div
                              className={cn(
                                'tabular font-mono text-[11.5px] font-medium',
                                key.totalRequests > 0
                                  ? 'text-foreground/85'
                                  : 'text-muted-foreground/55',
                              )}
                            >
                              {formatNumber(key.totalRequests)}
                            </div>

                            {/* Last used */}
                            <div className="tabular truncate text-[11px] text-muted-foreground">
                              {formatRelative(t, key.lastUsedAt)}
                            </div>

                            {/* Quick Row Action Cluster */}
                            <div
                              className="flex items-center justify-end gap-[1px] opacity-65 transition-opacity duration-150 group-focus-within:opacity-100 group-hover:opacity-100"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className={cn(
                                  'h-[26px] w-[26px] text-muted-foreground hover:text-foreground',
                                  isCopied && 'text-status-active hover:text-status-active',
                                )}
                                onClick={() => handleCopyOne(key)}
                                aria-label={t('keys.copyKey')}
                                title={t('keys.copyKey')}
                              >
                                {isCopied ? (
                                  <Check className="h-3.5 w-3.5" />
                                ) : (
                                  <Copy className="h-3.5 w-3.5" />
                                )}
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                disabled={isRefreshingRow || creditTask.isBusy}
                                className="h-[26px] w-[26px] text-muted-foreground hover:text-foreground"
                                onClick={() =>
                                  creditTask.refreshCredits([key.id], 'row')
                                }
                                aria-label={t('keys.refreshCredits')}
                                title={t('keys.refreshCredits')}
                              >
                                <RefreshCw
                                  className={cn(
                                    'h-3.5 w-3.5',
                                    isRefreshingRow && 'animate-spin text-primary',
                                  )}
                                />
                              </Button>
                              {(key.provider === 'openRouter' ||
                                isCustomProvider(key.provider)) && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  disabled={isProbingRow || probeTask.isBusy}
                                  className="h-[26px] w-[26px] text-muted-foreground hover:text-foreground"
                                  onClick={() =>
                                    probeTask.runProbe([key.id], 'row')
                                  }
                                  aria-label={t('keys.probeThis')}
                                  title={t('keys.probeThis')}
                                >
                                  <Stethoscope
                                    className={cn(
                                      'h-3.5 w-3.5',
                                      isProbingRow &&
                                        'animate-pulse text-primary',
                                    )}
                                  />
                                </Button>
                              )}
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="h-[26px] w-[26px] text-muted-foreground hover:text-foreground"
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
                                    key.status === 'disabled'
                                      ? 'text-muted-foreground/45'
                                      : 'text-status-active/80',
                                  )}
                                />
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="h-[26px] w-[26px] text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                                onClick={() => requestDeleteOne(key)}
                                aria-label={t('common.delete')}
                                title={t('common.delete')}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            </div>
                          </div>
                        </div>
                      );
                    });
                  })()}
                </div>
              </div>

              {/* Translucent Glass Footer Status Bar */}
              <footer className="flex shrink-0 items-center justify-between border-t border-border/45 bg-foreground/[0.02] px-4 py-2 text-[11.5px] text-muted-foreground">
                <div className="flex items-center gap-3">
                  <span className="tabular font-medium text-foreground/80">
                    {filteredKeys.length} / {providerKeys.length}{' '}
                    {t('app.nav.keys')}
                  </span>
                  {effectiveSelectedIds.length > 0 ? (
                    <span className="tabular font-medium text-primary">
                      {t('keys.bulk.selected', {
                        count: effectiveSelectedIds.length,
                      })}
                    </span>
                  ) : (
                    <span className="workbench-hide-narrow text-[11px] text-muted-foreground/75">
                      {t('keys.shiftSelectHint')}
                    </span>
                  )}
                </div>

                {keysFilter.sortKey !== 'default' && (
                  <button
                    type="button"
                    onClick={() =>
                      setKeysFilter((prev) => ({
                        ...prev,
                        sortKey: 'default',
                        sortDir: 'desc',
                      }))
                    }
                    className="inline-flex items-center gap-1 rounded-full border border-border/50 bg-foreground/[0.04] px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <span>{t('keys.resetSort')}</span>
                    <X className="h-3 w-3" aria-hidden />
                  </button>
                )}
              </footer>
            </>
          )}
        </div>
      </div>

      {/* Floating Bulk Action Bar (centered cleanly above footer over the table) */}
      {effectiveSelectedIds.length > 0 && (
        <div className="glass-elevated animate-rise-in absolute bottom-12 left-1/2 z-40 flex -translate-x-1/2 items-center gap-1.5 rounded-full px-3 py-1.5">
          <span className="tabular rounded-full bg-primary/12 px-2.5 py-0.5 text-[12px] font-semibold text-primary">
            {t('keys.bulk.selected', { count: effectiveSelectedIds.length })}
          </span>
          <div className="h-4 w-px bg-border/60" />
          <div className="inline-flex items-center">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1.5 text-[12px]"
              disabled={probeTask.isBusy}
              onClick={() =>
                probeTask.runProbe(effectiveSelectedIds, 'selection')
              }
            >
              <Stethoscope className="h-3.5 w-3.5" />
              <span>{t('keys.probeSelected')}</span>
            </Button>
            {showClaudeCol && (
              <DropdownMenu
                open={bulkProbeMenuOpen}
                onOpenChange={setBulkProbeMenuOpen}
              >
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    disabled={probeTask.isBusy}
                    aria-label={t('keys.detail.probeWithModel')}
                    className="h-7 w-6 text-muted-foreground hover:text-foreground"
                  >
                    <ChevronDown className="h-3.5 w-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="center"
                  side="top"
                  className="w-72"
                >
                  <DropdownMenuLabel className="text-[11px] font-medium text-muted-foreground">
                    {t('keys.detail.probeWithModel')}
                  </DropdownMenuLabel>
                  {QUICK_PROBE_MODELS.map((preset) => (
                    <DropdownMenuItem
                      key={preset.id}
                      onSelect={() => {
                        probeTask.runProbe(
                          effectiveSelectedIds,
                          'selection',
                          preset.id,
                        );
                      }}
                      className="font-mono text-[11.5px]"
                    >
                      {preset.id}
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuSeparator />
                  <form
                    className="flex items-center gap-1.5 p-1.5"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => e.stopPropagation()}
                    onSubmit={(e) => {
                      e.preventDefault();
                      const trimmed = customProbeModel.trim();
                      if (!isValidOpenRouterModelId(trimmed)) return;
                      setBulkProbeMenuOpen(false);
                      setCustomProbeModel('');
                      probeTask.runProbe(
                        effectiveSelectedIds,
                        'selection',
                        trimmed,
                      );
                    }}
                  >
                    <Input
                      value={customProbeModel}
                      onChange={(e) => setCustomProbeModel(e.target.value)}
                      placeholder={t('keys.detail.customModelPlaceholder')}
                      className="h-7 flex-1 font-mono text-[11px]"
                    />
                    <Button
                      type="submit"
                      size="sm"
                      variant="outline"
                      disabled={
                        !isValidOpenRouterModelId(customProbeModel.trim())
                      }
                      className="h-7 px-2 text-[11px]"
                    >
                      {t('keys.detail.probeCustomSubmit')}
                    </Button>
                  </form>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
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
          <div className="h-4 w-px bg-border/60" />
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

      {/* Key Detail Inspector Drawer */}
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
        onProbe={(key, model) => probeTask.runProbe([key.id], 'row', model)}
        onDelete={requestDeleteOne}
        onCopy={handleCopyOne}
        onViewLogs={(key) => {
          wb.setInspectedKeyId(null);
          wb.openLogsForKey(key.id, key.provider);
        }}
      />

      {/* Destructive Delete Confirmation Dialog (Keys) */}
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

      {/* Destructive Delete Confirmation Dialog (Custom Pool) */}
      <ConfirmDialog
        open={pendingDeletePool !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDeletePool(null);
        }}
        title={t('pools.confirmDelete.title', {
          name: pendingDeletePool?.displayName ?? '',
        })}
        description={t('pools.confirmDelete.desc', {
          name: pendingDeletePool?.displayName ?? '',
          count: pendingDeletePool
            ? allKeys.filter(
                (k) => k.provider === customProviderId(pendingDeletePool.slug),
              ).length
            : 0,
        })}
        confirmLabel={t('pools.confirmDelete.confirm')}
        cancelLabel={t('workbench.confirm.cancel')}
        destructive
        pending={deletePool.isPending}
        onConfirm={executePendingDeletePool}
      />

      {/* Create / Edit Custom Pool Dialog */}
      <CustomPoolDialog
        open={poolDialogOpen}
        onOpenChange={(open) => {
          setPoolDialogOpen(open);
          if (!open) setEditingPool(null);
        }}
        editingPool={editingPool}
        existingSlugs={existingPoolSlugs}
        onSaved={(pool) => {
          wb.setProviderScope(customProviderId(pool.slug));
        }}
      />
    </div>
  );
}
