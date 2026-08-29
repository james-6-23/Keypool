import { useMemo, useState } from 'react';
import { Claude, DeepSeek, OpenRouter } from '@lobehub/icons';
import { toast } from 'sonner';
import {
  AlertTriangle,
  ChevronRight,
  Play,
  Square,
  Copy,
  Loader2,
  Radio,
  SignpostBig,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/EmptyState';
import { OriginTag, OutcomeCell } from '@/components/FailureCell';
import {
  useKeys,
  useServerStatus,
  useServerToggle,
  useSettings,
} from '@/hooks/useIpc';
import { completedOnly, useRecentRequests } from '@/hooks/useIpcEvents';
import { cn, formatClock, formatCompact, formatUptime } from '@/lib/utils';
import { useTranslation } from '@/lib/i18n';
import { isClaudeRoutable, persistedClaudeProbeState } from '@/lib/keyHealth';
import type { KeyListView } from '@/lib/keyListView';
import type { ApiKey, ErrorKind, KeyStatus } from '@/lib/ipc';

type ConnectionProvider = 'openRouter' | 'deepSeek';
type ConnectionClient = 'claude' | 'openai';
type ConnectionProfile =
  | 'claude'
  | 'openai'
  | 'deepseekClaude'
  | 'deepseekOpenai';

function connectionProfile(
  provider: ConnectionProvider,
  client: ConnectionClient,
): ConnectionProfile {
  if (provider === 'openRouter') {
    return client === 'claude' ? 'claude' : 'openai';
  }
  return client === 'claude' ? 'deepseekClaude' : 'deepseekOpenai';
}

function Metric({
  testId,
  label,
  value,
  hint,
  tone,
  icon,
  onClick,
  actionLabel,
}: {
  testId: string;
  label: string;
  value: string;
  hint?: string;
  tone?: 'active' | 'cooling' | 'dead' | 'disabled' | 'primary';
  icon?: React.ReactNode;
  onClick?: () => void;
  actionLabel?: string;
}) {
  const content = (
    <>
      <span
        aria-hidden
        className={cn(
          'absolute bottom-2.5 left-0 top-2.5 w-0.5 rounded-full',
          tone === 'active' && 'bg-status-active',
          tone === 'cooling' && 'bg-status-cooling',
          tone === 'dead' && 'bg-status-dead',
          tone === 'disabled' && 'bg-status-disabled/70',
          tone === 'primary' && 'bg-primary',
          tone === undefined && 'bg-border',
        )}
      />
      <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
        {icon}
        {label}
      </div>
      <div
        className={cn(
          'tabular text-[28px] font-semibold leading-none tracking-tight',
          tone === 'active' && 'text-status-active',
          tone === 'cooling' && 'text-status-cooling',
          tone === 'dead' && 'text-status-dead',
          tone === 'disabled' && 'text-status-disabled',
          tone === 'primary' && 'text-primary',
        )}
      >
        {value}
      </div>
      {hint !== undefined && (
        <div
          className="truncate text-[11px] text-muted-foreground/80"
          title={hint}
        >
          {hint}
        </div>
      )}
      {onClick !== undefined && actionLabel !== undefined && (
        <span className="mt-auto flex items-center gap-0.5 pt-0.5 text-2xs font-medium text-primary">
          {actionLabel}
          <ChevronRight className="h-3 w-3" aria-hidden />
        </span>
      )}
    </>
  );

  const className = cn(
    'relative flex min-w-[8.75rem] flex-1 flex-col gap-1.5 px-4 py-3.5 pl-5 first:pl-5 last:pr-5',
    onClick !== undefined &&
      'text-left transition-colors hover:bg-primary/[0.035] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
  );

  if (onClick !== undefined) {
    return (
      <button
        type="button"
        data-testid={testId}
        className={className}
        onClick={onClick}
        aria-label={actionLabel}
      >
        {content}
      </button>
    );
  }

  return (
    <div data-testid={testId} className={className}>
      {content}
    </div>
  );
}

interface DashboardKeyCounts extends Record<KeyStatus, number> {
  total: number;
  openRouterActive: number;
  claudeAvailable: number;
  claudeRoutable: number;
}

/**
 * One snapshot powers every number in the strip. In particular, `total` must
 * not come from the independently-polled server status while the category
 * counts come from the keys query: bulk imports would otherwise show a new
 * total beside stale categories until the second request catches up.
 *
 * A Claude result belongs to the exact configured probe model. This mirrors
 * the Keys screen's "available / retest needed" distinction, so changing the
 * probe model cannot leave Dashboard counting stale verdicts as available.
 */
function countKeys(
  keys: readonly ApiKey[],
  claudeProbeModel: string,
): DashboardKeyCounts {
  const counts: DashboardKeyCounts = {
    total: keys.length,
    openRouterActive: 0,
    active: 0,
    cooling: 0,
    dead: 0,
    disabled: 0,
    claudeAvailable: 0,
    claudeRoutable: 0,
  };

  for (const key of keys) {
    counts[key.status] += 1;
    if (key.provider === 'openRouter' && key.status === 'active') {
      counts.openRouterActive += 1;
    }
    if (key.provider !== 'openRouter') continue;
    const claudeAvailable =
      persistedClaudeProbeState(key, claudeProbeModel) === 'available';
    if (!claudeAvailable) continue;

    counts.claudeAvailable += 1;
    if (isClaudeRoutable(key, claudeProbeModel)) {
      counts.claudeRoutable += 1;
    }
  }

  return counts;
}

interface DashboardScreenProps {
  /** Open the Key table with an operation-specific view applied. */
  onOpenKeys?: (view: KeyListView) => void;
  /** Open the Key table directly into its bulk-import editor. */
  onOpenImport?: () => void;
  /** Settings owns proxy credentials, so the guide links there rather than duplicating an editor. */
  onOpenSettings?: () => void;
}

type AttentionItem = {
  id: string;
  title: string;
  detail: string;
  tone: 'warning' | 'danger' | 'primary';
  action?: {
    label: string;
    onClick: () => void;
  };
};

function maskProxyApiKey(value: string): string {
  if (value.length === 0) return '';
  if (value.length <= 10) return '••••••••';
  return `${value.slice(0, 5)}••••${value.slice(-4)}`;
}

export function DashboardScreen({
  onOpenKeys,
  onOpenImport,
  onOpenSettings,
}: DashboardScreenProps = {}) {
  const { t } = useTranslation();
  const status = useServerStatus();
  const keys = useKeys();
  const settings = useSettings();
  const toggle = useServerToggle();
  const recent = useRecentRequests(40);
  const [connProvider, setConnProvider] =
    useState<ConnectionProvider>('openRouter');
  const [connClient, setConnClient] = useState<ConnectionClient>('claude');

  const counts = useMemo(() => {
    if (keys.data === undefined || settings.data === undefined) return null;
    return countKeys(keys.data, settings.data.claudeProbeModel);
  }, [keys.data, settings.data]);
  const countValue = (value: number | undefined) =>
    counts === null || value === undefined ? '—' : String(value);

  /**
   * The point of `origin`/`errorKind` (CONTRACT.md v2): tell the user whether
   * the problem is their selected key pool or its upstream, because the two
   * need opposite responses. Looks only at the live buffer, so it reflects
   * right now.
   */
  const proxyTrouble = useMemo((): {
    title: string;
    detail: string;
    tone: 'client' | 'proxy';
  } | null => {
    const window = completedOnly(recent).slice(0, 12);
    if (window.length < 3) return null;

    const count = (kind: ErrorKind) =>
      window.filter((l) => l.errorKind === kind).length;

    if (count('unauthorized') > 0) {
      return {
        title: t('dashboard.banner.unauthorized.title'),
        detail: t('dashboard.banner.unauthorized.detail', {
          count: count('unauthorized'),
        }),
        tone: 'client',
      };
    }

    if (count('originBlocked') > 0) {
      return {
        title: t('dashboard.banner.originBlocked.title'),
        detail: t('dashboard.banner.originBlocked.detail', {
          count: count('originBlocked'),
        }),
        tone: 'client',
      };
    }

    /**
     * Checked first, and on a threshold of one: a misconfigured client
     * produces nothing but these, and before v3.3 that situation rendered as
     * an empty dashboard — pointing the user at "nothing is arriving" when
     * the truth is "everything is arriving and being turned away". Naming the
     * offending path is the whole fix.
     */
    const misses = window.filter((l) => l.errorKind === 'notRouted');
    if (misses.length > 0) {
      const paths = [
        ...new Set(misses.map((l) => `${l.method} ${l.endpoint}`)),
      ];
      const shown = paths.slice(0, 3).join(', ');
      const more = paths.length > 3 ? `, +${paths.length - 3} more` : '';
      return {
        title: t('dashboard.banner.notRouted.title'),
        detail: t('dashboard.banner.notRouted.detail', {
          count: misses.length,
          total: window.length,
          paths: `${shown}${more}`,
        }),
        tone: 'client',
      };
    }

    if (count('noKeys') > 0) {
      return {
        title: t('dashboard.banner.noKeys.title'),
        detail: t('dashboard.banner.noKeys.detail'),
        tone: 'proxy',
      };
    }
    if (count('connectFailed') >= 2) {
      return {
        title: t('dashboard.banner.connectFailed.title'),
        detail: t('dashboard.banner.connectFailed.detail'),
        tone: 'proxy',
      };
    }
    if (count('retriesExhausted') >= 2) {
      return {
        title: t('dashboard.banner.retriesExhausted.title'),
        detail: t('dashboard.banner.retriesExhausted.detail'),
        tone: 'proxy',
      };
    }
    if (count('streamTruncated') >= 2) {
      return {
        title: t('dashboard.banner.streamTruncated.title'),
        detail: t('dashboard.banner.streamTruncated.detail'),
        tone: 'proxy',
      };
    }
    if (count('badRequest') >= 2) {
      return {
        title: t('dashboard.banner.badRequest.title'),
        detail: t('dashboard.banner.badRequest.detail'),
        tone: 'proxy',
      };
    }
    return null;
  }, [recent, t]);

  const running = status.data?.running ?? false;
  const port = status.data?.port ?? 3100;
  const baseUrl = `http://127.0.0.1:${port}`;

  const copyBase = (value: string) => {
    void navigator.clipboard.writeText(value).then(
      () => toast.success(t('dashboard.copied'), { description: value }),
      () => toast.error(t('dashboard.copyFailed')),
    );
  };

  const onToggle = () => {
    toggle.mutate(!running, {
      onSuccess: (next) => {
        toast.success(
          next.running
            ? t('dashboard.toast.started')
            : t('dashboard.toast.stopped'),
          {
            description: next.running
              ? `Listening on 127.0.0.1:${next.port}`
              : t('dashboard.toast.stoppedHint'),
          },
        );
      },
      onError: (error: Error) => {
        toast.error(t('dashboard.toast.toggleFailed'), {
          description: error.message,
        });
      },
    });
  };

  const proxyApiKey = settings.data?.proxyApiKey.trim() ?? '';
  const clientApiKey = proxyApiKey === '' ? 'dummy' : proxyApiKey;
  const claudeCodeConfig = [
    `export ANTHROPIC_BASE_URL="${baseUrl}"`,
    `export ANTHROPIC_AUTH_TOKEN="${clientApiKey}"`,
    'export ANTHROPIC_API_KEY=""',
  ].join('\n');
  const openAiConfig = [
    `export OPENAI_BASE_URL="${baseUrl}/v1"`,
    `export OPENAI_API_KEY="${clientApiKey}"`,
  ].join('\n');
  const deepSeekClaudeConfig = [
    `export ANTHROPIC_BASE_URL="${baseUrl}/deepseek"`,
    `export ANTHROPIC_AUTH_TOKEN="${clientApiKey}"`,
    'export ANTHROPIC_API_KEY=""',
  ].join('\n');
  const deepSeekOpenAiConfig = [
    `export OPENAI_BASE_URL="${baseUrl}/deepseek/v1"`,
    `export OPENAI_API_KEY="${clientApiKey}"`,
  ].join('\n');

  const copyClientConfig = (
    client: 'claude' | 'openai' | 'deepseekClaude' | 'deepseekOpenai',
  ) => {
    const value = {
      claude: claudeCodeConfig,
      openai: openAiConfig,
      deepseekClaude: deepSeekClaudeConfig,
      deepseekOpenai: deepSeekOpenAiConfig,
    }[client];
    void navigator.clipboard.writeText(value).then(
      () => toast.success(t(`dashboard.connection.${client}.copied`)),
      () => toast.error(t('dashboard.copyFailed')),
    );
  };

  const attentionItems = useMemo((): AttentionItem[] => {
    if (keys.data === undefined || counts === null) return [];

    const items: AttentionItem[] = [];
    const keyAction = (view: KeyListView, label: string) =>
      onOpenKeys === undefined
        ? undefined
        : { label, onClick: () => onOpenKeys(view) };

    if (!running) {
      items.push({
        id: 'proxy-stopped',
        title: t('dashboard.attention.proxyStopped.title'),
        detail: t('dashboard.attention.proxyStopped.detail'),
        tone: 'primary',
        action: {
          label: t('dashboard.attention.proxyStopped.action'),
          onClick: onToggle,
        },
      });
    }

    if (counts.total === 0) {
      items.push({
        id: 'no-keys',
        title: t('dashboard.attention.noKeys.title'),
        detail: t('dashboard.attention.noKeys.detail'),
        tone: 'warning',
        action:
          onOpenImport === undefined
            ? keyAction('all', t('dashboard.attention.noKeys.action'))
            : {
                label: t('dashboard.attention.noKeys.action'),
                onClick: onOpenImport,
              },
      });
      return items;
    }

    const creditRefreshFailures = keys.data.filter(
      (key) => key.creditsError !== null,
    ).length;
    if (creditRefreshFailures > 0) {
      items.push({
        id: 'credits-refresh-failed',
        title: t('dashboard.attention.credits.title', {
          count: creditRefreshFailures,
        }),
        detail: t('dashboard.attention.credits.detail'),
        tone: 'warning',
        action: keyAction(
          'creditsRefreshFailed',
          t('dashboard.attention.credits.action'),
        ),
      });
    }

    if (counts.dead > 0) {
      items.push({
        id: 'dead-keys',
        title: t('dashboard.attention.dead.title', { count: counts.dead }),
        detail: t('dashboard.attention.dead.detail'),
        tone: 'danger',
        action: keyAction('dead', t('dashboard.attention.dead.action')),
      });
    }

    if (counts.openRouterActive > 0 && counts.claudeAvailable === 0) {
      items.push({
        id: 'claude-needs-check',
        title: t('dashboard.attention.claude.title'),
        detail: t('dashboard.attention.claude.detail'),
        tone: 'warning',
        action: keyAction(
          'claudeNeedsCheck',
          t('dashboard.attention.claude.action'),
        ),
      });
    }

    return items.slice(0, 3);
  }, [counts, keys.data, onOpenImport, onOpenKeys, onToggle, running, t]);

  const keyMetricAction = (view: KeyListView, label: string) => {
    if (onOpenKeys === undefined) return {};
    return {
      onClick: () => onOpenKeys(view),
      actionLabel: t('dashboard.metric.open', { label }),
    };
  };

  const connProfile = connectionProfile(connProvider, connClient);
  const connBaseUrl =
    connProfile === 'claude'
      ? baseUrl
      : connProfile === 'openai'
        ? `${baseUrl}/v1`
        : connProfile === 'deepseekClaude'
          ? `${baseUrl}/deepseek`
          : `${baseUrl}/deepseek/v1`;
  const connSnippet = {
    claude: claudeCodeConfig,
    openai: openAiConfig,
    deepseekClaude: deepSeekClaudeConfig,
    deepseekOpenai: deepSeekOpenAiConfig,
  }[connProfile];

  return (
    <div className="page-shell">
      <div className="page-inner">
        <header>
          <h1 className="page-title">{t('app.nav.dashboard')}</h1>
          <p className="page-subtitle">
            {running
              ? t('dashboard.up', {
                  uptime: formatUptime(status.data?.uptimeSecs ?? 0),
                })
              : t('dashboard.down')}
          </p>
        </header>

        {/* Hero: server control */}
        <section
          className={cn(
            'inset-group relative overflow-hidden',
            running &&
              'ring-1 ring-status-active/20 dark:ring-status-active/25',
          )}
        >
          {running && (
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-status-active/50 to-transparent"
            />
          )}
          <div className="flex flex-wrap items-center gap-5 px-5 py-5">
            <div className="flex min-w-0 items-center gap-4">
              <div
                className={cn(
                  'relative flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl',
                  running
                    ? 'bg-status-active/12 text-status-active'
                    : 'bg-muted text-muted-foreground',
                )}
              >
                {running && (
                  <span className="absolute inset-0 animate-ping rounded-2xl bg-status-active/15" />
                )}
                <span
                  className={cn(
                    'relative h-2.5 w-2.5 rounded-full',
                    running ? 'bg-status-active' : 'bg-status-disabled',
                  )}
                />
              </div>
              <div className="min-w-0">
                <div className="text-[17px] font-semibold tracking-tight">
                  {running ? t('dashboard.running') : t('dashboard.stopped')}
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  <code className="rounded-lg bg-muted/80 px-2 py-1 font-mono text-[12px] tracking-tight text-foreground/80">
                    {baseUrl}
                  </code>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 rounded-full"
                    onClick={() => copyBase(baseUrl)}
                    aria-label={t('dashboard.copyAria')}
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            </div>

            <Button
              className="ml-auto min-w-[7rem] rounded-xl px-5"
              size="lg"
              variant={running ? 'outline' : 'default'}
              onClick={onToggle}
              disabled={toggle.isPending}
            >
              {toggle.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : running ? (
                <Square className="h-3.5 w-3.5" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              {running ? t('dashboard.stop') : t('dashboard.start')}
            </Button>
          </div>
        </section>

        {status.data?.lastError != null && (
          <div className="rounded-2xl border border-destructive/25 bg-destructive/10 px-4 py-3 text-[13px] text-destructive">
            {status.data.lastError}
          </div>
        )}

        {proxyTrouble !== null && (
          <div
            data-testid="proxy-trouble-banner"
            className={cn(
              'flex items-start gap-3 rounded-2xl border px-4 py-3.5 text-[13px]',
              proxyTrouble.tone === 'client'
                ? 'border-primary/20 bg-primary/10'
                : 'border-status-cooling/25 bg-status-cooling/10',
            )}
          >
            {proxyTrouble.tone === 'client' ? (
              <SignpostBig className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
            ) : (
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-cooling" />
            )}
            <div className="min-w-0">
              <div
                className={cn(
                  'font-semibold tracking-tight',
                  proxyTrouble.tone === 'client'
                    ? 'text-primary'
                    : 'text-status-cooling',
                )}
              >
                {proxyTrouble.title}
              </div>
              <div className="mt-1 leading-relaxed text-muted-foreground">
                {proxyTrouble.detail}
              </div>
            </div>
          </div>
        )}

        {settings.data !== undefined && (
          <section
            className="inset-group overflow-hidden"
            data-testid="client-connection-guide"
          >
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/45 px-5 py-3.5">
              <div>
                <h2 className="text-[13px] font-semibold tracking-tight">
                  {t('dashboard.connection.title')}
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  {t('dashboard.connection.subtitle')}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onOpenSettings}
                disabled={onOpenSettings === undefined}
              >
                {t('dashboard.connection.settings')}
              </Button>
            </div>

            <div className="space-y-4 px-5 py-4">
              <div className="flex flex-wrap items-center gap-2">
                <div
                  className="seg-track"
                  role="tablist"
                  aria-label={t('dashboard.connection.providerAria')}
                >
                  {(
                    [
                      {
                        id: 'openRouter' as const,
                        label: t('providers.openRouter'),
                        icon: <OpenRouter size={13} />,
                      },
                      {
                        id: 'deepSeek' as const,
                        label: t('providers.deepSeek'),
                        icon: <DeepSeek.Color size={13} />,
                      },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={connProvider === item.id}
                      data-active={connProvider === item.id}
                      className="seg-item"
                      onClick={() => setConnProvider(item.id)}
                    >
                      <span className="flex h-3.5 w-3.5 items-center justify-center">
                        {item.icon}
                      </span>
                      {item.label}
                    </button>
                  ))}
                </div>
                <div
                  className="seg-track"
                  role="tablist"
                  aria-label={t('dashboard.connection.clientAria')}
                >
                  {(
                    [
                      {
                        id: 'claude' as const,
                        label: t('dashboard.connection.clientClaude'),
                      },
                      {
                        id: 'openai' as const,
                        label: t('dashboard.connection.clientOpenai'),
                      },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={connClient === item.id}
                      data-active={connClient === item.id}
                      className="seg-item"
                      onClick={() => setConnClient(item.id)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium">
                    {t(`dashboard.connection.${connProfile}.title`)}
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    {t(`dashboard.connection.${connProfile}.help`)}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="shrink-0"
                  onClick={() => copyClientConfig(connProfile)}
                >
                  <Copy className="h-3 w-3" />
                  {t('dashboard.connection.copy')}
                </Button>
              </div>

              <div className="space-y-2">
                <div className="text-2xs font-medium uppercase tracking-[0.04em] text-muted-foreground">
                  {t('dashboard.connection.baseLabel')}
                </div>
                <code className="block truncate rounded-lg bg-muted/75 px-2.5 py-1.5 font-mono text-[12px] text-foreground/85">
                  {connBaseUrl}
                </code>
              </div>

              <div className="space-y-2">
                <div className="text-2xs font-medium uppercase tracking-[0.04em] text-muted-foreground">
                  {t('dashboard.connection.snippetLabel')}
                </div>
                <div className="terminal-block">
                  <pre>{connSnippet}</pre>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/45 bg-muted/[0.18] px-5 py-2.5 text-2xs text-muted-foreground">
              <span
                className={cn(
                  'flex items-center gap-1.5 font-medium',
                  running ? 'text-status-active' : 'text-status-cooling',
                )}
              >
                <span
                  className={cn(
                    'h-1.5 w-1.5 rounded-full',
                    running ? 'bg-status-active' : 'bg-status-cooling',
                  )}
                />
                {running
                  ? t('dashboard.connection.proxyRunning')
                  : t('dashboard.connection.proxyStopped')}
              </span>
              <span className="hidden text-border sm:inline" aria-hidden>
                ·
              </span>
              <span>
                {proxyApiKey === ''
                  ? t('dashboard.connection.localOnly')
                  : t('dashboard.connection.proxyKey', {
                      key: maskProxyApiKey(proxyApiKey),
                    })}
              </span>
            </div>
          </section>
        )}

        {attentionItems.length > 0 && (
          <section
            className="inset-group overflow-hidden"
            data-testid="dashboard-attention"
          >
            <div className="flex items-center justify-between border-b border-border/45 px-5 py-3">
              <div>
                <h2 className="text-[13px] font-semibold tracking-tight">
                  {t('dashboard.attention.title')}
                </h2>
                <p className="mt-0.5 text-2xs text-muted-foreground">
                  {t('dashboard.attention.subtitle')}
                </p>
              </div>
              <span className="tabular rounded-full bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground">
                {attentionItems.length}
              </span>
            </div>
            <div>
              {attentionItems.map((item) => (
                <div
                  key={item.id}
                  className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border/40 px-5 py-3 last:border-0"
                >
                  <span
                    className={cn(
                      'h-2 w-2 shrink-0 rounded-full',
                      item.tone === 'danger' && 'bg-status-dead',
                      item.tone === 'warning' && 'bg-status-cooling',
                      item.tone === 'primary' && 'bg-primary',
                    )}
                    aria-hidden
                  />
                  <div className="min-w-[12rem] flex-1">
                    <div className="text-xs font-medium">{item.title}</div>
                    <div className="mt-0.5 text-2xs leading-relaxed text-muted-foreground">
                      {item.detail}
                    </div>
                  </div>
                  {item.action !== undefined && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      className="ml-auto"
                      onClick={item.action.onClick}
                    >
                      {item.action.label}
                      <ChevronRight className="h-3 w-3" aria-hidden />
                    </Button>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Metrics strip — one group, hairline dividers */}
        <section className="inset-group">
          <div className="flex divide-x divide-border/50 overflow-x-auto">
            <Metric
              testId="dashboard-metric-total"
              label={t('dashboard.stat.total')}
              value={countValue(counts?.total)}
              hint={t('dashboard.hint.inPool')}
              {...keyMetricAction('all', t('dashboard.stat.total'))}
            />
            <Metric
              testId="dashboard-metric-active"
              label={t('dashboard.stat.poolActive')}
              value={countValue(counts?.active)}
              tone="active"
              hint={t('dashboard.hint.inRotation')}
              {...keyMetricAction('active', t('dashboard.stat.poolActive'))}
            />
            <Metric
              testId="dashboard-metric-claude-available"
              label={t('dashboard.stat.claudeAvailable')}
              value={countValue(counts?.claudeAvailable)}
              tone="active"
              icon={<Claude.Color size={12} aria-hidden />}
              hint={
                settings.data === undefined
                  ? undefined
                  : t('dashboard.hint.claudeModel', {
                      model: settings.data.claudeProbeModel,
                    })
              }
              {...keyMetricAction(
                'claudeAvailable',
                t('dashboard.stat.claudeAvailable'),
              )}
            />
            <Metric
              testId="dashboard-metric-claude-routable"
              label={t('dashboard.stat.claudeRoutable')}
              value={countValue(counts?.claudeRoutable)}
              tone="primary"
              icon={<Claude.Color size={12} aria-hidden />}
              hint={t('dashboard.hint.claudeRoutable')}
              {...keyMetricAction(
                'claudeRoutable',
                t('dashboard.stat.claudeRoutable'),
              )}
            />
            <Metric
              testId="dashboard-metric-cooling"
              label={t('keyStatus.cooling.label')}
              value={countValue(counts?.cooling)}
              tone="cooling"
              hint={t('dashboard.hint.benched')}
              {...keyMetricAction('cooling', t('keyStatus.cooling.label'))}
            />
            <Metric
              testId="dashboard-metric-dead"
              label={t('keyStatus.dead.label')}
              value={countValue(counts?.dead)}
              tone="dead"
              hint={t('dashboard.hint.needsProbe')}
              {...keyMetricAction('dead', t('keyStatus.dead.label'))}
            />
            <Metric
              testId="dashboard-metric-disabled"
              label={t('keyStatus.disabled.label')}
              value={countValue(counts?.disabled)}
              tone="disabled"
              hint={t('dashboard.hint.turnedOff')}
              {...keyMetricAction('disabled', t('keyStatus.disabled.label'))}
            />
          </div>
        </section>

        {/* Live activity */}
        <section className="inset-group">
          <div className="flex items-center justify-between border-b border-border/45 px-5 py-3">
            <h2 className="text-[13px] font-semibold tracking-tight">
              {t('dashboard.recent')}
            </h2>
            <span className="tabular text-[11px] text-muted-foreground">
              {t('dashboard.liveCount', { count: recent.length })}
            </span>
          </div>

          {recent.length === 0 ? (
            <EmptyState
              compact
              icon={<Radio className="h-5 w-5" strokeWidth={1.75} />}
              title={
                running ? t('dashboard.waiting') : t('dashboard.stoppedIdle')
              }
              description={running ? t('dashboard.waitingHint') : undefined}
            />
          ) : (
            <div className="max-h-[22rem] overflow-y-auto">
              <table className="w-full text-[12.5px]">
                <tbody>
                  {recent.map((row) => {
                    // In-flight rows come from `request:started`; they have
                    // no outcome yet. Rows that arrived via `done` with no
                    // paired `started` render as normal completed rows.
                    const inFlight = row.state === 'inFlight';
                    const head = inFlight ? row.started : row.log;
                    return (
                      <tr
                        key={row.id}
                        className={cn(
                          'inset-row transition-colors hover:bg-black/[0.02] dark:hover:bg-white/[0.03]',
                          inFlight && 'bg-primary/[0.04]',
                        )}
                        data-testid="live-request-row"
                      >
                        <td className="tabular w-[4.25rem] py-2.5 pl-5 text-muted-foreground">
                          {formatClock(head.ts)}
                        </td>
                        <td className="w-14 py-2.5">
                          {inFlight ? (
                            <span
                              className="flex items-center gap-1 text-muted-foreground"
                              title={t('dashboard.inFlightTitle')}
                            >
                              <Loader2 className="h-3 w-3 animate-spin" />
                            </span>
                          ) : (
                            <OutcomeCell log={row.log} />
                          )}
                        </td>
                        <td className="w-[5.5rem] py-2.5">
                          {inFlight ? (
                            <span className="text-2xs text-muted-foreground">
                              {t('dashboard.inFlight')}
                            </span>
                          ) : (
                            <OriginTag log={row.log} />
                          )}
                        </td>
                        <td className="max-w-[10rem] truncate py-2.5 font-mono text-[11px] text-muted-foreground">
                          {head.endpoint}
                        </td>
                        <td className="max-w-[9rem] truncate py-2.5 pr-2">
                          {head.model ?? (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                        <td className="w-28 truncate py-2.5 font-mono text-[11px] text-muted-foreground">
                          {head.keyMasked ?? '—'}
                        </td>
                        <td className="tabular w-16 py-2.5 pr-2 text-right text-muted-foreground">
                          {inFlight ? '—' : `${row.log.latencyMs}ms`}
                        </td>
                        <td className="tabular w-16 py-2.5 pr-5 text-right text-muted-foreground">
                          {inFlight ||
                          (row.log.promptTokens === null &&
                            row.log.completionTokens === null)
                            ? '—'
                            : formatCompact(
                                (row.log.promptTokens ?? 0) +
                                  (row.log.completionTokens ?? 0),
                              )}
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
