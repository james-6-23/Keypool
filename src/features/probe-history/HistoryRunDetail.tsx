import { useEffect, useMemo, useState } from 'react';
import {
  Claude,
  DeepSeek,
  Gemini,
  Ollama,
  OpenAI,
} from '@lobehub/icons';
import {
  AlertTriangle,
  ArrowUpDown,
  Ban,
  BookmarkPlus,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  Clock,
  Code2,
  Coins,
  Copy,
  Cpu,
  FileJson,
  FlaskConical,
  GitCompareArrows,
  Info,
  KeyRound,
  Pin,
  PinOff,
  Repeat2,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import type {
  BalanceSnapshot,
  Language,
  ProbeModelResult,
  ProbeRunDetail,
} from '@/lib/ipc/types';
import { copyTextViaBackend } from '@/hooks/useIpc';
import { useTranslation } from '@/lib/i18n';
import {
  buildClientSnippet,
  type ClientSnippetTarget,
} from '@/lib/tester/clientSnippets';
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
  formatDuration,
  isUnlimitedBalance,
  passRate,
  queryModelResults,
  type ResultFilter,
  type ResultSort,
} from './historyFormat';
import { PassBar } from './HistoryRunList';

const RESULT_FILTERS: readonly ResultFilter[] = [
  'all',
  'passed',
  'failed',
  'mismatch',
];

const RESULT_SORTS: readonly ResultSort[] = [
  'order',
  'ttftAsc',
  'tpsDesc',
  'issuesFirst',
];

