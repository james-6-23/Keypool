import { useEffect, useMemo } from 'react';
import {
  FlaskConical,
  History,
  Loader2,
  Plus,
  Search,
  Upload,
  X,
} from 'lucide-react';
import { PoolIcon } from '@/components/PoolIcon';
import { Button } from '@/components/ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { useKeys, usePools } from '@/hooks/useIpc';
import { useKeyImportProgress } from '@/hooks/useIpcEvents';
import { useKeyCreditRefreshTask } from '@/hooks/useKeyCreditRefreshTask';
import { useKeyProbeTask } from '@/hooks/useKeyProbeTask';
import { useTranslation } from '@/lib/i18n';
import {
  customPoolSlug,
  customProviderId,
  isCustomProvider,
  type CustomPool,
} from '@/lib/ipc';
import type { KeyProviderFilter } from '@/lib/keyListView';
import { useWorkbench, useWorkbenchSelector } from '@/stores/workbenchStore';
import { cn } from '@/lib/utils';

export function TopBar() {
  const { t } = useTranslation();
  const wb = useWorkbench('screen', 'providerScope');
  const labHasSession = useWorkbenchSelector((s) => s.labStatus.hasSession);
  const keys = useKeys();
  const poolsQuery = usePools();
  const customPools = poolsQuery.data ?? [];
  const importProgress = useKeyImportProgress();
  const probeTask = useKeyProbeTask();
  const creditTask = useKeyCreditRefreshTask();

  // If the selected custom pool was deleted, snap back to 'all'.
  useEffect(() => {
    if (!poolsQuery.isSuccess || !isCustomProvider(wb.providerScope)) return;
    const slug = customPoolSlug(wb.providerScope);
    if (slug && !customPools.some((p) => p.slug === slug)) {
      wb.setProviderScope('all');
    }
  }, [poolsQuery.isSuccess, customPools, wb]);

  const scopeOptions = useMemo<
    Array<{ id: KeyProviderFilter; label: string; pool?: CustomPool }>
  >(
    () => [
      { id: 'all', label: t('workbench.scope.all') },
      { id: 'openRouter', label: 'OpenRouter' },
      { id: 'deepSeek', label: 'DeepSeek' },
      ...customPools.map((pool) => ({
        id: customProviderId(pool.slug) as KeyProviderFilter,
        label: pool.displayName,
        pool,
      })),
    ],
    [customPools, t],
  );

  const countForScope = (id: KeyProviderFilter): number => {
    const list = keys.data ?? [];
    if (id === 'all') return list.length;
    return list.filter((k) => k.provider === id).length;
  };

  const activeTasks = [
    importProgress
      ? {
          id: 'import',
          label: `${importProgress.completed}/${importProgress.total}`,
        }
      : null,
    probeTask.progress
      ? {
          id: 'probe',
          label: `${probeTask.progress.completed}/${probeTask.progress.total}`,
        }
      : null,
    creditTask.progress
      ? {
          id: 'credits',
          label: `${creditTask.progress.completed}/${creditTask.progress.total}`,
        }
      : null,
  ].filter(Boolean) as Array<{ id: string; label: string }>;

  const isLab = wb.screen === 'lab';
  const isHistory = wb.screen === 'history';
  // Lab runs and their history are not tied to a key pool.
  const showScopeSwitcher = wb.screen !== 'settings' && !isLab && !isHistory;
  // Importing keys is the primary action only where keys are the subject.
  // Logs / usage / settings have no natural primary action; ⌘K still offers
  // import from anywhere.
  const showImport = wb.screen === 'dashboard' || wb.screen === 'keys';

  return (
    <header
      data-tauri-drag-region
      className="titlebar-drag flex h-[3.75rem] shrink-0 select-none items-center justify-between gap-3 px-5 pb-1 pt-2.5"
    >
      <div className="titlebar-no-drag flex min-w-0 items-center gap-3.5">
        <h1 className="truncate text-[16px] font-semibold tracking-tight text-foreground">
          {t(`app.nav.${wb.screen}`)}
        </h1>

        {showScopeSwitcher && (
          <div
            role="tablist"
            aria-label={t('workbench.scope.aria')}
            className="seg-track max-w-full overflow-x-auto"
          >
            {scopeOptions.map((opt) => {
              const active = wb.providerScope === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-active={active}
                  onClick={() => wb.setProviderScope(opt.id)}
                  className="seg-item shrink-0"
                >
                  {opt.id !== 'all' && (
                    <PoolIcon provider={opt.id} pool={opt.pool} size={13} />
                  )}
                  <span className="max-w-[9rem] truncate">{opt.label}</span>
                  <span
                    className={cn(
                      'tabular rounded-full px-1.5 text-[10.5px]',
                      active
                        ? 'bg-primary/12 text-primary'
                        : 'text-muted-foreground/80',
                    )}
                  >
                    {countForScope(opt.id)}
                  </span>
                </button>
              );
            })}
          </div>
        )}
        {showScopeSwitcher && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={t('pools.newButton')}
                onClick={() => wb.requestNewPool()}
                className="glass-pill -ml-2 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-all hover:text-foreground hover:brightness-[1.03] active:scale-95"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden />
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {t('pools.newButton')}
            </TooltipContent>
          </Tooltip>
        )}
      </div>

      <div className="titlebar-no-drag flex shrink-0 items-center gap-2">
        {activeTasks.length > 0 && (
          <button
            type="button"
            onClick={() => wb.navigate('keys')}
            className="glass-pill inline-flex h-8 items-center gap-1.5 rounded-full border-primary/35 px-3 text-[11.5px] font-medium text-primary transition-all hover:brightness-[1.04]"
            title={t('tasks.title')}
          >
            <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
            <span className="tabular">
              {activeTasks.map((task) => task.label).join(' · ')}
            </span>
          </button>
        )}

        <button
          type="button"
          onClick={() => wb.setCommandPaletteOpen(true)}
          className="glass-pill inline-flex h-8 items-center gap-2 rounded-full px-3 text-[12px] text-muted-foreground transition-all hover:text-foreground hover:brightness-[1.03] active:scale-[0.985]"
        >
          <Search className="h-3.5 w-3.5" aria-hidden />
          <span className="workbench-label-wide">
            {t('workbench.command.trigger')}
          </span>
          <kbd className="rounded-full border border-border/60 bg-foreground/[0.05] px-1.5 py-0.5 font-mono text-[10px]">
            ⌘K
          </kbd>
        </button>

        {isLab ? (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 rounded-full px-3 text-[12px]"
              onClick={() => wb.setLabHistoryOpen((open) => !open)}
            >
              <History className="h-3.5 w-3.5" aria-hidden />
              <span className="workbench-label-wide">
                {t('lab.topbar.history')}
              </span>
            </Button>
            {labHasSession && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 gap-1.5 rounded-full px-3 text-[12px] text-muted-foreground hover:border-status-dead/40 hover:text-status-dead"
                onClick={() => wb.triggerLabReset()}
              >
                <X className="h-3.5 w-3.5" aria-hidden />
                <span className="workbench-label-wide">
                  {t('lab.topbar.closeSession')}
                </span>
              </Button>
            )}
          </>
        ) : isHistory ? (
          <Button
            type="button"
            size="sm"
            className="h-8 gap-1.5 rounded-full px-3.5 text-[12px]"
            onClick={() => wb.navigate('lab')}
          >
            <FlaskConical className="h-3.5 w-3.5" aria-hidden />
            <span className="workbench-label-wide">{t('history.newTest')}</span>
          </Button>
        ) : showImport ? (
          <Button
            type="button"
            size="sm"
            className="h-8 gap-1.5 rounded-full px-3.5 text-[12px]"
            onClick={() => wb.openImportDialog()}
          >
            <Upload className="h-3.5 w-3.5" aria-hidden />
            <span className="workbench-label-wide">{t('keys.import')}</span>
          </Button>
        ) : null}
      </div>
    </header>
  );
}
