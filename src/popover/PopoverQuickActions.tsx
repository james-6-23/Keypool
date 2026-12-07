import { Fragment, useState } from 'react';
import {
  Activity,
  Check,
  ChevronDown,
  Coins,
  Copy,
  ExternalLink,
  FlaskConical,
  Loader2,
  Power,
  Settings2,
} from 'lucide-react';
import { PoolIcon } from '@/components/PoolIcon';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  customProviderId,
  type CustomPool,
  type KeyProvider,
} from '@/lib/ipc';
import {
  buildProxyClientSnippet,
  providerSupportsClient,
} from '@/lib/providers';
import { useTranslation } from '@/lib/i18n';

interface PopoverQuickActionsProps {
  port: number;
  proxyApiKey: string;
  customPools?: CustomPool[];
  keyCount: number;
  probeBusy: boolean;
  probeProgress: { completed: number; total: number } | null;
  creditsBusy: boolean;
  creditsProgress: { completed: number; total: number } | null;
  onProbeAll: () => void;
  onRefreshCredits: () => void;
  onOpenLab: () => void;
  onOpenMain: () => void;
  onOpenSettings: () => void;
  onQuit: () => void;
}

export function buildClientEnvSnippet(
  provider: KeyProvider,
  client: 'claude' | 'openai',
  port: number,
  proxyApiKey: string,
): string {
  return buildProxyClientSnippet(provider, client, port, proxyApiKey);
}