function average(values: Array<number | null>): number | null {
  const nums = values.filter((v): v is number => v !== null);
  if (nums.length === 0) return null;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

function ModelFamilyIcon({ modelId }: { modelId: string }) {
  const lower = modelId.toLowerCase();
  if (lower.includes('claude') || lower.includes('anthropic')) {
    return <Claude.Color size={13} />;
  }
  if (lower.includes('gemini') || lower.includes('gemma')) {
    return <Gemini.Color size={13} />;
  }
  if (lower.includes('deepseek')) {
    return <DeepSeek.Color size={13} />;
  }
  if (
    lower.includes('gpt') ||
    lower.includes('codex') ||
    /^o[134]/.test(lower)
  ) {
    return <OpenAI size={13} />;
  }
  if (lower.includes('qwen') || lower.includes('llama')) {
    return <Ollama size={13} />;
  }
  return <Cpu className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />;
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

function formatBalanceSummary(
  balance: BalanceSnapshot,
  t: (key: string, params?: Record<string, unknown>) => string,
): string {
  if (isUnlimitedBalance(balance)) {
    return t('lab.endpoint.unlimitedBalance');
  }
  const primary =
    balance.remainingUsd !== null
      ? t('history.detail.balanceRemaining', {
          amount: balance.remainingUsd.toFixed(2),
          currency: balance.currency,
        })
      : (balance.rawText ?? '—');
  if (balance.usedUsd !== null) {
    return `${primary} · ${t('history.detail.balanceUsed', {
      amount: balance.usedUsd.toFixed(2),
    })}`;
  }
  return primary;
}

function ResultRow({
  result,
  index,
  maxTtftMs,
  expanded,
  onToggle,
  onCopy,
}: {
  result: ProbeModelResult;
  index: number;
  maxTtftMs: number;
  expanded: boolean;
  onToggle: () => void;
  onCopy: (text: string, toastMsg: string) => void;
}) {
  const { t } = useTranslation();
  const [copiedId, setCopiedId] = useState(false);
  const passed = result.status === 'passed';
  const headers = Object.entries(result.responseHeaders);
  const body = result.fullReply ?? result.replyPreview ?? null;
  const ttftValue = result.ttftMs ?? result.totalMs;
  const speedBarPct =
    passed && maxTtftMs > 0
      ? Math.max(8, Math.min(100, Math.round((ttftValue / maxTtftMs) * 100)))
      : 0;

  return (
    <li
      className={cn(
        'overflow-hidden rounded-xl border bg-card/55 transition-colors',
        expanded
          ? 'border-primary/30 bg-card/80 shadow-soft'
          : 'border-border/55 hover:border-border/80',
      )}
    >
      <div className="group flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-2.5 text-left focus-visible:outline-none"
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="tabular w-4 shrink-0 text-right text-[10.5px] text-muted-foreground/75">
            {index + 1}
          </span>
          {passed ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-status-active" />
          ) : (
            <XCircle className="h-3.5 w-3.5 shrink-0 text-status-dead" />
          )}
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-border/55 bg-background/70">
            <ModelFamilyIcon modelId={result.modelId} />
          </span>

          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <code className="truncate font-mono text-[12px] font-medium text-foreground">
                {result.modelId}
              </code>
              {result.modelMismatch && (
                <span className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-status-cooling/15 px-1.5 py-px text-[10px] font-medium text-status-cooling">
                  <AlertTriangle className="h-2.5 w-2.5" aria-hidden />
                  {t('history.detail.mismatchBadge')}
                </span>
              )}
              {result.repetitionWarning && (
                <span className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-status-cooling/15 px-1.5 py-px text-[10px] font-medium text-status-cooling">
                  <Repeat2 className="h-2.5 w-2.5" aria-hidden />
                  {t('lab.models.repetitionWarning')}
                </span>
              )}
            </div>
            <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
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

          {/* Active capability badges */}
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
                    'inline-flex h-[22px] w-[22px] items-center justify-center rounded-md border',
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

          {/* Latency + Relative TTFT Speed Bar */}
          <div className="tabular hidden w-[10.5rem] shrink-0 text-right font-mono text-[10.5px] text-muted-foreground lg:block">
            <div className="flex items-center justify-end gap-1.5">
              <span className="text-foreground/85">
                {formatLatencyMs(result.ttftMs)}
              </span>
              <span className="opacity-65">
                / {formatLatencyMs(result.totalMs)}
              </span>
            </div>
            <div className="mt-1 flex items-center justify-end gap-2">
              {passed && speedBarPct > 0 && (
                <span className="h-1 w-14 overflow-hidden rounded-full bg-foreground/[0.08]">
                  <span
                    className={cn(
                      'block h-full rounded-full',
                      speedBarPct <= 45
                        ? 'bg-status-active'
                        : speedBarPct <= 75
                          ? 'bg-primary/80'
                          : 'bg-status-cooling',
                    )}
                    style={{ width: `${speedBarPct}%` }}
                  />
                </span>
              )}
              <span className="w-[4.25rem] text-right text-[10px]">
                {result.tokensPerSec !== null
                  ? `${result.tokensPerSec.toFixed(1)} tok/s`
                  : '—'}
              </span>
            </div>
          </div>
        </button>

        {/* Quick copy model ID button */}
        <button
          type="button"
          onClick={() => {
            onCopy(
              result.modelId,
              t('lab.models.copiedId', { model: result.modelId }),
            );
            setCopiedId(true);
            window.setTimeout(() => setCopiedId(false), 1200);
          }}
          title={t('lab.models.clickToCopy')}
          aria-label={t('lab.models.clickToCopy')}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-all hover:bg-foreground/[0.08] hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {copiedId ? (
            <Check className="h-3 w-3 text-status-active" />
          ) : (
            <Copy className="h-3 w-3" />
          )}
        </button>
      </div>

      {expanded && (
        <div className="space-y-3 border-t border-border/50 bg-foreground/[0.015] px-4 py-3 text-[12px]">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 xl:grid-cols-5">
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
            <section className="space-y-2">
              {body && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <h4 className="text-[11px] font-medium text-muted-foreground">
                      {t('lab.drawer.fullReply')}
                    </h4>
                    <button
                      type="button"
                      onClick={() => onCopy(body, t('history.toast.replyCopied'))}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
                    >
                      <Copy className="h-3 w-3" />
                      {t('history.detail.copyReply')}
                    </button>
                  </div>
                  <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border/50 bg-background/70 p-2.5 font-mono text-[11.5px] leading-relaxed text-foreground/90">
                    {body}
                  </pre>
                </div>
              )}
              {result.errorDetail && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <h4 className="text-[11px] font-medium text-muted-foreground">
                      {t('lab.drawer.errorDetail')}
                    </h4>
                    <button
                      type="button"
                      onClick={() =>
                        onCopy(
                          result.errorDetail!,
                          t('history.toast.errorCopied'),
                        )
                      }
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
                    >
                      <Copy className="h-3 w-3" />
                      {t('history.detail.copyError')}
                    </button>
                  </div>
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-status-dead/25 bg-status-dead/[0.05] p-2.5 font-mono text-[11.5px] leading-relaxed text-foreground/90">
                    {result.errorDetail}
                  </pre>
                </div>
              )}
            </section>
          )}

          {result.activeProbes.length > 0 && (
            <section className="space-y-1.5">
              <h4 className="text-[11px] font-medium text-muted-foreground">
                {t('lab.drawer.activeProbes')}
              </h4>
              <ul className="divide-y divide-border/50 overflow-hidden rounded-xl border border-border/50 bg-background/60">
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
              <dl className="mt-1.5 divide-y divide-border/50 overflow-hidden rounded-xl border border-border/50 bg-background/60">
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
  onStartCompare,
  onSaveAsPreset,
  onTogglePinned,
  onDelete,
  pinPending,
  savingPreset = false,
  expandAllSignal = 0,
  copyReportSignal = 0,
}: {
  detail: ProbeRunDetail;
  language: Language;
  onRetest: (subsetModels?: string[]) => void;
  onStartCompare: () => void;
  onSaveAsPreset: () => void;
  onTogglePinned: () => void;
  onDelete: () => void;
  pinPending: boolean;
  savingPreset?: boolean;
  expandAllSignal?: number;
  copyReportSignal?: number;
}) {
  const { t } = useTranslation();
  const { run, results, balance } = detail;
  const [filter, setFilter] = useState<ResultFilter>('all');
  const [modelSearch, setModelSearch] = useState('');
  const [sortBy, setSortBy] = useState<ResultSort>('order');
  const [paramsExpanded, setParamsExpanded] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [confirmDelete, setConfirmDelete] = useState(false);

  const visible = useMemo(
    () => queryModelResults(results, filter, modelSearch, sortBy),
    [results, filter, modelSearch, sortBy],
  );

  const failedModels = useMemo(
    () => results.filter((r) => r.status === 'failed').map((r) => r.modelId),
    [results],
  );
  const mismatchModels = useMemo(
    () => results.filter((r) => r.modelMismatch).map((r) => r.modelId),
    [results],
  );
  const passedModels = useMemo(
    () => results.filter((r) => r.status === 'passed').map((r) => r.modelId),
    [results],
  );

  const counts: Record<ResultFilter, number> = {
    all: results.length,
    passed: passedModels.length,
    failed: failedModels.length,
    mismatch: mismatchModels.length,
  };

  const rate = passRate(run.modelsPassed, run.modelsTotal);
  const passedResults = results.filter((r) => r.status === 'passed');
  const avgTtft = average(passedResults.map((r) => r.ttftMs));
  const avgTps = average(passedResults.map((r) => r.tokensPerSec));
  const maxTtftMs = useMemo(
    () =>
      passedResults.reduce(
        (max, r) => Math.max(max, r.ttftMs ?? r.totalMs),
        0,
      ),
    [passedResults],
  );

  const rowKey = (r: ProbeModelResult) =>
    `${r.modelId}|${results.indexOf(r)}`;

  const allExpanded =
    visible.length > 0 && visible.every((r) => expanded.has(rowKey(r)));

  const copy = async (text: string, message: string) => {
    try {
      await copyTextViaBackend(text);
      toast.success(message);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyClientConfig = (target: ClientSnippetTarget) => {
    const firstModel =
      passedModels[0] ?? results[0]?.modelId ?? 'gpt-5';
    const snippet = buildClientSnippet(target, {
      baseUrl: run.baseUrl,
      rawUrlMode: run.rawUrlMode,
      protocol: run.protocol,
      apiKey: null,
      keyMasked: run.keyMasked,
      modelId: firstModel,
      vendorHint: run.vendorHint,
      includeSecret: false,
    });
    void copy(snippet, t('lab.toast.configCopied'));
  };

  // Keyboard shortcut bridges from parent (`e` = toggle expand all, `c` = copy telegram report)
  useEffect(() => {
    if (expandAllSignal === 0) return;
    setExpanded((prev) => {
      const keys = visible.map((r) => `${r.modelId}|${results.indexOf(r)}`);
      const isAll = keys.length > 0 && keys.every((k) => prev.has(k));
      return isAll ? new Set() : new Set(keys);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expandAllSignal]);

  useEffect(() => {
    if (copyReportSignal === 0) return;
    void copy(
      buildHistoryReport(detail, 'telegram', language),
      t('history.toast.reportCopied'),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [copyReportSignal]);

  const hasSubsets =
    failedModels.length > 0 ||
    mismatchModels.length > 0 ||
    (passedModels.length > 0 && passedModels.length < results.length);

  return (
    <div className="space-y-3.5 pb-4">
      {/* Sticky Liquid Glass Header: Identity + Actions */}
      <header className="sticky top-0 z-10 -mx-5 border-b border-border/50 bg-background/85 px-5 py-3 backdrop-blur-md">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border/65 bg-card/80 shadow-soft">
              <VendorIcon
                vendorHint={run.vendorHint}
                baseUrl={run.baseUrl}
                size={18}
              />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <h2 className="truncate text-[15px] font-semibold tracking-tight text-foreground">
                  {run.host}
                </h2>
                {run.vendorHint && (
                  <span className="truncate text-[11.5px] text-muted-foreground">
                    · {run.vendorHint}
                  </span>
                )}
                {run.pinned && (
                  <span className="inline-flex items-center gap-0.5 rounded-full bg-primary/12 px-2 py-px text-[10.5px] font-medium text-primary">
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
                className="inline-flex max-w-full items-center gap-1 truncate font-mono text-[11px] text-muted-foreground transition-colors hover:text-foreground"
              >
                <span className="truncate">{run.baseUrl}</span>
                <Copy className="h-2.5 w-2.5 shrink-0 opacity-60" aria-hidden />
              </button>
            </div>
          </div>

          {/* Action Toolbar */}
          <div className="flex flex-wrap items-center gap-1.5">
            {/* Split Smart Re-test button */}
            <div className="inline-flex items-center overflow-hidden rounded-full border border-primary/35 bg-primary text-primary-foreground shadow-sm">
              <button
                type="button"
                onClick={() => onRetest()}
                className="inline-flex h-[30px] items-center gap-1.5 px-3 py-1 text-[11.5px] font-medium transition-colors hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <FlaskConical className="h-3.5 w-3.5" aria-hidden />
                <span>{t('history.detail.retest')}</span>
              </button>
              {hasSubsets && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label={t('history.moreActions')}
                      className="inline-flex h-[30px] items-center border-l border-white/20 px-1.5 py-1 transition-colors hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <ChevronDown className="h-3 w-3" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-52">
                    <DropdownMenuItem onSelect={() => onRetest()}>
                      {t('history.detail.retestAll', { count: results.length })}
                    </DropdownMenuItem>
                    {failedModels.length > 0 && (
                      <DropdownMenuItem
                        onSelect={() => onRetest(failedModels)}
                      >
                        <XCircle className="h-3.5 w-3.5 text-status-dead" />
                        {t('history.detail.retestFailed', {
                          count: failedModels.length,
                        })}
                      </DropdownMenuItem>
                    )}
                    {mismatchModels.length > 0 && (
                      <DropdownMenuItem
                        onSelect={() => onRetest(mismatchModels)}
                      >
                        <AlertTriangle className="h-3.5 w-3.5 text-status-cooling" />
                        {t('history.detail.retestMismatch', {
                          count: mismatchModels.length,
                        })}
                      </DropdownMenuItem>
                    )}
                    {passedModels.length > 0 &&
                      passedModels.length < results.length && (
                        <DropdownMenuItem
                          onSelect={() => onRetest(passedModels)}
                        >
                          <CheckCircle2 className="h-3.5 w-3.5 text-status-active" />
                          {t('history.detail.retestPassed', {
                            count: passedModels.length,
                          })}
                        </DropdownMenuItem>
                      )}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>

            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-[30px] gap-1.5 rounded-full px-2.5 text-[11.5px]"
              onClick={onStartCompare}
            >
              <GitCompareArrows className="h-3.5 w-3.5" aria-hidden />
              {t('history.detail.compare')}
            </Button>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-[30px] gap-1 rounded-full px-2.5 text-[11.5px]"
                >
                  <ClipboardCopy className="h-3.5 w-3.5" aria-hidden />
                  <span>{t('history.detail.copy')}</span>
                  <ChevronDown className="h-3 w-3 opacity-65" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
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

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-[30px] gap-1 rounded-full px-2.5 text-[11.5px]"
                >
                  <Code2 className="h-3.5 w-3.5" aria-hidden />
                  <span className="hidden xl:inline">
                    {t('history.detail.copyConfig')}
                  </span>
                  <ChevronDown className="h-3 w-3 opacity-65" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuItem
                  onSelect={() => handleCopyClientConfig('claudeCode')}
                >
                  Claude Code (.env)
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => handleCopyClientConfig('openaiCodex')}
                >
                  OpenAI / Codex (.env)
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => handleCopyClientConfig('cherryStudio')}
                >
                  Cherry Studio (JSON)
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => handleCopyClientConfig('curl')}
                >
                  cURL
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={savingPreset}
              onClick={onSaveAsPreset}
              className="h-[30px] gap-1 rounded-full px-2.5 text-[11.5px]"
              title={t('history.detail.saveAsPreset')}
            >
              <BookmarkPlus className="h-3.5 w-3.5" aria-hidden />
              <span className="hidden 2xl:inline">
                {t('history.detail.saveAsPreset')}
              </span>
            </Button>

            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={pinPending}
              onClick={onTogglePinned}
              title={
                run.pinned ? t('history.detail.unpin') : t('history.detail.pin')
              }
              aria-label={
                run.pinned ? t('history.detail.unpin') : t('history.detail.pin')
              }
              className={cn(
                'h-[30px] w-[30px] rounded-full',
                run.pinned && 'text-primary',
              )}
            >
              {run.pinned ? (
                <PinOff className="h-3.5 w-3.5" aria-hidden />
              ) : (
                <Pin className="h-3.5 w-3.5" aria-hidden />
              )}
            </Button>

            <Button
              type="button"
              variant="ghost"
              size="icon"
              title={t('common.delete')}
              aria-label={t('common.delete')}
              className="h-[30px] w-[30px] rounded-full text-muted-foreground hover:text-destructive"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden />
            </Button>
          </div>
        </div>
      </header>

      {!run.hasDetails && (
        <div className="flex items-start gap-2 rounded-xl border border-border/60 bg-foreground/[0.03] px-3 py-2 text-[11.5px] text-muted-foreground">
          <Info className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>{t('history.detail.legacyNotice')}</span>
        </div>
      )}

      {/* Compact Single-Row Liquid Glass KPI Summary Strip */}
      <section className="rounded-2xl border border-border/55 bg-background/45 px-4 py-2.5 shadow-soft">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <div className="flex items-baseline gap-2">
            <span className="text-[11px] text-muted-foreground">
              {t('history.detail.passRate')}
            </span>
            <span
              className={cn(
                'tabular text-[17px] font-semibold tracking-tight',
                rate === 100
                  ? 'text-status-active'
                  : rate !== null && rate < 50
                    ? 'text-status-dead'
                    : 'text-foreground',
              )}
            >
              {rate === null ? '—' : `${rate}%`}
            </span>
          </div>

          <div className="h-4 w-px bg-border/60" aria-hidden />

          <div className="flex items-baseline gap-1.5 text-[12px]">
            <span className="text-[11px] text-muted-foreground">
              {t('history.detail.passedOfTotal')}
            </span>
            <span className="tabular font-semibold text-foreground">
              {run.modelsPassed}/{run.modelsTotal}
            </span>
          </div>

          {run.modelsMismatch > 0 && (
            <>
              <div className="h-4 w-px bg-border/60" aria-hidden />
              <div className="flex items-baseline gap-1.5 text-[12px]">
                <span className="text-[11px] text-muted-foreground">
                  {t('history.detail.mismatches')}
                </span>
                <span className="tabular font-semibold text-status-cooling">
                  {run.modelsMismatch}
                </span>
              </div>
            </>
          )}

          <div className="h-4 w-px bg-border/60" aria-hidden />

          <div className="flex items-baseline gap-1.5 text-[12px]">
            <span className="text-[11px] text-muted-foreground">
              {t('history.detail.avgTtft')}
            </span>
            <span className="tabular font-mono font-semibold text-foreground">
              {formatLatencyMs(avgTtft)}
            </span>
          </div>

          <div className="h-4 w-px bg-border/60" aria-hidden />

          <div className="flex items-baseline gap-1.5 text-[12px]">
            <span className="text-[11px] text-muted-foreground">
              {t('history.detail.avgTps')}
            </span>
            <span className="tabular font-mono font-semibold text-foreground">
              {avgTps === null ? '—' : `${avgTps.toFixed(1)} tok/s`}
            </span>
          </div>

          <div className="min-w-[80px] flex-1">
            <PassBar
              passed={run.modelsPassed}
              failed={run.modelsFailed}
              total={run.modelsTotal}
            />
          </div>
        </div>
      </section>

      {/* Compact 1-Row Meta Pill Strip + Collapsible Full Run Parameters */}
      <section className="overflow-hidden rounded-xl border border-border/55 bg-card/50">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 px-3 py-2 text-[11px]">
          <span className="inline-flex items-center rounded-md bg-foreground/[0.06] px-2 py-0.5 font-medium text-foreground/85">
            {t(protocolShortLabelKey(run.protocol))}
            {run.rawUrlMode ? ' · #' : ''}
          </span>

          {run.profile && (
            <span className="inline-flex items-center rounded-md bg-primary/10 px-2 py-0.5 font-medium text-primary">
              {t(`lab.profile.${run.profile}`)}
            </span>
          )}

          <span className="inline-flex items-center gap-1 rounded-md bg-foreground/[0.045] px-2 py-0.5 font-mono text-muted-foreground">
            <KeyRound className="h-3 w-3 opacity-65" aria-hidden />
            {run.keyMasked ?? t('history.detail.noKey')}
          </span>

          {balance && (
            <span className="tabular inline-flex items-center gap-1 rounded-md bg-status-active/10 px-2 py-0.5 font-medium text-status-active">
              <Coins className="h-3 w-3 shrink-0" aria-hidden />
              {formatBalanceSummary(balance, t)}
            </span>
          )}

          <span className="tabular inline-flex items-center gap-1 text-muted-foreground">
            <Clock className="h-3 w-3 opacity-70" aria-hidden />
            {formatDuration(run.durationMs)}
            {run.cancelled && (
              <span className="ml-1 inline-flex items-center gap-0.5 text-status-cooling">
                <Ban className="h-3 w-3" aria-hidden />
                {t('history.cancelled')}
              </span>
            )}
          </span>

          <button
            type="button"
            aria-expanded={paramsExpanded}
            onClick={() => setParamsExpanded((v) => !v)}
            className="ml-auto inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
          >
            <SlidersHorizontal className="h-3 w-3" aria-hidden />
            <span>{t('history.detail.paramsTitle')}</span>
            {paramsExpanded ? (
              <ChevronDown className="h-3 w-3" />
            ) : (
              <ChevronRight className="h-3 w-3" />
            )}
          </button>
        </div>

        {paramsExpanded && (
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 border-t border-border/50 bg-foreground/[0.015] p-3 xl:grid-cols-3">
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
                  {formatBalanceSummary(balance, t)}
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
        )}
      </section>

      {/* Per-model results: Search, Sort, Filter & Expandable List */}
      <section className="space-y-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-[12px] font-semibold tracking-tight text-foreground/90">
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

          {/* Model search input */}
          {results.length > 3 && (
            <div className="relative min-w-[150px] max-w-[210px] flex-1">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground"
                aria-hidden
              />
              <input
                type="text"
                value={modelSearch}
                onChange={(e) => setModelSearch(e.target.value)}
                placeholder={t('history.detail.modelSearchPlaceholder')}
                aria-label={t('history.detail.modelSearchPlaceholder')}
                className="h-7 w-full rounded-full border border-border/60 bg-background/55 pl-7 pr-6 text-[11.5px] text-foreground placeholder:text-muted-foreground/75 focus-visible:border-primary/60 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-primary/15"
              />
              {modelSearch && (
                <button
                  type="button"
                  onClick={() => setModelSearch('')}
                  aria-label={t('common.clear')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          )}

          {/* Sort selector */}
          <div className="ml-auto flex items-center gap-2">
            {results.length > 1 && (
              <Select
                value={sortBy}
                onValueChange={(v) => setSortBy(v as ResultSort)}
              >
                <SelectTrigger
                  className="h-7 w-[7.75rem] rounded-full text-[11px]"
                  aria-label={t('history.detail.sort.aria')}
                >
                  <ArrowUpDown className="mr-1 h-3 w-3 opacity-65" />
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {RESULT_SORTS.map((s) => (
                    <SelectItem key={s} value={s} className="text-[11.5px]">
                      {t(`history.detail.sort.${s}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}

            {visible.length > 0 && (
              <button
                type="button"
                className="rounded-full px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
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
                  maxTtftMs={maxTtftMs}
                  expanded={expanded.has(key)}
                  onToggle={() =>
                    setExpanded((prev) => {
                      const next = new Set(prev);
                      if (next.has(key)) next.delete(key);
                      else next.add(key);
                      return next;
                    })
                  }
                  onCopy={(text, msg) => void copy(text, msg)}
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
