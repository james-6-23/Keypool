import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  Copy,
  Play,
  Radio,
  Square,
  Terminal,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { AnimatedNumber } from '@/components/AnimatedNumber';
import { OutcomeCell } from '@/components/FailureCell';
import { PoolIcon } from '@/components/PoolIcon';
import {
  useKeys,
  usePools,
  useServerStatus,
  useServerToggle,
  useSettings,
  useUsageSummary,
} from '@/hooks/useIpc';
import { completedOnly, type LiveRequest } from '@/hooks/useIpcEvents';
import {
  providerCreditsTotal,
  formatProviderCreditsTotal,
} from '@/lib/credits';
import {
  isClaudeRoutable,
  isUnauthorizedCreditsKey,
  persistedClaudeProbeState,
} from '@/lib/keyHealth';
import { DEFAULT_CLAUDE_PROBE_MODEL } from '@/lib/openRouterModels';
import { useTranslation } from '@/lib/i18n';
import {
  customProviderId,
  isCustomProvider,
  isEndpointForProvider,
  type ApiKey,
  type CustomPool,
  type KeyProvider,
} from '@/lib/ipc';
import {
  buildProxyClientSnippet,
  defaultClientForProvider,
  getProviderDisplayName,
  providerSupportsClient,
} from '@/lib/providers';
import { useLiveFeed } from '@/stores/LiveFeedProvider';
import { useWorkbench } from '@/stores/workbenchStore';
import { QueryErrorState } from '@/components/QueryErrorState';
import {
  cn,
  formatClock,
  formatCompact,
  formatNumber,
  formatUptime,
} from '@/lib/utils';

