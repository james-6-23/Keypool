import type { ReactNode } from 'react';
import { Claude } from '@lobehub/icons';
import { Activity, RefreshCw } from 'lucide-react';
import { PoolIcon } from '@/components/PoolIcon';
import { usePools } from '@/hooks/useIpc';
import { useKeyCreditRefreshTask } from '@/hooks/useKeyCreditRefreshTask';
import { useKeyImportProgress } from '@/hooks/useIpcEvents';
import { useKeyProbeTask } from '@/hooks/useKeyProbeTask';
import { getProviderDisplayName } from '@/lib/providers';
import { useTranslation } from '@/lib/i18n';

interface BackgroundTask {
  id: 'import' | 'probe' | 'credits';
  title: string;
  detail: string;
  completed: number;
  total: number;
  icon: ReactNode;
}

function percentage(completed: number, total: number): number {
  return total === 0
    ? 100
    : Math.min(100, Math.round((completed / total) * 100));
}

/**
 * One persistent, non-blocking view of background work.
 *
 * Import, manual Claude probing, and balance refreshes all outlive the Keys
 * screen. This is deliberately mounted in App so a user can navigate away
 * without losing the only indication of what is happening.
 */
export function BackgroundTaskCenter() {
  const { t } = useTranslation();
  const poolsQuery = usePools();
  const importProgress = useKeyImportProgress();
  const probeTask = useKeyProbeTask();
  const creditTask = useKeyCreditRefreshTask();
  const tasks: BackgroundTask[] = [];

  if (importProgress !== null) {
    const isClaude = importProgress.phase === 'claude';
    tasks.push({
      id: 'import',
      title: t('import.progress.title', {
        count: importProgress.phaseTotal,
        provider: getProviderDisplayName(
          importProgress.provider,
          poolsQuery.data ?? [],
          t,
        ),
      }),
      detail: t(
        isClaude ? 'import.progress.claude' : 'import.progress.credits',
        {
          completed: importProgress.phaseCompleted,
          total: importProgress.phaseTotal,
        },
      ),
      completed: importProgress.completed,
      total: importProgress.total,
      icon: isClaude ? (
        <Claude.Color size={18} aria-hidden />
      ) : (
        <PoolIcon
          provider={importProgress.provider}
          pools={poolsQuery.data ?? []}
          size={18}
        />
      ),
    });
  }

  if (probeTask.progress !== null) {
    tasks.push({
      id: 'probe',
      title: t('tasks.probe.title'),
      detail: t('tasks.probe.progress', {
        completed: probeTask.progress.completed,
        total: probeTask.progress.total,
      }),
      completed: probeTask.progress.completed,
      total: probeTask.progress.total,
      icon: <Activity className="h-4.5 w-4.5" aria-hidden />,
    });
  }

  if (creditTask.progress !== null) {
    tasks.push({
      id: 'credits',
      title: t('tasks.credits.title'),
      detail: t('tasks.credits.progress', {
        completed: creditTask.progress.completed,
        total: creditTask.progress.total,
      }),
      completed: creditTask.progress.completed,
      total: creditTask.progress.total,
      icon: <RefreshCw className="h-4.5 w-4.5" aria-hidden />,
    });
  }

  if (tasks.length === 0) return null;

  return (
    <aside
      className="pointer-events-none fixed bottom-14 right-4 z-[100] w-80 overflow-hidden rounded-xl border border-border/80 bg-popover/95 shadow-float backdrop-blur-xl dark:border-white/[0.08]"
      aria-live="polite"
      aria-label={t('tasks.aria', { count: tasks.length })}
      data-testid="background-task-center"
    >
      <div className="flex items-center justify-between gap-3 border-b border-border/50 px-3.5 py-2.5">
        <p className="text-xs font-semibold text-foreground">
          {t('tasks.title')}
        </p>
        <span className="rounded-full bg-primary/10 px-2 py-0.5 tabular text-2xs font-semibold text-primary">
          {t('tasks.active', { count: tasks.length })}
        </span>
      </div>

      <div className="divide-y divide-border/45">
        {tasks.map((task) => {
          const percent = percentage(task.completed, task.total);
          return (
            <div key={task.id} className="px-3.5 py-3">
              <div className="flex items-start gap-2.5">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                  {task.icon}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-3">
                    <p className="truncate text-xs font-semibold text-foreground">
                      {task.title}
                    </p>
                    <span className="tabular text-2xs font-semibold text-primary">
                      {percent}%
                    </span>
                  </div>
                  <p className="mt-0.5 truncate text-2xs text-muted-foreground">
                    {task.detail}
                  </p>
                </div>
              </div>
              <div
                role="progressbar"
                aria-label={task.title}
                aria-valuemin={0}
                aria-valuemax={task.total}
                aria-valuenow={task.completed}
                className="mt-2.5 h-1 overflow-hidden rounded-full bg-foreground/[0.08]"
              >
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-300 ease-out"
                  style={{ width: `${percent}%` }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </aside>
  );
}
