import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Brain,
  CheckCircle2,
  Copy,
  Eraser,
  FileSearch,
  Loader2,
  MessageSquare,
  Send,
  Square,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { getIpc } from '@/lib/ipc';
import type {
  ChatMessage,
  ChatStreamEvent,
  EndpointAuth,
  ProbeModelResult,
  ProtocolKind,
} from '@/lib/ipc/types';
import { buildClientSnippet } from '@/lib/tester/clientSnippets';
import { useTranslation } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { CapabilityIcon } from './CapabilityIcon';
import {
  capabilityLabelKey,
  errorCategoryLabelKey,
  formatLatencyMs,
  protocolShortLabelKey,
} from './types';

interface PlaygroundEntry {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string;
  error?: string;
}

interface StreamTelemetry {
  ttftMs: number | null;
  totalMs: number | null;
  tokensPerSec: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  returnedModel: string | null;
}

export interface ModelInspectorDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  modelId: string | null;
  initialTab: 'playground' | 'inspect';
  baseUrl: string;
  rawUrlMode: boolean;
  protocol: ProtocolKind;
  auth: EndpointAuth;
  ephemeralApiKey: string | null;
  keyMasked: string | null;
  probeResult: ProbeModelResult | null;
}

export function ModelInspectorDrawer({
  open,
  onOpenChange,
  modelId,
  initialTab,
  baseUrl,
  rawUrlMode,
  protocol,
  auth,
  ephemeralApiKey,
  keyMasked,
  probeResult,
}: ModelInspectorDrawerProps) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<'playground' | 'inspect'>(initialTab);
  const [systemPrompt, setSystemPrompt] = useState('');
  const [temperature, setTemperature] = useState<string>('0.7');
  const [enableReasoning, setEnableReasoning] = useState(false);
  const [draft, setDraft] = useState('');
  const [entries, setEntries] = useState<PlaygroundEntry[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [telemetry, setTelemetry] = useState<StreamTelemetry | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const activeRunRef = useRef<string | null>(null);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab, modelId, open]);

  useEffect(() => {
    // Reset chat when switching to a different model
    setEntries([]);
    setTelemetry(null);
    setDraft('');
  }, [modelId]);

  useEffect(() => {
    if (modelId === null && activeRunRef.current) {
      void getIpc().testerCancelProbe({ runId: activeRunRef.current });
      activeRunRef.current = null;
      setActiveRunId(null);
      setStreaming(false);
    }
  }, [modelId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [entries]);

  const stopStream = () => {
    const runId = activeRunRef.current;
    if (!runId) return;
    void getIpc().testerCancelProbe({ runId });
    activeRunRef.current = null;
    setActiveRunId(null);
    setStreaming(false);
  };

  const sendMessage = async () => {
    if (!modelId || streaming) return;
    const text = draft.trim();
    if (!text) return;

    const userEntry: PlaygroundEntry = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: text,
    };
    const assistantId = `a-${Date.now() + 1}`;
    const assistantEntry: PlaygroundEntry = {
      id: assistantId,
      role: 'assistant',
      content: '',
      reasoning: '',
    };

    const nextHistory: ChatMessage[] = [];
    if (systemPrompt.trim()) {
      nextHistory.push({ role: 'system', content: systemPrompt.trim() });
    }
    for (const e of entries) {
      if (!e.error) {
        nextHistory.push({ role: e.role, content: e.content });
      }
    }
    nextHistory.push({ role: 'user', content: text });

    setEntries((prev) => [...prev, userEntry, assistantEntry]);
    setDraft('');
    setStreaming(true);
    setTelemetry({
      ttftMs: null,
      totalMs: null,
      tokensPerSec: null,
      inputTokens: null,
      outputTokens: null,
      returnedModel: null,
    });

    const parsedTemp = Number(temperature);
    const tempVal = Number.isFinite(parsedTemp)
      ? Math.min(2, Math.max(0, parsedTemp))
      : null;

    const handleEvent = (ev: ChatStreamEvent) => {
      if (ev.kind === 'delta') {
        setEntries((prev) =>
          prev.map((item) =>
            item.id === assistantId
              ? {
                  ...item,
                  content: item.content + ev.text,
                  reasoning: ev.reasoning
                    ? (item.reasoning ?? '') + ev.reasoning
                    : item.reasoning,
                }
              : item,
          ),
        );
        if (ev.ttftMs !== null) {
          setTelemetry((prev) =>
            prev && prev.ttftMs === null ? { ...prev, ttftMs: ev.ttftMs } : prev,
          );
        }
      } else if (ev.kind === 'done') {
        setTelemetry((prev) => ({
          ttftMs: prev?.ttftMs ?? null,
          totalMs: ev.totalMs,
          tokensPerSec: ev.tokensPerSec,
          inputTokens: ev.inputTokens,
          outputTokens: ev.outputTokens,
          returnedModel: ev.returnedModel,
        }));
        activeRunRef.current = null;
        setActiveRunId(null);
        setStreaming(false);
      } else if (ev.kind === 'error') {
        setEntries((prev) =>
          prev.map((item) =>
            item.id === assistantId ? { ...item, error: ev.message } : item,
          ),
        );
        activeRunRef.current = null;
        setActiveRunId(null);
        setStreaming(false);
      }
    };

    try {
      const { runId } = await getIpc().testerChatStream(
        {
          baseUrl,
          rawUrlMode,
          auth,
          protocol,
          model: modelId,
          messages: nextHistory,
          temperature: tempVal,
          maxTokens: null,
          enableReasoning,
        },
        handleEvent,
      );
      activeRunRef.current = runId;
      setActiveRunId(runId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setEntries((prev) =>
        prev.map((item) =>
          item.id === assistantId ? { ...item, error: msg } : item,
        ),
      );
      setStreaming(false);
    }
  };

  const copyCurl = () => {
    if (!modelId) return;
    const snippet = buildClientSnippet('curl', {
      baseUrl,
      rawUrlMode,
      protocol,
      apiKey: ephemeralApiKey,
      keyMasked,
      modelId,
      includeSecret: false,
    });
    void navigator.clipboard
      ?.writeText(snippet)
      .then(() => toast.success(t('lab.drawer.copiedCurl')))
      .catch(() => toast.error(t('keys.toast.copyFailed')));
  };

  return (
    <Sheet open={open && modelId !== null} onOpenChange={onOpenChange}>
      {modelId !== null && (
        <SheetContent
          closeLabel={t('common.close')}
          className="w-[400px] sm:w-[420px]"
        >
          {/* Drawer Header */}
          <div className="border-b border-border/60 px-4 pb-3 pt-4">
            <div className="pr-8">
              <SheetTitle className="truncate font-mono text-[13.5px] font-semibold">
                {modelId}
              </SheetTitle>
              <SheetDescription className="mt-0.5 truncate text-[11.5px] text-muted-foreground">
                {t(protocolShortLabelKey(protocol))} · {baseUrl}
              </SheetDescription>
            </div>

            <div className="mt-3 flex items-center justify-between gap-2">
              <div role="tablist" className="seg-track">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'playground'}
                  data-active={tab === 'playground'}
                  onClick={() => setTab('playground')}
                  className="seg-item px-3 text-[11.5px]"
                >
                  <MessageSquare className="h-3.5 w-3.5" />
                  {t('lab.drawer.tabPlayground')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'inspect'}
                  data-active={tab === 'inspect'}
                  onClick={() => setTab('inspect')}
                  className="seg-item px-3 text-[11.5px]"
                >
                  <FileSearch className="h-3.5 w-3.5" />
                  {t('lab.drawer.tabInspect')}
                </button>
              </div>

              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1 rounded-full px-2.5 text-[11px]"
                onClick={copyCurl}
              >
                <Copy className="h-3 w-3" />
                cURL
              </Button>
            </div>
          </div>

          {tab === 'playground' ? (
            <div className="flex min-h-0 flex-1 flex-col">
              {/* Compact controls */}
              <div className="space-y-2 border-b border-border/50 px-4 py-2.5 text-[11.5px]">
                <Input
                  value={systemPrompt}
                  onChange={(e) => setSystemPrompt(e.target.value)}
                  placeholder={t('lab.drawer.systemPromptPlaceholder')}
                  aria-label={t('lab.drawer.systemPrompt')}
                  className="h-7 bg-background/60 text-[11.5px]"
                />
                <div className="flex items-center justify-between gap-3">
                  <label className="inline-flex items-center gap-1.5 text-muted-foreground">
                    <span>{t('lab.drawer.temperature')}</span>
                    <input
                      type="number"
                      min={0}
                      max={2}
                      step={0.1}
                      value={temperature}
                      onChange={(e) => setTemperature(e.target.value)}
                      className="h-6 w-14 rounded-md border border-border/70 bg-background/60 px-1.5 font-mono text-[11px] text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    />
                  </label>

                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-muted-foreground select-none">
                    <Brain className="h-3.5 w-3.5" />
                    <span>{t('lab.drawer.reasoning')}</span>
                    <Switch
                      checked={enableReasoning}
                      onCheckedChange={setEnableReasoning}
                    />
                  </label>

                  {entries.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        stopStream();
                        setEntries([]);
                        setTelemetry(null);
                      }}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
                    >
                      <Eraser className="h-3 w-3" />
                      {t('common.clear')}
                    </button>
                  )}
                </div>
              </div>

              {/* Message transcript */}
              <div
                ref={scrollRef}
                className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-4 py-3"
              >
                {entries.length === 0 ? (
                  <div className="py-10 text-center text-[12px] text-muted-foreground">
                    {t('lab.drawer.playgroundEmpty')}
                  </div>
                ) : (
                  entries.map((entry) => (
                    <div
                      key={entry.id}
                      className={cn(
                        'rounded-2xl px-3 py-2 text-[12px] leading-relaxed',
                        entry.role === 'user'
                          ? 'ml-8 bg-primary text-primary-foreground'
                          : 'surface-card mr-4 text-foreground',
                      )}
                    >
                      {entry.reasoning && (
                        <details className="mb-1.5 rounded-lg bg-foreground/[0.04] px-2 py-1 text-[11px] text-muted-foreground">
                          <summary className="cursor-pointer font-medium">
                            {t('lab.drawer.thinkingTrace')}
                          </summary>
                          <p className="mt-1 whitespace-pre-wrap break-words font-mono text-[10.5px]">
                            {entry.reasoning}
                          </p>
                        </details>
                      )}
                      {entry.error ? (
                        <div className="flex items-start gap-1.5 text-status-dead">
                          <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <span className="break-words">{entry.error}</span>
                        </div>
                      ) : (
                        <div className="whitespace-pre-wrap break-words">
                          {entry.content ||
                            (streaming ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
                            ) : (
                              ''
                            ))}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>

              {/* Telemetry footer + composer */}
              <div className="border-t border-border/60 px-4 py-3 space-y-2">
                {telemetry && (
                  <div className="tabular flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] font-mono text-muted-foreground">
                    <span>TTFT {formatLatencyMs(telemetry.ttftMs)}</span>
                    {telemetry.totalMs !== null && (
                      <span>Total {formatLatencyMs(telemetry.totalMs)}</span>
                    )}
                    {telemetry.tokensPerSec !== null && (
                      <span>{telemetry.tokensPerSec.toFixed(1)} tok/s</span>
                    )}
                    {telemetry.returnedModel &&
                      telemetry.returnedModel !== modelId && (
                        <span className="text-status-cooling">
                          → {telemetry.returnedModel}
                        </span>
                      )}
                  </div>
                )}

                <form
                  className="flex items-center gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void sendMessage();
                  }}
                >
                  <Input
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    placeholder={t('lab.drawer.chatPlaceholder')}
                    aria-label={t('lab.drawer.chatPlaceholder')}
                    className="h-8 flex-1 rounded-full bg-background/70 px-3 text-[12px]"
                  />
                  {streaming || activeRunId ? (
                    <Button
                      type="button"
                      variant="destructive"
                      size="icon"
                      className="h-8 w-8 shrink-0 rounded-full"
                      onClick={stopStream}
                      aria-label={t('lab.models.stop')}
                    >
                      <Square className="h-3.5 w-3.5 fill-current" />
                    </Button>
                  ) : (
                    <Button
                      type="submit"
                      size="icon"
                      disabled={!draft.trim()}
                      className="h-8 w-8 shrink-0 rounded-full"
                      aria-label={t('lab.drawer.send')}
                    >
                      <Send className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </form>
              </div>
            </div>
          ) : (
            /* Inspect Tab */
            <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-4 py-4 text-[12px]">
              {!probeResult ? (
                <div className="py-10 text-center text-muted-foreground">
                  {t('lab.drawer.inspectEmpty')}
                </div>
              ) : (
                <>
                  {/* Status & Model identity comparison */}
                  <div className="surface-card overflow-hidden rounded-xl divide-y divide-border/50">
                    <div className="flex items-center justify-between px-3 py-2">
                      <span className="text-muted-foreground">
                        {t('lab.drawer.status')}
                      </span>
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 font-medium',
                          probeResult.status === 'passed'
                            ? 'text-status-active'
                            : 'text-status-dead',
                        )}
                      >
                        {probeResult.status === 'passed' ? (
                          <CheckCircle2 className="h-3.5 w-3.5" />
                        ) : (
                          <XCircle className="h-3.5 w-3.5" />
                        )}
                        {probeResult.httpStatus ?? '—'} ·{' '}
                        {probeResult.status === 'passed'
                          ? t('lab.models.passed')
                          : probeResult.errorCategory
                            ? t(errorCategoryLabelKey(probeResult.errorCategory))
                            : t('lab.models.failed')}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3 px-3 py-2">
                      <span className="text-muted-foreground">
                        {t('lab.drawer.requestedModel')}
                      </span>
                      <code className="truncate font-mono text-[11.5px]">
                        {probeResult.modelId}
                      </code>
                    </div>
                    <div className="flex items-center justify-between gap-3 px-3 py-2">
                      <span className="text-muted-foreground">
                        {t('lab.drawer.returnedModel')}
                      </span>
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 truncate font-mono text-[11.5px]',
                          probeResult.modelMismatch &&
                            'font-semibold text-status-cooling',
                        )}
                      >
                        {probeResult.modelMismatch && (
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                        )}
                        {probeResult.returnedModel ?? '—'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between px-3 py-2">
                      <span className="text-muted-foreground">
                        {t('lab.drawer.latency')}
                      </span>
                      <span className="tabular font-mono text-[11.5px]">
                        TTFT {formatLatencyMs(probeResult.ttftMs)} / Total{' '}
                        {formatLatencyMs(probeResult.totalMs)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between px-3 py-2">
                      <span className="text-muted-foreground">
                        {t('lab.drawer.tokens')}
                      </span>
                      <span className="tabular font-mono text-[11.5px]">
                        {probeResult.inputTokens ?? '—'} in /{' '}
                        {probeResult.outputTokens ?? '—'} out
                        {probeResult.tokensPerSec !== null
                          ? ` (${probeResult.tokensPerSec.toFixed(1)} tok/s)`
                          : ''}
                      </span>
                    </div>
                  </div>

                  {/* Full reply or error detail */}
                  <section>
                    <h3 className="mb-1.5 px-1 text-[11px] font-medium text-muted-foreground">
                      {probeResult.status === 'passed'
                        ? t('lab.drawer.fullReply')
                        : t('lab.drawer.errorDetail')}
                    </h3>
                    <div className="surface-card rounded-xl p-3">
                      <pre className="whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed text-foreground/90">
                        {probeResult.fullReply ??
                          probeResult.replyPreview ??
                          probeResult.errorDetail ??
                          '—'}
                      </pre>
                    </div>
                  </section>

                  {/* Active probes breakdown */}
                  {probeResult.activeProbes.length > 0 && (
                    <section>
                      <h3 className="mb-1.5 px-1 text-[11px] font-medium text-muted-foreground">
                        {t('lab.drawer.activeProbes')}
                      </h3>
                      <div className="surface-card overflow-hidden rounded-xl divide-y divide-border/50">
                        {probeResult.activeProbes.map((ap) => (
                          <div
                            key={ap.capability}
                            className="flex items-start justify-between gap-2 px-3 py-2"
                          >
                            <div className="min-w-0">
                              <div className="inline-flex items-center gap-1.5 font-medium">
                                <CapabilityIcon
                                  capability={ap.capability}
                                  className="h-3.5 w-3.5"
                                />
                                <span>
                                  {t(capabilityLabelKey(ap.capability))}
                                </span>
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
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {/* Response headers */}
                  {Object.keys(probeResult.responseHeaders).length > 0 && (
                    <section>
                      <h3 className="mb-1.5 px-1 text-[11px] font-medium text-muted-foreground">
                        {t('lab.drawer.responseHeaders')}
                      </h3>
                      <div className="surface-card overflow-hidden rounded-xl divide-y divide-border/50">
                        {Object.entries(probeResult.responseHeaders).map(
                          ([k, v]) => (
                            <div
                              key={k}
                              className="flex items-start justify-between gap-3 px-3 py-1.5 font-mono text-[11px]"
                            >
                              <span className="shrink-0 text-muted-foreground">
                                {k}
                              </span>
                              <span className="min-w-0 break-all text-right">
                                {v}
                              </span>
                            </div>
                          ),
                        )}
                      </div>
                    </section>
                  )}
                </>
              )}
            </div>
          )}
        </SheetContent>
      )}
    </Sheet>
  );
}
