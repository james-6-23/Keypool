import { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { toast } from 'sonner';
import { Activity, Loader2, Power, Search, Trash2, X } from 'lucide-react';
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
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { StatusBadge } from '@/components/StatusBadge';
import { BulkImportDialog } from './BulkImportDialog';
import {
  useDeleteKeys,
  useKeys,
  useProbeKeys,
  useSetKeyEnabled,
  useSetKeyLabel,
} from '@/hooks/useIpc';
import { cn, formatCompact, formatNumber, formatRelative } from '@/lib/utils';
import type { ApiKey, KeyStatus } from '@/lib/ipc';

const ROW_HEIGHT = 40;
const STATUS_FILTERS = [
  'all',
  'active',
  'cooling',
  'dead',
  'disabled',
] as const;
type StatusFilter = (typeof STATUS_FILTERS)[number];

/** Column widths shared by the header and the virtualized rows. */
const COLS =
  'grid grid-cols-[2rem_13rem_8rem_7.5rem_3.5rem_1fr_6rem_5rem_5.5rem_6.5rem] items-center gap-2 px-3';

export function KeysScreen() {
  const keys = useKeys();
  const setEnabled = useSetKeyEnabled();
  const setLabel = useSetKeyLabel();
  const probe = useProbeKeys();
  const remove = useDeleteKeys();

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [probing, setProbing] = useState<Set<string>>(new Set());
  /** Ids from the last import, highlighted briefly so they are findable. */
  const [justImported, setJustImported] = useState<Set<string>>(new Set());
  const [editingLabel, setEditingLabel] = useState<string | null>(null);

  const parentRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return (keys.data ?? []).filter((key) => {
      if (statusFilter !== 'all' && key.status !== statusFilter) return false;
      if (needle === '') return true;
      return (
        key.keyMasked.toLowerCase().includes(needle) ||
        key.label.toLowerCase().includes(needle)
      );
    });
  }, [keys.data, statusFilter, search]);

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
    count: filtered.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });

  const visibleIds = filtered.map((k) => k.id);
  const selectedVisible = visibleIds.filter((id) => selected.has(id));
  const allVisibleSelected =
    visibleIds.length > 0 && selectedVisible.length === visibleIds.length;

  const toggleAll = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const id of visibleIds) next.delete(id);
      } else {
        for (const id of visibleIds) next.add(id);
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
        toast.success(
          `Probed ${updated.length} ${updated.length === 1 ? 'key' : 'keys'}`,
          { description: `${active} came back active.` },
        );
      },
      onError: (error: Error) =>
        toast.error('Probe failed', { description: error.message }),
      onSettled: () => setProbing(new Set()),
    });
  };

  const runDelete = (ids: string[]) => {
    remove.mutate(ids, {
      onSuccess: () => {
        toast.success(
          `Deleted ${ids.length} ${ids.length === 1 ? 'key' : 'keys'}`,
        );
        setSelected(new Set());
      },
      onError: (error: Error) =>
        toast.error('Delete failed', { description: error.message }),
    });
  };

  const toggleEnabled = (key: ApiKey) => {
    const enabling = key.status === 'disabled';
    setEnabled.mutate(
      { id: key.id, enabled: enabling },
      {
        onError: (error: Error) =>
          toast.error('Could not change key', { description: error.message }),
      },
    );
  };

  return (
    <div className="flex h-full flex-col">
      {/* Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search mask or label…"
            aria-label="Search keys"
            className="h-8 w-56 pl-7"
          />
          {search !== '' && (
            <button
              type="button"
              onClick={() => setSearch('')}
              aria-label="Clear search"
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        <Select
          value={statusFilter}
          onValueChange={(v) => setStatusFilter(v as StatusFilter)}
        >
          <SelectTrigger className="w-32" aria-label="Filter by status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STATUS_FILTERS.map((value) => (
              <SelectItem key={value} value={value}>
                {value === 'all'
                  ? 'All statuses'
                  : value[0]?.toUpperCase() + value.slice(1)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <span className="tabular text-xs text-muted-foreground">
          {filtered.length} of {keys.data?.length ?? 0}
        </span>

        <div className="ml-auto flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => runProbe(visibleIds)}
            disabled={probe.isPending || visibleIds.length === 0}
          >
            {probe.isPending && selectedVisible.length === 0 ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Activity className="h-3.5 w-3.5" />
            )}
            Probe all
          </Button>
          <BulkImportDialog
            onImported={(ids) => setJustImported(new Set(ids))}
          />
        </div>
      </div>

      {/* Bulk action bar */}
      {selectedVisible.length > 0 && (
        <div className="flex shrink-0 items-center gap-2 border-b bg-secondary/60 px-3 py-1.5">
          <span className="tabular text-xs font-medium">
            {selectedVisible.length} selected
          </span>
          <Button
            variant="outline"
            size="xs"
            onClick={() => runProbe(selectedVisible)}
            disabled={probe.isPending}
          >
            <Activity className="h-3 w-3" />
            Probe
          </Button>
          <Button
            variant="destructive"
            size="xs"
            onClick={() => runDelete(selectedVisible)}
            disabled={remove.isPending}
          >
            <Trash2 className="h-3 w-3" />
            Delete
          </Button>
          <Button
            variant="ghost"
            size="xs"
            onClick={() => setSelected(new Set())}
          >
            Clear
          </Button>
        </div>
      )}

      {/* Header row */}
      <div
        className={cn(
          COLS,
          'shrink-0 border-b bg-muted/40 py-1.5 text-2xs font-medium uppercase tracking-wide text-muted-foreground',
        )}
      >
        <Checkbox
          checked={allVisibleSelected}
          indeterminate={selectedVisible.length > 0 && !allVisibleSelected}
          onCheckedChange={toggleAll}
          aria-label="Select all visible keys"
          disabled={visibleIds.length === 0}
        />
        <span>Key</span>
        <span>Label</span>
        <span>Status</span>
        <span className="text-right">Fails</span>
        <span>Last error</span>
        <span>Last used</span>
        <span className="text-right">Reqs</span>
        <span className="text-right">Tokens</span>
        <span className="text-right">Actions</span>
      </div>

      {/* Virtualized body */}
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
        ) : filtered.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted-foreground">
            {(keys.data?.length ?? 0) === 0
              ? 'No keys yet. Use “Bulk import” to paste some in.'
              : 'No keys match this filter.'}
          </div>
        ) : (
          <div
            style={{
              height: rowVirtualizer.getTotalSize(),
              position: 'relative',
            }}
          >
            {rowVirtualizer.getVirtualItems().map((virtualRow) => {
              const key = filtered[virtualRow.index];
              if (!key) return null;
              const isSelected = selected.has(key.id);
              const isProbing = probing.has(key.id);
              const isNew = justImported.has(key.id);
              return (
                <div
                  key={key.id}
                  className={cn(
                    COLS,
                    'absolute left-0 top-0 w-full border-b text-xs transition-colors hover:bg-accent/40',
                    isSelected && 'bg-accent/60',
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

                  <span
                    className="truncate font-mono text-2xs"
                    title={key.keyMasked}
                  >
                    {key.keyMasked}
                  </span>

                  {editingLabel === key.id ? (
                    <Input
                      autoFocus
                      defaultValue={key.label}
                      aria-label={`Label for ${key.keyMasked}`}
                      className="h-6 px-1 text-xs"
                      onBlur={(e) => {
                        const next = e.target.value.trim();
                        setEditingLabel(null);
                        if (next !== key.label) {
                          setLabel.mutate(
                            { id: key.id, label: next },
                            {
                              onError: (error: Error) =>
                                toast.error('Could not save label', {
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
                      aria-label={`Edit label for ${key.keyMasked}`}
                      className={cn(
                        'truncate rounded px-1 py-0.5 text-left transition-colors hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        key.label === '' && 'text-muted-foreground',
                      )}
                    >
                      {key.label === '' ? 'add label…' : key.label}
                    </button>
                  )}

                  <span>
                    <StatusBadge
                      status={key.status}
                      cooldownUntil={key.cooldownUntil}
                    />
                  </span>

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
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="cursor-help truncate text-muted-foreground">
                          {key.lastError}
                        </span>
                      </TooltipTrigger>
                      <TooltipContent className="max-w-md">
                        {key.lastError}
                      </TooltipContent>
                    </Tooltip>
                  )}

                  <span className="truncate text-muted-foreground">
                    {formatRelative(key.lastUsedAt)}
                  </span>

                  <span className="tabular text-right text-muted-foreground">
                    {formatNumber(key.totalRequests)}
                  </span>

                  <span
                    className="tabular text-right text-muted-foreground"
                    title={`${formatNumber(key.totalTokens)} tokens`}
                  >
                    {formatCompact(key.totalTokens)}
                  </span>

                  <span className="flex items-center justify-end gap-0.5">
                    <RowAction
                      label={
                        key.status === 'disabled' ? 'Enable key' : 'Disable key'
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
                      label="Probe this key"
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
                      label="Delete key"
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
    </div>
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
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onClick}
          disabled={disabled}
          aria-label={label}
          className={cn(
            'rounded p-1 transition-colors hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40',
            destructive && 'hover:text-destructive',
          )}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

export type { KeyStatus };
