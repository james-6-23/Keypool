import { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Claude, DeepSeek, OpenRouter } from '@lobehub/icons';
import { toast } from 'sonner';
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Coins,
  Copy,
  Loader2,
  Power,
  RefreshCw,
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
  useCopyKeys,
  useDeleteKeys,
  useKeys,
  useServerStatus,
  useSettings,
  useSetKeyEnabled,
  useSetKeyLabel,
} from '@/hooks/useIpc';
import {
  useKeyCreditRefreshTask,
  type CreditRefreshSource,
} from '@/hooks/useKeyCreditRefreshTask';
import { useKeyProbeTask, type ProbeSource } from '@/hooks/useKeyProbeTask';
import {
  cn,
  formatClock,
  formatDateTime,
  formatRelative,
  secondsUntil,
} from '@/lib/utils';
import { useTranslation } from '@/lib/i18n';
import {
  isClaudeRoutable,
  persistedClaudeProbeState,
  type PersistedClaudeProbeState,
} from '@/lib/keyHealth';
import type { KeyListViewIntent, KeyProviderFilter } from '@/lib/keyListView';
import { DEFAULT_CLAUDE_PROBE_MODEL } from '@/lib/openRouterModels';
import type { ApiKey, KeyStatus } from '@/lib/ipc';

/** Room for the remaining-balance mini bar under the amount. */
const ROW_HEIGHT = 46;
const PAGE_SIZE = 50;

const STATUS_FILTERS = [
  'all',
  'active',
  'cooling',
  'dead',
  'disabled',
] as const;
type StatusFilter = (typeof STATUS_FILTERS)[number];

const CLAUDE_FILTERS = [
  'all',
  'available',
  'unavailable',
  'stale',
  'unchecked',
] as const;
type ClaudeFilter = (typeof CLAUDE_FILTERS)[number];

/** Sort options shown in the toolbar (value is stable; labels come from i18n). */
const SORT_OPTIONS = [
  'default',
  'remaining-desc',
  'remaining-asc',
  'used-desc',
  'total-desc',
  'status',
  'claude',
  'fails-desc',
  'lastUsed-desc',
  'label-asc',
  'key-asc',
] as const;
type SortOption = (typeof SORT_OPTIONS)[number];
const DEEPSEEK_SORT_OPTIONS: readonly SortOption[] = [
  'default',
  'remaining-desc',
  'remaining-asc',
  'status',
  'fails-desc',
  'lastUsed-desc',
  'label-asc',
  'key-asc',
];
type ClaudeProbeState =
  'checking' | 'available' | 'unavailable' | 'stale' | 'unchecked';
type KeyQuickView =
  'all' | 'claudeRoutable' | 'claudeNeedsCheck' | 'creditsRefreshFailed';

/** Presentation-only: sort preference lives in localStorage, not Settings. */
const SORT_STORAGE_KEY = 'keypool:keys-sort';

/** Fixed display-only rate used to combine DeepSeek's CNY and USD balances. */
const DEEPSEEK_USD_TO_CNY_RATE = 7.2;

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

const CLAUDE_STATUS_RANK: Record<PersistedClaudeProbeState, number> = {
  available: 0,
  stale: 1,
  unchecked: 2,
  unavailable: 3,
};

function matchesQuickView(
  key: ApiKey,
  view: KeyQuickView,
  claudeProbeModel: string,
): boolean {
  switch (view) {
    case 'claudeRoutable':
      return (
        key.provider === 'openRouter' && isClaudeRoutable(key, claudeProbeModel)
      );
    case 'claudeNeedsCheck':
      return (
        key.provider === 'openRouter' &&
        persistedClaudeProbeState(key, claudeProbeModel) !== 'available'
      );
    case 'creditsRefreshFailed':
      return key.creditsError !== null;
    case 'all':
      return true;
  }
}

/** Column widths shared by the header and the virtualized rows. */
const COLS_WITH_CLAUDE =
  'grid grid-cols-[2rem_minmax(9rem,1fr)_6rem_6rem_6.5rem_5.5rem_4.25rem_4.25rem_2.75rem_minmax(5rem,0.8fr)_5rem_6rem] items-center gap-2 px-3';
const DEEPSEEK_COLS =
  'grid grid-cols-[2rem_minmax(11rem,1.3fr)_7rem_6.5rem_6rem_3rem_minmax(8rem,1fr)_6rem_6rem] items-center gap-2 px-3';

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

