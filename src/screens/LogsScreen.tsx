import { Fragment, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Radio,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { EmptyState } from '@/components/EmptyState';
import { OutcomeCell } from '@/components/FailureCell';
import { PoolIcon } from '@/components/PoolIcon';
import { TableSkeleton } from '@/components/Skeleton';
import { useKeys, useLogs, usePools } from '@/hooks/useIpc';
import { useNewRequestCount } from '@/hooks/useIpcEvents';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import {
  KNOWN_ENDPOINTS,
  customProviderId,
  isCustomProvider,
  type ErrorKindFilter,
  type LogsListArgs,
} from '@/lib/ipc';
import { customPoolEndpoints, findCustomPool } from '@/lib/providers';
import type { KeyProviderFilter } from '@/lib/keyListView';
import { useTranslation } from '@/lib/i18n';
import { useWorkbench } from '@/stores/workbenchStore';
import { cn, formatClock, formatDateTime, formatNumber } from '@/lib/utils';

const PAGE_SIZE = 50;

const ERROR_KIND_OPTIONS: readonly ErrorKindFilter[] = [
  'success',
  'upstreamStatus',
  'noKeys',
  'retriesExhausted',
  'connectFailed',
  'streamTruncated',
  'notRouted',
  'unauthorized',
  'originBlocked',
  'badRequest',
];

export function LogsScreen() {
  const { t } = useTranslation();
  const wb = useWorkbench('logsFilter', 'providerScope');
  const keysQuery = useKeys();
  const poolsQuery = usePools();
  const customPools = poolsQuery.data ?? [];

  const { logsFilter, setLogsFilter, providerScope } = wb;
  // The input shows every keystroke; the query (and cursor reset) only sees
  // the search once typing pauses.
  const search = useDebouncedValue(logsFilter.search.trim(), 250);

  const [cursorStack, setCursorStack] = useState<Array<string | undefined>>([
    undefined,
  ]);
  const [refreshToken, setRefreshToken] = useState(0);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  // Reset cursor whenever any filter dimension changes.
  useEffect(() => {
    setCursorStack([undefined]);
    setExpandedId(null);
  }, [
    providerScope,
    logsFilter.endpoint,
    logsFilter.errorKind,
    logsFilter.onlyErrors,
    logsFilter.keyId,
    logsFilter.model,
    search,
  ]);

  const currentBefore = cursorStack[cursorStack.length - 1];
  const pageNumber = cursorStack.length;

  const queryArgs = useMemo<LogsListArgs>(() => {
    const args: LogsListArgs = {
      limit: PAGE_SIZE,
    };
    if (currentBefore !== undefined) args.before = currentBefore;
    if (providerScope !== 'all') args.provider = providerScope;
    if (logsFilter.endpoint !== 'all') args.endpoint = logsFilter.endpoint;
    if (logsFilter.errorKind !== 'all') args.errorKind = logsFilter.errorKind;
    if (logsFilter.onlyErrors) args.onlyErrors = true;
    if (logsFilter.keyId) args.keyId = logsFilter.keyId;
    if (logsFilter.model) args.model = logsFilter.model;
    if (search) args.search = search;
    return args;
  }, [
    currentBefore,
    providerScope,
    logsFilter.endpoint,
    logsFilter.errorKind,
    logsFilter.onlyErrors,
    logsFilter.keyId,
    logsFilter.model,
    search,
  ]);

  const logsQuery = useLogs(queryArgs, refreshToken);
  const totalPages = Math.max(
    1,
    Math.ceil((logsQuery.data?.total ?? 0) / PAGE_SIZE),
  );
  const newCount = useNewRequestCount(refreshToken);

  const keyById = useMemo(
    () => new Map((keysQuery.data ?? []).map((k) => [k.id, k])),
    [keysQuery.data],
  );

  const endpointOptions = useMemo<string[]>(() => {
    if (providerScope === 'all') {
      return [
        ...KNOWN_ENDPOINTS,
        ...customPools.flatMap((pool) => customPoolEndpoints(pool)),
      ];
    }
    if (isCustomProvider(providerScope)) {
      const pool = findCustomPool(providerScope, customPools);
      return pool ? customPoolEndpoints(pool) : [];
    }
    return KNOWN_ENDPOINTS.filter((ep) =>
      providerScope === 'deepSeek'
        ? ep.startsWith('/deepseek/')
        : ep.startsWith('/v1/'),
    );
  }, [providerScope, customPools]);

  const refresh = () => {
    setCursorStack([undefined]);
    setRefreshToken((n) => n + 1);
  };

  const activeKeyObj = logsFilter.keyId
    ? keyById.get(logsFilter.keyId)
    : undefined;

  return (
    <div className="flex h-full flex-col overflow-hidden px-4 pb-3 pt-1">
      <div className="surface-card flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl">
      {/* Toolbar */}
      <div className="toolbar gap-2 px-4 py-2.5">
        <div className="relative min-w-[12rem] max-w-[20rem] flex-1">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            value={logsFilter.search}
            onChange={(e) =>
              setLogsFilter((prev) => ({ ...prev, search: e.target.value }))
            }
            placeholder={t('workbench.logs.searchPlaceholder')}
            className="h-8 pl-8 text-[12px]"
          />
        </div>

        <Select
          value={providerScope}
          onValueChange={(value) => {
            wb.setProviderScope(value as KeyProviderFilter);
            setLogsFilter((prev) => ({ ...prev, endpoint: 'all' }));
          }}
        >
          <SelectTrigger
            aria-label={t('workbench.scope.aria')}
            className="h-8 w-[10rem] text-[12px]"
          >
            <SelectValue placeholder={t('workbench.scope.all')} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t('workbench.scope.all')}</SelectItem>
            <SelectItem value="openRouter">
              <span className="inline-flex items-center gap-1.5">
                <PoolIcon provider="openRouter" size={13} />
                <span>{t('providers.openRouter')}</span>
              </span>
            </SelectItem>
            <SelectItem value="deepSeek">
              <span className="inline-flex items-center gap-1.5">
                <PoolIcon provider="deepSeek" size={13} />
                <span>{t('providers.deepSeek')}</span>
              </span>
            </SelectItem>
            {customPools.map((pool) => (
              <SelectItem key={pool.slug} value={customProviderId(pool.slug)}>
                <span className="inline-flex items-center gap-1.5">
                  <PoolIcon pool={pool} size={13} />
                  <span className="truncate">{pool.displayName}</span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select
          value={logsFilter.endpoint}
          onValueChange={(value) =>
            setLogsFilter((prev) => ({ ...prev, endpoint: value }))
          }
        >
          <SelectTrigger className="h-8 w-[12.5rem] text-[12px]">
            <SelectValue placeholder={t('logs.filter.allEndpoints')} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t('logs.filter.allEndpoints')}</SelectItem>
            {endpointOptions.map((ep) => (
              <SelectItem key={ep} value={ep} className="font-mono text-[11.5px]">
                {ep}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select
          value={logsFilter.errorKind}
          onValueChange={(value) => {
            const nextKind = value as ErrorKindFilter | 'all';
            setLogsFilter((prev) => ({
              ...prev,
              errorKind: nextKind,
              // Mutually exclusive with `success` to prevent impossible 0-row state.
              onlyErrors: nextKind === 'success' ? false : prev.onlyErrors,
            }));
          }}
        >
          <SelectTrigger className="h-8 w-[10.5rem] text-[12px]">
            <SelectValue placeholder={t('logs.filter.allOutcomes')} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t('logs.filter.allOutcomes')}</SelectItem>
            {ERROR_KIND_OPTIONS.map((kind) => (
              <SelectItem key={kind} value={kind}>
                {kind === 'success'
                  ? t('logs.filter.success')
                  : t(`failure.${kind}.label`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <label className="glass-pill flex cursor-pointer items-center gap-2 rounded-full px-3 py-1 text-[12px]">
          <Switch
            checked={logsFilter.onlyErrors}
            onCheckedChange={(checked) =>
              setLogsFilter((prev) => ({
                ...prev,
                onlyErrors: checked,
                errorKind:
                  checked && prev.errorKind === 'success'
                    ? 'all'
                    : prev.errorKind,
              }))
            }
          />
          <span>{t('logs.filter.onlyErrors')}</span>
        </label>

        <div className="ml-auto flex items-center gap-2">
          {newCount > 0 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={refresh}
              className="h-7 gap-1.5 border-status-active/40 bg-status-active/10 text-[11.5px] text-status-active hover:bg-status-active/15"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-status-active" />
              <span>{t('logs.newCount', { count: newCount })}</span>
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={refresh}
            className="h-8 gap-1.5 text-[12px]"
          >
            <RefreshCw
              className={cn(
                'h-3.5 w-3.5',
                logsQuery.isFetching && 'animate-spin',
              )}
              aria-hidden
            />
            <span className="workbench-label-wide">{t('common.refresh')}</span>
          </Button>
        </div>
      </div>

      {/* Active cross-link filter chips (Key / Model) */}
      {(logsFilter.keyId || logsFilter.model) && (
        <div className="flex flex-wrap items-center gap-2 border-b border-border/60 bg-muted/30 px-5 py-1.5 text-[11.5px]">
          {logsFilter.keyId && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-0.5 font-medium text-primary">
              <span>
                {t('workbench.logs.filteredByKey', {
                  label:
                    activeKeyObj?.label ||
                    activeKeyObj?.keyMasked ||
                    logsFilter.keyId,
                })}
              </span>
              <button
                type="button"
                aria-label={t('workbench.logs.clearChip')}
                onClick={() =>
                  setLogsFilter((prev) => ({ ...prev, keyId: null }))
                }
                className="rounded-full hover:bg-primary/20"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          )}
          {logsFilter.model && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-0.5 font-mono text-primary">
              <span>
                {t('workbench.logs.filteredByModel', {
                  model: logsFilter.model,
                })}
              </span>
              <button
                type="button"
                aria-label={t('workbench.logs.clearChip')}
                onClick={() =>
                  setLogsFilter((prev) => ({ ...prev, model: null }))
                }
                className="rounded-full hover:bg-primary/20"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          )}
        </div>
      )}

      {/* Main table region */}
      <div className="min-h-0 flex-1 overflow-auto">
        {logsQuery.isLoading ? (
          <div className="p-5">
            <TableSkeleton label={t('logs.loading')} rows={10} />
          </div>
        ) : logsQuery.isError ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <AlertCircle className="h-7 w-7 text-status-dead" aria-hidden />
            <div className="text-[13px] font-medium">
              {t('workbench.logs.loadError')}
            </div>
            <p className="max-w-md text-[12px] text-muted-foreground">
              {logsQuery.error.message}
            </p>
            <Button type="button" size="sm" variant="outline" onClick={refresh}>
              {t('workbench.logs.retryLoad')}
            </Button>
          </div>
        ) : (logsQuery.data?.items.length ?? 0) === 0 ? (
          <EmptyState
            title={t('logs.empty.title')}
            description={t('logs.empty.desc')}
          />
        ) : (
          <table className="w-full min-w-[820px] border-collapse text-[12px]">
            <thead className="surface-glass sticky top-0 z-10 border-b border-border/50">
              <tr className="table-head text-left">
                <th className="w-8 px-3 py-2" />
                <th className="px-3 py-2">{t('logs.col.time')}</th>
                <th className="px-3 py-2">{t('logs.col.endpoint')}</th>
                <th className="px-3 py-2">{t('logs.col.model')}</th>
                <th className="px-3 py-2">{t('logs.col.key')}</th>
                <th className="px-3 py-2">{t('logs.col.outcome')}</th>
                <th className="px-3 py-2 text-center">SSE</th>
                <th className="px-3 py-2 text-right">
                  {t('workbench.logs.tokens')}
                </th>
                <th className="px-4 py-2 text-right">
                  {t('logs.col.latency')}
                </th>
              </tr>
            </thead>
            <tbody>
              {logsQuery.data!.items.map((log) => {
                const expanded = expandedId === log.id;
                const tokens =
                  log.promptTokens !== null || log.completionTokens !== null
                    ? (log.promptTokens ?? 0) + (log.completionTokens ?? 0)
                    : null;
                const keyMeta = log.keyId ? keyById.get(log.keyId) : undefined;
                const failed = log.errorKind !== null;
                return (
                  <Fragment key={log.id}>
                    <tr
                      className={cn(
                        'inset-row row-hover cursor-pointer',
                        failed &&
                          (log.clientStatus >= 500
                            ? 'bg-status-dead/[0.035]'
                            : 'bg-status-cooling/[0.03]'),
                        expanded && 'bg-foreground/[0.03]',
                      )}
                      onClick={() =>
                        setExpandedId((prev) =>
                          prev === log.id ? null : log.id,
                        )
                      }
                    >
                      <td className="relative px-3 py-2 text-muted-foreground">
                        {failed && (
                          <span
                            aria-hidden
                            className={cn(
                              'absolute inset-y-1.5 left-0 w-[2px] rounded-full',
                              log.clientStatus >= 500
                                ? 'bg-status-dead/80'
                                : 'bg-status-cooling/80',
                            )}
                          />
                        )}
                        {expanded ? (
                          <ChevronDown className="h-3.5 w-3.5" aria-hidden />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5" aria-hidden />
                        )}
                      </td>
                      <td
                        className="tabular whitespace-nowrap px-3 py-2 text-muted-foreground"
                        title={formatDateTime(log.ts)}
                      >
                        {formatClock(log.ts)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 font-mono text-[11.5px]">
                        <span className="mr-1.5 text-[10.5px] text-muted-foreground">
                          {log.method}
                        </span>
                        {log.endpoint}
                      </td>
                      <td className="max-w-[14rem] truncate px-3 py-2 font-mono text-[11.5px]">
                        {log.model ?? '—'}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 font-mono text-[11.5px]">
                        {log.keyId ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              wb.openKeyInspector(log.keyId!);
                            }}
                            className="text-left text-foreground/85 hover:text-primary hover:underline"
                          >
                            {keyMeta?.label || log.keyMasked || '—'}
                          </button>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        <OutcomeCell log={log} />
                      </td>
                      <td className="px-3 py-2 text-center">
                        {log.streamed ? (
                          <span
                            title={t('workbench.logs.streamActive')}
                            aria-label={t('workbench.logs.streamActive')}
                            className="inline-flex items-center justify-center text-muted-foreground/80"
                          >
                            <Radio className="h-3.5 w-3.5" />
                          </span>
                        ) : (
                          <span
                            title={t('workbench.logs.nonStream')}
                            className="text-muted-foreground/40"
                          >
                            —
                          </span>
                        )}
                      </td>
                      <td className="tabular whitespace-nowrap px-3 py-2 text-right text-muted-foreground">
                        {tokens !== null ? formatNumber(tokens) : '—'}
                      </td>
                      <td className="tabular whitespace-nowrap px-4 py-2 text-right text-muted-foreground">
                        {log.streamed && log.totalMs > log.latencyMs
                          ? `${log.latencyMs} / ${log.totalMs} ms`
                          : `${log.latencyMs} ms`}
                      </td>
                    </tr>

                    {expanded && (
                      <tr className="border-b border-border/60 bg-muted/25">
                        <td colSpan={9} className="px-6 py-3.5">
                          <div className="grid gap-3 text-[12px] md:grid-cols-2">
                            <div className="space-y-1.5">
                              <div className="text-[11px] font-medium text-muted-foreground">
                                {log.origin === 'proxy'
                                  ? t('workbench.logs.originProxy')
                                  : t('workbench.logs.originUpstream')}{' '}
                                ·{' '}
                                {log.errorKind
                                  ? t(`failure.${log.errorKind}.label`)
                                  : t('logs.filter.success')}{' '}
                                · {formatDateTime(log.ts)}
                              </div>
                              <div className="tabular flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
                                <span>
                                  TTFB: <strong className="text-foreground">{log.latencyMs} ms</strong>
                                </span>
                                <span>
                                  Total: <strong className="text-foreground">{log.totalMs} ms</strong>
                                </span>
                                <span>
                                  Input:{' '}
                                  <strong className="text-foreground">
                                    {log.promptTokens !== null
                                      ? formatNumber(log.promptTokens)
                                      : '—'}
                                  </strong>
                                </span>
                                <span>
                                  Output:{' '}
                                  <strong className="text-foreground">
                                    {log.completionTokens !== null
                                      ? formatNumber(log.completionTokens)
                                      : '—'}
                                  </strong>
                                </span>
                              </div>
                            </div>

                            {/* Resolved retry chain (clickable masked keys instead of raw UUIDs) */}
                            {log.attemptedKeyIds.length > 0 && (
                              <div className="space-y-1">
                                <div className="text-[11px] font-medium text-muted-foreground">
                                  {t('logs.detail.attemptedKeys')} ({log.attemptedKeyIds.length})
                                </div>
                                <div className="flex flex-wrap gap-1.5">
                                  {log.attemptedKeyIds.map((kid, idx) => {
                                    const meta = keyById.get(kid);
                                    return (
                                      <button
                                        key={`${kid}-${idx}`}
                                        type="button"
                                        onClick={() => wb.openKeyInspector(kid)}
                                        className="code-chip inline-flex items-center gap-1 text-[11px] transition-colors hover:border-primary/50 hover:text-primary"
                                      >
                                        <span className="text-muted-foreground">
                                          #{idx + 1}
                                        </span>
                                        <span>
                                          {meta
                                            ? meta.label
                                              ? `${meta.label} (${meta.keyMasked})`
                                              : meta.keyMasked
                                            : kid.slice(0, 8)}
                                        </span>
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            )}
                          </div>

                          {log.error && (
                            <pre className="mt-3 max-h-36 overflow-auto rounded-lg border border-status-dead/25 bg-status-dead/[0.06] p-2.5 font-mono text-[11.5px] leading-relaxed text-status-dead whitespace-pre-wrap break-all">
                              {log.error}
                            </pre>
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

      {/* Cursor Pagination Footer */}
      <footer className="flex shrink-0 items-center justify-between border-t border-border/70 bg-background px-5 py-2 text-[12px] text-muted-foreground">
        <span className="tabular">
          {t('logs.pagination.total', {
            count: logsQuery.data?.total ?? 0,
          })}
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1 px-2 text-[12px]"
            disabled={pageNumber <= 1 || logsQuery.isFetching}
            onClick={() =>
              setCursorStack((prev) =>
                prev.length > 1 ? prev.slice(0, -1) : prev,
              )
            }
          >
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden />
            <span>{t('common.prev')}</span>
          </Button>
          <span className="tabular px-2 text-[12px] font-medium text-foreground">
            {pageNumber}
            {totalPages > 1 && (
              <span className="font-normal text-muted-foreground">
                {' '}
                / {totalPages}
              </span>
            )}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1 px-2 text-[12px]"
            disabled={!logsQuery.data?.nextBefore || logsQuery.isFetching}
            onClick={() => {
              const next = logsQuery.data?.nextBefore;
              if (next) setCursorStack((prev) => [...prev, next]);
            }}
          >
            <span>{t('common.next')}</span>
            <ChevronRight className="h-3.5 w-3.5" aria-hidden />
          </Button>
        </div>
      </footer>
      </div>
    </div>
  );
}
