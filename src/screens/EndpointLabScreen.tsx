import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { KeyRound, Loader2, RefreshCw, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { useAddKeys, useInvalidateProbeHistory } from '@/hooks/useIpc';
import { useTauriEvent } from '@/hooks/useTauriEvent';
import { getIpc } from '@/lib/ipc';
import { customProviderId } from '@/lib/ipc';
import { getUiPreferences, useUiPreferences } from '@/lib/preferences';
import {
  inferCustomPoolPreset,
  normalizePoolBaseUrl,
  slugifyPoolName,
} from '@/lib/providers';
import {
  CustomPoolDialog,
  type PromotePoolContext,
} from '@/screens/CustomPoolDialog';
import type {
  BalanceSnapshot,
  CapabilityBadge,
  DetectedEndpoint,
  DiscoveredModel,
  EndpointAuth,
  EndpointPresetSummary,
  KeyProvider,
  Language,
  ParsedEndpointInput,
  ProbeModelResult,
  ProbeProfile,
  ProbeRunSummary,
  ProtocolKind,
  TesterClipboardPeek,
} from '@/lib/ipc/types';
import { useTranslation } from '@/lib/i18n';
import {
  buildClientSnippet,
  type ClientSnippetTarget,
} from '@/lib/tester/clientSnippets';
import {
  extractHost,
  maskApiKey,
  parseEndpointInput,
} from '@/lib/tester/parser';
import {
  providerDisplayName,
  type BuiltinProviderPreset,
} from '@/lib/tester/providerCatalog';
import {
  buildCopyReportPayload,
  type ReportFormat,
} from '@/lib/tester/report';
import { useWorkbench, useWorkbenchActions } from '@/stores/workbenchStore';
import { LabActionBar } from '@/features/endpoint-lab/LabActionBar';
import { LabHistoryRail } from '@/features/endpoint-lab/LabHistoryRail';
import { ModelInspectorDrawer } from '@/features/endpoint-lab/ModelInspectorDrawer';
import { ModelList } from '@/features/endpoint-lab/ModelList';
import { OmniPasteBar, VendorIcon } from '@/features/endpoint-lab/OmniPasteBar';
import { ProtocolStrip } from '@/features/endpoint-lab/ProtocolStrip';
import { catalogModelToCapabilities } from '@/features/endpoint-lab/catalogUtils';
import {
  DEEP_PROBE_CAPABILITIES,
  type DeepProbeCapability,
  type ProtocolSelection,
} from '@/features/endpoint-lab/types';

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

/** Matches the backend's accepted client run-id shape: `[A-Za-z0-9-]{1,64}`. */
export function newProbeRunId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function currentLanguage(lng: string): Language {
  return lng === 'zh-CN' || lng.startsWith('zh') ? 'zh-CN' : 'en';
}

function detectKeypoolImportProvider(
  baseUrl: string,
  apiKey: string,
): KeyProvider | null {
  const key = apiKey.trim();
  if (!key) return null;
  const lowerUrl = baseUrl.toLowerCase();
  if (lowerUrl.includes('openrouter.ai') || key.startsWith('sk-or-v1-')) {
    return 'openRouter';
  }
  if (lowerUrl.includes('api.deepseek.com') && key.startsWith('sk-')) {
    return 'deepSeek';
  }
  return null;
}

function inferManualCapabilities(modelId: string): CapabilityBadge[] {
  const lower = modelId.toLowerCase();
  const caps: CapabilityBadge[] = [];
  const add = (capability: CapabilityBadge['capability']) =>
    caps.push({ capability, source: 'inferred', detail: null });

  if (
    lower.includes('claude-3') ||
    lower.includes('claude-4') ||
    lower.includes('claude-5') ||
    lower.includes('claude-sonnet-') ||
    lower.includes('claude-opus-') ||
    lower.includes('claude-haiku-') ||
    lower.includes('claude-fable') ||
    lower.includes('gpt-4o') ||
    lower.includes('gpt-4.1') ||
    lower.includes('gpt-5') ||
    lower.includes('gpt-6') ||
    lower.includes('gemini-2') ||
    lower.includes('gemini-3') ||
    lower.includes('gemini-4') ||
    lower.includes('gemini-1.5') ||
    lower.includes('vision') ||
    lower.includes('vl')
  ) {
    add('vision');
  }
  if (
    lower.includes('claude') ||
    lower.includes('gpt-') ||
    lower.includes('gemini') ||
    lower.includes('deepseek') ||
    lower.includes('qwen') ||
    lower.includes('minimax') ||
    lower.includes('glm') ||
    lower.includes('kimi')
  ) {
    add('tools');
  }
  if (
    /^o[134]/.test(lower) ||
    lower.includes('r1') ||
    lower.includes('reasoner') ||
    lower.includes('thinking') ||
    lower.includes('gpt-5') ||
    lower.includes('gpt-6') ||
    lower.includes('claude-sonnet-4') ||
    lower.includes('claude-opus-4') ||
    lower.includes('claude-sonnet-5') ||
    lower.includes('claude-opus-5') ||
    lower.includes('claude-haiku-5') ||
    lower.includes('claude-fable') ||
    lower.includes('claude-3-7') ||
    lower.includes('gemini-2.5') ||
    lower.includes('gemini-3') ||
    lower.includes('gemini-4') ||
    lower.includes('deepseek-v4') ||
    lower.includes('deepseek-flash')
  ) {
    add('reasoning');
  }
  if (
    lower.includes('claude-3') ||
    lower.includes('claude-4') ||
    lower.includes('claude-5') ||
    lower.includes('claude-sonnet-') ||
    lower.includes('claude-opus-') ||
    lower.includes('claude-fable') ||
    lower.includes('gemini-2') ||
    lower.includes('gemini-3') ||
    lower.includes('gemini-4') ||
    lower.includes('gpt-5') ||
    lower.includes('gpt-6')
  ) {
    add('files');
  }
  return caps;
}

export interface EndpointLabScreenProps {
  /** True when the Lab tab is currently visible; kept mounted in background when false. */
  isActive?: boolean;
}

export function EndpointLabScreen({ isActive = true }: EndpointLabScreenProps) {
  const { t, i18n } = useTranslation();
  const wb = useWorkbench(
    'labHistoryOpen',
    'labResetNonce',
    'pendingLabAction',
  );
  const addKeys = useAddKeys();
  const wbActions = useWorkbenchActions();
  const invalidateHistory = useInvalidateProbeHistory();
  const lang = currentLanguage(i18n.language);

  // Clipboard peek
  const [clipboardPeek, setClipboardPeek] =
    useState<TesterClipboardPeek | null>(null);
  const [clipboardDismissed, setClipboardDismissed] = useState(false);

  // Endpoint session state
  const [baseUrl, setBaseUrl] = useState('');
  const [rawUrlMode, setRawUrlMode] = useState(false);
  const [apiKeys, setApiKeys] = useState<string[]>([]);
  const [activeKeyIndex, setActiveKeyIndex] = useState(0);
  const [vendorHint, setVendorHint] = useState<string | null>(null);
  const [candidateModels, setCandidateModels] = useState<string[]>([]);
  const [awaitingProviderChoice, setAwaitingProviderChoice] = useState(false);

  // Preset-backed auth state (plaintext stays in Rust SQLite)
  const [presetId, setPresetId] = useState<string | null>(null);
  const [presetLabel, setPresetLabel] = useState<string | null>(null);
  const [presetKeyMasked, setPresetKeyMasked] = useState<string | null>(null);
  // History-run-backed auth state (plaintext stays in Rust SQLite)
  const [historyRunId, setHistoryRunId] = useState<string | null>(null);
  const [historyRunKeyMasked, setHistoryRunKeyMasked] = useState<string | null>(
    null,
  );

  // Detection & model probe state
  const [detecting, setDetecting] = useState(false);
  const [detected, setDetected] = useState<DetectedEndpoint | null>(null);
  const [protocolSelection, setProtocolSelection] =
    useState<ProtocolSelection>('auto');

  const uiPrefs = useUiPreferences();
  const [profile, setProfile] = useState<ProbeProfile>(
    () => getUiPreferences().defaultLabProfile,
  );
  const [deepCapabilities, setDeepCapabilities] = useState<
    DeepProbeCapability[]
  >(['vision', 'tools', 'reasoning', 'structuredOutput']);
  const [customPrompt, setCustomPrompt] = useState('');
  const [concurrency, setConcurrency] = useState(
    () => getUiPreferences().defaultLabConcurrency,
  );
  const [autoTestTop3, setAutoTestTop3] = useState(
    () => getUiPreferences().defaultLabAutoTestTop3,
  );

  const [selectedModels, setSelectedModels] = useState<Set<string>>(new Set());
  const [manualModels, setManualModels] = useState<DiscoveredModel[]>([]);
  const [results, setResults] = useState<Record<string, ProbeModelResult>>({});
  const [testedOrder, setTestedOrder] = useState<string[]>([]);
  const [runningModels, setRunningModels] = useState<Set<string>>(new Set());
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [probeProgress, setProbeProgress] = useState<{
    completed: number;
    total: number;
  } | null>(null);

  // Report options
  const [reportFormat, setReportFormat] = useState<ReportFormat>(
    () => getUiPreferences().defaultReportFormat,
  );
  const [includeFullKey, setIncludeFullKey] = useState(false);
  const [testedOnly, setTestedOnly] = useState(false);

  // Inspector drawer
  const [inspectedModelId, setInspectedModelId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<'playground' | 'inspect'>(
    'playground',
  );

  // Presets & History rail data
  const [presets, setPresets] = useState<EndpointPresetSummary[]>([]);
  const [history, setHistory] = useState<ProbeRunSummary[]>([]);
  const [savingPreset, setSavingPreset] = useState(false);
  const [promoteContext, setPromoteContext] =
    useState<PromotePoolContext | null>(null);

  // The run whose progress events we accept. Set synchronously, before the
  // probe command is invoked, from a client-generated id — so the very first
  // progress event is already filtered, and a run can be cancelled before
  // the command returns. `null` means no run is in flight.
  const activeRunIdRef = useRef<string | null>(null);
  // Monotonic token for runDetect: only the latest request may apply its
  // result or clear `detecting`.
  const detectSeqRef = useRef(0);
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const lastResetNonceRef = useRef(wb.labResetNonce);

  const activeKey = apiKeys[activeKeyIndex] ?? '';
  const storedKeyMasked =
    (presetId !== null ? presetKeyMasked : null) ??
    (historyRunId !== null ? historyRunKeyMasked : null);
  const effectiveProtocol: ProtocolKind =
    protocolSelection === 'auto'
      ? (detected?.preferredProtocol ?? 'openaiChat')
      : protocolSelection;

  const buildAuth = useCallback(
    (
      overrideKey?: string,
      overridePresetId?: string | null,
    ): EndpointAuth => {
      const k = (overrideKey ?? activeKey).trim();
      if (k) return { kind: 'ephemeral', apiKey: k };
      if (overridePresetId !== undefined) {
        return overridePresetId !== null
          ? { kind: 'preset', presetId: overridePresetId }
          : { kind: 'none' };
      }
      if (presetId !== null && presetKeyMasked !== null) {
        return { kind: 'preset', presetId };
      }
      if (historyRunId !== null && historyRunKeyMasked !== null) {
        return { kind: 'historyRun', runId: historyRunId };
      }
      return { kind: 'none' };
    },
    [activeKey, presetId, presetKeyMasked, historyRunId, historyRunKeyMasked],
  );

  const refreshSavedLists = useCallback(async () => {
    try {
      const ipc = getIpc();
      const [presetList, historyList] = await Promise.all([
        ipc.testerPresetsList(),
        ipc.testerHistoryList({ limit: 30 }),
      ]);
      setPresets(presetList);
      setHistory(historyList);
    } catch (err) {
      toast.error(t('lab.toast.savedListsFailed'), {
        id: 'lab-saved-lists-failed',
        description: err instanceof Error ? err.message : String(err),
        action: {
          label: t('common.retry'),
          onClick: () => void refreshSavedListsRef.current(),
        },
      });
    }
  }, [t]);
  const refreshSavedListsRef = useRef(refreshSavedLists);
  refreshSavedListsRef.current = refreshSavedLists;

  const refreshClipboardPeek = useCallback(async () => {
    try {
      const peek = await getIpc().testerPeekClipboard();
      setClipboardPeek(peek);
      if (peek.detected) {
        setClipboardDismissed(false);
      }
    } catch {
      /* clipboard may be unavailable */
    }
  }, []);

  useEffect(() => {
    void refreshSavedLists();
  }, [refreshSavedLists]);

  useEffect(() => {
    if (!isActive || !uiPrefs.labClipboardPeek) {
      if (!uiPrefs.labClipboardPeek) setClipboardPeek(null);
      return;
    }
    void refreshClipboardPeek();
    const onFocus = () => {
      void refreshClipboardPeek();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [isActive, refreshClipboardPeek, uiPrefs.labClipboardPeek]);

  // Subscribe to streaming probe progress events. Strictly filtered by the
  // active run id: events from a cancelled/superseded run (or any run this
  // screen did not start) are dropped.
  useTauriEvent('tester:probe-progress', (ev) => {
    if (
      activeRunIdRef.current === null ||
      ev.runId !== activeRunIdRef.current
    ) {
      return;
    }
    setProbeProgress({ completed: ev.completed, total: ev.total });
    if (ev.phase === 'running') {
      setRunningModels((prev) => {
        if (prev.has(ev.modelId)) return prev;
        const next = new Set(prev);
        next.add(ev.modelId);
        return next;
      });
    } else {
      setRunningModels((prev) => {
        if (!prev.has(ev.modelId)) return prev;
        const next = new Set(prev);
        next.delete(ev.modelId);
        return next;
      });
      if (ev.result) {
        const res = ev.result;
        setResults((prev) => ({ ...prev, [res.modelId]: res }));
        setTestedOrder((prev) =>
          prev.includes(res.modelId) ? prev : [...prev, res.modelId],
        );
      }
    }
  });

  /**
   * Abandon the in-flight probe run (if any): ask the backend to stop it and
   * immediately stop accepting its progress events and final results.
   */
  const cancelActiveRun = useCallback(() => {
    const runId = activeRunIdRef.current;
    if (runId === null) return;
    activeRunIdRef.current = null;
    void getIpc()
      .testerCancelProbe({ runId })
      .catch(() => {
        /* already finished */
      });
    setActiveRunId(null);
    setRunningModels(new Set());
    setProbeProgress(null);
  }, []);

  // Reset session when TopBar "New Session" is clicked
  useEffect(() => {
    if (wb.labResetNonce === lastResetNonceRef.current) return;
    lastResetNonceRef.current = wb.labResetNonce;
    cancelActiveRun();
    // Invalidate any in-flight detect so it cannot repopulate the session.
    detectSeqRef.current += 1;
    setDetecting(false);
    setBaseUrl('');
    setRawUrlMode(false);
    setApiKeys([]);
    setActiveKeyIndex(0);
    setVendorHint(null);
    setCandidateModels([]);
    setAwaitingProviderChoice(false);
    setPresetId(null);
    setPresetLabel(null);
    setPresetKeyMasked(null);
    setHistoryRunId(null);
    setHistoryRunKeyMasked(null);
    setDetected(null);
    setManualModels([]);
    setProtocolSelection('auto');
    setSelectedModels(new Set());
    setResults({});
    setTestedOrder([]);
    setRunningModels(new Set());
    setProbeProgress(null);
    setInspectedModelId(null);
  }, [wb.labResetNonce, cancelActiveRun]);

  const runProbeForModels = useCallback(
    async (
      modelIds: string[],
      overrides?: {
        baseUrl?: string;
        rawUrlMode?: boolean;
        auth?: EndpointAuth;
        protocol?: ProtocolKind;
        presetId?: string | null;
        vendorHint?: string | null;
        balance?: BalanceSnapshot | null;
      },
    ) => {
      if (modelIds.length === 0) return;
      // One run at a time: every run-starting control is disabled while
      // probing, and this ref check also blocks a second click that lands
      // before React has re-rendered.
      if (activeRunIdRef.current !== null) return;
      const targetUrl = (overrides?.baseUrl ?? baseUrl).trim();
      if (!targetUrl) return;
      const targetRaw = overrides?.rawUrlMode ?? rawUrlMode;
      const targetAuth = overrides?.auth ?? buildAuth();
      const targetProtocol = overrides?.protocol ?? effectiveProtocol;
      const targetPresetId =
        overrides?.presetId !== undefined ? overrides.presetId : presetId;
      const targetVendor =
        overrides?.vendorHint !== undefined ? overrides.vendorHint : vendorHint;

      const runId = newProbeRunId();
      activeRunIdRef.current = runId;
      setActiveRunId(runId);
      setProbeProgress({ completed: 0, total: modelIds.length });
      setRunningModels(new Set(modelIds));

      try {
        const out = await getIpc().testerProbeModels({
          runId,
          baseUrl: targetUrl,
          rawUrlMode: targetRaw,
          auth: targetAuth,
          protocol: targetProtocol,
          models: modelIds,
          profile,
          customPrompt:
            profile === 'custom' && customPrompt.trim()
              ? customPrompt.trim()
              : null,
          concurrency,
          language: lang,
          activeCapabilities: profile === 'deep' ? deepCapabilities : [],
          presetId: targetPresetId,
          vendorHint: targetVendor,
          saveHistory: true,
          balance:
            overrides?.balance !== undefined
              ? overrides.balance
              : (detected?.balance ?? null),
        });
        if (out.historyId) void invalidateHistory();
        // Cancelled by a new detect / session reset: the results belong to
        // a session the user has already left. History still refreshes.
        if (activeRunIdRef.current !== runId) {
          if (out.historyId) void refreshSavedLists();
          return;
        }
        const merged: Record<string, ProbeModelResult> = {};
        for (const r of out.results) {
          merged[r.modelId] = r;
        }
        setResults((prev) => ({ ...prev, ...merged }));
        setTestedOrder((prev) => {
          const next = [...prev];
          for (const r of out.results) {
            if (!next.includes(r.modelId)) next.push(r.modelId);
          }
          return next;
        });
        if (out.historyId) {
          void refreshSavedLists();
          const historyId = out.historyId;
          const passed = out.results.filter((r) => r.status === 'passed').length;
          toast.success(
            t('lab.toast.runRecorded', {
              passed,
              total: out.results.length,
            }),
            {
              id: 'lab-run-recorded',
              action: {
                label: t('lab.toast.viewRecord'),
                onClick: () => wbActions.openHistoryRun(historyId),
              },
            },
          );
        }
      } catch (err) {
        if (activeRunIdRef.current === runId) {
          toast.error(err instanceof Error ? err.message : String(err));
        }
      } finally {
        // Only tear down state that still belongs to this run.
        if (activeRunIdRef.current === runId) {
          activeRunIdRef.current = null;
          setActiveRunId(null);
          setRunningModels(new Set());
          setProbeProgress(null);
        }
      }
    },
    [
      baseUrl,
      rawUrlMode,
      buildAuth,
      effectiveProtocol,
      presetId,
      vendorHint,
      profile,
      customPrompt,
      concurrency,
      lang,
      deepCapabilities,
      refreshSavedLists,
      detected,
      invalidateHistory,
      t,
      wbActions,
    ],
  );

  const runDetect = useCallback(
    async (opts: {
      baseUrl: string;
      rawUrlMode: boolean;
      auth: EndpointAuth;
      protocolHint: ProtocolKind | null;
      vendorHint: string | null;
      candidateModels: string[];
      presetId?: string | null;
      triggerAutoTest?: boolean;
      /** Select exactly these models (e.g. re-testing a history run). */
      preselectModels?: string[];
    }) => {
      const trimmedUrl = opts.baseUrl.trim();
      if (!trimmedUrl) return;
      const seq = ++detectSeqRef.current;
      // A new endpoint invalidates any probe still running against the old one.
      cancelActiveRun();
      setDetecting(true);
      setManualModels([]);
      setResults({});
      setTestedOrder([]);
      try {
        const res = await getIpc().testerDetectEndpoint({
          baseUrl: trimmedUrl,
          rawUrlMode: opts.rawUrlMode,
          auth: opts.auth,
          protocolHint: opts.protocolHint,
          vendorHint: opts.vendorHint,
          candidateModels: opts.candidateModels,
        });
        if (seq !== detectSeqRef.current) return;
        setDetected(res);
        setBaseUrl(res.normalizedBaseUrl);
        setRawUrlMode(res.rawUrlMode);
        setVendorHint(res.vendorHint ?? opts.vendorHint);
        const defaultSelected = res.models
          .filter((m) => !m.skipBatchByDefault)
          .slice(0, 3)
          .map((m) => m.id);
        const preselect = opts.preselectModels ?? [];
        if (preselect.length > 0) {
          // Models the catalog no longer lists come back as manual entries.
          const known = new Set(res.models.map((m) => m.id));
          const extras: DiscoveredModel[] = preselect
            .filter((id) => !known.has(id))
            .map((id) => ({
              id,
              ownedBy: null,
              supportedProtocols: [opts.protocolHint ?? res.preferredProtocol],
              capabilities: inferManualCapabilities(id),
              skipBatchByDefault: false,
            }));
          if (extras.length > 0) setManualModels(extras);
          setSelectedModels(new Set(preselect));
        } else {
          setSelectedModels(new Set(defaultSelected));
        }

        if (opts.triggerAutoTest && defaultSelected.length > 0) {
          void runProbeForModels(defaultSelected, {
            baseUrl: res.normalizedBaseUrl,
            rawUrlMode: res.rawUrlMode,
            auth: opts.auth,
            protocol:
              opts.protocolHint ?? res.preferredProtocol,
            presetId: opts.presetId ?? null,
            vendorHint: res.vendorHint ?? opts.vendorHint,
            balance: res.balance,
          });
        }
      } catch (err) {
        if (seq === detectSeqRef.current) {
          toast.error(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (seq === detectSeqRef.current) setDetecting(false);
      }
    },
    [cancelActiveRun, runProbeForModels],
  );

  const applyParsedInput = useCallback(
    (parsed: ParsedEndpointInput, opts?: { hadExplicitUrl?: boolean }) => {
      if (!parsed.baseUrl) {
        if (parsed.apiKeys.length > 0) {
          // Generic `sk-...` key with no URL: load key and open 1-click provider picker
          setApiKeys(parsed.apiKeys);
          setActiveKeyIndex(0);
          setPresetId(null);
          setPresetLabel(null);
          setPresetKeyMasked(null);
          setHistoryRunId(null);
          setHistoryRunKeyMasked(null);
          setCandidateModels(parsed.candidateModels);
          setAwaitingProviderChoice(true);
          return;
        }
        toast.error(t('lab.paste.noUrlDetected'));
        return;
      }
      setAwaitingProviderChoice(false);
      setBaseUrl(parsed.baseUrl);
      setRawUrlMode(parsed.rawUrlMode);
      setApiKeys(parsed.apiKeys);
      setActiveKeyIndex(0);
      setVendorHint(parsed.vendorHint);
      setCandidateModels(parsed.candidateModels);
      setPresetId(null);
      setPresetLabel(null);
      setPresetKeyMasked(null);
      setHistoryRunId(null);
      setHistoryRunKeyMasked(null);
      setProtocolSelection(parsed.protocolHint ?? 'auto');

      if (opts?.hadExplicitUrl === false && parsed.vendorHint) {
        toast.info(
          t('lab.toast.autoMatchedProvider', { vendor: parsed.vendorHint }),
        );
      }

      const auth: EndpointAuth = parsed.apiKeys[0]
        ? { kind: 'ephemeral', apiKey: parsed.apiKeys[0] }
        : { kind: 'none' };

      void runDetect({
        baseUrl: parsed.baseUrl,
        rawUrlMode: parsed.rawUrlMode,
        auth,
        protocolHint: parsed.protocolHint,
        vendorHint: parsed.vendorHint,
        candidateModels: parsed.candidateModels,
        presetId: null,
        triggerAutoTest: autoTestTop3,
      });
    },
    [autoTestTop3, runDetect, t],
  );

  const handlePasteRawText = useCallback(
    (raw: string) => {
      const parsed = parseEndpointInput(raw);
      const hadExplicitUrl = /https?:\/\//i.test(raw);
      applyParsedInput(parsed, { hadExplicitUrl });
    },
    [applyParsedInput],
  );

  const handleSelectBuiltinProvider = useCallback(
    (preset: BuiltinProviderPreset, overrideKey?: string) => {
      const keyToUse = (overrideKey ?? activeKey).trim();
      setAwaitingProviderChoice(false);
      setBaseUrl(preset.baseUrl);
      setRawUrlMode(false);
      setVendorHint(providerDisplayName(preset, lang));
      setProtocolSelection(preset.protocol);
      setPresetId(null);
      setPresetLabel(null);
      setPresetKeyMasked(null);
      setHistoryRunId(null);
      setHistoryRunKeyMasked(null);
      setCandidateModels([]);
      if (overrideKey !== undefined) {
        setApiKeys(keyToUse ? [keyToUse] : []);
        setActiveKeyIndex(0);
      }

      if (preset.keyOptional || keyToUse) {
        const auth: EndpointAuth = keyToUse
          ? { kind: 'ephemeral', apiKey: keyToUse }
          : { kind: 'none' };
        void runDetect({
          baseUrl: preset.baseUrl,
          rawUrlMode: false,
          auth,
          protocolHint: preset.protocol,
          vendorHint: preset.vendorHint,
          candidateModels: [],
          presetId: null,
          triggerAutoTest: false,
        });
      } else {
        setDetected(null);
        setManualModels([]);
        setResults({});
        setTestedOrder([]);
        window.setTimeout(() => apiKeyInputRef.current?.focus(), 0);
      }
    },
    [activeKey, lang, runDetect],
  );

  const handleSubmitCustomUrlWithPendingKeys = useCallback(
    (customUrl: string) => {
      const trimmed = customUrl.trim();
      if (!trimmed) return;
      const withScheme = /^https?:\/\//i.test(trimmed)
        ? trimmed
        : `https://${trimmed}`;
      const combined =
        apiKeys.length > 0 ? `${withScheme}\n${apiKeys.join('\n')}` : withScheme;
      handlePasteRawText(combined);
    },
    [apiKeys, handlePasteRawText],
  );

  const handleConsumeClipboard = useCallback(async () => {
    try {
      const parsed = await getIpc().testerConsumeClipboard();
      setClipboardDismissed(true);
      setClipboardPeek(null);
      if (!parsed || !parsed.baseUrl) {
        toast.info(t('lab.clipboard.empty'));
        return;
      }
      applyParsedInput(parsed);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [applyParsedInput, t]);

  // Process handoff actions from Popover / ⌘⇧V / ⌘K direct paste
  useEffect(() => {
    const action = wb.pendingLabAction;
    if (!action) return;
    wb.setPendingLabAction(null);
    if (action.kind === 'consumeClipboard') {
      void handleConsumeClipboard();
    } else if (action.kind === 'pasteText') {
      handlePasteRawText(action.text);
    } else if (action.kind === 'loadHistoryRun') {
      void handleLoadHistoryRunRef.current(action.run, action.models);
    }
  }, [wb, handleConsumeClipboard, handlePasteRawText]);

  // Document-level paste listener ONLY when Endpoint Lab is actively visible and focus is NOT in an input
  useEffect(() => {
    if (!isActive) return;
    const onPaste = (e: ClipboardEvent) => {
      if (isEditableElement(e.target) || isEditableElement(document.activeElement)) {
        return;
      }
      const text = e.clipboardData?.getData('text');
      if (!text || !text.trim()) return;
      const parsed = parseEndpointInput(text);
      if (parsed.baseUrl || parsed.apiKeys.length > 0) {
        e.preventDefault();
        applyParsedInput(parsed, { hadExplicitUrl: /https?:\/\//i.test(text) });
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [isActive, applyParsedInput]);

  const handleManualDetect = () => {
    void runDetect({
      baseUrl,
      rawUrlMode,
      auth: buildAuth(),
      protocolHint: protocolSelection === 'auto' ? null : protocolSelection,
      vendorHint,
      candidateModels,
      presetId,
      triggerAutoTest: false,
    });
  };

  const handleCancelProbe = () => {
    const runId = activeRunIdRef.current ?? activeRunId;
    if (runId) {
      void getIpc()
        .testerCancelProbe({ runId })
        .catch(() => {
          /* already finished */
        });
    }
  };

  const handleRetryWithProtocol = (modelId: string, nextProto: ProtocolKind) => {
    if (activeRunIdRef.current !== null) return;
    setProtocolSelection(nextProto);
    void runProbeForModels([modelId], { protocol: nextProto });
  };

  const handleLoadPreset = (
    preset: EndpointPresetSummary,
    fromRun?: { protocol: ProtocolKind; models: string[] },
  ) => {
    setBaseUrl(preset.baseUrl);
    setRawUrlMode(preset.rawUrlMode);
    setApiKeys([]);
    setActiveKeyIndex(0);
    setVendorHint(preset.vendorHint);
    setCandidateModels([]);
    setPresetId(preset.id);
    setPresetLabel(preset.label);
    setPresetKeyMasked(preset.keyMasked);
    setHistoryRunId(null);
    setHistoryRunKeyMasked(null);
    const protocolHint = fromRun?.protocol ?? preset.protocolHint;
    setProtocolSelection(protocolHint ?? 'auto');

    const auth: EndpointAuth = preset.hasKey
      ? { kind: 'preset', presetId: preset.id }
      : { kind: 'none' };

    void runDetect({
      baseUrl: preset.baseUrl,
      rawUrlMode: preset.rawUrlMode,
      auth,
      protocolHint,
      vendorHint: preset.vendorHint,
      candidateModels: [],
      presetId: preset.id,
      triggerAutoTest: false,
      preselectModels: fromRun?.models,
    });
  };

  /**
   * Re-open a recorded run: same endpoint, protocol, probe settings, model
   * selection and (when stored in Rust SQLite) its API key without exposing
   * plaintext over IPC. Legacy pre-v14 runs without a saved key fall back to
   * matching presets / newer runs for the same host + masked key before
   * prompting the user to paste the key again.
   */
  const handleLoadHistoryRun = async (
    run: ProbeRunSummary,
    models: string[] = [],
  ) => {
    if (run.profile) setProfile(run.profile);
    if (run.profile === 'custom' && run.customPrompt) {
      setCustomPrompt(run.customPrompt);
    }
    if (run.concurrency !== null) setConcurrency(run.concurrency);
    if (run.profile === 'deep') {
      const caps = run.activeCapabilities.filter(
        (c): c is DeepProbeCapability =>
          (DEEP_PROBE_CAPABILITIES as readonly string[]).includes(c),
      );
      if (caps.length > 0) setDeepCapabilities(caps);
    }

    let presetList = presets;
    let linkedPreset = run.presetId
      ? (presetList.find((p) => p.id === run.presetId) ?? null)
      : null;
    if (
      (!linkedPreset && run.presetId) ||
      (!run.hasKey && run.keyMasked && presetList.length === 0)
    ) {
      // The Lab may have been mounted by this very action, before its
      // preset list loaded.
      try {
        presetList = await getIpc().testerPresetsList();
        setPresets(presetList);
        if (run.presetId) {
          linkedPreset = presetList.find((p) => p.id === run.presetId) ?? null;
        }
      } catch {
        /* fall through */
      }
    }
    if (linkedPreset && (linkedPreset.hasKey || !run.hasKey)) {
      handleLoadPreset(linkedPreset, { protocol: run.protocol, models });
      return;
    }

    // For legacy pre-v14 runs that have no saved key on the row itself, check
    // whether a saved preset or a newer history run for the same host + masked
    // key already stores the secret.
    const runHost = (extractHost(run.baseUrl) ?? run.host).toLowerCase();
    let fallbackPreset: EndpointPresetSummary | null = null;
    let fallbackHistoryRun: ProbeRunSummary | null = null;
    if (!run.hasKey && run.keyMasked) {
      fallbackPreset =
        presetList.find(
          (p) =>
            p.hasKey &&
            p.keyMasked === run.keyMasked &&
            (extractHost(p.baseUrl) ?? '').toLowerCase() === runHost,
        ) ?? null;
      if (!fallbackPreset) {
        fallbackHistoryRun =
          history.find(
            (h) =>
              h.hasKey &&
              h.keyMasked === run.keyMasked &&
              (extractHost(h.baseUrl) ?? h.host).toLowerCase() === runHost,
          ) ?? null;
      }
    }

    if (fallbackPreset) {
      handleLoadPreset(fallbackPreset, { protocol: run.protocol, models });
      return;
    }

    const activeHistoryAuthRun = run.hasKey ? run : fallbackHistoryRun;
    const auth: EndpointAuth = activeHistoryAuthRun
      ? { kind: 'historyRun', runId: activeHistoryAuthRun.id }
      : { kind: 'none' };

    setBaseUrl(run.baseUrl);
    setRawUrlMode(run.rawUrlMode);
    setApiKeys([]);
    setActiveKeyIndex(0);
    setVendorHint(run.vendorHint);
    setCandidateModels([]);
    setPresetId(linkedPreset?.id ?? null);
    setPresetLabel(linkedPreset?.label ?? null);
    setPresetKeyMasked(null);
    setHistoryRunId(activeHistoryAuthRun?.id ?? null);
    setHistoryRunKeyMasked(
      activeHistoryAuthRun
        ? (activeHistoryAuthRun.keyMasked ?? run.keyMasked ?? '•••')
        : null,
    );
    setProtocolSelection(run.protocol);
    if (!activeHistoryAuthRun && run.keyMasked) {
      toast.info(t('lab.toast.historyKeyNeeded', { key: run.keyMasked }), {
        id: 'lab-history-key-needed',
      });
      window.setTimeout(() => apiKeyInputRef.current?.focus(), 0);
    }
    void runDetect({
      baseUrl: run.baseUrl,
      rawUrlMode: run.rawUrlMode,
      auth,
      protocolHint: run.protocol,
      vendorHint: run.vendorHint,
      candidateModels: [],
      presetId: linkedPreset?.id ?? null,
      triggerAutoTest: false,
      preselectModels: models,
    });
  };
  const handleLoadHistoryRunRef = useRef(handleLoadHistoryRun);
  handleLoadHistoryRunRef.current = handleLoadHistoryRun;

  const handleSavePreset = async (label: string) => {
    if (!baseUrl.trim()) return;
    setSavingPreset(true);
    try {
      const saved = await getIpc().testerPresetsSave({
        id: presetId,
        label,
        baseUrl: baseUrl.trim(),
        rawUrlMode,
        protocolHint:
          protocolSelection === 'auto' ? effectiveProtocol : protocolSelection,
        vendorHint,
        auth: buildAuth(),
      });
      setPresetId(saved.id);
      setPresetLabel(saved.label);
      setPresetKeyMasked(saved.keyMasked);
      setHistoryRunId(null);
      setHistoryRunKeyMasked(null);
      toast.success(t('lab.toast.presetSaved', { label: saved.label }));
      void refreshSavedLists();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPreset(false);
    }
  };

  const handleRenamePreset = async (
    preset: EndpointPresetSummary,
    nextLabel: string,
  ) => {
    try {
      await getIpc().testerPresetsSave({
        id: preset.id,
        label: nextLabel,
        baseUrl: preset.baseUrl,
        rawUrlMode: preset.rawUrlMode,
        protocolHint: preset.protocolHint,
        vendorHint: preset.vendorHint,
        auth: preset.hasKey
          ? { kind: 'preset', presetId: preset.id }
          : { kind: 'none' },
      });
      if (presetId === preset.id) {
        setPresetLabel(nextLabel);
      }
      toast.success(t('lab.toast.presetRenamed'));
      void refreshSavedLists();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeletePreset = async (id: string) => {
    try {
      await getIpc().testerPresetsDelete({ id });
      if (presetId === id) {
        setPresetId(null);
        setPresetLabel(null);
        setPresetKeyMasked(null);
      }
      toast.success(t('lab.toast.presetDeleted'));
      void refreshSavedLists();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteHistoryRun = async (id: string) => {
    try {
      await getIpc().testerHistoryDelete({ id });
      if (historyRunId === id) {
        setHistoryRunId(null);
        setHistoryRunKeyMasked(null);
      }
      void refreshSavedLists();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyReport = async () => {
    if (!detected) return;
    const keyMaskedDisplay = activeKey.trim()
      ? maskApiKey(activeKey.trim())
      : storedKeyMasked;
    const { reportMasked, reportTemplateWithKeyPlaceholder } =
      buildCopyReportPayload({
        format: reportFormat,
        testedOnly,
        keyMasked: keyMaskedDisplay,
        ephemeralApiKey: activeKey.trim() || null,
        vendorHint: vendorHint ?? detected.vendorHint,
        baseUrl: baseUrl || detected.normalizedBaseUrl,
        protocol: effectiveProtocol,
        models,
        results,
        testedOrder,
        language: lang,
      });

    try {
      await getIpc().testerCopyReport({
        reportMasked,
        reportTemplateWithKeyPlaceholder,
        includeFullKey,
        auth: buildAuth(),
      });
      toast.success(
        includeFullKey
          ? t('lab.toast.reportCopiedFull')
          : t('lab.toast.reportCopiedMasked'),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyClientConfig = (target: ClientSnippetTarget) => {
    const firstModel =
      testedOrder[0] ??
      [...selectedModels][0] ??
      detected?.models[0]?.id ??
      'gpt-5';
    // Honour the "include full key" toggle: with it off the snippet only
    // ever carries a masked key, exactly like the copied report.
    const plainKey = activeKey.trim();
    const snippet = buildClientSnippet(target, {
      baseUrl: baseUrl || detected?.normalizedBaseUrl || '',
      rawUrlMode,
      protocol: effectiveProtocol,
      apiKey: includeFullKey && plainKey ? plainKey : null,
      keyMasked: plainKey ? maskApiKey(plainKey) : storedKeyMasked,
      modelId: firstModel,
      vendorHint,
      includeSecret: includeFullKey && Boolean(plainKey),
    });
    void navigator.clipboard
      ?.writeText(snippet)
      .then(() => toast.success(t('lab.toast.configCopied')))
      .catch(() => toast.error(t('keys.toast.copyFailed')));
  };

  const importableProvider = useMemo(
    () => detectKeypoolImportProvider(baseUrl, activeKey),
    [baseUrl, activeKey],
  );

  const handleImportToKeypool = (provider: KeyProvider) => {
    const raw = activeKey.trim();
    if (!raw) return;
    addKeys.mutate(
      { raw, provider },
      {
        onSuccess: (res) => {
          if (res.added.length > 0) {
            toast.success(
              t('lab.toast.importedToKeypool', {
                count: res.added.length,
                provider: t(`providers.${provider}`),
              }),
            );
          } else if (res.duplicatesExisting > 0) {
            toast.info(t('lab.toast.alreadyInKeypool'));
          } else {
            toast.warning(t('import.toast.none'));
          }
        },
        onError: (err) => toast.error(err.message),
      },
    );
  };

  const handleOpenPromoteCurrent = () => {
    const rawBase = (baseUrl || detected?.normalizedBaseUrl || '').trim();
    if (!rawBase) return;
    const normalizedBase = normalizePoolBaseUrl(rawBase);
    const label =
      presetLabel ||
      vendorHint ||
      detected?.vendorHint ||
      extractHost(normalizedBase) ||
      'Custom Relay';
    const slugCandidate =
      slugifyPoolName(presetLabel || extractHost(normalizedBase) || label) ||
      'custom-pool';
    const auth = buildAuth();
    const extraApiKeys =
      auth.kind === 'ephemeral'
        ? apiKeys
            .filter((_, idx) => idx !== activeKeyIndex)
            .map((k) => k.trim())
            .filter(Boolean)
        : [];
    const balanceSource = (detected?.balance?.source ?? '').toLowerCase();
    const vendorLower = (vendorHint ?? detected?.vendorHint ?? '').toLowerCase();
    const isNewApi =
      balanceSource.includes('new') ||
      vendorLower.includes('new api') ||
      vendorLower.includes('one api');

    setPromoteContext({
      defaultDisplayName: label,
      defaultSlug: slugCandidate,
      defaultBaseUrl: normalizedBase,
      defaultProtocolPreset: inferCustomPoolPreset(detected, effectiveProtocol),
      defaultBalanceMode: isNewApi ? 'newApi' : 'none',
      auth,
      extraApiKeys,
      keyMaskedHint:
        auth.kind === 'preset' || auth.kind === 'historyRun'
          ? storedKeyMasked
          : activeKey.trim()
            ? maskApiKey(activeKey.trim())
            : null,
    });
  };

  const handleOpenPromotePreset = (preset: EndpointPresetSummary) => {
    const normalizedBase = normalizePoolBaseUrl(preset.baseUrl);
    const slugCandidate =
      slugifyPoolName(preset.label || extractHost(normalizedBase) || 'pool') ||
      'custom-pool';
    const vendorLower = (preset.vendorHint ?? '').toLowerCase();
    const isNewApi =
      vendorLower.includes('new api') || vendorLower.includes('one api');

    setPromoteContext({
      defaultDisplayName: preset.label,
      defaultSlug: slugCandidate,
      defaultBaseUrl: normalizedBase,
      defaultProtocolPreset: inferCustomPoolPreset(null, preset.protocolHint),
      defaultBalanceMode: isNewApi ? 'newApi' : 'none',
      auth: preset.hasKey
        ? { kind: 'preset', presetId: preset.id }
        : { kind: 'none' },
      keyMaskedHint: preset.keyMasked,
    });
  };

  const hasSession = Boolean(baseUrl.trim() || detected);
  const manualModelIds = useMemo(
    () => new Set(manualModels.map((m) => m.id)),
    [manualModels],
  );
  const models = useMemo(() => {
    const discovered = detected?.models ?? [];
    if (manualModels.length === 0) return discovered;
    const seen = new Set(discovered.map((m) => m.id));
    const extras = manualModels.filter((m) => !seen.has(m.id));
    return [...discovered, ...extras];
  }, [detected, manualModels]);

  const handleAddManualModels = useCallback(
    (ids: string[], autoProbe: boolean) => {
      if (ids.length === 0) return;
      const existing = new Set(models.map((m) => m.id));
      const created: DiscoveredModel[] = [];
      for (const id of ids) {
        if (existing.has(id)) continue;
        existing.add(id);
        created.push({
          id,
          ownedBy: null,
          supportedProtocols: [effectiveProtocol],
          capabilities: inferManualCapabilities(id),
          skipBatchByDefault: false,
        });
      }
      if (created.length > 0) {
        setManualModels((prev) => [...prev, ...created]);
        toast.success(
          t('lab.models.addedManualToast', { count: created.length }),
        );
        // Enrich newly added manual models asynchronously from models.dev catalog.
        const lookupBaseUrl = baseUrl || detected?.normalizedBaseUrl || null;
        const lookupVendor = vendorHint || detected?.vendorHint || null;
        void Promise.all(
          created.map((item) =>
            getIpc()
              .testerModelsCatalogLookup({
                modelId: item.id,
                baseUrl: lookupBaseUrl,
                vendorHint: lookupVendor,
              })
              .then((found) => ({ id: item.id, found }))
              .catch(() => ({ id: item.id, found: null })),
          ),
        ).then((enriched) => {
          const updates = new Map<string, CapabilityBadge[]>();
          for (const { id, found } of enriched) {
            if (found) {
              updates.set(id, catalogModelToCapabilities(found));
            }
          }
          if (updates.size === 0) return;
          setManualModels((prev) =>
            prev.map((m) => {
              const nextCaps = updates.get(m.id);
              return nextCaps ? { ...m, capabilities: nextCaps } : m;
            }),
          );
        });
      }
      setSelectedModels((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.add(id);
        return next;
      });
      if (autoProbe) {
        void runProbeForModels(ids);
      }
    },
    [
      baseUrl,
      detected,
      effectiveProtocol,
      models,
      runProbeForModels,
      t,
      vendorHint,
    ],
  );

  const handleRemoveManualModel = useCallback((modelId: string) => {
    setManualModels((prev) => prev.filter((m) => m.id !== modelId));
    setSelectedModels((prev) => {
      if (!prev.has(modelId)) return prev;
      const next = new Set(prev);
      next.delete(modelId);
      return next;
    });
  }, []);

  const hasAnyAuth = Boolean(activeKey.trim() || storedKeyMasked !== null);
  const needsKeyHint = Boolean(
    !hasAnyAuth &&
      ((detected &&
        models.length === 0 &&
        detected.protocols.some((p) => p.status === 'partial')) ||
        (hasSession && !detected && !detecting)),
  );

  const passedCount = Object.values(results).filter(
    (r) => r.status === 'passed',
  ).length;
  const failedCount = Object.values(results).filter(
    (r) => r.status === 'failed',
  ).length;
  const isProbing = runningModels.size > 0 || probeProgress !== null;

  const handleActiveKeyEdit = useCallback(
    (val: string) => {
      setApiKeys((prev) => {
        if (prev.length === 0) return [val];
        const next = [...prev];
        next[activeKeyIndex] = val;
        return next;
      });
    },
    [activeKeyIndex],
  );

  // Report live session / background-probing state to TopBar and Sidebar
  const setLabStatus = wb.setLabStatus;
  useEffect(() => {
    setLabStatus({
      hasSession,
      isProbing,
      progress: probeProgress,
    });
  }, [setLabStatus, hasSession, isProbing, probeProgress]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="mx-auto flex min-h-0 w-full max-w-[74rem] flex-1 flex-col gap-3 px-5 pb-4 pt-3">
        <OmniPasteBar
          clipboardPeek={clipboardPeek}
          clipboardDismissed={clipboardDismissed}
          onDismissClipboard={() => setClipboardDismissed(true)}
          onConsumeClipboard={() => void handleConsumeClipboard()}
          hasSession={hasSession}
          baseUrl={baseUrl}
          onBaseUrlChange={setBaseUrl}
          rawUrlMode={rawUrlMode}
          onRawUrlModeChange={setRawUrlMode}
          apiKeys={apiKeys}
          activeKeyIndex={activeKeyIndex}
          onActiveKeyIndexChange={setActiveKeyIndex}
          onActiveKeyEdit={handleActiveKeyEdit}
          apiKeyInputRef={apiKeyInputRef}
          needsKeyHint={needsKeyHint}
          awaitingProviderChoice={awaitingProviderChoice}
          onDismissProviderChoice={() => setAwaitingProviderChoice(false)}
          onSelectBuiltinProvider={handleSelectBuiltinProvider}
          onSubmitCustomUrlWithPendingKeys={
            handleSubmitCustomUrlWithPendingKeys
          }
          presetId={presetId}
          presetLabel={presetLabel}
          presetKeyMasked={storedKeyMasked}
          hasStoredSecret={historyRunId !== null && historyRunKeyMasked !== null}
          onClearPresetKey={() => {
            setPresetKeyMasked(null);
            setHistoryRunId(null);
            setHistoryRunKeyMasked(null);
            setApiKeys(['']);
            setActiveKeyIndex(0);
            window.setTimeout(() => apiKeyInputRef.current?.focus(), 0);
          }}
          presets={presets}
          onLoadPreset={handleLoadPreset}
          vendorHint={vendorHint}
          balance={detected?.balance ?? null}
          warnings={detected?.warnings ?? []}
          modelsCount={models.length}
          autoTestTop3={autoTestTop3}
          onAutoTestTop3Change={setAutoTestTop3}
          detecting={detecting}
          onPasteRawText={handlePasteRawText}
          onDetect={handleManualDetect}
        />

        {detecting && !detected ? (
          <div className="panel flex flex-1 flex-col items-center justify-center gap-2.5 text-[12.5px] text-muted-foreground">
            <Loader2 className="h-5 w-5 animate-spin text-primary" />
            <span>{t('lab.detecting')}</span>
          </div>
        ) : detected ? (
          <>
            <ProtocolStrip
              selected={protocolSelection}
              effectiveProtocol={effectiveProtocol}
              detections={detected.protocols}
              onSelect={setProtocolSelection}
              autoTestTop3={autoTestTop3}
              onAutoTestTop3Change={setAutoTestTop3}
            />

            <ModelList
              models={models}
              manualModelIds={manualModelIds}
              results={results}
              runningModels={runningModels}
              selectedModels={selectedModels}
              onToggleModel={(id) =>
                setSelectedModels((prev) => {
                  const next = new Set(prev);
                  if (next.has(id)) next.delete(id);
                  else next.add(id);
                  return next;
                })
              }
              onSelectModels={(ids) => setSelectedModels(new Set(ids))}
              effectiveProtocol={effectiveProtocol}
              baseUrl={baseUrl || detected?.normalizedBaseUrl || ''}
              vendorHint={vendorHint || detected?.vendorHint || null}
              needsKeyHint={needsKeyHint}
              onFocusApiKey={() => apiKeyInputRef.current?.focus()}
              onAddManualModels={handleAddManualModels}
              onRemoveManualModel={handleRemoveManualModel}
              profile={profile}
              onProfileChange={setProfile}
              deepCapabilities={deepCapabilities}
              onToggleDeepCapability={(cap) =>
                setDeepCapabilities((prev) =>
                  prev.includes(cap)
                    ? prev.filter((c) => c !== cap)
                    : [...prev, cap],
                )
              }
              customPrompt={customPrompt}
              onCustomPromptChange={setCustomPrompt}
              concurrency={concurrency}
              onConcurrencyChange={setConcurrency}
              isProbing={isProbing}
              progress={probeProgress}
              onRunSelected={() =>
                void runProbeForModels([...selectedModels])
              }
              onRunSingle={(id) => void runProbeForModels([id])}
              onRetryWithProtocol={handleRetryWithProtocol}
              onCancelProbe={handleCancelProbe}
              onInspectModel={(id, tab) => {
                setInspectedModelId(id);
                setInspectorTab(tab);
              }}
            />

            <LabActionBar
              passedCount={passedCount}
              failedCount={failedCount}
              totalModels={models.length}
              reportFormat={reportFormat}
              onReportFormatChange={setReportFormat}
              includeFullKey={includeFullKey}
              onIncludeFullKeyChange={setIncludeFullKey}
              testedOnly={testedOnly}
              onTestedOnlyChange={setTestedOnly}
              onCopyReport={() => void handleCopyReport()}
              defaultPresetLabel={
                presetLabel ||
                vendorHint ||
                extractHost(baseUrl) ||
                t('lab.vendorCustom')
              }
              savingPreset={savingPreset}
              onSavePreset={(label) => void handleSavePreset(label)}
              onCopyClientConfig={handleCopyClientConfig}
              importableProvider={importableProvider}
              importingToPool={addKeys.isPending}
              onImportToKeypool={handleImportToKeypool}
              onPromoteToPool={handleOpenPromoteCurrent}
            />
          </>
        ) : hasSession ? (
          <div className="panel flex flex-1 flex-col items-center justify-center px-6 py-10 text-center">
            <div className="w-full max-w-md space-y-4">
              <div className="flex flex-col items-center gap-2.5">
                <span className="flex h-12 w-12 items-center justify-center rounded-2xl border border-primary/25 bg-primary/10">
                  {detecting ? (
                    <Loader2
                      className="h-5 w-5 animate-spin text-primary"
                      aria-hidden
                    />
                  ) : (
                    <VendorIcon
                      vendorHint={vendorHint}
                      baseUrl={baseUrl}
                      size={22}
                    />
                  )}
                </span>
                <div className="space-y-1">
                  <h3 className="text-[14px] font-semibold tracking-tight text-foreground">
                    {detecting
                      ? t('lab.readyForKey.detectingTitle', {
                          vendor:
                            presetLabel ||
                            vendorHint ||
                            extractHost(baseUrl) ||
                            t('lab.vendorCustom'),
                        })
                      : t('lab.readyForKey.title', {
                          vendor:
                            presetLabel ||
                            vendorHint ||
                            extractHost(baseUrl) ||
                            t('lab.vendorCustom'),
                        })}
                  </h3>
                  <p className="text-[12px] leading-relaxed text-muted-foreground">
                    {detecting ? t('lab.detecting') : t('lab.readyForKey.desc')}
                  </p>
                  {baseUrl.trim() && (
                    <p className="truncate font-mono text-[11px] text-muted-foreground/80">
                      {baseUrl}
                    </p>
                  )}
                </div>
              </div>

              {!detecting && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleManualDetect();
                  }}
                  className="flex flex-wrap items-center gap-2 rounded-2xl border border-border/65 bg-background/55 p-2 shadow-sm focus-within:border-primary/60 focus-within:ring-[3px] focus-within:ring-primary/15"
                >
                  <KeyRound
                    className="ml-1.5 h-4 w-4 shrink-0 text-primary/80"
                    aria-hidden
                  />
                  <input
                    type="password"
                    autoFocus
                    value={activeKey}
                    onChange={(e) => handleActiveKeyEdit(e.target.value)}
                    placeholder={t('lab.readyForKey.placeholder', {
                      vendor:
                        presetLabel ||
                        vendorHint ||
                        extractHost(baseUrl) ||
                        t('lab.vendorCustom'),
                    })}
                    aria-label={t('lab.readyForKey.placeholder', {
                      vendor:
                        presetLabel ||
                        vendorHint ||
                        extractHost(baseUrl) ||
                        t('lab.vendorCustom'),
                    })}
                    className="h-[34px] min-w-[180px] flex-1 bg-transparent px-1 font-mono text-[12px] text-foreground placeholder:font-sans placeholder:text-muted-foreground/70 focus:outline-none"
                  />
                  <Button
                    type="submit"
                    size="sm"
                    disabled={!baseUrl.trim() || detecting}
                    className="h-8 shrink-0 gap-1.5 rounded-xl px-3.5 text-[12px]"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    {t('lab.endpoint.detectInitial')}
                  </Button>
                </form>
              )}
            </div>
          </div>
        ) : (
          <div className="panel flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
            <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-primary/10 text-primary">
              <Sparkles className="h-5 w-5" aria-hidden />
            </span>
            <div className="max-w-md space-y-1">
              <h3 className="text-[13.5px] font-semibold tracking-tight text-foreground">
                {t('lab.empty.title')}
              </h3>
              <p className="text-[12px] leading-relaxed text-muted-foreground">
                {t('lab.empty.desc')}
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-1.5 text-[11px] text-muted-foreground">
              <span className="code-chip">OpenAI Chat</span>
              <span className="code-chip">Responses</span>
              <span className="code-chip">Anthropic Messages</span>
              <span className="code-chip">Gemini Native</span>
            </div>
          </div>
        )}
      </div>

      <ModelInspectorDrawer
        open={isActive && inspectedModelId !== null}
        onOpenChange={(open) => {
          if (!open && isActive) setInspectedModelId(null);
        }}
        modelId={inspectedModelId}
        initialTab={inspectorTab}
        baseUrl={baseUrl || detected?.normalizedBaseUrl || ''}
        vendorHint={vendorHint || detected?.vendorHint || null}
        rawUrlMode={rawUrlMode}
        protocol={effectiveProtocol}
        auth={buildAuth()}
        ephemeralApiKey={activeKey.trim() || null}
        keyMasked={
          activeKey.trim() ? maskApiKey(activeKey.trim()) : storedKeyMasked
        }
        probeResult={
          inspectedModelId ? (results[inspectedModelId] ?? null) : null
        }
      />

      <LabHistoryRail
        open={isActive && wb.labHistoryOpen}
        onOpenChange={(open) => {
          if (isActive || !open) wb.setLabHistoryOpen(open);
        }}
        presets={presets}
        history={history}
        onLoadPreset={handleLoadPreset}
        onPromotePreset={handleOpenPromotePreset}
        onRenamePreset={(preset, nextLabel) =>
          void handleRenamePreset(preset, nextLabel)
        }
        onDeletePreset={(id) => void handleDeletePreset(id)}
        onLoadHistoryRun={(run) => void handleLoadHistoryRun(run)}
        onOpenHistoryRun={(id) => wbActions.openHistoryRun(id)}
        onDeleteHistoryRun={(id) => void handleDeleteHistoryRun(id)}
      />

      <CustomPoolDialog
        open={promoteContext !== null}
        onOpenChange={(open) => {
          if (!open) setPromoteContext(null);
        }}
        promoteContext={promoteContext}
        onPromoted={(res) => {
          toast.success(
            t('pools.toast.promoted', {
              name: res.pool.displayName,
              count: res.importedKeys,
            }),
            {
              action: {
                label: t('pools.toast.openPool'),
                onClick: () =>
                  wbActions.openKeysWithView(
                    'all',
                    customProviderId(res.pool.slug),
                  ),
              },
            },
          );
        }}
      />
    </div>
  );
}
