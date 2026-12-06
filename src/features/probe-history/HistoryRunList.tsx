import { memo } from 'react';
import { AlertTriangle, Ban, Pin } from 'lucide-react';
import type { ProbeRunSummary } from '@/lib/ipc/types';
import { useTranslation } from '@/lib/i18n';
import { cn, formatClock } from '@/lib/utils';
import { VendorIcon } from '@/features/endpoint-lab/ProviderBrandIcon';
import { protocolShortLabelKey } from '@/features/endpoint-lab/types';
import { formatDuration, groupRunsByDay } from './historyFormat';

/** Pass / fail proportion bar; grey when nothing was recorded. */
export function PassBar({
  passed,
  failed,
  total,
  className,
}: {
  passed: number;
  failed: number;
  total: number;
  className?: string;
}) {
  const safeTotal = Math.max(total, passed + failed, 1);
  return (
    <div
      className={cn(
        'flex h-1.5 overflow-hidden rounded-full bg-foreground/[0.07]',
        className,
      )}
      aria-hidden
    >
      <span
        className="h-full bg-status-active"
        style={{ width: `${(passed / safeTotal) * 100}%` }}
      />
      <span
        className="h-full bg-status-dead/80"
        style={{ width: `${(failed / safeTotal) * 100}%` }}
      />
    </div>
  );
}

const RunRow = memo(function RunRow({
  run,
  selected,
  onSelect,
}: {
  run: ProbeRunSummary;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      data-run-id={run.id}
      onClick={() => onSelect(run.id)}
      className={cn(
        'group w-full rounded-xl border px-3 py-2.5 text-left transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40',
        selected
          ? 'border-primary/35 bg-primary/[0.07] shadow-soft'
          : 'border-transparent hover:bg-foreground/[0.035]',
      )}
    >
      <div className="flex items-center gap-2">
        <span className="flex h-5 w-5 shrink-0 items-center justify-center">
          <VendorIcon
            vendorHint={run.vendorHint}
            baseUrl={run.baseUrl}
            size={15}
          />
        </span>
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold text-foreground">
          {run.host}
        </span>
        {run.pinned && (
          <Pin
            className="h-3 w-3 shrink-0 fill-primary/80 text-primary"
            aria-label={t('history.pinned')}
          />
        )}
        <span className="tabular shrink-0 text-[10.5px] text-muted-foreground">
          {formatClock(run.createdAt).slice(0, 5)}
        </span>
      </div>

      <div className="mt-1 flex flex-wrap items-center gap-1 pl-7 text-[10.5px]">
        <span className="rounded bg-foreground/[0.06] px-1.5 py-px text-muted-foreground">
          {t(protocolShortLabelKey(run.protocol))}
        </span>
        {run.profile && (
          <span className="rounded bg-primary/10 px-1.5 py-px text-primary">
            {t(`lab.profile.${run.profile}`)}
          </span>
        )}
        {run.modelsMismatch > 0 && (
          <span className="inline-flex items-center gap-0.5 rounded bg-status-cooling/15 px-1.5 py-px font-medium text-status-cooling">
            <AlertTriangle className="h-2.5 w-2.5" aria-hidden />
            {t('history.mismatchCount', { count: run.modelsMismatch })}
          </span>
        )}
        {run.cancelled && (
          <span className="inline-flex items-center gap-0.5 rounded bg-foreground/[0.06] px-1.5 py-px text-muted-foreground">
            <Ban className="h-2.5 w-2.5" aria-hidden />
            {t('history.cancelled')}
          </span>
        )}
      </div>

      <div className="mt-2 flex items-center gap-2 pl-7">
        <PassBar
          passed={run.modelsPassed}
          failed={run.modelsFailed}
          total={run.modelsTotal}
          className="flex-1"
        />
        <span className="tabular shrink-0 text-[10.5px] text-muted-foreground">
          <span
            className={cn(
              'font-semibold',
              run.modelsFailed === 0 && run.modelsPassed > 0
                ? 'text-status-active'
                : 'text-foreground/85',
            )}
          >
            {run.modelsPassed}
          </span>
          /{run.modelsTotal}
          {run.durationMs !== null && (
            <span className="ml-1.5 opacity-80">
              {formatDuration(run.durationMs)}
            </span>
          )}
        </span>
      </div>
    </button>
  );
});

export function HistoryRunList({
  runs,
  selectedId,
  onSelect,
}: {
  runs: readonly ProbeRunSummary[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const groups = groupRunsByDay(runs);
  const dateFormatter = new Intl.DateTimeFormat(
    i18n.language.startsWith('zh') ? 'zh-CN' : 'en-US',
    { month: 'short', day: 'numeric', weekday: 'short' },
  );

  return (
    <div
      role="listbox"
      aria-label={t('history.listAria')}
      className="space-y-3"
    >
      {groups.map((group) => (
        <section key={group.day} className="space-y-1">
          <h3 className="sticky top-0 z-[1] flex items-center justify-between bg-card/95 px-2 py-1 text-[10.5px] font-medium uppercase tracking-wider text-muted-foreground/80 backdrop-blur">
            <span>
              {group.kind === 'today'
                ? t('history.today')
                : group.kind === 'yesterday'
                  ? t('history.yesterday')
                  : dateFormatter.format(new Date(`${group.day}T00:00:00`))}
            </span>
            <span className="tabular normal-case tracking-normal">
              {t('history.runsCount', { count: group.runs.length })}
            </span>
          </h3>
          {group.runs.map((run) => (
            <RunRow
              key={run.id}
              run={run}
              selected={run.id === selectedId}
              onSelect={onSelect}
            />
          ))}
        </section>
      ))}
    </div>
  );
}
