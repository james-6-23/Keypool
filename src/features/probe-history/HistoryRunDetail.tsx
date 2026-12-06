import { useState } from 'react';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  Copy,
  FileJson,
  FlaskConical,
  Info,
  Pin,
  PinOff,
  Repeat2,
  Trash2,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import type {
  Language,
  ProbeModelResult,
  ProbeRunDetail,
} from '@/lib/ipc/types';
import { copyTextViaBackend } from '@/hooks/useIpc';
import { useTranslation } from '@/lib/i18n';
import { cn, formatDateTime } from '@/lib/utils';
import { CapabilityIcon } from '@/features/endpoint-lab/CapabilityIcon';
import { VendorIcon } from '@/features/endpoint-lab/ProviderBrandIcon';
import {
  capabilityLabelKey,
  errorCategoryLabelKey,
  formatLatencyMs,
  protocolShortLabelKey,
} from '@/features/endpoint-lab/types';
import {
  buildHistoryJson,
  buildHistoryReport,
  filterResults,
  formatDuration,
  passRate,
  type ResultFilter,
} from './historyFormat';
import { PassBar } from './HistoryRunList';

const RESULT_FILTERS: readonly ResultFilter[] = [
  'all',
  'passed',
  'failed',
  'mismatch',
];

function average(values: Array<number | null>): number | null {
  const nums = values.filter((v): v is number => v !== null);
  if (nums.length === 0) return null;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

function MetaItem({
  label,
  children,
  wide = false,
}: {
  label: string;
  children: React.ReactNode;
  wide?: boolean;
}) {
  return (
    <div className={cn('min-w-0', wide && 'col-span-2 xl:col-span-3')}>
      <dt className="text-[10.5px] text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 min-w-0 break-words text-[12px] text-foreground/90">
        {children}
      </dd>
    </div>
  );
}

function Metric({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone?: 'good' | 'bad' | 'warn';
}) {
  return (
    <div className="rounded-xl border border-border/60 bg-foreground/[0.02] px-3 py-2">
      <div className="text-[10.5px] text-muted-foreground">{label}</div>
      <div
        className={cn(
          'tabular mt-0.5 text-[15px] font-semibold tracking-tight',
          tone === 'good' && 'text-status-active',
          tone === 'bad' && 'text-status-dead',
          tone === 'warn' && 'text-status-cooling',
        )}
      >
        {value}
      </div>
    </div>
  );
}

function ResultRow({
  result,
  index,
  expanded,
  onToggle,
}: {
  result: ProbeModelResult;
  index: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const passed = result.status === 'passed';
  const headers = Object.entries(result.responseHeaders);
  const body = result.fullReply ?? result.replyPreview ?? null;

  return (
    <li className="overflow-hidden rounded-xl border border-border/60 bg-card/60">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors hover:bg-foreground/[0.03]"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="tabular w-5 shrink-0 text-right text-[10.5px] text-muted-foreground">
          {index + 1}
        </span>
        {passed ? (
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-status-active" />
        ) : (
          <XCircle className="h-3.5 w-3.5 shrink-0 text-status-dead" />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <code className="truncate font-mono text-[12px] font-medium">
              {result.modelId}
            </code>
            {result.modelMismatch && (
              <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-status-cooling/15 px-1.5 py-px text-[10px] font-medium text-status-cooling">
                <AlertTriangle className="h-2.5 w-2.5" aria-hidden />
                {t('history.detail.mismatchBadge')}
              </span>
            )}
            {result.repetitionWarning && (
              <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-status-cooling/15 px-1.5 py-px text-[10px] font-medium text-status-cooling">
                <Repeat2 className="h-2.5 w-2.5" aria-hidden />
                {t('lab.models.repetitionWarning')}
              </span>
            )}
          </div>
          <div className="mt-0.5 truncate text-[10.5px] text-muted-foreground">
            {passed
              ? result.modelMismatch && result.returnedModel
                ? t('lab.models.returnedModelMismatch', {
                    model: result.returnedModel,
                  })
                : (result.replyPreview ?? '—')
              : `${result.httpStatus ?? '—'} · ${
                  result.errorCategory
                    ? t(errorCategoryLabelKey(result.errorCategory))
                    : t('lab.models.failed')
                }`}
          </div>
        </div>
        {result.activeProbes.length > 0 && (
          <span className="hidden shrink-0 items-center gap-1 xl:flex">
            {result.activeProbes.map((ap) => (
              <span
                key={ap.capability}
                title={`${t(capabilityLabelKey(ap.capability))} · ${
                  ap.passed
                    ? t('lab.capabilities.source.verified')
                    : t('lab.capabilities.source.failed')
                }`}
                className={cn(
                  'inline-flex h-5 w-5 items-center justify-center rounded-md border',
                  ap.passed
                    ? 'border-status-active/35 bg-status-active/10'
                    : 'border-border/60 opacity-45',
                )}
              >
                <CapabilityIcon
                  capability={ap.capability}
                  className="h-3 w-3"
                />
              </span>
            ))}
          </span>
        )}
        <div className="tabular hidden w-[9.5rem] shrink-0 text-right font-mono text-[10.5px] text-muted-foreground lg:block">
          <div>
            {formatLatencyMs(result.ttftMs)} / {formatLatencyMs(result.totalMs)}
          </div>
          <div>
            {result.tokensPerSec !== null
              ? `${result.tokensPerSec.toFixed(1)} tok/s`
              : '—'}
          </div>
        </div>
      </button>

      {expanded && (
        <div className="space-y-3 border-t border-border/50 bg-foreground/[0.015] px-4 py-3 text-[12px]">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 xl:grid-cols-4">
            <MetaItem label={t('lab.drawer.status')}>
              {result.httpStatus ?? '—'} ·{' '}
              {passed
                ? t('lab.models.passed')
                : result.errorCategory
                  ? t(errorCategoryLabelKey(result.errorCategory))
                  : t('lab.models.failed')}
            </MetaItem>
            <MetaItem label={t('lab.drawer.returnedModel')}>
              <span
                className={cn(
                  'font-mono text-[11.5px]',
                  result.modelMismatch && 'font-semibold text-status-cooling',
                )}
              >
                {result.returnedModel ?? '—'}
              </span>
            </MetaItem>
            <MetaItem label={t('lab.drawer.latency')}>
              <span className="tabular font-mono text-[11.5px]">
                TTFT {formatLatencyMs(result.ttftMs)} / Total{' '}
                {formatLatencyMs(result.totalMs)}
              </span>
            </MetaItem>
            <MetaItem label={t('lab.drawer.tokens')}>
              <span className="tabular font-mono text-[11.5px]">
                {result.inputTokens ?? '—'} in / {result.outputTokens ?? '—'}{' '}
                out
                {result.tokensPerSec !== null
                  ? ` · ${result.tokensPerSec.toFixed(1)} tok/s`
                  : ''}
              </span>
            </MetaItem>
            <MetaItem label={t('history.detail.protocolUsed')}>
              {t(protocolShortLabelKey(result.protocol))}
              {result.suggestedProtocol &&
                result.suggestedProtocol !== result.protocol && (
                  <span className="ml-1 text-muted-foreground">
                    →{' '}
                    {t('history.detail.suggested', {
                      protocol: t(
                        protocolShortLabelKey(result.suggestedProtocol),
                      ),
                    })}
                  </span>
                )}
            </MetaItem>
          </dl>

          {(body || result.errorDetail) && (
            <section className="space-y-1.5">
              {body && (
                <>
                  <h4 className="text-[11px] font-medium text-muted-foreground">
                    {t('lab.drawer.fullReply')}
                  </h4>
                  <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/50 bg-card p-2.5 font-mono text-[11.5px] leading-relaxed text-foreground/90">
                    {body}
                  </pre>
                </>
              )}
              {result.errorDetail && (
                <>
                  <h4 className="text-[11px] font-medium text-muted-foreground">
                    {t('lab.drawer.errorDetail')}
                  </h4>
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-status-dead/25 bg-status-dead/[0.05] p-2.5 font-mono text-[11.5px] leading-relaxed text-foreground/90">
                    {result.errorDetail}
                  </pre>
                </>
              )}
            </section>
          )}

          {result.activeProbes.length > 0 && (
            <section className="space-y-1.5">
              <h4 className="text-[11px] font-medium text-muted-foreground">
                {t('lab.drawer.activeProbes')}
              </h4>
              <ul className="divide-y divide-border/50 overflow-hidden rounded-lg border border-border/50 bg-card">
                {result.activeProbes.map((ap) => (
                  <li
                    key={ap.capability}
                    className="flex items-start justify-between gap-2 px-2.5 py-1.5"
                  >
                    <div className="min-w-0">
                      <div className="inline-flex items-center gap-1.5 font-medium">
                        <CapabilityIcon capability={ap.capability} />
                        {t(capabilityLabelKey(ap.capability))}
                      </div>
                      {ap.detail && (
                        <div className="text-[11px] text-muted-foreground">
                          {ap.detail}
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 font-mono text-[11px]">
                      <span className="text-muted-foreground">
                        {formatLatencyMs(ap.latencyMs)}
                      </span>
                      {ap.passed ? (
                        <CheckCircle2 className="h-3.5 w-3.5 text-status-active" />
                      ) : (
                        <XCircle className="h-3.5 w-3.5 text-status-dead" />
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {headers.length > 0 && (
            <details className="group">
              <summary className="cursor-pointer select-none text-[11px] font-medium text-muted-foreground hover:text-foreground">
                {t('lab.drawer.responseHeaders')} ({headers.length})
              </summary>
              <dl className="mt-1.5 divide-y divide-border/50 overflow-hidden rounded-lg border border-border/50 bg-card">
                {headers.map(([k, v]) => (
                  <div
                    key={k}
                    className="flex items-start justify-between gap-3 px-2.5 py-1 font-mono text-[11px]"
                  >
                    <dt className="shrink-0 text-muted-foreground">{k}</dt>
                    <dd className="min-w-0 break-all text-right">{v}</dd>
                  </div>
                ))}
              </dl>
            </details>
          )}
        </div>
      )}
    </li>
  );
}

export function HistoryRunDetail({
  detail,
  language,
  onRetest,
  onTogglePinned,
  onDelete,
  pinPending,
}: {
  detail: ProbeRunDetail;
  language: Language;
  onRetest: () => void;
  onTogglePinned: () => void;
  onDelete: () => void;
  pinPending: boolean;
}) {
  const { t } = useTranslation();
  const { run, results, balance } = detail;
  const [filter, setFilter] = useState<ResultFilter>('all');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [confirmDelete, setConfirmDelete] = useState(false);

  const visible = filterResults(results, filter);
  const counts: Record<ResultFilter, number> = {
    all: results.length,
    passed: results.filter((r) => r.status === 'passed').length,
    failed: results.filter((r) => r.status === 'failed').length,
    mismatch: results.filter((r) => r.modelMismatch).length,
  };
  const rate = passRate(run.modelsPassed, run.modelsTotal);
  const passedResults = results.filter((r) => r.status === 'passed');
  const avgTtft = average(passedResults.map((r) => r.ttftMs));
  const avgTps = average(passedResults.map((r) => r.tokensPerSec));
  const allExpanded =
    visible.length > 0 && visible.every((r) => expanded.has(rowKey(r)));

  function rowKey(r: ProbeModelResult) {
    return `${r.modelId}|${results.indexOf(r)}`;
  }

  const copy = async (text: string, message: string) => {
    try {
      await copyTextViaBackend(text);
      toast.success(message);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="space-y-4">
      {/* Identity + actions */}
      <header className="space-y-3">
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border/70 bg-card shadow-soft">
            <VendorIcon
              vendorHint={run.vendorHint}
              baseUrl={run.baseUrl}
              size={18}
            />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h2 className="truncate text-[15px] font-semibold tracking-tight">
                {run.host}
              </h2>
              {run.vendorHint && (
                <span className="text-[12px] text-muted-foreground">
                  · {run.vendorHint}
                </span>
              )}
              {run.pinned && (
                <span className="inline-flex items-center gap-0.5 rounded bg-primary/10 px-1.5 py-px text-[10.5px] font-medium text-primary">
                  <Pin className="h-2.5 w-2.5 fill-current" aria-hidden />
                  {t('history.pinned')}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() =>
                void copy(run.baseUrl, t('history.toast.urlCopied'))
              }
              title={t('history.detail.copyUrl')}
              className="mt-0.5 inline-flex max-w-full items-center gap-1 truncate font-mono text-[11.5px] text-muted-foreground hover:text-foreground"
            >
              <span className="truncate">{run.baseUrl}</span>
              <Copy className="h-3 w-3 shrink-0 opacity-60" aria-hidden />
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            className="gap-1.5"
            onClick={onRetest}
          >
            <FlaskConical className="h-3.5 w-3.5" aria-hidden />
            {t('history.detail.retest')}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="gap-1.5"
              >
                <ClipboardCopy className="h-3.5 w-3.5" aria-hidden />
                {t('history.detail.copy')}
                <ChevronDown className="h-3 w-3 opacity-70" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem
                onSelect={() =>
                  void copy(
                    buildHistoryReport(detail, 'telegram', language),
                    t('history.toast.reportCopied'),
                  )
                }
              >
                {t('lab.actionBar.formatTelegram')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() =>
                  void copy(
                    buildHistoryReport(detail, 'markdown', language),
                    t('history.toast.reportCopied'),
                  )
                }
              >
                {t('lab.actionBar.formatMarkdown')}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() =>
                  void copy(
                    buildHistoryJson(detail),
                    t('history.toast.jsonCopied'),
                  )
                }
              >
                <FileJson className="h-3.5 w-3.5" aria-hidden />
                {t('history.detail.copyJson')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="gap-1.5"
            disabled={pinPending}
            onClick={onTogglePinned}
          >
            {run.pinned ? (
              <PinOff className="h-3.5 w-3.5" aria-hidden />
            ) : (
              <Pin className="h-3.5 w-3.5" aria-hidden />
            )}
            {run.pinned ? t('history.detail.unpin') : t('history.detail.pin')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="ml-auto gap-1.5 text-muted-foreground hover:text-destructive"
            onClick={() => setConfirmDelete(true)}
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden />
            {t('common.delete')}
          </Button>
        </div>
      </header>

      {!run.hasDetails && (
        <div className="flex items-start gap-2 rounded-xl border border-border/60 bg-foreground/[0.03] px-3 py-2 text-[11.5px] text-muted-foreground">
          <Info className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>{t('history.detail.legacyNotice')}</span>
        </div>
      )}

      {/* Outcome metrics */}
      <section className="space-y-2">
        <div className="grid grid-cols-2 gap-2 xl:grid-cols-5">
          <Metric
            label={t('history.detail.passRate')}
            value={rate === null ? '—' : `${rate}%`}
            tone={
              rate === null
                ? undefined
                : rate === 100
                  ? 'good'
                  : rate < 50
                    ? 'bad'
                    : undefined
            }
          />
          <Metric
            label={t('history.detail.passedOfTotal')}
            value={`${run.modelsPassed}/${run.modelsTotal}`}
          />
          <Metric
            label={t('history.detail.mismatches')}
            value={String(run.modelsMismatch)}
            tone={run.modelsMismatch > 0 ? 'warn' : undefined}
          />
          <Metric
            label={t('history.detail.avgTtft')}
            value={formatLatencyMs(avgTtft)}
          />
          <Metric
            label={t('history.detail.avgTps')}
            value={avgTps === null ? '—' : `${avgTps.toFixed(1)} tok/s`}
          />
        </div>
        <PassBar
          passed={run.modelsPassed}
          failed={run.modelsFailed}
          total={run.modelsTotal}
        />
      </section>

      {/* Run parameters */}
      <section className="rounded-xl border border-border/60 bg-card/60 p-3">
        <h3 className="mb-2 text-[11.5px] font-semibold text-foreground/85">
          {t('history.detail.paramsTitle')}
        </h3>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 xl:grid-cols-3">
          <MetaItem label={t('history.detail.profile')}>
            {run.profile ? t(`lab.profile.${run.profile}`) : '—'}
          </MetaItem>
          <MetaItem label={t('history.detail.protocol')}>
            {t(protocolShortLabelKey(run.protocol))}
            {run.rawUrlMode && (
              <span className="ml-1 text-muted-foreground">
                · {t('lab.endpoint.rawUrlActive')}
              </span>
            )}
          </MetaItem>
          <MetaItem label={t('history.detail.key')}>
            <code className="font-mono text-[11.5px]">
              {run.keyMasked ?? t('history.detail.noKey')}
            </code>
          </MetaItem>
          <MetaItem label={t('history.detail.startedAt')}>
            <span className="tabular">
              {formatDateTime(run.startedAt ?? run.createdAt)}
            </span>
          </MetaItem>
          <MetaItem label={t('history.detail.duration')}>
            <span className="tabular">{formatDuration(run.durationMs)}</span>
            {run.cancelled && (
              <span className="ml-1.5 inline-flex items-center gap-0.5 text-status-cooling">
                <Ban className="h-3 w-3" aria-hidden />
                {t('history.cancelled')}
              </span>
            )}
          </MetaItem>
          <MetaItem label={t('history.detail.concurrencyLang')}>
            {run.concurrency === null && run.language === null
              ? '—'
              : `${run.concurrency ?? '—'} · ${
                  run.language === 'en'
                    ? 'English'
                    : run.language === 'zh-CN'
                      ? '中文'
                      : '—'
                }`}
          </MetaItem>
          {run.activeCapabilities.length > 0 && (
            <MetaItem label={t('history.detail.activeCapabilities')} wide>
              <span className="flex flex-wrap gap-1.5">
                {run.activeCapabilities.map((cap) => (
                  <span
                    key={cap}
                    className="inline-flex items-center gap-1 rounded-md border border-border/60 px-1.5 py-0.5 text-[11px]"
                  >
                    <CapabilityIcon capability={cap} className="h-3 w-3" />
                    {t(capabilityLabelKey(cap))}
                  </span>
                ))}
              </span>
            </MetaItem>
          )}
          {balance && (
            <MetaItem label={t('history.detail.balance')} wide>
              <span className="tabular">
                {balance.remainingUsd !== null
                  ? t('history.detail.balanceRemaining', {
                      amount: balance.remainingUsd.toFixed(2),
                      currency: balance.currency,
                    })
                  : (balance.rawText ?? '—')}
                {balance.usedUsd !== null &&
                  ` · ${t('history.detail.balanceUsed', {
                    amount: balance.usedUsd.toFixed(2),
                  })}`}
                <span className="ml-1 text-muted-foreground">
                  ({balance.source})
                </span>
              </span>
            </MetaItem>
          )}
          {run.customPrompt && (
            <MetaItem label={t('history.detail.customPrompt')} wide>
              <pre className="whitespace-pre-wrap break-words rounded-md bg-foreground/[0.04] px-2 py-1 font-mono text-[11.5px]">
                {run.customPrompt}
              </pre>
            </MetaItem>
          )}
        </dl>
      </section>

      {/* Per-model results */}
      <section className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-[11.5px] font-semibold text-foreground/85">
            {t('history.detail.resultsTitle')}
          </h3>
          <div role="tablist" className="seg-track">
            {RESULT_FILTERS.map((f) => (
              <button
                key={f}
                type="button"
                role="tab"
                aria-selected={filter === f}
                data-active={filter === f}
                onClick={() => setFilter(f)}
                className="seg-item px-2.5 text-[11px]"
                disabled={f !== 'all' && counts[f] === 0}
              >
                {t(`history.detail.filter.${f}`)}
                <span className="tabular text-[10px] opacity-70">
                  {counts[f]}
                </span>
              </button>
            ))}
          </div>
          {visible.length > 0 && (
            <button
              type="button"
              className="ml-auto text-[11px] text-muted-foreground hover:text-foreground"
              onClick={() =>
                setExpanded(
                  allExpanded ? new Set() : new Set(visible.map(rowKey)),
                )
              }
            >
              {allExpanded
                ? t('history.detail.collapseAll')
                : t('history.detail.expandAll')}
            </button>
          )}
        </div>

        {visible.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border/70 py-8 text-center text-[12px] text-muted-foreground">
            {t('history.detail.noResults')}
          </div>
        ) : (
          <ul className="space-y-1.5">
            {visible.map((r) => {
              const key = rowKey(r);
              return (
                <ResultRow
                  key={key}
                  result={r}
                  index={results.indexOf(r)}
                  expanded={expanded.has(key)}
                  onToggle={() =>
                    setExpanded((prev) => {
                      const next = new Set(prev);
                      if (next.has(key)) next.delete(key);
                      else next.add(key);
                      return next;
                    })
                  }
                />
              );
            })}
          </ul>
        )}
      </section>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={t('history.confirm.deleteTitle')}
        description={t('history.confirm.deleteDesc', { host: run.host })}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        onConfirm={() => {
          setConfirmDelete(false);
          onDelete();
        }}
      />
    </div>
  );
}
