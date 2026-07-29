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
import { OriginTag, OutcomeCell } from '@/components/FailureCell';
import { useLogs } from '@/hooks/useIpc';
import { useNewRequestCount } from '@/hooks/useIpcEvents';
import { cn, formatCompact, formatDateTime } from '@/lib/utils';
import { allowedMethodFor, isKnownEndpoint, KNOWN_ENDPOINTS } from '@/lib/ipc';
import type { ErrorKindFilter, LogsListArgs } from '@/lib/ipc';

const PAGE_SIZE = 50;

const ENDPOINT_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'all', label: 'All endpoints' },
  ...KNOWN_ENDPOINTS.map((e) => ({ value: e, label: e })),
];

/**
 * Filtering by failure kind (§3.2, v3.5). This is the axis that makes "show me
 * only the routing misses" expressible at all: `endpoint` is exact-match, so
 * "any path that is NOT one of our three" has no query form — and isolating
 * those is precisely what a user drowning in 404s needs.
 */
const ERROR_KIND_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'all', label: 'Any outcome' },
  { value: 'success', label: 'Successes only' },
  { value: 'notRouted', label: 'Routing misses' },
  { value: 'upstreamStatus', label: 'Upstream errors' },
  { value: 'noKeys', label: 'No usable key' },
  { value: 'connectFailed', label: 'Upstream unreachable' },
  { value: 'retriesExhausted', label: 'Retries exhausted' },
  { value: 'streamTruncated', label: 'Streams cut off' },
  { value: 'badRequest', label: 'Rejected by proxy' },
];

