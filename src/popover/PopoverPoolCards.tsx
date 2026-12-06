import { ChevronRight, Sparkles } from 'lucide-react';
import type { ApiKey, KeyProvider } from '@/lib/ipc';
import {
  formatProviderCreditsTotal,
  providerCreditsTotal,
} from '@/lib/credits';
import { isClaudeRoutable } from '@/lib/keyHealth';
import { useTranslation } from '@/lib/i18n';
import { cn } from '@/lib/utils';

interface PopoverPoolCardsProps {
  keys: ApiKey[];
  claudeProbeModel: string;
  onOpenPool: (provider: KeyProvider) => void;
}

interface PoolSummary {
  provider: KeyProvider;
  label: string;
  dotClass: string;
  total: number;
  active: number;
  cooling: number;
  dead: number;
  creditsFormatted: string;
  claudeRoutable: number;
}

function summarizePool(
  keys: ApiKey[],
  provider: KeyProvider,
  claudeProbeModel: string,
): PoolSummary {
  const poolKeys = keys.filter((k) => k.provider === provider);
  let active = 0;
  let cooling = 0;
  let dead = 0;
  let claudeRoutable = 0;

  for (const key of poolKeys) {
    if (key.status === 'active') active += 1;
    else if (key.status === 'cooling') cooling += 1;
    else if (key.status === 'dead') dead += 1;

    if (provider === 'openRouter' && isClaudeRoutable(key, claudeProbeModel)) {
      claudeRoutable += 1;
    }
  }

  return {
    provider,
    label: provider === 'openRouter' ? 'OpenRouter' : 'DeepSeek',
    dotClass:
      provider === 'openRouter'
        ? 'bg-[hsl(var(--provider-openrouter))]'
        : 'bg-[hsl(var(--provider-deepseek))]',
    total: poolKeys.length,
    active,
    cooling,
    dead,
    creditsFormatted: formatProviderCreditsTotal(
      providerCreditsTotal(keys, provider),
    ),
    claudeRoutable,
  };
}

function splitCurrency(formatted: string): { symbol: string; value: string } {
  if (formatted.startsWith('$') || formatted.startsWith('¥')) {
    return { symbol: formatted[0]!, value: formatted.slice(1) };
  }
  return { symbol: '', value: formatted };
}

export function PopoverPoolCards({
  keys,
  claudeProbeModel,
  onOpenPool,
}: PopoverPoolCardsProps) {
  const { t } = useTranslation();
  const pools: PoolSummary[] = [
    summarizePool(keys, 'openRouter', claudeProbeModel),
    summarizePool(keys, 'deepSeek', claudeProbeModel),
  ];

  return (
    <section
      aria-label={t('popover.poolsAria')}
      className="grid shrink-0 grid-cols-2 gap-2.5"
    >
      {pools.map((pool) => {
        const denom = Math.max(1, pool.total);
        const activePct = (pool.active / denom) * 100;
        const coolingPct = (pool.cooling / denom) * 100;
        const deadPct = (pool.dead / denom) * 100;
        const { symbol, value } = splitCurrency(pool.creditsFormatted);

        return (
          <button
            key={pool.provider}
            type="button"
            onClick={() => onOpenPool(pool.provider)}
            className="popover-card group flex flex-col justify-between rounded-[13px] px-3 py-2.5 text-left outline-none transition-all duration-150 hover:border-foreground/15 hover:bg-white/85 active:scale-[0.985] focus-visible:ring-2 focus-visible:ring-ring/60 dark:hover:bg-white/[0.11]"
          >
            <div className="flex items-center justify-between gap-1">
              <span className="flex items-center gap-1.5 text-[11.5px] font-medium text-foreground/85">
                <span
                  aria-hidden="true"
                  className={cn('h-2 w-2 rounded-full', pool.dotClass)}
                />
                {pool.label}
              </span>
              <ChevronRight className="h-3.5 w-3.5 text-muted-foreground/50 transition-all group-hover:translate-x-0.5 group-hover:text-foreground/80" />
            </div>

            <div className="mt-2 flex items-baseline gap-0.5 font-mono leading-none tracking-tight tabular-nums text-foreground">
              {symbol && (
                <span className="text-[13px] font-medium text-muted-foreground">
                  {symbol}
                </span>
              )}
              <span className="text-[19px] font-semibold">{value}</span>
            </div>

            <div className="mt-2.5 space-y-1.5">
              {/* Segmented health bar */}
              <div
                aria-hidden="true"
                className="flex h-[4.5px] w-full overflow-hidden rounded-full bg-foreground/[0.08]"
              >
                {pool.active > 0 && (
                  <div
                    className="h-full bg-[hsl(var(--status-active))]"
                    style={{ width: `${activePct}%` }}
                  />
                )}
                {pool.cooling > 0 && (
                  <div
                    className="h-full bg-[hsl(var(--status-cooling))]"
                    style={{ width: `${coolingPct}%` }}
                  />
                )}
                {pool.dead > 0 && (
                  <div
                    className="h-full bg-[hsl(var(--status-dead))]"
                    style={{ width: `${deadPct}%` }}
                  />
                )}
              </div>

              <div className="flex h-5 items-center justify-between gap-1 text-[10.5px] tabular-nums text-muted-foreground">
                <span className="truncate">
                  <span className="font-semibold text-[hsl(var(--status-active))]">
                    {pool.active}
                  </span>
                  <span className="text-muted-foreground/75">/{pool.total}</span>{' '}
                  {t('popover.activeShort')}
                  {pool.cooling > 0 && (
                    <span className="ml-1 font-medium text-[hsl(var(--status-cooling))]">
                      · {pool.cooling}
                    </span>
                  )}
                </span>

                {pool.provider === 'openRouter' ? (
                  <span
                    title={t('popover.claudeReadyHint')}
                    className="inline-flex h-[18px] shrink-0 items-center gap-0.5 rounded-full bg-[hsl(var(--provider-openrouter)/0.12)] px-1.5 text-[10px] font-semibold text-[hsl(var(--provider-openrouter))]"
                  >
                    <Sparkles className="h-2.5 w-2.5" />
                    {pool.claudeRoutable}
                  </span>
                ) : (
                  <span className="inline-flex h-[18px] shrink-0 items-center rounded-full bg-foreground/[0.055] px-1.5 text-[10px] font-medium text-muted-foreground">
                    {t('popover.directPool')}
                  </span>
                )}
              </div>
            </div>
          </button>
        );
      })}
    </section>
  );
}