function currencyBalances(key: ApiKey): Map<string, number> {
  const balances = new Map<string, number>();
  for (const [rawCurrency, value] of Object.entries(key.creditsByCurrency)) {
    const currency = rawCurrency.trim().toUpperCase();
    if (currency !== '' && Number.isFinite(value)) {
      balances.set(currency, value);
    }
  }
  const legacyCurrency = key.creditsCurrency?.trim().toUpperCase();
  if (
    legacyCurrency &&
    key.creditsRemaining !== null &&
    Number.isFinite(key.creditsRemaining) &&
    !balances.has(legacyCurrency)
  ) {
    balances.set(legacyCurrency, key.creditsRemaining);
  }
  return balances;
}

interface ProviderCreditsTotal {
  amount: number | null;
  currency: 'CNY' | 'USD';
}

function providerCreditsTotal(
  keys: ApiKey[],
  provider: Exclude<KeyProviderFilter, 'all'>,
): ProviderCreditsTotal {
  let amount = 0;
  let hasKnownBalance = false;

  for (const key of keys) {
    if (key.provider !== provider) continue;
    const balances = currencyBalances(key);

    if (provider === 'openRouter') {
      const usd = balances.get('USD');
      if (usd !== undefined && usd >= 0) {
        amount += usd;
        hasKnownBalance = true;
      }
      continue;
    }

    const cny = balances.get('CNY');
    if (cny !== undefined && cny >= 0) {
      amount += cny;
      hasKnownBalance = true;
    }
    const usd = balances.get('USD');
    if (usd !== undefined && usd >= 0) {
      amount += usd * DEEPSEEK_USD_TO_CNY_RATE;
      hasKnownBalance = true;
    }
  }

  return {
    amount: hasKnownBalance ? amount : null,
    currency: provider === 'deepSeek' ? 'CNY' : 'USD',
  };
}

