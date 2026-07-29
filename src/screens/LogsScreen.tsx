import { Fragment, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { StatusCode } from '@/components/StatusCode';
import { useLogs } from '@/hooks/useIpc';
import { useNewRequestCount } from '@/hooks/useIpcEvents';
import { cn, formatCompact, formatDateTime } from '@/lib/utils';
import type { Endpoint, LogsListArgs } from '@/lib/ipc';

const PAGE_SIZE = 50;

const ENDPOINT_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'all', label: 'All endpoints' },
  { value: '/v1/chat/completions', label: '/v1/chat/completions' },
  { value: '/v1/messages', label: '/v1/messages' },
  { value: '/v1/models', label: '/v1/models' },
];

export function LogsScreen() {
  const [page, setPage] = useState(0);
  const [endpoint, setEndpoint] = useState<string>('all');
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  /**
   * `logs_list` paginates by offset and new rows arrive at the head, so a live
   * list would shift every page under the user. Instead the query is pinned to
   * a token that only changes on an explicit refresh, and incoming
   * `request:done` events are surfaced as a "N new" bar.
   */
  const [refreshToken, setRefreshToken] = useState(0);
  const newSinceRefresh = useNewRequestCount(refreshToken);

  const args = useMemo<LogsListArgs>(() => {
    const base: LogsListArgs = {
      limit: PAGE_SIZE,
      offset: page * PAGE_SIZE,
    };
    if (endpoint !== 'all') base.endpoint = endpoint as Endpoint;
    if (onlyErrors) base.onlyErrors = true;
    return base;
  }, [page, endpoint, onlyErrors]);

  const logs = useLogs(args, refreshToken);

  const items = logs.data?.items ?? [];
  const total = logs.data?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const toggleExpanded = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const refresh = () => {
    setPage(0);
    setRefreshToken((t) => t + 1);
  };

  const resetPage =
    <T,>(setter: (v: T) => void) =>
    (value: T) => {
      setPage(0);
      setter(value);
    };

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b px-3 py-2">
        <Select value={endpoint} onValueChange={resetPage(setEndpoint)}>
          <SelectTrigger className="w-52" aria-label="Filter by endpoint">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ENDPOINT_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                <span className="font-mono text-xs">{option.label}</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <div className="flex items-center gap-2">
          <Switch
            id="only-errors"
            checked={onlyErrors}
            onCheckedChange={resetPage(setOnlyErrors)}
          />
          <Label htmlFor="only-errors" className="cursor-pointer text-xs">
            Errors only
          </Label>
        </div>

        <span className="tabular text-xs text-muted-foreground">
          {total.toLocaleString('en-US')} requests
        </span>

        <div className="ml-auto flex items-center gap-2">
          {newSinceRefresh > 0 && (
            <button
              type="button"
              onClick={refresh}
              className="rounded-full border border-status-active/40 bg-status-active/10 px-2.5 py-1 text-2xs font-medium text-status-active transition-colors hover:bg-status-active/20"
            >
              {newSinceRefresh} new — refresh
            </button>
          )}
          <Button
            variant="ghost"
            size="icon"
            onClick={refresh}
            aria-label="Refresh"
          >
            <RefreshCw
              className={cn('h-3.5 w-3.5', logs.isFetching && 'animate-spin')}
            />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {logs.isLoading ? (
          <div className="flex items-center justify-center gap-2 p-8 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading logs…
          </div>
        ) : items.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted-foreground">
            No requests match these filters.
          </div>
        ) : (
          <table className="w-full text-xs">
            <thead className="sticky top-0 z-10 bg-muted/95 text-2xs uppercase tracking-wide text-muted-foreground backdrop-blur">
              <tr className="border-b">
                <th className="w-8" />
                <th className="px-2 py-1.5 text-left font-medium">Time</th>
                <th className="w-14 px-2 py-1.5 text-left font-medium">Code</th>
                <th className="px-2 py-1.5 text-left font-medium">Endpoint</th>
                <th className="px-2 py-1.5 text-left font-medium">Model</th>
                <th className="px-2 py-1.5 text-left font-medium">Key</th>
                <th className="px-2 py-1.5 text-right font-medium">Latency</th>
                <th className="px-2 py-1.5 text-right font-medium">Tokens</th>
                <th className="px-2 py-1.5 text-center font-medium">Stream</th>
                <th className="px-2 py-1.5 text-right font-medium">Retries</th>
              </tr>
            </thead>
            <tbody>
              {items.map((log) => {
                const isOpen = expanded.has(log.id);
                const hasDetail = log.error !== null;
                return (
                  <Fragment key={log.id}>
                    <tr
                      className={cn(
                        'border-b transition-colors hover:bg-accent/40',
                        hasDetail && 'cursor-pointer',
                        isOpen && 'bg-accent/40',
                      )}
                      onClick={() => hasDetail && toggleExpanded(log.id)}
                    >
                      <td className="pl-2">
                        {hasDetail && (
                          <button
                            type="button"
                            aria-label={isOpen ? 'Hide error' : 'Show error'}
                            aria-expanded={isOpen}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleExpanded(log.id);
                            }}
                            className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                          >
                            {isOpen ? (
                              <ChevronUp className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronDown className="h-3.5 w-3.5" />
                            )}
                          </button>
                        )}
                      </td>
                      <td className="tabular whitespace-nowrap px-2 py-1.5 text-muted-foreground">
                        {formatDateTime(log.ts)}
                      </td>
                      <td className="px-2 py-1.5">
                        <StatusCode code={log.statusCode} />
                      </td>
                      <td className="px-2 py-1.5 font-mono text-2xs text-muted-foreground">
                        {log.endpoint}
                      </td>
                      <td className="max-w-[16rem] truncate px-2 py-1.5">
                        {log.model ?? (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="px-2 py-1.5 font-mono text-2xs text-muted-foreground">
                        {log.keyMasked ?? '—'}
                      </td>
                      <td className="tabular px-2 py-1.5 text-right text-muted-foreground">
                        {log.latencyMs}ms
                      </td>
                      <td
                        className="tabular px-2 py-1.5 text-right text-muted-foreground"
                        title={
                          log.promptTokens === null
                            ? undefined
                            : `${log.promptTokens} prompt + ${log.completionTokens ?? 0} completion`
                        }
                      >
                        {log.promptTokens === null &&
                        log.completionTokens === null
                          ? '—'
                          : formatCompact(
                              (log.promptTokens ?? 0) +
                                (log.completionTokens ?? 0),
                            )}
                      </td>
                      <td className="px-2 py-1.5 text-center text-muted-foreground">
                        {log.streamed ? '·' : ''}
                      </td>
                      <td
                        className={cn(
                          'tabular px-2 py-1.5 text-right',
                          log.retryCount > 0
                            ? 'text-status-cooling'
                            : 'text-muted-foreground',
                        )}
                      >
                        {log.retryCount}
                      </td>
                    </tr>
                    {isOpen && log.error !== null && (
                      <tr className="border-b bg-destructive/5">
                        <td />
                        <td colSpan={9} className="px-2 py-2">
                          <div className="mb-1 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                            Error
                          </div>
                          <pre className="whitespace-pre-wrap break-words font-mono text-2xs leading-relaxed text-destructive">
                            {log.error}
                          </pre>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Pagination */}
      <div className="flex shrink-0 items-center gap-3 border-t px-3 py-1.5">
        <span className="tabular text-xs text-muted-foreground">
          {total === 0
            ? '0'
            : `${page * PAGE_SIZE + 1}–${Math.min((page + 1) * PAGE_SIZE, total)}`}{' '}
          of {total.toLocaleString('en-US')}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <Button
            variant="outline"
            size="xs"
            onClick={() => setPage((p) => Math.max(0, p - 1))}
            disabled={page === 0 || logs.isFetching}
          >
            <ChevronLeft className="h-3 w-3" />
            Prev
          </Button>
          <span className="tabular px-2 text-xs text-muted-foreground">
            {page + 1} / {pageCount}
          </span>
          <Button
            variant="outline"
            size="xs"
            onClick={() => setPage((p) => p + 1)}
            disabled={page + 1 >= pageCount || logs.isFetching}
          >
            Next
            <ChevronRight className="h-3 w-3" />
          </Button>
        </div>
      </div>
    </div>
  );
}