export function PopoverQuickActions({
  port,
  proxyApiKey,
  customPools = [],
  keyCount,
  probeBusy,
  probeProgress,
  creditsBusy,
  creditsProgress,
  onProbeAll,
  onRefreshCredits,
  onOpenLab,
  onOpenMain,
  onOpenSettings,
  onQuit,
}: PopoverQuickActionsProps) {
  const { t } = useTranslation();
  const [copiedConfig, setCopiedConfig] = useState(false);

  const copySnippet = (provider: KeyProvider, client: 'claude' | 'openai') => {
    const snippet = buildClientEnvSnippet(provider, client, port, proxyApiKey);
    void navigator.clipboard
      ?.writeText(snippet)
      .then(() => {
        setCopiedConfig(true);
        window.setTimeout(() => setCopiedConfig(false), 1500);
      })
      .catch(() => {
        /* ignore clipboard rejection */
      });
  };

  return (
    <div className="shrink-0">
      {/* Quick actions row */}
      <div className="grid grid-cols-4 gap-1.5 px-3 pb-2.5">
        <button
          type="button"
          onClick={onOpenLab}
          className="popover-action-btn inline-flex h-[32px] items-center justify-center gap-1 rounded-[10px] px-1.5 text-[11.5px] font-medium text-foreground/90 outline-none transition-all duration-150 hover:bg-white/90 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring/60 dark:hover:bg-white/[0.14]"
        >
          <FlaskConical className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="truncate">{t('popover.quickTest')}</span>
        </button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="popover-action-btn inline-flex h-[32px] items-center justify-center gap-1 rounded-[10px] px-2 text-[11.5px] font-medium text-foreground/90 outline-none transition-all duration-150 hover:bg-white/90 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring/60 dark:hover:bg-white/[0.14]"
            >
              {copiedConfig ? (
                <Check className="h-3.5 w-3.5 shrink-0 text-[hsl(var(--status-active))]" />
              ) : (
                <Copy className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate">
                {copiedConfig ? t('popover.copied') : t('popover.copyEnv')}
              </span>
              <ChevronDown className="h-3 w-3 shrink-0 opacity-55" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side="top"
            align="start"
            sideOffset={6}
            className="w-56"
          >
            <div className="flex items-center gap-1.5 px-2 py-1 text-[10.5px] font-medium text-muted-foreground">
              <PoolIcon provider="openRouter" size={12} />
              <span>OpenRouter</span>
            </div>
            <DropdownMenuItem
              onSelect={() => copySnippet('openRouter', 'claude')}
              className="text-[12px]"
            >
              OpenRouter · Claude Code
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => copySnippet('openRouter', 'openai')}
              className="text-[12px]"
            >
              OpenRouter · OpenAI SDK
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <div className="flex items-center gap-1.5 px-2 py-1 text-[10.5px] font-medium text-muted-foreground">
              <PoolIcon provider="deepSeek" size={12} />
              <span>DeepSeek</span>
            </div>
            <DropdownMenuItem
              onSelect={() => copySnippet('deepSeek', 'claude')}
              className="text-[12px]"
            >
              DeepSeek · Claude Code
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => copySnippet('deepSeek', 'openai')}
              className="text-[12px]"
            >
              DeepSeek · OpenAI SDK
            </DropdownMenuItem>
            {customPools.map((pool) => {
              const pid = customProviderId(pool.slug);
              const canClaude = providerSupportsClient(
                pid,
                'claude',
                customPools,
              );
              const canOpenAi = providerSupportsClient(
                pid,
                'openai',
                customPools,
              );
              return (
                <Fragment key={pool.slug}>
                  <DropdownMenuSeparator />
                  <div className="flex items-center gap-1.5 px-2 py-1 text-[10.5px] font-medium text-muted-foreground">
                    <PoolIcon provider={pid} pool={pool} size={12} />
                    <span className="truncate">{pool.displayName}</span>
                  </div>
                  {canClaude && (
                    <DropdownMenuItem
                      onSelect={() => copySnippet(pid, 'claude')}
                      className="text-[12px]"
                    >
                      {pool.displayName} · Claude Code
                    </DropdownMenuItem>
                  )}
                  {canOpenAi && (
                    <DropdownMenuItem
                      onSelect={() => copySnippet(pid, 'openai')}
                      className="text-[12px]"
                    >
                      {pool.displayName} · OpenAI SDK
                    </DropdownMenuItem>
                  )}
                </Fragment>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>

        <button
          type="button"
          disabled={probeBusy || keyCount === 0}
          onClick={onProbeAll}
          className="popover-action-btn inline-flex h-[32px] items-center justify-center gap-1.5 rounded-[10px] px-2 text-[11.5px] font-medium text-foreground/90 outline-none transition-all duration-150 hover:bg-white/90 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring/60 disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-white/[0.14]"
        >
          {probeBusy ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
          ) : (
            <Activity className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate tabular-nums">
            {probeBusy && probeProgress
              ? `${probeProgress.completed}/${probeProgress.total}`
              : t('popover.probeAll')}
          </span>
        </button>

        <button
          type="button"
          disabled={creditsBusy || keyCount === 0}
          onClick={onRefreshCredits}
          className="popover-action-btn inline-flex h-[32px] items-center justify-center gap-1.5 rounded-[10px] px-2 text-[11.5px] font-medium text-foreground/90 outline-none transition-all duration-150 hover:bg-white/90 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring/60 disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-white/[0.14]"
        >
          {creditsBusy ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
          ) : (
            <Coins className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate tabular-nums">
            {creditsBusy && creditsProgress
              ? `${creditsProgress.completed}/${creditsProgress.total}`
              : t('popover.refreshCredits')}
          </span>
        </button>
      </div>

      {/* Footer action bar */}
      <footer className="flex items-center justify-between border-t border-border/45 bg-foreground/[0.025] px-3 py-2">
        <button
          type="button"
          onClick={onOpenMain}
          className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium text-foreground outline-none transition-colors hover:bg-foreground/[0.065] focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          <ExternalLink className="h-3.5 w-3.5 text-primary" />
          <span>{t('popover.openMain')}</span>
          <kbd className="ml-0.5 rounded-md border border-border/60 bg-background/70 px-1.5 py-[1px] font-sans text-[10px] text-muted-foreground">
            ⌘O
          </kbd>
        </button>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onOpenSettings}
            aria-label={t('popover.openSettings')}
            title={`${t('popover.openSettings')} (⌘,)`}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.065] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <Settings2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onQuit}
            aria-label={t('popover.quit')}
            title={`${t('popover.quit')} (⌘Q)`}
            className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11.5px] font-medium text-muted-foreground outline-none transition-colors hover:bg-destructive/12 hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <Power className="h-3.5 w-3.5" />
            <span>{t('popover.quit')}</span>
          </button>
        </div>
      </footer>
    </div>
  );
}
