import { useMemo, useState } from 'react';
import {
  Claude,
  DeepSeek,
  Gemini,
  Ollama,
  OpenAI,
} from '@lobehub/icons';
import {
  AlertTriangle,
  ArrowRightLeft,
  Check,
  CheckCircle2,
  Cpu,
  Loader2,
  MessageSquare,
  Play,
  Repeat2,
  Search,
  SlidersHorizontal,
  Square,
  X,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import type {
  CapabilityBadge,
  CapabilityKey,
  DiscoveredModel,
  ProbeModelResult,
  ProbeProfile,
  ProtocolKind,
} from '@/lib/ipc/types';
import { CAPABILITY_EMOJI } from '@/lib/tester/report';
import { useTranslation } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import {
  capabilityLabelKey,
  DEEP_PROBE_CAPABILITIES,
  errorCategoryLabelKey,
  formatLatencyMs,
  protocolShortLabelKey,
  type DeepProbeCapability,
  type ModelFilterChip,
} from './types';

interface ModelListProps {
  models: DiscoveredModel[];
  results: Record<string, ProbeModelResult>;
  runningModels: Set<string>;
  selectedModels: Set<string>;
  onToggleModel: (modelId: string) => void;
  onSelectModels: (ids: string[]) => void;

  profile: ProbeProfile;
  onProfileChange: (profile: ProbeProfile) => void;
  deepCapabilities: DeepProbeCapability[];
  onToggleDeepCapability: (cap: DeepProbeCapability) => void;
  customPrompt: string;
  onCustomPromptChange: (value: string) => void;

  concurrency: number;
  onConcurrencyChange: (value: number) => void;

  isProbing: boolean;
  progress: { completed: number; total: number } | null;
  onRunSelected: () => void;
  onRunSingle: (modelId: string) => void;
  onRetryWithProtocol: (modelId: string, protocol: ProtocolKind) => void;
  onCancelProbe: () => void;
  onInspectModel: (modelId: string, tab: 'playground' | 'inspect') => void;
}

const FILTER_CHIPS: readonly ModelFilterChip[] = [
  'all',
  'passed',
  'failed',
  'vision',
  'tools',
  'reasoning',
  'files',
  'untested',
];

const PROBE_PROFILES: readonly ProbeProfile[] = [
  'identity',
  'ping',
  'deep',
  'custom',
];

function ModelFamilyIcon({ modelId }: { modelId: string }) {
  const lower = modelId.toLowerCase();
  if (lower.includes('claude') || lower.includes('anthropic')) {
    return <Claude.Color size={14} />;
  }
  if (lower.includes('gemini') || lower.includes('gemma')) {
    return <Gemini.Color size={14} />;
  }
  if (lower.includes('deepseek')) {
    return <DeepSeek.Color size={14} />;
  }
  if (
    lower.includes('gpt') ||
    lower.includes('codex') ||
    /^o[134]/.test(lower)
  ) {
    return <OpenAI size={14} />;
  }
  if (lower.includes('qwen') || lower.includes('llama')) {
    return <Ollama size={14} />;
  }
  return <Cpu className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />;
}

function mergeCapabilityBadges(
  model: DiscoveredModel,
  result?: ProbeModelResult,
): CapabilityBadge[] {
  const map = new Map<CapabilityKey, CapabilityBadge>();
  for (const b of model.capabilities) {
    map.set(b.capability, b);
  }
  if (result) {
    for (const probe of result.activeProbes) {
      map.set(probe.capability, {
        capability: probe.capability,
        source: probe.passed ? 'verified' : 'failed',
        detail: probe.detail,
      });
    }
  }
  return [...map.values()];
}

export function ModelList({
  models,
  results,
  runningModels,
  selectedModels,
  onToggleModel,
  onSelectModels,
  profile,
  onProfileChange,
  deepCapabilities,
  onToggleDeepCapability,
  customPrompt,
  onCustomPromptChange,
  concurrency,
  onConcurrencyChange,
  isProbing,
  progress,
  onRunSelected,
  onRunSingle,
  onRetryWithProtocol,
  onCancelProbe,
  onInspectModel,
}: ModelListProps) {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const [chip, setChip] = useState<ModelFilterChip>('all');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const filteredModels = useMemo(() => {
    const q = search.trim().toLowerCase();
    return models.filter((model) => {
      if (q && !model.id.toLowerCase().includes(q)) return false;
      const res = results[model.id];
      switch (chip) {
        case 'all':
          return true;
        case 'passed':
          return res?.status === 'passed';
        case 'failed':
          return res?.status === 'failed';
        case 'untested':
          return res === undefined;
        case 'vision':
        case 'tools':
        case 'reasoning':
        case 'files': {
          const merged = mergeCapabilityBadges(model, res);
          return merged.some(
            (b) => b.capability === chip && b.source !== 'failed',
          );
        }
      }
    });
  }, [models, results, search, chip]);

  const counts = useMemo(() => {
    let passed = 0;
    let failed = 0;
    for (const m of models) {
      const r = results[m.id];
      if (r?.status === 'passed') passed += 1;
      else if (r?.status === 'failed') failed += 1;
    }
    return { total: models.length, passed, failed };
  }, [models, results]);

  const selectTop5 = () => {
    const eligible = filteredModels
      .filter((m) => !m.skipBatchByDefault)
      .slice(0, 5)
      .map((m) => m.id);
    onSelectModels(eligible);
  };

  const selectAllFiltered = () => {
    const eligible = filteredModels
      .filter((m) => !m.skipBatchByDefault)
      .map((m) => m.id);
    onSelectModels(eligible);
  };

  const copyModelId = (modelId: string) => {
    void navigator.clipboard
      ?.writeText(modelId)
      .then(() => {
        setCopiedId(modelId);
        toast.success(t('lab.models.copiedId', { model: modelId }));
        window.setTimeout(() => {
          setCopiedId((cur) => (cur === modelId ? null : cur));
        }, 1200);
      })
      .catch(() => {});
  };

  return (
    <div className="panel flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Toolbar Row 1: Probe mode + Concurrency + Run/Stop */}
      <div className="panel-header gap-y-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label={t('lab.profile.aria')}
            className="seg-track"
          >
            {PROBE_PROFILES.map((p) => {
              const active = profile === p;
              return (
                <button
                  key={p}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-active={active}
                  onClick={() => onProfileChange(p)}
                  className="seg-item px-2.5 text-[11.5px]"
                >
                  {t(`lab.profile.${p}`)}
                </button>
              );
            })}
          </div>

          {profile === 'deep' && (
            <div className="flex flex-wrap items-center gap-1.5">
              {DEEP_PROBE_CAPABILITIES.map((cap) => {
                const checked = deepCapabilities.includes(cap);
                return (
                  <label
                    key={cap}
                    className={cn(
                      'inline-flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors select-none',
                      checked
                        ? 'border-primary/40 bg-primary/12 text-primary'
                        : 'border-border/60 bg-background/50 text-muted-foreground hover:text-foreground',
                    )}
                  >
                    <Checkbox
                      checked={checked}
                      onCheckedChange={() => onToggleDeepCapability(cap)}
                      className="h-3 w-3"
                    />
                    <span>
                      {CAPABILITY_EMOJI[cap]} {t(capabilityLabelKey(cap))}
                    </span>
                  </label>
                );
              })}
            </div>
          )}

          {profile === 'custom' && (
            <Input
              value={customPrompt}
              onChange={(e) => onCustomPromptChange(e.target.value)}
              placeholder={t('lab.profile.customPlaceholder')}
              aria-label={t('lab.profile.customPlaceholder')}
              className="h-7 w-56 rounded-full bg-background/60 px-3 text-[11.5px]"
            />
          )}
        </div>

        <div className="flex items-center gap-2">
          <label className="inline-flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
            <SlidersHorizontal className="h-3 w-3" aria-hidden />
            <span className="hidden sm:inline">
              {t('lab.models.concurrency')}
            </span>
            <select
              value={concurrency}
              onChange={(e) => onConcurrencyChange(Number(e.target.value))}
              aria-label={t('lab.models.concurrency')}
              className="h-7 rounded-full border border-border/70 bg-background/70 px-2 font-mono text-[11.5px] text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>

          {isProbing ? (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              className="h-8 gap-1.5 rounded-full px-3.5 text-[12px]"
              onClick={onCancelProbe}
            >
              <Square className="h-3 w-3 fill-current" />
              <span>
                {t('lab.models.stop')}
                {progress ? ` (${progress.completed}/${progress.total})` : ''}
              </span>
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              className="h-8 gap-1.5 rounded-full px-3.5 text-[12px]"
              disabled={selectedModels.size === 0}
              onClick={onRunSelected}
            >
              <Play className="h-3 w-3 fill-current" />
              <span>
                {t('lab.models.testSelected', { count: selectedModels.size })}
              </span>
            </Button>
          )}
        </div>
      </div>

      {/* Toolbar Row 2: Search + Filter Chips + Batch helpers */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 px-4 py-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <div className="relative min-w-[180px] max-w-[240px] flex-1">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('lab.models.searchPlaceholder')}
              aria-label={t('lab.models.searchPlaceholder')}
              className="h-7 w-full rounded-full border border-border/60 bg-background/60 pl-8 pr-7 text-[12px] text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                aria-label={t('common.clear')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1">
            {FILTER_CHIPS.map((id) => {
              const active = chip === id;
              const suffix =
                id === 'all'
                  ? ` ${counts.total}`
                  : id === 'passed' && counts.passed > 0
                    ? ` ${counts.passed}`
                    : id === 'failed' && counts.failed > 0
                      ? ` ${counts.failed}`
                      : '';
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setChip(id)}
                  className={cn(
                    'rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    active
                      ? 'bg-primary text-primary-foreground'
                      : 'bg-foreground/[0.05] text-muted-foreground hover:bg-foreground/[0.09] hover:text-foreground',
                  )}
                >
                  {t(`lab.filters.${id}`)}
                  {suffix && <span className="tabular opacity-85">{suffix}</span>}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1 text-[11px]">
          <button
            type="button"
            onClick={selectTop5}
            className="rounded-full px-2 py-0.5 font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t('lab.models.selectTop5')}
          </button>
          <button
            type="button"
            onClick={selectAllFiltered}
            className="rounded-full px-2 py-0.5 font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t('lab.models.selectFiltered')}
          </button>
          {selectedModels.size > 0 && (
            <button
              type="button"
              onClick={() => onSelectModels([])}
              className="rounded-full px-2 py-0.5 font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('common.clear')}
            </button>
          )}
        </div>
      </div>

      {/* Model rows */}
      <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-border/45">
        {filteredModels.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 text-center text-[12.5px] text-muted-foreground">
            <p>{t('lab.models.emptyFiltered')}</p>
          </div>
        ) : (
          filteredModels.map((model) => {
            const res = results[model.id];
            const isRunning = runningModels.has(model.id);
            const checked = selectedModels.has(model.id);
            const badges = mergeCapabilityBadges(model, res);

            return (
              <div
                key={model.id}
                className="row-hover group flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5 text-[12px]"
              >
                {/* Left: Checkbox + Icon + Model ID */}
                <div className="flex min-w-[210px] max-w-[300px] flex-1 items-center gap-2.5">
                  <Checkbox
                    checked={checked}
                    onCheckedChange={() => onToggleModel(model.id)}
                    aria-label={t('lab.models.selectModelAria', {
                      model: model.id,
                    })}
                  />
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background/70">
                    <ModelFamilyIcon modelId={model.id} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => copyModelId(model.id)}
                        title={t('lab.models.clickToCopy')}
                        className="truncate font-mono text-[12px] font-medium text-foreground hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
                      >
                        {model.id}
                      </button>
                      {copiedId === model.id && (
                        <Check className="h-3 w-3 shrink-0 text-status-active" />
                      )}
                      {model.skipBatchByDefault && (
                        <span className="rounded bg-foreground/[0.06] px-1 py-0.5 text-[9.5px] font-medium text-muted-foreground">
                          {t('lab.models.skippedBatch')}
                        </span>
                      )}
                    </div>

                    {/* Capability badges */}
                    {badges.length > 0 && (
                      <div className="mt-0.5 flex flex-wrap items-center gap-1">
                        {badges.map((badge) => {
                          const isVerified = badge.source === 'verified';
                          const isFailed = badge.source === 'failed';
                          return (
                            <Tooltip key={badge.capability}>
                              <TooltipTrigger asChild>
                                <span
                                  className={cn(
                                    'inline-flex items-center gap-0.5 rounded-full px-1.5 py-[1px] text-[10px] leading-tight',
                                    isVerified &&
                                      'bg-status-active/15 font-medium text-status-active border border-status-active/30',
                                    isFailed &&
                                      'border border-border/50 bg-foreground/[0.03] text-muted-foreground/60 line-through',
                                    !isVerified &&
                                      !isFailed &&
                                      'border border-border/70 bg-transparent text-muted-foreground',
                                  )}
                                >
                                  <span>{CAPABILITY_EMOJI[badge.capability]}</span>
                                  <span>
                                    {t(capabilityLabelKey(badge.capability))}
                                  </span>
                                </span>
                              </TooltipTrigger>
                              <TooltipContent side="bottom">
                                {t(`lab.capabilities.source.${badge.source}`)}
                                {badge.detail ? ` · ${badge.detail}` : ''}
                              </TooltipContent>
                            </Tooltip>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>

                {/* Middle: Telemetry / Reply Preview / Error Diagnosis */}
                <div className="min-w-[220px] flex-[2]">
                  {isRunning ? (
                    <div className="flex items-center gap-1.5 text-[11.5px] text-primary">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      <span>{t('lab.models.probing')}</span>
                    </div>
                  ) : res ? (
                    res.status === 'passed' ? (
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2 text-[11px]">
                          <span className="inline-flex items-center gap-1 font-medium text-status-active">
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            {t('lab.models.passed')}
                          </span>
                          <span className="tabular font-mono text-muted-foreground">
                            TTFT {formatLatencyMs(res.ttftMs)}
                          </span>
                          <span className="tabular font-mono text-muted-foreground">
                            {formatLatencyMs(res.totalMs)}
                          </span>
                          {res.tokensPerSec !== null && (
                            <span className="tabular font-mono text-foreground/85">
                              {res.tokensPerSec.toFixed(1)} tok/s
                            </span>
                          )}
                          {res.modelMismatch && res.returnedModel && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-status-cooling/15 px-2 py-0.5 text-[10.5px] font-medium text-status-cooling">
                              <AlertTriangle className="h-3 w-3" />
                              {t('lab.models.returnedModelMismatch', {
                                model: res.returnedModel,
                              })}
                            </span>
                          )}
                          {res.repetitionWarning && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-status-cooling/15 px-2 py-0.5 text-[10.5px] font-medium text-status-cooling">
                              <Repeat2 className="h-3 w-3" />
                              {t('lab.models.repetitionWarning')}
                            </span>
                          )}
                        </div>
                        {res.replyPreview && (
                          <p className="truncate text-[11.5px] text-muted-foreground">
                            {res.replyPreview}
                          </p>
                        )}
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span className="inline-flex items-center gap-1 rounded-full bg-status-dead/12 px-2 py-0.5 text-[11px] font-medium text-status-dead">
                              <XCircle className="h-3 w-3 shrink-0" />
                              {res.httpStatus ? `${res.httpStatus} · ` : ''}
                              {res.errorCategory
                                ? t(errorCategoryLabelKey(res.errorCategory))
                                : t('lab.models.failed')}
                            </span>
                          </TooltipTrigger>
                          {res.errorDetail && (
                            <TooltipContent
                              side="bottom"
                              className="max-w-sm break-words font-mono text-[11px]"
                            >
                              {res.errorDetail}
                            </TooltipContent>
                          )}
                        </Tooltip>

                        {res.suggestedProtocol && (
                          <button
                            type="button"
                            onClick={() =>
                              onRetryWithProtocol(
                                model.id,
                                res.suggestedProtocol!,
                              )
                            }
                            className="inline-flex items-center gap-1 rounded-full border border-primary/35 bg-primary/10 px-2.5 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/18 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <ArrowRightLeft className="h-3 w-3" />
                            {t('lab.models.retryWithProtocol', {
                              protocol: t(
                                protocolShortLabelKey(res.suggestedProtocol),
                              ),
                            })}
                          </button>
                        )}

                        {res.errorDetail && !res.suggestedProtocol && (
                          <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
                            {res.errorDetail}
                          </span>
                        )}
                      </div>
                    )
                  ) : (
                    <span className="text-[11px] text-muted-foreground/70">
                      {t('lab.models.untested')}
                    </span>
                  )}
                </div>

                {/* Right: Hover/quick actions */}
                <div className="flex shrink-0 items-center gap-1 opacity-85 transition-opacity group-hover:opacity-100">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={isRunning}
                    onClick={() => onRunSingle(model.id)}
                    className="h-7 gap-1 rounded-full px-2.5 text-[11px]"
                    title={t('lab.models.testOne')}
                  >
                    <Play className="h-3 w-3" />
                    <span>{t('lab.models.testOne')}</span>
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      onInspectModel(model.id, res ? 'inspect' : 'playground')
                    }
                    className="h-7 gap-1 rounded-full px-2.5 text-[11px]"
                    title={t('lab.models.chatInspect')}
                  >
                    <MessageSquare className="h-3 w-3" />
                    <span>{t('lab.models.chatInspect')}</span>
                  </Button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