function formatProviderCreditsTotal(total: ProviderCreditsTotal): string {
  if (total.amount === null) return '—';
  const symbol = total.currency === 'CNY' ? '¥' : '$';
  return `${symbol}${total.amount.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function displayedBalance(
  key: ApiKey,
  selectedCurrency: string,
): { value: number | null; currency: string | null } {
  if (selectedCurrency === 'all') {
    return {
      value: key.creditsRemaining,
      currency: key.creditsCurrency,
    };
  }
  return {
    value: currencyBalances(key).get(selectedCurrency) ?? null,
    currency: selectedCurrency,
  };
}

function sortKeys(
  list: ApiKey[],
  sort: SortOption,
  claudeProbeModel: string,
  selectedCurrency: string,
): ApiKey[] {
  if (sort === 'default') return list;
  const out = [...list];
  out.sort((a, b) => {
    switch (sort) {
      case 'remaining-desc':
        return compareNullableNumber(
          displayedBalance(a, selectedCurrency).value,
          displayedBalance(b, selectedCurrency).value,
          -1,
        );
      case 'remaining-asc':
        return compareNullableNumber(
          displayedBalance(a, selectedCurrency).value,
          displayedBalance(b, selectedCurrency).value,
          1,
        );
      case 'used-desc':
        return compareNullableNumber(a.creditsUsed, b.creditsUsed, -1);
      case 'total-desc':
        return compareNullableNumber(a.creditsTotal, b.creditsTotal, -1);
      case 'status':
        return STATUS_RANK[a.status] - STATUS_RANK[b.status];
      case 'claude':
        return (
          CLAUDE_STATUS_RANK[persistedClaudeProbeState(a, claudeProbeModel)] -
          CLAUDE_STATUS_RANK[persistedClaudeProbeState(b, claudeProbeModel)]
        );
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

function formatRefreshCountdown(totalSecs: number): string {
  const secs = Math.max(0, Math.ceil(totalSecs));
  const hours = Math.floor(secs / 3600);
  const minutes = Math.floor((secs % 3600) / 60);
  const seconds = secs % 60;
  const paddedMinutes = String(minutes).padStart(2, '0');
  const paddedSeconds = String(seconds).padStart(2, '0');
  return hours > 0
    ? `${hours}:${paddedMinutes}:${paddedSeconds}`
    : `${minutes}:${paddedSeconds}`;
}

function RefreshSchedule({
  nextRefreshAt,
}: {
  nextRefreshAt: string | null | undefined;
}) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (nextRefreshAt === undefined) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [nextRefreshAt]);

  if (nextRefreshAt === undefined) return null;

  if (nextRefreshAt === null) {
    return (
      <span
        className="flex shrink-0 items-center gap-1.5 rounded-full border border-border/60 bg-muted/35 px-2.5 py-1 text-2xs text-muted-foreground"
        data-testid="credit-refresh-schedule"
      >
        <RefreshCw className="h-3.5 w-3.5" aria-hidden />
        {t('keys.refreshPaused')}
      </span>
    );
  }

  const countdown = formatRefreshCountdown(secondsUntil(nextRefreshAt, now));
  const time = formatClock(nextRefreshAt);
  const label = t('keys.nextRefreshAria', {
    countdown,
    time: formatDateTime(nextRefreshAt),
  });

  return (
    <span
      className="flex shrink-0 items-center gap-1.5 rounded-full border border-primary/15 bg-primary/[0.04] px-2.5 py-1 text-2xs text-foreground/75"
      data-testid="credit-refresh-schedule"
      aria-label={label}
      title={label}
    >
      <RefreshCw className="h-3.5 w-3.5 text-primary" aria-hidden />
      <span className="text-muted-foreground">{t('keys.nextRefresh')}</span>
      <span className="tabular font-semibold text-foreground">{countdown}</span>
      <span className="tabular text-muted-foreground">· {time}</span>
    </span>
  );
}

export function KeysScreen({
  viewIntent = null,
  providerFilter = 'all',
  importIntent = null,
  onImportIntentHandled,
}: {
  /** A one-shot Dashboard view request; toolbar filters remain local state. */
  viewIntent?: KeyListViewIntent | null;
  /** Provider pool selected by the application sidebar. */
  providerFilter?: KeyProviderFilter;
  /** A one-shot request to open the bulk-import editor from another screen. */
  importIntent?: number | null;
  onImportIntentHandled?: (requestId: number) => void;
} = {}) {
  const { t } = useTranslation();
  const keys = useKeys();
  const serverStatus = useServerStatus();
  const settings = useSettings();
  const setEnabled = useSetKeyEnabled();
  const setLabel = useSetKeyLabel();
  const {
    run: probeRun,
    progress: probeProgress,
    isBusy: isProbeBusy,
    runProbe,
  } = useKeyProbeTask();
  const {
    run: creditRefreshRun,
    pendingIds: refreshingCreditIds,
    isBusy: isCreditsRefreshBusy,
    refreshCredits,
  } = useKeyCreditRefreshTask();
  const remove = useDeleteKeys();
  const copyKey = useCopyKey();
  const copyKeys = useCopyKeys();
  const isDisplayOrderFrozen = isProbeBusy || isCreditsRefreshBusy;
  const claudeProbeModel =
    settings.data?.claudeProbeModel ?? DEFAULT_CLAUDE_PROBE_MODEL;

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [claudeFilter, setClaudeFilter] = useState<ClaudeFilter>('all');
  const [currencyFilter, setCurrencyFilter] = useState('all');
  const [quickView, setQuickView] = useState<KeyQuickView>('all');
  const [sort, setSort] = useState<SortOption>(() => loadSavedSort());
  const [page, setPage] = useState(0);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /** Ids from the last import, highlighted briefly so they are findable. */
  const [justImported, setJustImported] = useState<Set<string>>(new Set());
  const [editingLabel, setEditingLabel] = useState<string | null>(null);
  const [stableDisplayOrder, setStableDisplayOrder] = useState<string[] | null>(
    null,
  );
  const lastViewIntentId = useRef<number | null>(null);
  const isDeepSeekView = providerFilter === 'deepSeek';
  const sortOptions = isDeepSeekView ? DEEPSEEK_SORT_OPTIONS : SORT_OPTIONS;
  const effectiveSort =
    isDeepSeekView && !DEEPSEEK_SORT_OPTIONS.includes(sort) ? 'default' : sort;
  const effectiveQuickView =
    isDeepSeekView &&
    (quickView === 'claudeRoutable' || quickView === 'claudeNeedsCheck')
      ? 'all'
      : quickView;

  const parentRef = useRef<HTMLDivElement>(null);

  const deepSeekCurrencies = useMemo(
    () =>
      [
        ...new Set(
          (keys.data ?? [])
            .filter((key) => key.provider === 'deepSeek')
            .flatMap((key) => [...currencyBalances(key).keys()]),
        ),
      ].sort(),
    [keys.data],
  );

  const liveFiltered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const base = (keys.data ?? []).filter((key) => {
      if (providerFilter !== 'all' && key.provider !== providerFilter) {
        return false;
      }
      if (
        isDeepSeekView &&
        currencyFilter !== 'all' &&
        !currencyBalances(key).has(currencyFilter)
      ) {
        return false;
      }
      if (statusFilter !== 'all' && key.status !== statusFilter) return false;
      if (
        !isDeepSeekView &&
        claudeFilter !== 'all' &&
        (key.provider !== 'openRouter' ||
          persistedClaudeProbeState(key, claudeProbeModel) !== claudeFilter)
      ) {
        return false;
      }
      if (!matchesQuickView(key, effectiveQuickView, claudeProbeModel)) {
        return false;
      }
      if (needle === '') return true;
      return (
        key.keyMasked.toLowerCase().includes(needle) ||
        key.label.toLowerCase().includes(needle) ||
        key.provider.toLowerCase().includes(needle)
      );
    });
    return sortKeys(
      base,
      effectiveSort,
      claudeProbeModel,
      isDeepSeekView ? currencyFilter : 'all',
    );
  }, [
    keys.data,
    providerFilter,
    currencyFilter,
    statusFilter,
    claudeFilter,
    effectiveQuickView,
    search,
    effectiveSort,
    isDeepSeekView,
    claudeProbeModel,
  ]);

  const providerPoolCount = useMemo(() => {
    if (providerFilter === 'all') return keys.data?.length ?? 0;
    return (keys.data ?? []).filter((key) => key.provider === providerFilter)
      .length;
  }, [keys.data, providerFilter]);

  const creditsTotal = useMemo(
    () =>
      providerFilter === 'all' || keys.data === undefined
        ? null
        : providerCreditsTotal(keys.data, providerFilter),
    [keys.data, providerFilter],
  );
  const formattedCreditsTotal =
    creditsTotal === null ? null : formatProviderCreditsTotal(creditsTotal);
  const creditsTotalDescription =
    formattedCreditsTotal === null
      ? null
      : providerFilter === 'deepSeek'
        ? t('keys.totalCreditsDeepSeekHelp', {
            amount: formattedCreditsTotal,
            rate: DEEPSEEK_USD_TO_CNY_RATE.toFixed(2),
          })
        : t('keys.totalCreditsOpenRouterHelp', {
            amount: formattedCreditsTotal,
          });

  useEffect(() => {
    if (viewIntent === null || lastViewIntentId.current === viewIntent.id) {
      return;
    }
    lastViewIntentId.current = viewIntent.id;
    setSearch('');
    setSelected(new Set());
    setPage(0);

    switch (viewIntent.view) {
      case 'active':
      case 'cooling':
      case 'dead':
      case 'disabled':
        setStatusFilter(viewIntent.view);
        setClaudeFilter('all');
        setQuickView('all');
        break;
      case 'claudeAvailable':
        setStatusFilter('all');
        setClaudeFilter('available');
        setQuickView('all');
        break;
      case 'claudeRoutable':
        setStatusFilter('all');
        setClaudeFilter('all');
        setQuickView('claudeRoutable');
        break;
      case 'claudeNeedsCheck':
        setStatusFilter('all');
        setClaudeFilter('all');
        setQuickView('claudeNeedsCheck');
        break;
      case 'creditsRefreshFailed':
        setStatusFilter('all');
        setClaudeFilter('all');
        setQuickView('creditsRefreshFailed');
        break;
      case 'all':
        setStatusFilter('all');
        setClaudeFilter('all');
        setQuickView('all');
        break;
    }
  }, [viewIntent]);

  useEffect(() => {
    if (!isDeepSeekView) return;
    setClaudeFilter('all');
    setQuickView((current) =>
      current === 'claudeRoutable' || current === 'claudeNeedsCheck'
        ? 'all'
        : current,
    );
  }, [isDeepSeekView]);

  useEffect(() => {
    if (
      currencyFilter !== 'all' &&
      !deepSeekCurrencies.includes(currencyFilter)
    ) {
      setCurrencyFilter('all');
    }
  }, [currencyFilter, deepSeekCurrencies]);

  // Keep rows in place while probe or balance updates stream in. Without this,
  // a sorted or Claude-filtered view can move (or remove) the row the user is
  // watching before the operation's final state becomes visible.
  const filtered = useMemo(() => {
    if (stableDisplayOrder === null) return liveFiltered;
    const latest = new Map((keys.data ?? []).map((key) => [key.id, key]));
    return stableDisplayOrder
      .map((id) => latest.get(id))
      .filter((key): key is ApiKey => key !== undefined);
  }, [keys.data, liveFiltered, stableDisplayOrder]);

  useEffect(() => {
    if (isDisplayOrderFrozen) {
      setStableDisplayOrder(
        (current) => current ?? liveFiltered.map((key) => key.id),
      );
    } else {
      setStableDisplayOrder(null);
    }
  }, [isDisplayOrderFrozen, liveFiltered]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);

  const pageItems = useMemo(() => {
    const start = safePage * PAGE_SIZE;
    return filtered.slice(start, start + PAGE_SIZE);
  }, [filtered, safePage]);

  // Reset to first page when the filtered set changes shape.
  useEffect(() => {
    setPage(0);
  }, [
    statusFilter,
    providerFilter,
    currencyFilter,
    claudeFilter,
    search,
    sort,
  ]);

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
  const selectedIds = filteredIds.filter((id) => selected.has(id));
  const selectedCount = selectedIds.length;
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

  const runCopySelected = (ids: string[]) => {
    copyKeys.mutate(ids, {
      onSuccess: () =>
        toast.success(t('keys.toast.copiedSelected', { count: ids.length })),
      onError: (error: Error) =>
        toast.error(t('keys.toast.copyFailed'), {
          description: error.message,
        }),
    });
  };

  const startProbe = (ids: string[], source: ProbeSource) => {
    setStableDisplayOrder(liveFiltered.map((key) => key.id));
    runProbe(ids, source);
  };

  const startCreditRefresh = (ids: string[], source: CreditRefreshSource) => {
    setStableDisplayOrder(liveFiltered.map((key) => key.id));
    refreshCredits(ids, source);
  };

  const rangeStart = filtered.length === 0 ? 0 : safePage * PAGE_SIZE + 1;
  const rangeEnd = Math.min((safePage + 1) * PAGE_SIZE, filtered.length);
  const probeProgressLabel =
    probeProgress === null
      ? null
      : t('keys.probeProgress', {
          completed: probeProgress.completed,
          total: probeProgress.total,
        });
  const hasActiveFilter =
    statusFilter !== 'all' ||
    (isDeepSeekView && currencyFilter !== 'all') ||
    (!isDeepSeekView && claudeFilter !== 'all') ||
    effectiveQuickView !== 'all' ||
    search.trim().length > 0;
  const quickViewLabel =
    effectiveQuickView === 'all'
      ? null
      : t(`keys.quickView.${effectiveQuickView}`);
  const claudeProbeModelLabel = t('keys.claude.probeModelAria', {
    model: claudeProbeModel,
  });
  const tableColumns = isDeepSeekView ? DEEPSEEK_COLS : COLS_WITH_CLAUDE;

  return (
    <div className="flex h-full flex-col">
      <div className="shrink-0 border-b border-border/50 px-5 pb-3 pt-5">
        <div className="flex items-end justify-between gap-4">
          <div className="min-w-0">
            <h1 className="page-title flex items-center gap-2">
              <span
                className={cn(
                  'flex h-7 items-center justify-center gap-0.5 rounded-lg bg-[#6566F1]/10 text-[#6566F1]',
                  providerFilter === 'all' ? 'w-10' : 'w-7',
                )}
                aria-hidden
              >
                {providerFilter !== 'deepSeek' && <OpenRouter size={17} />}
                {providerFilter !== 'openRouter' && (
                  <DeepSeek.Color size={15} />
                )}
              </span>
              {t('app.nav.keys')}
            </h1>
            <p className="page-subtitle">
              {t('keys.countOf', {
                shown: filtered.length,
                total: providerPoolCount,
              })}
            </p>
          </div>

          <div className="mb-0.5 flex min-w-0 shrink-0 items-center gap-2">
            {formattedCreditsTotal !== null &&
              creditsTotalDescription !== null && (
                <span
                  data-testid="provider-total-balance"
                  className="flex shrink-0 items-center gap-1.5 rounded-full border border-status-active/20 bg-status-active/[0.06] px-2.5 py-1 shadow-soft"
                  aria-label={creditsTotalDescription}
                  title={creditsTotalDescription}
                >
                  <Coins
                    className="h-3.5 w-3.5 text-status-active"
                    aria-hidden
                  />
                  <span className="text-2xs text-muted-foreground">
                    {t('keys.totalCredits')}
                  </span>
                  <span className="font-mono text-2xs font-semibold tabular-nums text-status-active">
                    {formattedCreditsTotal}
                  </span>
                </span>
              )}
            <RefreshSchedule nextRefreshAt={serverStatus.data?.nextRefreshAt} />
            {!isDeepSeekView && (
              <span
                className="flex max-w-[24rem] shrink-0 items-center gap-1.5 rounded-full border border-border/70 bg-card/80 px-2.5 py-1 shadow-soft"
                aria-label={claudeProbeModelLabel}
                title={claudeProbeModelLabel}
              >
                <Claude.Color size={14} aria-hidden />
                <span className="truncate font-mono text-2xs font-medium text-foreground/75">
                  {claudeProbeModel}
                </span>
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Toolbar */}
      <div className="toolbar">
        {probeProgressLabel !== null && (
          <span className="sr-only" role="status" aria-live="polite">
            {probeProgressLabel}
          </span>
        )}
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('keys.searchPlaceholder')}
            aria-label={t('keys.searchAria')}
            disabled={isProbeBusy}
            className="h-8 w-56 rounded-full border-border/60 bg-card pl-8 shadow-none"
          />
          {search !== '' && (
            <button
              type="button"
              onClick={() => setSearch('')}
              disabled={isProbeBusy}
              aria-label={t('keys.clearSearchAria')}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-40"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        <Select
          value={statusFilter}
          onValueChange={(v) => setStatusFilter(v as StatusFilter)}
          disabled={isProbeBusy}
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

        {isDeepSeekView && (
          <Select
            value={currencyFilter}
            onValueChange={setCurrencyFilter}
            disabled={isProbeBusy}
          >
            <SelectTrigger
              className="w-32 rounded-full border-border/60 bg-card shadow-none"
              aria-label={t('keys.currencyFilterAria')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('keys.allCurrencies')}</SelectItem>
              {deepSeekCurrencies.map((currency) => (
                <SelectItem key={currency} value={currency}>
                  {currency}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}

        {!isDeepSeekView && (
          <Select
            value={claudeFilter}
            onValueChange={(value) => setClaudeFilter(value as ClaudeFilter)}
            disabled={isProbeBusy}
          >
            <SelectTrigger
              className="w-36 rounded-full border-border/60 bg-card shadow-none"
              aria-label={t('keys.claudeFilterAria')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {CLAUDE_FILTERS.map((value) => (
                <SelectItem key={value} value={value}>
                  {value === 'all'
                    ? t('keys.claudeFilterAll')
                    : t(`keys.claude.${value}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}

        {quickViewLabel !== null && (
          <button
            type="button"
            onClick={() => setQuickView('all')}
            disabled={isProbeBusy}
            aria-label={t('keys.quickView.clear', { view: quickViewLabel })}
            className="flex h-8 items-center gap-1 rounded-full border border-primary/20 bg-primary/8 px-2.5 text-2xs font-medium text-primary transition-colors hover:bg-primary/12 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          >
            {quickViewLabel}
            <X className="h-3 w-3" aria-hidden />
          </button>
        )}

        <Select
          value={effectiveSort}
          disabled={isProbeBusy}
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
            {sortOptions.map((value) => (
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
            onClick={() => void startCreditRefresh(filteredIds, 'all')}
            disabled={
              isProbeBusy || isCreditsRefreshBusy || filteredIds.length === 0
            }
          >
            {creditRefreshRun?.source === 'all' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            {creditRefreshRun?.source === 'all'
              ? t('keys.refreshingCredits', {
                  count: creditRefreshRun.targetIds.length,
                })
              : hasActiveFilter
                ? t('keys.refreshFilteredCredits', {
                    count: filteredIds.length,
                  })
                : t('keys.refreshAllCredits')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => startProbe(filteredIds, 'all')}
            disabled={
              isProbeBusy || isCreditsRefreshBusy || filteredIds.length === 0
            }
          >
            {probeRun?.source === 'all' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
            ) : (
              <Activity className="h-3.5 w-3.5" />
            )}
            {probeRun?.source === 'all'
              ? probeProgressLabel
              : hasActiveFilter
                ? t('keys.probeFiltered', { count: filteredIds.length })
                : t('keys.probeAll')}
          </Button>
          <BulkImportDialog
            onImported={(ids) => setJustImported(new Set(ids))}
            openRequest={importIntent}
            onOpenRequestHandled={onImportIntentHandled}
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
            onClick={() => startProbe(selectedIds, 'selection')}
            disabled={isProbeBusy || isCreditsRefreshBusy}
          >
            {probeRun?.source === 'selection' ? (
              <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
            ) : (
              <Activity className="h-3 w-3" />
            )}
            {probeRun?.source === 'selection'
              ? probeProgressLabel
              : t('keys.probe')}
          </Button>
          <Button
            variant="outline"
            size="xs"
            onClick={() => void startCreditRefresh(selectedIds, 'selection')}
            disabled={isProbeBusy || isCreditsRefreshBusy}
          >
            {creditRefreshRun?.source === 'selection' ? (
              <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
            ) : (
              <RefreshCw className="h-3 w-3" />
            )}
            {creditRefreshRun?.source === 'selection'
              ? t('keys.refreshingCredits', {
                  count: creditRefreshRun.targetIds.length,
                })
              : t('keys.refreshSelectedCredits')}
          </Button>
          <Button
            variant="destructive"
            size="xs"
            onClick={() => runDelete(selectedIds)}
            disabled={remove.isPending || isProbeBusy || isCreditsRefreshBusy}
          >
            <Trash2 className="h-3 w-3" />
            {t('keys.delete')}
          </Button>
          <Button
            variant="ghost"
            size="xs"
            onClick={() => setSelected(new Set())}
            disabled={isProbeBusy}
          >
            {t('keys.clear')}
          </Button>
          <Button
            variant="outline"
            size="xs"
            onClick={() => runCopySelected(selectedIds)}
            disabled={
              copyKeys.isPending ||
              remove.isPending ||
              isProbeBusy ||
              isCreditsRefreshBusy
            }
          >
            {copyKeys.isPending ? (
              <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
            {t('keys.copySelected')}
          </Button>
        </div>
      )}

      {/* Header row */}
      <div
        className={cn(
          tableColumns,
          'table-head shrink-0 border-b border-border/50 bg-muted/25 py-2',
        )}
      >
        <Checkbox
          checked={allPageSelected}
          indeterminate={selectedOnPage.length > 0 && !allPageSelected}
          onCheckedChange={toggleAllPage}
          aria-label={t('keys.selectAllAria')}
          disabled={pageIds.length === 0 || isProbeBusy}
        />
        <span>Key</span>
        <span>{t('keys.col.label')}</span>
        <span>{t('keys.col.status')}</span>
        {!isDeepSeekView && (
          <span
            className="flex items-center gap-1"
            aria-label={t('keys.col.claude')}
          >
            <Claude.Color size={13} aria-hidden />
            <span>{t('keys.col.claude')}</span>
          </span>
        )}
        <span className="text-right">{t('keys.col.remaining')}</span>
        {!isDeepSeekView && (
          <>
            <span className="text-right">{t('keys.col.used')}</span>
            <span className="text-right">{t('keys.col.total')}</span>
          </>
        )}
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
            {providerPoolCount === 0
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
              const isProbing = probeRun?.pendingIds.has(key.id) ?? false;
              const isRefreshingCredits = refreshingCreditIds.has(key.id);
              const isNew = justImported.has(key.id);
              const balance = displayedBalance(
                key,
                isDeepSeekView ? currencyFilter : 'all',
              );
              return (
                <div
                  key={key.id}
                  className={cn(
                    tableColumns,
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
                    disabled={isProbeBusy || isRefreshingCredits}
                  />

                  <span className="flex min-w-0 items-center gap-1">
                    <span
                      className="shrink-0"
                      title={t(`providers.${key.provider}`)}
                      aria-label={t(`providers.${key.provider}`)}
                    >
                      {key.provider === 'openRouter' ? (
                        <OpenRouter size={12} />
                      ) : (
                        <DeepSeek.Color size={12} />
                      )}
                    </span>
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

                  {!isDeepSeekView && (
                    <ClaudeStatusCell
                      apiKey={key}
                      isProbing={isProbing}
                      probeModel={claudeProbeModel}
                    />
                  )}

                  <CreditsCell
                    value={balance.value}
                    total={
                      // Ratio only when remaining and total share the same
                      // primary currency snapshot (OpenRouter USD). Multi-
                      // currency DeepSeek remaining has no matching total.
                      key.creditsTotal !== null &&
                      (balance.currency === null ||
                        key.creditsCurrency === null ||
                        balance.currency === key.creditsCurrency)
                        ? key.creditsTotal
                        : null
                    }
                    emphasize
                    lowThreshold={key.provider === 'openRouter'}
                    currency={balance.currency}
                    checkedAt={key.creditsCheckedAt}
                    error={key.creditsError}
                    attemptedAt={key.creditsAttemptedAt}
                  />
                  {!isDeepSeekView && (
                    <>
                      <CreditsCell
                        value={key.creditsUsed}
                        currency={key.creditsCurrency}
                      />
                      <CreditsCell
                        value={key.creditsTotal}
                        currency={key.creditsCurrency}
                      />
                    </>
                  )}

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
                      disabled={
                        isProbeBusy ||
                        isRefreshingCredits ||
                        setEnabled.isPending
                      }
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
                      label={t('keys.refreshCredits')}
                      onClick={() => void startCreditRefresh([key.id], 'row')}
                      disabled={isProbeBusy || isRefreshingCredits}
                    >
                      {isRefreshingCredits ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-primary motion-reduce:animate-none" />
                      ) : (
                        <RefreshCw className="h-3.5 w-3.5 text-primary" />
                      )}
                    </RowAction>

                    <RowAction
                      label={t('keys.probeThis')}
                      onClick={() => startProbe([key.id], 'row')}
                      disabled={isProbeBusy || isRefreshingCredits}
                    >
                      {isProbing ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
                      ) : (
                        <Activity className="h-3.5 w-3.5" />
                      )}
                    </RowAction>

                    <RowAction
                      label={t('keys.deleteKey')}
                      onClick={() => runDelete([key.id])}
                      disabled={
                        isProbeBusy || isRefreshingCredits || remove.isPending
                      }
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

function ClaudeStatusCell({
  apiKey,
  isProbing,
  probeModel,
}: {
  apiKey: ApiKey;
  isProbing: boolean;
  probeModel: string;
}) {
  const { t } = useTranslation();
  if (apiKey.provider === 'deepSeek') {
    return (
      <span
        className="text-muted-foreground"
        title={t('keys.claude.notApplicableHelp')}
      >
        {t('keys.claude.notApplicable')}
      </span>
    );
  }
  const state: ClaudeProbeState = isProbing
    ? 'checking'
    : persistedClaudeProbeState(apiKey, probeModel);
  const label = t(`keys.claude.${state}`);
  const checkedModel = apiKey.claudeModel ?? t('keys.claude.unknownModel');
  const title = isProbing
    ? t('keys.claude.checkingHelp', { model: probeModel })
    : apiKey.claudeCheckedAt === null
      ? t('keys.claude.uncheckedHelp')
      : state === 'stale'
        ? t('keys.claude.staleHelp', {
            checkedModel,
            currentModel: probeModel,
            time: new Date(apiKey.claudeCheckedAt).toLocaleString(),
          })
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
        state === 'checking' && 'border-primary/20 bg-primary/10 text-primary',
        state === 'stale' &&
          'border-status-cooling/25 bg-status-cooling/10 text-status-cooling',
        state === 'unchecked' &&
          'border-border/60 bg-muted/40 text-muted-foreground',
      )}
    >
      {state === 'checking' ? (
        <Loader2
          className="h-3 w-3 shrink-0 animate-spin motion-reduce:animate-none"
          aria-hidden
        />
      ) : (
        <Claude.Color
          size={12}
          aria-hidden
          className={cn(
            'shrink-0',
            state === 'unchecked' && 'grayscale opacity-50',
          )}
        />
      )}
      <span className="truncate">{label}</span>
    </span>
  );
}

/** Provider balance cell — null until the key has been probed. */
function CreditsCell({
  value,
  total = null,
  emphasize = false,
  lowThreshold = false,
  currency = null,
  checkedAt = null,
  error = null,
  attemptedAt = null,
}: {
  value: number | null;
  /** When set with a positive total, draws remaining/total under the amount. */
  total?: number | null;
  emphasize?: boolean;
  lowThreshold?: boolean;
  currency?: string | null;
  checkedAt?: string | null;
  error?: string | null;
  attemptedAt?: string | null;
}) {
  const { t } = useTranslation();
  const failureHelp =
    error === null
      ? null
      : checkedAt === null
        ? t('keys.credits.refreshFailed', {
            error,
            attempted:
              attemptedAt === null
                ? t('time.never')
                : formatDateTime(attemptedAt),
          })
        : t('keys.credits.refreshFailedWithSnapshot', {
            error,
            attempted:
              attemptedAt === null
                ? t('time.never')
                : formatDateTime(attemptedAt),
            checked: formatDateTime(checkedAt),
          });

  if (value === null && failureHelp === null) {
    return <span className="text-right text-muted-foreground">—</span>;
  }

  const low =
    emphasize && lowThreshold && value !== null && value > 0 && value < 5;
  const empty = emphasize && value !== null && value <= 0;
  const title =
    failureHelp ?? (checkedAt !== null ? formatDateTime(checkedAt) : undefined);
  const formattedValue =
    value === null
      ? '—'
      : currency === 'USD'
        ? `$${value.toFixed(2)}`
        : currency === 'CNY'
          ? `¥${value.toFixed(2)}`
          : currency
            ? `${value.toFixed(2)} ${currency}`
            : value.toFixed(2);

  const ratio =
    emphasize &&
    value !== null &&
    total !== null &&
    Number.isFinite(total) &&
    total > 0
      ? Math.min(1, Math.max(0, value / total))
      : null;
  const barPct =
    ratio === null
      ? null
      : Math.max(ratio > 0 ? 4 : 0, Math.round(ratio * 100));

  return (
    <span
      aria-label={failureHelp ?? undefined}
      className={cn(
        'inline-flex min-w-0 flex-col items-end gap-0.5 tabular text-right font-medium',
        empty && 'text-status-dead',
        low && 'text-status-cooling',
        failureHelp === null &&
          !empty &&
          !low &&
          emphasize &&
          'text-status-active',
        !emphasize && 'font-normal text-muted-foreground',
        failureHelp !== null && 'cursor-help text-status-cooling',
      )}
      title={title}
    >
      <span className="inline-flex items-center justify-end gap-1">
        {formattedValue}
        {failureHelp !== null && (
          <CircleAlert className="h-3 w-3 shrink-0" aria-hidden />
        )}
      </span>
      {barPct !== null && (
        <span
          className="credit-bar-track"
          aria-hidden
          title={
            total !== null && value !== null
              ? `${formattedValue} / ${
                  currency === 'USD'
                    ? `$${total.toFixed(2)}`
                    : currency === 'CNY'
                      ? `¥${total.toFixed(2)}`
                      : total.toFixed(2)
                }`
              : undefined
          }
        >
          <span
            className={cn(
              'credit-bar-fill',
              empty && 'credit-bar-fill--dead',
              low && 'credit-bar-fill--low',
            )}
            style={{ width: `${barPct}%` }}
          />
        </span>
      )}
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
