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
      className="grid grid-cols-2 gap-2"
    >
      {pools.map((pool) => {
        const denom = Math.max(1, pool.total);
        const activePct = (pool.active / denom) * 100;
        const coolingPct = (pool.cooling / denom) * 100;
        const deadPct = (pool.dead / denom) * 100;

        return (
          <button
            key={pool.provider}
            type="button"
            onClick={() => onOpenPool(pool.provider)}
            className="popover-card group flex flex-col justify-between rounded-xl p-2.5 text-left transition-all hover:border-foreground/20 hover:bg-foreground/[0.04] active:scale-[0.99]"
          >
            <div className="flex items-center justify-between gap-1">
              <span className="flex items-center gap-1.5 text-[11.5px] font-medium text-foreground/90">
                <span
                  aria-hidden="true"
                  className={cn('h-2 w-2 rounded-full', pool.dotClass)}
                />
                {pool.label}
              </span>
              <ChevronRight className="h-3.5 w-3.5 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
            </div>

            <div className="mt-1.5 font-mono text-[17px] font-semibold leading-tight tracking-tight tabular-nums text-foreground">
              {pool.creditsFormatted}
            </div>

            <div className="mt-2 space-y-1.5">
              {/* Segmented health bar */}
              <div
                aria-hidden="true"
                className="flex h-1 w-full overflow-hidden rounded-full bg-foreground/[0.08]"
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

              <div className="flex items-center justify-between gap-1 text-[10.5px] tabular-nums text-muted-foreground">
                <span>
                  <span className="font-medium text-[hsl(var(--status-active))]">
                    {pool.active}
                  </span>
                  /{pool.total} {t('popover.activeShort')}
                  {pool.cooling > 0 && (
                    <span className="ml-1 text-[hsl(var(--status-cooling))]">
                      · {pool.cooling}
                    </span>
                  )}
                </span>

                {pool.provider === 'openRouter' ? (
                  <span
                    title={t('popover.claudeReadyHint')}
                    className="inline-flex items-center gap-0.5 rounded-full bg-foreground/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-foreground/85"
                  >
                    <Sparkles className="h-2.5 w-2.5 text-[hsl(var(--provider-openrouter))]" />
                    {pool.claudeRoutable}
                  </span>
                ) : (
                  <span className="text-[10px] text-muted-foreground/75">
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
