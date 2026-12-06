import { DeepSeek, OpenRouter } from '@lobehub/icons';
import {
  FlaskConical,
  History,
  Loader2,
  Search,
  Upload,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useKeys } from '@/hooks/useIpc';
import { useKeyImportProgress } from '@/hooks/useIpcEvents';
import { useKeyCreditRefreshTask } from '@/hooks/useKeyCreditRefreshTask';
import { useKeyProbeTask } from '@/hooks/useKeyProbeTask';
import { useTranslation } from '@/lib/i18n';
import type { KeyProviderFilter } from '@/lib/keyListView';
import { useWorkbench, useWorkbenchSelector } from '@/stores/workbenchStore';
import { cn } from '@/lib/utils';

const SCOPE_OPTIONS: ReadonlyArray<{
  id: KeyProviderFilter;
  labelKey?: string;
  label?: string;
}> = [
  { id: 'all', labelKey: 'workbench.scope.all' },
  { id: 'openRouter', label: 'OpenRouter' },
  { id: 'deepSeek', label: 'DeepSeek' },
];

export function TopBar() {
  const { t } = useTranslation();
  const wb = useWorkbench('screen', 'providerScope');
  const labHasSession = useWorkbenchSelector((s) => s.labStatus.hasSession);
  const keys = useKeys();
  const importProgress = useKeyImportProgress();
  const probeTask = useKeyProbeTask();
  const creditTask = useKeyCreditRefreshTask();

  const counts = {
    all: keys.data?.length ?? 0,
    openRouter:
      keys.data?.filter((k) => k.provider === 'openRouter').length ?? 0,
    deepSeek: keys.data?.filter((k) => k.provider === 'deepSeek').length ?? 0,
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
            className="seg-track"
          >
            {SCOPE_OPTIONS.map((opt) => {
              const active = wb.providerScope === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-active={active}
                  onClick={() => wb.setProviderScope(opt.id)}
                  className="seg-item"
                >
                  {opt.id === 'openRouter' && <OpenRouter size={13} />}
                  {opt.id === 'deepSeek' && <DeepSeek.Color size={13} />}
                  <span>{opt.labelKey ? t(opt.labelKey) : opt.label}</span>
                  <span
                    className={cn(
                      'tabular rounded-full px-1.5 text-[10.5px]',
                      active
                        ? 'bg-primary/12 text-primary'
                        : 'text-muted-foreground/80',
                    )}
                  >
                    {counts[opt.id]}
                  </span>
                </button>
              );
            })}
          </div>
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
        ) : (
          <Button
            type="button"
            size="sm"
            className="h-8 gap-1.5 rounded-full px-3.5 text-[12px]"
            onClick={() => wb.openImportDialog()}
          >
            <Upload className="h-3.5 w-3.5" aria-hidden />
            <span className="workbench-label-wide">{t('keys.import')}</span>
          </Button>
        )}
      </div>
    </header>
  );
}
