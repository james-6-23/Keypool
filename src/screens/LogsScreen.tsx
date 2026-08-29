import { Fragment, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  RefreshCw,
  ScrollText,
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
import { EmptyState, LoadingState } from '@/components/EmptyState';
import { OriginTag, OutcomeCell } from '@/components/FailureCell';
import { useLogs } from '@/hooks/useIpc';
import { useNewRequestCount } from '@/hooks/useIpcEvents';
import { cn, formatCompact, formatDateTime } from '@/lib/utils';
import { currentLocale, useTranslation } from '@/lib/i18n';
import { allowedMethodFor, isKnownEndpoint, KNOWN_ENDPOINTS } from '@/lib/ipc';
import type { ErrorKindFilter, LogsListArgs } from '@/lib/ipc';

const PAGE_SIZE = 50;

/** Endpoint paths are data, so they are their own label; only "all" is prose. */
const ENDPOINT_VALUES: ReadonlyArray<string> = ['all', ...KNOWN_ENDPOINTS];

/**
 * Filtering by failure kind (§3.2, v3.5). This is the axis that makes "show me
 * only the routing misses" expressible at all: `endpoint` is exact-match, so
 * "any path that is NOT one of our known routes" has no query form — and isolating
 * those is precisely what a user drowning in 404s needs.
 */
/** Values are the wire filter (§3.2 `ErrorKindFilter`); only labels translate. */
const ERROR_KIND_VALUES: ReadonlyArray<string> = [
  'all',
  'success',
  'unauthorized',
  'originBlocked',
  'notRouted',
  'upstreamStatus',
  'noKeys',
  'connectFailed',
  'retriesExhausted',
  'streamTruncated',
  'badRequest',
];

export function LogsScreen() {
  const { t } = useTranslation();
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
      <div className="shrink-0 border-b border-border/50 px-5 pb-3 pt-5">
        <h1 className="page-title">{t('app.nav.logs')}</h1>
        <p className="page-subtitle">
          {t('logs.totalRequests', {
            total: total.toLocaleString(currentLocale()),
          })}
        </p>
      </div>

      <div className="toolbar gap-3">
        <Select
          value={endpoint}
          onValueChange={(v) => {
            resetToFirstPage();
            setEndpoint(v);
          }}
        >
          <SelectTrigger
            className="w-52 rounded-full border-border/60 bg-card shadow-none"
            aria-label={t('logs.filterEndpointAria')}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ENDPOINT_VALUES.map((value) => (
              <SelectItem key={value} value={value}>
                <span className="font-mono text-xs">
                  {value === 'all' ? t('logs.allEndpoints') : value}
                </span>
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
          <SelectTrigger
            className="w-48 rounded-full border-border/60 bg-card shadow-none"
            aria-label={t('logs.filterOutcomeAria')}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ERROR_KIND_VALUES.map((value) => (
              <SelectItem key={value} value={value}>
                {t(`logs.outcome.${value}`)}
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
          <Label htmlFor="only-errors" className="cursor-pointer text-[12px]">
            {t('logs.errorsOnly')}
          </Label>
        </div>

        <div className="ml-auto flex items-center gap-2">
          {newSinceRefresh > 0 && (
            <button
              type="button"
              onClick={refresh}
              className="rounded-full border border-status-active/30 bg-status-active/10 px-2.5 py-1 text-2xs font-medium text-status-active transition-colors hover:bg-status-active/18"
            >
              {t('logs.newSince', { count: newSinceRefresh })}
            </button>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="rounded-full"
            onClick={refresh}
            aria-label={t('logs.refreshAria')}
          >
            <RefreshCw
              className={cn('h-3.5 w-3.5', logs.isFetching && 'animate-spin')}
            />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {logs.isLoading ? (
          <LoadingState label={t('logs.loading')} />
        ) : items.length === 0 ? (
          <EmptyState
            icon={<ScrollText className="h-5 w-5" strokeWidth={1.75} />}
            title={t('logs.empty')}
            description={t('logs.emptyHint')}
          />
        ) : (
          <table className="w-full text-[12.5px]">
            <thead className="table-head sticky top-0 z-10 border-b border-border/50 bg-background/90 backdrop-blur-md">
              <tr>
                <th className="w-8" />
                <th className="px-2 py-2.5 text-left font-semibold">
                  {t('logs.col.time')}
                </th>
                <th className="w-16 px-2 py-2.5 text-left font-semibold">
                  {t('logs.col.status')}
                </th>
                <th className="w-20 px-2 py-2.5 text-left font-semibold">
                  {t('logs.col.failure')}
                </th>
                <th className="px-2 py-2.5 text-left font-semibold">
                  {t('logs.col.request')}
                </th>
                <th className="px-2 py-2.5 text-left font-semibold">
                  {t('logs.col.model')}
                </th>
                <th className="px-2 py-2.5 text-left font-semibold">
                  {t('logs.col.key')}
                </th>
                <th className="px-2 py-2.5 text-right font-semibold">
                  {t('logs.col.latency')}
                </th>
                <th className="px-2 py-2.5 text-right font-semibold">
                  {t('logs.col.tokens')}
                </th>
                <th className="px-2 py-2.5 text-center font-semibold">
                  {t('logs.col.stream')}
                </th>
                <th className="px-2 py-2.5 text-right font-semibold">
                  {t('logs.col.tried')}
                </th>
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
                        'border-b border-border/40 transition-colors hover:bg-black/[0.02] dark:hover:bg-white/[0.03]',
                        hasDetail && 'cursor-pointer',
                        isOpen && 'bg-primary/[0.04]',
                      )}
                      onClick={() => hasDetail && toggleExpanded(log.id)}
                      data-testid="log-row"
                    >
                      <td className="pl-2">
                        {hasDetail && (
                          <button
                            type="button"
                            aria-label={
                              isOpen
                                ? t('logs.hideDetails')
                                : t('logs.showDetails')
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
                      <td className="tabular whitespace-nowrap px-2 py-2.5 text-muted-foreground">
                        {formatDateTime(log.ts)}
                      </td>
                      <td className="px-2 py-2.5">
                        <OutcomeCell log={log} />
                      </td>
                      <td className="px-2 py-2.5">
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
                                  ? t('logs.blameMethodTitle', {
                                      path: log.endpoint,
                                      allowed:
                                        allowedMethodFor(log.endpoint) ??
                                        t('logs.anotherMethod'),
                                      sent: log.method,
                                    })
                                  : t('logs.blamePathTitle')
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
                                {t('logs.detail.error')} · {log.origin}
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
                                {t('logs.detail.toHead')}
                              </div>
                              <div className="tabular text-2xs">
                                {log.latencyMs}ms
                              </div>
                            </div>
                            <div>
                              <div className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                                {t('logs.detail.toBody')}
                              </div>
                              <div className="tabular text-2xs">
                                {log.totalMs}ms
                                {log.totalMs === log.latencyMs && (
                                  <span className="ml-1 text-muted-foreground">
                                    {t('logs.detail.identical')}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>

                          {log.attemptedKeyIds.length > 1 && (
                            <div className="mt-2">
                              <div className="mb-1 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                                {t('logs.detail.keysTried', {
                                  count: log.attemptedKeyIds.length,
                                })}
                              </div>
                              <ol className="space-y-0.5 font-mono text-2xs text-muted-foreground">
                                {log.attemptedKeyIds.map((id, i) => (
                                  <li key={`${id}-${i}`}>
                                    {i + 1}. {id}
                                    {i === log.attemptedKeyIds.length - 1
                                      ? t('logs.detail.final')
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
      <div className="flex shrink-0 items-center gap-3 border-t border-border/50 px-4 py-2">
        <span className="tabular text-[12px] text-muted-foreground">
          {t('logs.range', {
            range: items.length === 0 ? '0' : `${rangeStart}–${rangeEnd}`,
            total: total.toLocaleString(currentLocale()),
          })}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <Button
            variant="outline"
            size="xs"
            onClick={() => setCursors((c) => c.slice(0, -1))}
            disabled={pageIndex === 0 || logs.isFetching}
          >
            <ChevronLeft className="h-3 w-3" />
            {t('logs.prev')}
          </Button>
          <span className="tabular px-2 text-xs text-muted-foreground">
            {t('logs.page', { page: pageIndex + 1 })}
          </span>
          <Button
            variant="outline"
            size="xs"
            onClick={() =>
              nextBefore !== null && setCursors((c) => [...c, nextBefore])
            }
            disabled={nextBefore === null || logs.isFetching}
          >
            {t('logs.next')}
            <ChevronRight className="h-3 w-3" />
          </Button>
        </div>
      </div>
    </div>
  );
}