export function LogsScreen() {
  const [endpoint, setEndpoint] = useState<string>('all');
  const [errorKind, setErrorKind] = useState<string>('all');
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  /**
   * Cursor pagination (§3.2). `cursors` is a stack: index 0 is the first page
   * (no cursor) and each Next pushes the `nextBefore` the server handed back;
   * Prev pops. No random page access, by design — offsets drifted under the
   * user as `request:done` inserted rows at the head.
   */
  const [cursors, setCursors] = useState<Array<string | undefined>>([
    undefined,
  ]);
  const pageIndex = cursors.length - 1;

  const [refreshToken, setRefreshToken] = useState(0);
  const newSinceRefresh = useNewRequestCount(refreshToken);

  const args = useMemo<LogsListArgs>(() => {
    const base: LogsListArgs = { limit: PAGE_SIZE };
    const cursor = cursors[pageIndex];
    if (cursor !== undefined) base.before = cursor;
    if (endpoint !== 'all') base.endpoint = endpoint;
    // 'all' means omit the field entirely; every other value is sent as-is.
    // 'success' is a real wire value standing in for null, because null and
    // absent are indistinguishable once serialised (see ErrorKindFilter).
    if (errorKind !== 'all') {
      base.errorKind = errorKind as ErrorKindFilter;
    }
    if (onlyErrors) base.onlyErrors = true;
    return base;
  }, [cursors, pageIndex, endpoint, errorKind, onlyErrors]);

  const logs = useLogs(args, refreshToken);

  const items = logs.data?.items ?? [];
  const total = logs.data?.total ?? 0;
  const nextBefore = logs.data?.nextBefore ?? null;

  const toggleExpanded = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const resetToFirstPage = () => setCursors([undefined]);

  const refresh = () => {
    resetToFirstPage();
    setRefreshToken((t) => t + 1);
  };

  const rangeStart = pageIndex * PAGE_SIZE + 1;
  const rangeEnd = pageIndex * PAGE_SIZE + items.length;

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b px-3 py-2">
        <Select
          value={endpoint}
          onValueChange={(v) => {
            resetToFirstPage();
            setEndpoint(v);
          }}
        >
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

        <Select
          value={errorKind}
          onValueChange={(v) => {
            resetToFirstPage();
            setErrorKind(v);
          }}
        >
          <SelectTrigger className="w-48" aria-label="Filter by outcome">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ERROR_KIND_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <div className="flex items-center gap-2">
          <Switch
            id="only-errors"
            checked={onlyErrors}
            onCheckedChange={(v) => {
              resetToFirstPage();
              setOnlyErrors(v);
            }}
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
                <th className="w-16 px-2 py-1.5 text-left font-medium">
                  Status
                </th>
                <th className="w-20 px-2 py-1.5 text-left font-medium">
                  Failure
                </th>
                <th className="px-2 py-1.5 text-left font-medium">Request</th>
                <th className="px-2 py-1.5 text-left font-medium">Model</th>
                <th className="px-2 py-1.5 text-left font-medium">Key</th>
                <th className="px-2 py-1.5 text-right font-medium">Latency</th>
                <th className="px-2 py-1.5 text-right font-medium">Tokens</th>
                <th className="px-2 py-1.5 text-center font-medium">Stream</th>
                <th className="px-2 py-1.5 text-right font-medium">Tried</th>
              </tr>
            </thead>
            <tbody>
              {items.map((log) => {
                const isOpen = expanded.has(log.id);
                // Every row now has timing detail worth expanding.
                const hasDetail = true;
                return (
                  <Fragment key={log.id}>
                    <tr
                      className={cn(
                        'border-b transition-colors hover:bg-accent/40',
                        hasDetail && 'cursor-pointer',
                        isOpen && 'bg-accent/40',
                      )}
                      onClick={() => hasDetail && toggleExpanded(log.id)}
                      data-testid="log-row"
                    >
                      <td className="pl-2">
                        {hasDetail && (
                          <button
                            type="button"
                            aria-label={
                              isOpen ? 'Hide details' : 'Show details'
                            }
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
                        <OutcomeCell log={log} />
                      </td>
                      <td className="px-2 py-1.5">
                        <OriginTag log={log} />
                      </td>
                      {(() => {
                        // For a routing miss, highlight the part that is
                        // actually wrong: usually the path, but for a 405 the
                        // path is fine and the METHOD is the whole diagnosis.
                        const routingMiss = log.errorKind === 'notRouted';
                        const pathKnown = isKnownEndpoint(log.endpoint);
                        const blameMethod = routingMiss && pathKnown;
                        const blamePath = routingMiss && !pathKnown;
                        const bad =
                          'font-medium text-primary underline decoration-dotted underline-offset-2';
                        return (
                          <td
                            className="px-2 py-1.5 font-mono text-2xs"
                            title={
                              routingMiss
                                ? blameMethod
                                  ? `${log.endpoint} only accepts ${allowedMethodFor(log.endpoint) ?? 'another method'} — you sent ${log.method}`
                                  : "Not a route this proxy serves — check your client's base URL"
                                : undefined
                            }
                          >
                            <span
                              className={cn(
                                'mr-1',
                                blameMethod ? bad : 'text-muted-foreground/70',
                              )}
                            >
                              {log.method}
                            </span>
                            <span
                              className={cn(
                                blamePath ? bad : 'text-muted-foreground',
                              )}
                            >
                              {log.endpoint}
                            </span>
                          </td>
                        );
                      })()}
                      <td className="max-w-[14rem] truncate px-2 py-1.5">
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
                          log.attemptedKeyIds.length > 1
                            ? 'text-status-cooling'
                            : 'text-muted-foreground',
                        )}
                      >
                        {log.attemptedKeyIds.length}
                      </td>
                    </tr>
                    {isOpen && (
                      <tr className="border-b bg-destructive/5">
                        <td />
                        <td colSpan={10} className="px-2 py-2">
                          {log.error !== null && (
                            <>
                              <div className="mb-1 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                                Error · {log.origin}
                                {log.errorKind === null
                                  ? ''
                                  : ` · ${log.errorKind}`}
                              </div>
                              <pre className="whitespace-pre-wrap break-words font-mono text-2xs leading-relaxed text-destructive">
                                {log.error}
                              </pre>
                            </>
                          )}
                          <div className="mt-2 flex flex-wrap gap-6">
                            <div>
                              <div className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                                To response head
                              </div>
                              <div className="tabular text-2xs">
                                {log.latencyMs}ms
                              </div>
                            </div>
                            <div>
                              <div className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                                To body finished
                              </div>
                              <div className="tabular text-2xs">
                                {log.totalMs}ms
                                {log.totalMs === log.latencyMs && (
                                  <span className="ml-1 text-muted-foreground">
                                    (identical until stream timing lands)
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>

                          {log.attemptedKeyIds.length > 1 && (
                            <div className="mt-2">
                              <div className="mb-1 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                                Keys tried ({log.attemptedKeyIds.length}, in
                                order)
                              </div>
                              <ol className="space-y-0.5 font-mono text-2xs text-muted-foreground">
                                {log.attemptedKeyIds.map((id, i) => (
                                  <li key={`${id}-${i}`}>
                                    {i + 1}. {id}
                                    {i === log.attemptedKeyIds.length - 1
                                      ? ' (final)'
                                      : ''}
                                  </li>
                                ))}
                              </ol>
                            </div>
                          )}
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

      {/* Cursor pagination */}
      <div className="flex shrink-0 items-center gap-3 border-t px-3 py-1.5">
        <span className="tabular text-xs text-muted-foreground">
          {items.length === 0 ? '0' : `${rangeStart}–${rangeEnd}`} of{' '}
          {total.toLocaleString('en-US')}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <Button
            variant="outline"
            size="xs"
            onClick={() => setCursors((c) => c.slice(0, -1))}
            disabled={pageIndex === 0 || logs.isFetching}
          >
            <ChevronLeft className="h-3 w-3" />
            Prev
          </Button>
          <span className="tabular px-2 text-xs text-muted-foreground">
            page {pageIndex + 1}
          </span>
          <Button
            variant="outline"
            size="xs"
            onClick={() =>
              nextBefore !== null && setCursors((c) => [...c, nextBefore])
            }
            disabled={nextBefore === null || logs.isFetching}
          >
            Next
            <ChevronRight className="h-3 w-3" />
          </Button>
        </div>
      </div>
    </div>
  );
}
