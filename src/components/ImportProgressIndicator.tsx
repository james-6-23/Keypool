import { Claude } from '@lobehub/icons';
import { PoolIcon } from '@/components/PoolIcon';
import { useKeyImportProgress } from '@/hooks/useIpcEvents';
import type { CustomPool } from '@/lib/ipc';
import { getProviderDisplayName } from '@/lib/providers';
import { useTranslation } from '@/lib/i18n';

export function ImportProgressIndicator({
  pools = [],
}: {
  pools?: readonly CustomPool[];
} = {}) {
  const { t } = useTranslation();
  const progress = useKeyImportProgress();

  if (progress === null) return null;

  const percent =
    progress.total === 0
      ? 100
      : Math.min(100, Math.round((progress.completed / progress.total) * 100));
  const isClaude = progress.phase === 'claude';
  const phaseLabel = t(
    isClaude ? 'import.progress.claude' : 'import.progress.credits',
    {
      completed: progress.phaseCompleted,
      total: progress.phaseTotal,
    },
  );

  return (
    <aside
      className="pointer-events-none fixed right-4 top-4 z-[100] w-80 rounded-2xl border border-border/70 bg-card/95 p-3.5 shadow-float backdrop-blur-xl"
      aria-live="polite"
      data-testid="import-progress-indicator"
    >
      <div className="flex items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10">
          {isClaude ? (
            <Claude.Color size={19} aria-hidden />
          ) : (
            <PoolIcon provider={progress.provider} pools={pools} size={19} />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-3">
            <p className="truncate text-xs font-semibold text-foreground">
              {t('import.progress.title', {
                count: progress.phaseTotal,
                provider: getProviderDisplayName(progress.provider, pools, t),
              })}
            </p>
            <span className="tabular text-2xs font-semibold text-primary">
              {percent}%
            </span>
          </div>
          <p className="mt-0.5 text-2xs text-muted-foreground">{phaseLabel}</p>
        </div>
      </div>

      <div
        role="progressbar"
        aria-label={t('import.progress.aria')}
        aria-valuemin={0}
        aria-valuemax={progress.total}
        aria-valuenow={progress.completed}
        className="mt-3 h-1.5 overflow-hidden rounded-full bg-muted"
      >
        <div
          className="h-full rounded-full bg-primary transition-[width] duration-300 ease-out"
          style={{ width: `${percent}%` }}
        />
      </div>
    </aside>
  );
}