function PoolCard({
  provider,
  customPool,
  keys,
  probeModel,
  onSelectView,
  onImport,
}: {
  provider: KeyProvider;
  customPool?: CustomPool;
  keys: ApiKey[];
  probeModel: string;
  onSelectView: (
    view: Parameters<ReturnType<typeof useWorkbench>['openKeysWithView']>[0],
  ) => void;
  onImport: () => void;
}) {
  const { t } = useTranslation();
  const active = keys.filter((k) => k.status === 'active').length;
  const cooling = keys.filter((k) => k.status === 'cooling').length;
  const dead = keys.filter((k) => k.status === 'dead').length;
  const disabled = keys.filter((k) => k.status === 'disabled').length;
  const unauthorized = keys.filter(isUnauthorizedCreditsKey).length;
  const total = keys.length;

  const claudeAvail =
    provider === 'openRouter'
      ? keys.filter(
          (k) => persistedClaudeProbeState(k, probeModel) === 'available',
        ).length
      : 0;
  const claudeRoutable =
    provider === 'openRouter'
      ? keys.filter((k) => isClaudeRoutable(k, probeModel)).length
      : 0;

  const balanceTotal = useMemo(
    () => providerCreditsTotal(keys, provider),
    [keys, provider],
  );
  const checkedKeys = useMemo(
    () => keys.filter((k) => k.creditsCheckedAt !== null).length,
    [keys],
  );
  const balanceText = formatProviderCreditsTotal(balanceTotal);

  const pct = (n: number) => (total === 0 ? 0 : (n / total) * 100);

  return (
    <section className="panel flex flex-col">
      <div className="panel-header">
        <div className="flex min-w-0 items-center gap-2">
          <PoolIcon provider={provider} pool={customPool} size={16} />
          <span className="panel-title truncate">
            {customPool ? customPool.displayName : t(`providers.${provider}`)}
          </span>
          <span className="tabular rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
            {total}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {total > 0 && (
            <span className="tabular text-[14px] font-semibold tracking-tight text-foreground">
              {balanceText}
            </span>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-2 text-[11.5px] text-muted-foreground"
            onClick={() => onSelectView('all')}
          >
            <span>{t('app.nav.keys')}</span>
            <ArrowUpRight className="h-3 w-3" aria-hidden />
          </Button>
        </div>
      </div>

      {total === 0 ? (
        // An empty pool has nothing to break down: a row of zeros and an
        // empty bar read as "broken", so offer the next step instead.
        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-4 py-6 text-center">
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-foreground/[0.05] ring-1 ring-border/60">
            <PoolIcon provider={provider} pool={customPool} size={18} />
          </span>
          <div className="space-y-0.5">
            <div className="text-[13px] font-medium text-foreground/90">
              {t('dashboard.pool.emptyTitle')}
            </div>
            <div className="text-[11.5px] text-muted-foreground">
              {t('dashboard.pool.emptyHint')}
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="mt-0.5 h-7 gap-1.5 rounded-full px-3 text-[11.5px]"
            onClick={onImport}
          >
            <Upload className="h-3 w-3" aria-hidden />
            {t('keys.import')}
          </Button>
          {customPool && (
            <code className="code-chip text-[10.5px] text-muted-foreground">
              /p/{customPool.slug}/v1
            </code>
          )}
        </div>
      ) : (
        <div className="space-y-3 p-4">
          {/* Segmented pool health bar */}
          <div
            className="flex h-2 w-full overflow-hidden rounded-full bg-muted"
            aria-hidden
          >
            {active > 0 && (
              <div
                className="bg-status-active transition-all duration-300"
                style={{ width: `${pct(active)}%` }}
              />
            )}
            {cooling > 0 && (
              <div
                className="bg-status-cooling transition-all duration-300"
                style={{ width: `${pct(cooling)}%` }}
              />
            )}
            {dead > 0 && (
              <div
                className="bg-status-dead transition-all duration-300"
                style={{ width: `${pct(dead)}%` }}
              />
            )}
            {disabled > 0 && (
              <div
                className="bg-status-disabled/60 transition-all duration-300"
                style={{ width: `${pct(disabled)}%` }}
              />
            )}
          </div>

          {/* Clickable metric tiles */}
          <div className="grid grid-cols-4 gap-2">
            <button
              type="button"
              onClick={() => onSelectView('active')}
              className="rounded-xl border border-border/50 bg-background/50 px-3 py-2 text-left transition-colors dark:bg-white/[0.03] hover:border-status-active/50 hover:bg-status-active/[0.04]"
            >
              <div className="text-[11px] text-muted-foreground">
                {t('keyStatus.active.label')}
              </div>
              <div className="tabular mt-0.5 text-[16px] font-semibold text-status-active">
                {active}
              </div>
            </button>
            <button
              type="button"
              onClick={() => onSelectView('cooling')}
              className="rounded-xl border border-border/50 bg-background/50 px-3 py-2 text-left transition-colors dark:bg-white/[0.03] hover:border-status-cooling/50 hover:bg-status-cooling/[0.04]"
            >
              <div className="text-[11px] text-muted-foreground">
                {t('keyStatus.cooling.label')}
              </div>
              <div className="tabular mt-0.5 text-[16px] font-semibold text-status-cooling">
                {cooling}
              </div>
            </button>
            <button
              type="button"
              onClick={() => onSelectView('dead')}
              className="rounded-xl border border-border/50 bg-background/50 px-3 py-2 text-left transition-colors dark:bg-white/[0.03] hover:border-status-dead/50 hover:bg-status-dead/[0.04]"
            >
              <div className="text-[11px] text-muted-foreground">
                {t('keyStatus.dead.label')}
              </div>
              <div className="tabular mt-0.5 text-[16px] font-semibold text-status-dead">
                {dead}
              </div>
            </button>
            <button
              type="button"
              onClick={() => onSelectView('disabled')}
              className="rounded-xl border border-border/50 bg-background/50 px-3 py-2 text-left transition-colors dark:bg-white/[0.03] hover:border-border hover:bg-muted/40"
            >
              <div className="text-[11px] text-muted-foreground">
                {t('keyStatus.disabled.label')}
              </div>
              <div className="tabular mt-0.5 text-[16px] font-semibold text-muted-foreground">
                {disabled}
              </div>
            </button>
          </div>

          {/* Provider-specific capability / health footer */}
          <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11.5px]">
            {provider === 'openRouter' ? (
              <>
                <button
                  type="button"
                  onClick={() => onSelectView('claudeRoutable')}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border/50 bg-foreground/[0.035] px-2.5 py-1 text-foreground/90 transition-colors hover:bg-foreground/[0.07]"
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-status-active" />
                  <span>{t('dashboard.pool.claudeRoutable')}</span>
                  <strong className="tabular">{claudeRoutable}</strong>
                </button>
                <button
                  type="button"
                  onClick={() => onSelectView('claudeAvailable')}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border/50 bg-foreground/[0.035] px-2.5 py-1 text-foreground/90 transition-colors hover:bg-foreground/[0.07]"
                >
                  <span>{t('dashboard.pool.claudeAvailable')}</span>
                  <strong className="tabular">{claudeAvail}</strong>
                </button>
              </>
            ) : customPool ? (
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-muted-foreground">
                <code className="code-chip text-[10.5px]">
                  /p/{customPool.slug}/v1
                </code>
                <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10.5px] font-medium text-primary">
                  {t(`pools.protocol.${customPool.protocolPreset}.title`)}
                </span>
              </div>
            ) : (
              <span className="text-muted-foreground">
                {t('dashboard.balances.checkedCount', {
                  checked: checkedKeys,
                  total,
                })}
              </span>
            )}
            {unauthorized > 0 && (
              <button
                type="button"
                onClick={() => onSelectView('creditsRefreshFailed')}
                className="ml-auto inline-flex items-center gap-1 rounded-full border border-status-dead/20 bg-status-dead/10 px-2.5 py-1 font-medium text-status-dead hover:bg-status-dead/20"
              >
                <AlertTriangle className="h-3 w-3" aria-hidden />
                <span>401 · {unauthorized}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

export function DashboardScreen() {
  const { t } = useTranslation();
  const wb = useWorkbench('providerScope');
  const status = useServerStatus();
  const toggleServer = useServerToggle();
  const keys = useKeys();
  const poolsQuery = usePools();
  const customPools = poolsQuery.data ?? [];
  const settings = useSettings();
  const liveFeed = useLiveFeed();

  const [usageAnchor, setUsageAnchor] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setUsageAnchor(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const usageArgs = useMemo(
    () => ({
      rangeFrom: new Date(usageAnchor - 24 * 3600_000).toISOString(),
      rangeTo: new Date(usageAnchor).toISOString(),
      buckets: 24,
      provider: wb.providerScope === 'all' ? undefined : wb.providerScope,
    }),
    [usageAnchor, wb.providerScope],
  );
  const usage24h = useUsageSummary(usageArgs);

  const [connectProvider, setConnectProvider] = useState<KeyProvider>(
    wb.providerScope === 'all' ? 'openRouter' : wb.providerScope,
  );
  const [connectClient, setConnectClient] = useState<'claude' | 'openai'>(
    'claude',
  );
  const [copiedAddr, setCopiedAddr] = useState(false);
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  useEffect(() => {
    if (wb.providerScope !== 'all') {
      setConnectProvider(wb.providerScope);
    }
  }, [wb.providerScope]);

  useEffect(() => {
    if (
      isCustomProvider(connectProvider) &&
      poolsQuery.isSuccess &&
      !customPools.some((p) => customProviderId(p.slug) === connectProvider)
    ) {
      setConnectProvider('openRouter');
      return;
    }
    if (!providerSupportsClient(connectProvider, connectClient, customPools)) {
      setConnectClient(defaultClientForProvider(connectProvider, customPools));
    }
  }, [connectProvider, connectClient, customPools, poolsQuery.isSuccess]);

  const running = status.data?.running ?? false;
  const port = status.data?.port ?? settings.data?.port ?? 3100;
  const proxyUrl = `http://127.0.0.1:${port}`;
  const proxyApiKey = settings.data?.proxyApiKey ?? '';
  const probeModel =
    settings.data?.claudeProbeModel ?? DEFAULT_CLAUDE_PROBE_MODEL;

  const allKeys = keys.data ?? [];
  const openRouterKeys = useMemo(
    () => allKeys.filter((k) => k.provider === 'openRouter'),
    [allKeys],
  );
  const deepSeekKeys = useMemo(
    () => allKeys.filter((k) => k.provider === 'deepSeek'),
    [allKeys],
  );

  const scopedLiveFeed = useMemo<LiveRequest[]>(() => {
    if (wb.providerScope === 'all') return liveFeed;
    const scope = wb.providerScope;
    return liveFeed.filter((item) => {
      const ep =
        item.state === 'inFlight' ? item.started.endpoint : item.log.endpoint;
      return isEndpointForProvider(ep, scope);
    });
  }, [liveFeed, wb.providerScope]);

  const completed = useMemo(
    () => completedOnly(scopedLiveFeed),
    [scopedLiveFeed],
  );
  const avgLatency = useMemo(() => {
    if (completed.length === 0) return null;
    const sum = completed.reduce((acc, r) => acc + r.latencyMs, 0);
    return Math.round(sum / completed.length);
  }, [completed]);

  const snippet = useMemo(
    () =>
      buildProxyClientSnippet(
        connectProvider,
        connectClient,
        port,
        proxyApiKey,
      ),
    [connectProvider, connectClient, port, proxyApiKey],
  );
  const connectProviderLabel = getProviderDisplayName(
    connectProvider,
    customPools,
    t,
  );
  const supportsClaude = providerSupportsClient(
    connectProvider,
    'claude',
    customPools,
  );
  const supportsOpenAi = providerSupportsClient(
    connectProvider,
    'openai',
    customPools,
  );

  const writeClipboard = async (text: string): Promise<boolean> => {
    try {
      if (!navigator.clipboard) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      toast.error(t('dashboard.copyFailed'));
      return false;
    }
  };

  const copyAddress = async () => {
    if (!(await writeClipboard(proxyUrl))) return;
    setCopiedAddr(true);
    window.setTimeout(() => setCopiedAddr(false), 1500);
  };

  const copySnippet = async () => {
    if (!(await writeClipboard(snippet))) return;
    setCopiedSnippet(true);
    toast.success(
      t('workbench.command.copiedSnippet', {
        provider: connectProviderLabel,
        client: connectClient === 'claude' ? 'Claude Code' : 'OpenAI SDK',
      }),
    );
    window.setTimeout(() => setCopiedSnippet(false), 1500);
  };

  const totalReq24h = usage24h.data?.totalRequests ?? 0;
  const totalTok24h = usage24h.data?.totalTokens ?? 0;
  const errRate24h = usage24h.data?.errorRate ?? 0;

  const failedQueries = [status, keys, usage24h].filter((q) => q.isError);
  const retryFailed = () => {
    for (const q of failedQueries) void q.refetch();
  };

  return (
    <div className="page-shell">
      <div className="page-inner">
        {failedQueries.length > 0 && (
          <QueryErrorState
            compact
            error={failedQueries[0]!.error}
            onRetry={retryFailed}
            retrying={failedQueries.some((q) => q.isFetching)}
          />
        )}
        {/* Hero Server Control + 24h Live KPIs */}
        <section className="panel p-4">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <span
                className={cn(
                  'flex h-10 w-10 shrink-0 items-center justify-center rounded-full border',
                  running
                    ? 'border-status-active/30 bg-status-active/10 text-status-active'
                    : 'border-border bg-muted/60 text-muted-foreground',
                )}
              >
                <Radio
                  className={cn('h-5 w-5', running && 'animate-pulse')}
                  aria-hidden
                />
              </span>
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-[14px] font-semibold tracking-tight">
                    {running
                      ? t('dashboard.server.running')
                      : t('dashboard.server.stopped')}
                  </span>
                  {running && status.data && (
                    <span className="tabular text-[11.5px] text-muted-foreground">
                      {formatUptime(status.data.uptimeSecs)}
                    </span>
                  )}
                </div>
                <div className="mt-1 flex items-center gap-1.5">
                  <code className="code-chip text-[11.5px]">{proxyUrl}</code>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6"
                    onClick={copyAddress}
                    aria-label={t('common.copy')}
                  >
                    {copiedAddr ? (
                      <Check className="h-3 w-3 text-status-active" />
                    ) : (
                      <Copy className="h-3 w-3 text-muted-foreground" />
                    )}
                  </Button>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-5">
              <dl className="flex items-center gap-5 text-[12px]">
                <div>
                  <dt className="text-[11px] text-muted-foreground">
                    {t('dashboard.stats.requests24h')}
                  </dt>
                  <dd className="tabular text-[16px] font-semibold">
                    <AnimatedNumber value={totalReq24h} />
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-muted-foreground">
                    {t('usage.kpi.tokens')}
                  </dt>
                  <dd className="tabular text-[16px] font-semibold">
                    {formatCompact(totalTok24h)}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-muted-foreground">
                    {t('dashboard.stats.errorRate')}
                  </dt>
                  <dd
                    className={cn(
                      'tabular text-[16px] font-semibold',
                      errRate24h > 0.1
                        ? 'text-status-dead'
                        : errRate24h > 0.02
                          ? 'text-status-cooling'
                          : 'text-foreground',
                    )}
                  >
                    {(errRate24h * 100).toFixed(1)}%
                  </dd>
                </div>
                <div className="workbench-hide-narrow flex-col">
                  <dt className="text-[11px] text-muted-foreground">
                    {t('dashboard.stats.avgLatency')}
                  </dt>
                  <dd className="tabular text-[16px] font-semibold">
                    {avgLatency !== null ? `${avgLatency} ms` : '—'}
                  </dd>
                </div>
              </dl>

              <Button
                type="button"
                variant={running ? 'outline' : 'default'}
                size="sm"
                disabled={toggleServer.isPending}
                onClick={() => toggleServer.mutate(!running)}
                className="gap-1.5"
              >
                {running ? (
                  <>
                    <Square className="h-3 w-3 fill-current" aria-hidden />
                    <span>{t('dashboard.server.stop')}</span>
                  </>
                ) : (
                  <>
                    <Play className="h-3 w-3 fill-current" aria-hidden />
                    <span>{t('dashboard.server.start')}</span>
                  </>
                )}
              </Button>
            </div>
          </div>

          {status.data?.lastError && (
            <div
              role="alert"
              className="mt-3 flex items-center gap-2 rounded-lg border border-status-dead/30 bg-status-dead/10 px-3 py-2 text-[12px] text-status-dead"
            >
              <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
              <span>{status.data.lastError}</span>
            </div>
          )}
        </section>

        {/* Dual-Pool Health Comparison (strictly isolated by provider) */}
        <div
          className={cn(
            'grid gap-4',
            wb.providerScope === 'all'
              ? 'grid-cols-1 lg:grid-cols-2'
              : 'grid-cols-1',
          )}
        >
          {(wb.providerScope === 'all' ||
            wb.providerScope === 'openRouter') && (
            <PoolCard
              provider="openRouter"
              keys={openRouterKeys}
              probeModel={probeModel}
              onSelectView={(view) => wb.openKeysWithView(view, 'openRouter')}
              onImport={() => wb.openImportDialog('openRouter')}
            />
          )}
          {(wb.providerScope === 'all' || wb.providerScope === 'deepSeek') && (
            <PoolCard
              provider="deepSeek"
              keys={deepSeekKeys}
              probeModel={probeModel}
              onSelectView={(view) => wb.openKeysWithView(view, 'deepSeek')}
              onImport={() => wb.openImportDialog('deepSeek')}
            />
          )}
          {customPools
            .filter(
              (pool) =>
                wb.providerScope === 'all' ||
                wb.providerScope === customProviderId(pool.slug),
            )
            .map((pool) => {
              const pid = customProviderId(pool.slug);
              return (
                <PoolCard
                  key={pool.slug}
                  provider={pid}
                  customPool={pool}
                  keys={allKeys.filter((k) => k.provider === pid)}
                  probeModel={probeModel}
                  onSelectView={(view) => wb.openKeysWithView(view, pid)}
                  onImport={() => wb.openImportDialog(pid)}
                />
              );
            })}
        </div>

        {/* Client Quick Connect Guide */}
        <section className="panel">
          <div className="panel-header">
            <div className="panel-title">
              <Terminal className="h-4 w-4 text-muted-foreground" aria-hidden />
              <span>{t('dashboard.connect.title')}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="seg-track max-w-full overflow-x-auto">
                {[
                  {
                    id: 'openRouter' as KeyProvider,
                    label: t('providers.openRouter'),
                  },
                  {
                    id: 'deepSeek' as KeyProvider,
                    label: t('providers.deepSeek'),
                  },
                  ...customPools.map((pool) => ({
                    id: customProviderId(pool.slug) as KeyProvider,
                    label: pool.displayName,
                  })),
                ].map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    data-active={connectProvider === item.id}
                    onClick={() => setConnectProvider(item.id)}
                    className="seg-item shrink-0"
                  >
                    <PoolIcon
                      provider={item.id}
                      pools={customPools}
                      size={12}
                    />
                    <span className="max-w-[8rem] truncate">{item.label}</span>
                  </button>
                ))}
              </div>
              <div className="seg-track">
                {supportsClaude && (
                  <button
                    type="button"
                    data-active={connectClient === 'claude'}
                    onClick={() => setConnectClient('claude')}
                    className="seg-item"
                  >
                    Claude Code
                  </button>
                )}
                {supportsOpenAi && (
                  <button
                    type="button"
                    data-active={connectClient === 'openai'}
                    onClick={() => setConnectClient('openai')}
                    className="seg-item"
                  >
                    OpenAI SDK
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="p-4">
            <div className="terminal-block">
              <div className="flex items-center justify-between border-b border-white/10 px-3.5 py-2 text-[11px] text-zinc-400">
                <span className="font-mono">
                  {connectProviderLabel} ·{' '}
                  {connectClient === 'claude'
                    ? 'Anthropic / Claude Code'
                    : 'OpenAI Compatible'}
                </span>
                <button
                  type="button"
                  onClick={copySnippet}
                  className="inline-flex items-center gap-1 rounded-full bg-white/10 px-2.5 py-0.5 text-[11px] font-medium text-zinc-100 transition-colors hover:bg-white/20"
                >
                  {copiedSnippet ? (
                    <Check className="h-3 w-3 text-emerald-400" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  <span>{t('common.copy')}</span>
                </button>
              </div>
              <pre>
                <code>{snippet}</code>
              </pre>
            </div>
          </div>
        </section>

        {/* Persistent Live Activity Feed (survives navigation) */}
        <section className="panel">
          <div className="panel-header">
            <div className="panel-title">
              <span className="h-2 w-2 rounded-full bg-status-active" />
              <span>{t('dashboard.live.title')}</span>
              <span className="tabular text-[11.5px] font-normal text-muted-foreground">
                {scopedLiveFeed.length}
              </span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1 text-[12px]"
              onClick={() => wb.navigate('logs')}
            >
              <span>{t('dashboard.live.openLogs')}</span>
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
            </Button>
          </div>

          {scopedLiveFeed.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-1.5 py-10 text-center text-[12.5px] text-muted-foreground">
              <Radio className="h-5 w-5 opacity-40" aria-hidden />
              <span>{t('dashboard.live.empty')}</span>
            </div>
          ) : (
            <div className="max-h-[22rem] overflow-auto">
              <table className="w-full min-w-[680px] border-collapse text-[12px]">
                <thead className="surface-glass sticky top-0 z-10 border-b border-border/50">
                  <tr className="table-head text-left">
                    <th className="px-4 py-2">{t('logs.col.time')}</th>
                    <th className="px-3 py-2">{t('logs.col.endpoint')}</th>
                    <th className="px-3 py-2">{t('logs.col.model')}</th>
                    <th className="px-3 py-2">{t('logs.col.key')}</th>
                    <th className="px-3 py-2">{t('logs.col.outcome')}</th>
                    <th className="px-3 py-2 text-right">
                      {t('workbench.logs.tokens')}
                    </th>
                    <th className="px-4 py-2 text-right">
                      {t('logs.col.latency')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {scopedLiveFeed.map((item) => {
                    if (item.state === 'inFlight') {
                      const s = item.started;
                      return (
                        <tr
                          key={item.id}
                          className="inset-row row-hover bg-primary/[0.03]"
                        >
                          <td className="tabular px-4 py-2 text-muted-foreground">
                            {formatClock(s.ts)}
                          </td>
                          <td className="px-3 py-2 font-mono text-[11.5px]">
                            {s.endpoint}
                          </td>
                          <td className="max-w-[14rem] truncate px-3 py-2 font-mono text-[11.5px]">
                            {s.model ?? '—'}
                          </td>
                          <td className="px-3 py-2 font-mono text-[11.5px] text-muted-foreground">
                            {s.keyMasked ?? '—'}
                          </td>
                          <td className="px-3 py-2">
                            <span className="inline-flex items-center gap-1.5 text-primary">
                              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-primary" />
                              <span>{t('dashboard.live.streaming')}</span>
                            </span>
                          </td>
                          <td className="tabular px-3 py-2 text-right text-muted-foreground">
                            …
                          </td>
                          <td className="tabular px-4 py-2 text-right text-muted-foreground">
                            …
                          </td>
                        </tr>
                      );
                    }
                    const l = item.log;
                    const tokens =
                      l.promptTokens !== null || l.completionTokens !== null
                        ? (l.promptTokens ?? 0) + (l.completionTokens ?? 0)
                        : null;
                    return (
                      <tr
                        key={item.id}
                        className="inset-row row-hover cursor-pointer"
                        onClick={() => {
                          if (l.keyId) wb.openKeyInspector(l.keyId);
                          else wb.navigate('logs');
                        }}
                      >
                        <td className="tabular px-4 py-2 text-muted-foreground">
                          {formatClock(l.ts)}
                        </td>
                        <td className="px-3 py-2 font-mono text-[11.5px]">
                          {l.endpoint}
                        </td>
                        <td className="max-w-[14rem] truncate px-3 py-2 font-mono text-[11.5px]">
                          {l.model ?? '—'}
                        </td>
                        <td className="px-3 py-2 font-mono text-[11.5px] text-muted-foreground">
                          {l.keyMasked ?? '—'}
                        </td>
                        <td className="px-3 py-2">
                          <OutcomeCell log={l} />
                        </td>
                        <td className="tabular px-3 py-2 text-right text-muted-foreground">
                          {tokens !== null ? formatNumber(tokens) : '—'}
                        </td>
                        <td className="tabular px-4 py-2 text-right text-muted-foreground">
                          {l.streamed && l.totalMs > l.latencyMs
                            ? `${l.latencyMs} / ${l.totalMs} ms`
                            : `${l.latencyMs} ms`}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
