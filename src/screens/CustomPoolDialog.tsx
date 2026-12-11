import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Clock,
  Copy,
  Loader2,
  Lock,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Terminal,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { BrandIcon, PoolIcon } from '@/components/PoolIcon';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  useCreatePool,
  usePoolModelsList,
  usePools,
  usePromotePresetToPool,
  useServerStatus,
  useSettings,
  useUpdatePool,
} from '@/hooks/useIpc';
import {
  CUSTOM_POOL_CHANNEL_PRESETS,
  allocateUniquePoolSlug,
  resolveActivePresetId,
  type CustomPoolChannelPreset,
  type CustomPoolPresetIcon,
  type CustomPoolPresetId,
} from '@/lib/customPoolPresets';
import {
  CUSTOM_POOL_SLUG_RE,
  customProviderId,
  type CreateCustomPoolInput,
  type CustomPool,
  type CustomPoolAuthScheme,
  type CustomPoolBalanceMode,
  type CustomPoolLivenessMode,
  type CustomPoolProtocolPreset,
  type EndpointAuth,
  type PoolModelOption,
  type PromotePresetToPoolResult,
} from '@/lib/ipc';
import {
  buildProxyClientSnippet,
  slugifyPoolName,
  type ProxyClientKind,
} from '@/lib/providers';
import { useTranslation } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export interface PromotePoolContext {
  defaultDisplayName: string;
  defaultSlug: string;
  defaultBaseUrl: string;
  defaultProtocolPreset: CustomPoolProtocolPreset;
  defaultBalanceMode?: CustomPoolBalanceMode;
  auth: EndpointAuth;
  extraApiKeys?: string[];
  keyMaskedHint?: string | null;
  keyCountHint?: number;
}

export interface CustomPoolDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** When provided, edits an existing custom pool (slug is read-only). */
  editingPool?: CustomPool | null;
  /** When provided, promotes an Endpoint Lab session / preset via Rust IPC. */
  promoteContext?: PromotePoolContext | null;
  /** Existing pool slugs used to auto-deduplicate preset slugs (e.g. `openai` -> `openai-2`). */
  existingSlugs?: readonly string[];
  onSaved?: (pool: CustomPool) => void;
  onPromoted?: (result: PromotePresetToPoolResult) => void;
}

type AuthSchemeOption = 'default' | CustomPoolAuthScheme;

const PROTOCOL_PRESETS: readonly CustomPoolProtocolPreset[] = [
  'openAiCompatible',
  'anthropicCompatible',
  'dualRelay',
];

/**
 * Gemini's native protocol is niche: it is only offered for the Gemini
 * channel (or a pool already using it), alongside Gemini's OpenAI-compatible
 * mode. Anthropic / dual-relay make no sense for Gemini upstreams.
 */
const GEMINI_OPENAI_COMPAT_PREFIX = '/v1beta/openai';

const GEMINI_PROTOCOL_PRESETS: readonly CustomPoolProtocolPreset[] = [
  'geminiNative',
  'openAiCompatible',
];

const SNIPPET_CLIENT_LABELS: Record<ProxyClientKind, string> = {
  openai: 'OpenAI SDK',
  claude: 'Claude Code',
  gemini: 'Gemini CLI',
};

/** Client snippets a protocol preset can serve, preferred first. */
function snippetClientsFor(
  preset: CustomPoolProtocolPreset,
): readonly ProxyClientKind[] {
  switch (preset) {
    case 'anthropicCompatible':
      return ['claude'];
    case 'dualRelay':
      return ['openai', 'claude'];
    case 'geminiNative':
      return ['gemini', 'openai'];
    case 'openAiCompatible':
      return ['openai'];
  }
}

const BALANCE_MODES: readonly CustomPoolBalanceMode[] = ['none', 'newApi'];

const LIVENESS_MODES: readonly CustomPoolLivenessMode[] = [
  'trafficOnly',
  'modelsEndpoint',
  'oneTokenModel',
];

type SchedulePresetValue =
  | 'off'
  | '300'
  | '900'
  | '1800'
  | '3600'
  | '21600'
  | '86400'
  | 'custom';

const SCHEDULE_PRESETS: readonly {
  value: Exclude<SchedulePresetValue, 'custom'>;
  labelKey: string;
}[] = [
  { value: 'off', labelKey: 'pools.schedule.off' },
  { value: '300', labelKey: 'pools.schedule.every5m' },
  { value: '900', labelKey: 'pools.schedule.every15m' },
  { value: '1800', labelKey: 'pools.schedule.every30m' },
  { value: '3600', labelKey: 'pools.schedule.every1h' },
  { value: '21600', labelKey: 'pools.schedule.every6h' },
  { value: '86400', labelKey: 'pools.schedule.every24h' },
];

const SCHEDULE_PRESET_SET = new Set<string>(
  SCHEDULE_PRESETS.map((p) => p.value),
);

const MIN_SCHEDULE_MINUTES = 1;
const MAX_SCHEDULE_MINUTES = 7 * 24 * 60;

function scheduleStateFromSecs(secs: number | null | undefined): {
  preset: SchedulePresetValue;
  customMinutes: string;
} {
  if (!secs || secs <= 0) {
    return { preset: 'off', customMinutes: '30' };
  }
  const key = String(secs);
  if (SCHEDULE_PRESET_SET.has(key)) {
    return {
      preset: key as SchedulePresetValue,
      customMinutes: String(Math.max(1, Math.round(secs / 60))),
    };
  }
  return {
    preset: 'custom',
    customMinutes: String(Math.max(1, Math.round(secs / 60))),
  };
}

function ChannelPresetIcon({
  icon,
  size = 14,
}: {
  icon: CustomPoolPresetIcon;
  size?: number;
}) {
  if (icon === 'custom') {
    return (
      <SlidersHorizontal
        style={{ width: size, height: size }}
        className="shrink-0 text-muted-foreground"
        aria-hidden
      />
    );
  }
  return <BrandIcon icon={icon} size={size} />;
}

export function CustomPoolDialog({
  open,
  onOpenChange,
  editingPool = null,
  promoteContext = null,
  existingSlugs,
  onSaved,
  onPromoted,
}: CustomPoolDialogProps) {
  const { t } = useTranslation();
  const status = useServerStatus();
  const settings = useSettings();
  const poolsQuery = usePools();
  const createPool = useCreatePool();
  const updatePool = useUpdatePool();
  const promotePool = usePromotePresetToPool();
  const fetchPoolModels = usePoolModelsList();

  const isEdit = editingPool !== null;
  const isPromote = !isEdit && promoteContext !== null;
  const isCreate = !isEdit && !isPromote;

  const knownSlugs = useMemo(
    () => existingSlugs ?? poolsQuery.data?.map((p) => p.slug) ?? [],
    [existingSlugs, poolsQuery.data],
  );
  const baseUrlInputRef = useRef<HTMLInputElement | null>(null);

  const [selectedPresetId, setSelectedPresetId] =
    useState<CustomPoolPresetId>('custom');

  const [displayName, setDisplayName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugEdited, setSlugEdited] = useState(false);
  const [baseUrl, setBaseUrl] = useState('');
  const [protocolPreset, setProtocolPreset] =
    useState<CustomPoolProtocolPreset>('openAiCompatible');
  const [balanceMode, setBalanceMode] = useState<CustomPoolBalanceMode>('none');
  const [livenessMode, setLivenessMode] =
    useState<CustomPoolLivenessMode>('trafficOnly');
  const [livenessModel, setLivenessModel] = useState('');
  const [fetchedModels, setFetchedModels] = useState<PoolModelOption[]>([]);
  const [hasFetchedModels, setHasFetchedModels] = useState(false);
  const [modelsPickerOpen, setModelsPickerOpen] = useState(false);
  const [modelsSearch, setModelsSearch] = useState('');
  const [modelsFetchError, setModelsFetchError] = useState<string | null>(null);
  const [schedulePreset, setSchedulePreset] =
    useState<SchedulePresetValue>('off');
  const [customScheduleMinutes, setCustomScheduleMinutes] = useState('30');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [openaiAuthScheme, setOpenaiAuthScheme] =
    useState<AuthSchemeOption>('default');
  const [anthropicAuthScheme, setAnthropicAuthScheme] =
    useState<AuthSchemeOption>('default');
  const [openaiPathPrefix, setOpenaiPathPrefix] = useState('');
  const [anthropicMessagesPath, setAnthropicMessagesPath] = useState('');
  const [balancePath, setBalancePath] = useState('');
  const [keyPrefixHint, setKeyPrefixHint] = useState('');
  const [keyLabel, setKeyLabel] = useState('');
  const [copiedTarget, setCopiedTarget] = useState<ProxyClientKind | null>(
    null,
  );
  const [snippetTab, setSnippetTab] = useState<ProxyClientKind>('openai');

  useEffect(() => {
    if (!open) return;
    setCopiedTarget(null);
    setSelectedPresetId('custom');
    setFetchedModels([]);
    setHasFetchedModels(false);
    setModelsPickerOpen(false);
    setModelsSearch('');
    setModelsFetchError(null);
    if (editingPool) {
      setDisplayName(editingPool.displayName);
      setSlug(editingPool.slug);
      setSlugEdited(true);
      setBaseUrl(editingPool.baseUrl);
      setProtocolPreset(editingPool.protocolPreset);
      setBalanceMode(editingPool.balanceMode);
      setLivenessMode(editingPool.livenessMode);
      setLivenessModel(editingPool.livenessModel ?? '');
      const sched = scheduleStateFromSecs(
        editingPool.scheduledProbeIntervalSecs,
      );
      setSchedulePreset(sched.preset);
      setCustomScheduleMinutes(sched.customMinutes);
      setOpenaiAuthScheme(editingPool.openaiAuthScheme ?? 'default');
      setAnthropicAuthScheme(editingPool.anthropicAuthScheme ?? 'default');
      setOpenaiPathPrefix(editingPool.openaiPathPrefix ?? '');
      setAnthropicMessagesPath(editingPool.anthropicMessagesPath ?? '');
      setBalancePath(editingPool.balancePath ?? '');
      setKeyPrefixHint(editingPool.keyPrefixHint ?? '');
      setKeyLabel('');
      setAdvancedOpen(
        Boolean(
          editingPool.openaiAuthScheme ||
          editingPool.anthropicAuthScheme ||
          editingPool.openaiPathPrefix ||
          editingPool.anthropicMessagesPath ||
          editingPool.balancePath ||
          editingPool.keyPrefixHint,
        ),
      );
      setSnippetTab(
        snippetClientsFor(editingPool.protocolPreset)[0] ?? 'openai',
      );
    } else if (promoteContext) {
      setDisplayName(promoteContext.defaultDisplayName);
      setSlug(promoteContext.defaultSlug);
      setSlugEdited(false);
      setBaseUrl(promoteContext.defaultBaseUrl);
      setProtocolPreset(promoteContext.defaultProtocolPreset);
      setBalanceMode(promoteContext.defaultBalanceMode ?? 'none');
      setLivenessMode('trafficOnly');
      setLivenessModel('');
      setSchedulePreset('off');
      setCustomScheduleMinutes('30');
      setOpenaiAuthScheme('default');
      setAnthropicAuthScheme('default');
      setOpenaiPathPrefix('');
      setAnthropicMessagesPath('');
      setBalancePath('');
      setKeyPrefixHint('');
      setKeyLabel('');
      setAdvancedOpen(false);
      setSnippetTab(
        snippetClientsFor(promoteContext.defaultProtocolPreset)[0] ?? 'openai',
      );
    } else {
      setDisplayName('');
      setSlug('');
      setSlugEdited(false);
      setBaseUrl('');
      setProtocolPreset('openAiCompatible');
      setBalanceMode('none');
      setLivenessMode('trafficOnly');
      setLivenessModel('');
      setSchedulePreset('off');
      setCustomScheduleMinutes('30');
      setOpenaiAuthScheme('default');
      setAnthropicAuthScheme('default');
      setOpenaiPathPrefix('');
      setAnthropicMessagesPath('');
      setBalancePath('');
      setKeyPrefixHint('');
      setKeyLabel('');
      setAdvancedOpen(false);
      setSnippetTab('openai');
    }
  }, [open, editingPool, promoteContext]);

  const snippetClients = snippetClientsFor(protocolPreset);

  const showGeminiProtocols =
    selectedPresetId === 'gemini' ||
    protocolPreset === 'geminiNative' ||
    editingPool?.protocolPreset === 'geminiNative';
  const protocolOptions = showGeminiProtocols
    ? GEMINI_PROTOCOL_PRESETS
    : PROTOCOL_PRESETS;

  const handleSelectProtocol = (next: CustomPoolProtocolPreset) => {
    setProtocolPreset(next);
    if (!showGeminiProtocols) return;
    // Gemini's OpenAI-compatible layer lives under `/v1beta/openai`; the
    // native preset applies that prefix by default on the backend.
    if (next === 'openAiCompatible' && !openaiPathPrefix.trim()) {
      setOpenaiPathPrefix(GEMINI_OPENAI_COMPAT_PREFIX);
    } else if (
      next === 'geminiNative' &&
      openaiPathPrefix.trim() === GEMINI_OPENAI_COMPAT_PREFIX
    ) {
      setOpenaiPathPrefix('');
    }
  };

  useEffect(() => {
    const clients = snippetClientsFor(protocolPreset);
    setSnippetTab((current) =>
      clients.includes(current) ? current : (clients[0] ?? 'openai'),
    );
  }, [protocolPreset]);

  // Clear previously fetched models when target endpoint or protocol changes.
  useEffect(() => {
    setFetchedModels([]);
    setHasFetchedModels(false);
    setModelsPickerOpen(false);
    setModelsSearch('');
    setModelsFetchError(null);
  }, [baseUrl, protocolPreset]);

  const port = status.data?.port ?? settings.data?.port ?? 3100;
  const proxyApiKey = settings.data?.proxyApiKey ?? '';

  const trimmedSlug = slug.trim();
  const trimmedName = displayName.trim();
  const trimmedUrl = baseUrl.trim().replace(/\/+$/, '');
  const trimmedLivenessModel = livenessModel.trim();
  const isSchemeOnlyUrl = /^https?:\/\/?$/i.test(baseUrl.trim());

  const activePresetId = useMemo(
    () =>
      resolveActivePresetId(selectedPresetId, {
        baseUrl,
        protocolPreset,
        balanceMode,
      }),
    [selectedPresetId, baseUrl, protocolPreset, balanceMode],
  );

  const slugValid = CUSTOM_POOL_SLUG_RE.test(trimmedSlug);
  const urlValid = /^https?:\/\/[^/\s]+/i.test(trimmedUrl);
  const livenessValid =
    livenessMode !== 'oneTokenModel' || trimmedLivenessModel.length > 0;

  const parsedCustomMinutes = Number(customScheduleMinutes.trim());
  const customScheduleValid =
    schedulePreset !== 'custom' ||
    (customScheduleMinutes.trim().length > 0 &&
      Number.isInteger(parsedCustomMinutes) &&
      parsedCustomMinutes >= MIN_SCHEDULE_MINUTES &&
      parsedCustomMinutes <= MAX_SCHEDULE_MINUTES);

  const resolvedScheduledProbeSecs: number | null =
    schedulePreset === 'off'
      ? null
      : schedulePreset === 'custom'
        ? customScheduleValid
          ? parsedCustomMinutes * 60
          : null
        : Number(schedulePreset);

  const filteredFetchedModels = useMemo(() => {
    const q = modelsSearch.trim().toLowerCase();
    if (!q) return fetchedModels;
    return fetchedModels.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        (m.ownedBy?.toLowerCase().includes(q) ?? false),
    );
  }, [fetchedModels, modelsSearch]);

  const handleFetchModels = () => {
    if (!urlValid || fetchPoolModels.isPending) return;
    setModelsFetchError(null);
    fetchPoolModels.mutate(
      {
        slug: isEdit ? editingPool.slug : null,
        baseUrl: trimmedUrl,
        protocolPreset,
        openaiAuthScheme:
          openaiAuthScheme === 'default' ? null : openaiAuthScheme,
        anthropicAuthScheme:
          anthropicAuthScheme === 'default' ? null : anthropicAuthScheme,
        openaiPathPrefix: openaiPathPrefix.trim() || null,
        auth: isPromote && promoteContext ? promoteContext.auth : null,
      },
      {
        onSuccess: (models) => {
          setFetchedModels(models);
          setHasFetchedModels(true);
          setModelsSearch('');
          setModelsPickerOpen(true);
          if (models.length === 0) {
            setModelsFetchError(t('pools.field.modelsEmpty'));
          }
        },
        onError: (err) => {
          setModelsFetchError(err.message);
          toast.error(err.message);
        },
      },
    );
  };

  const isPending =
    createPool.isPending || updatePool.isPending || promotePool.isPending;

  const canSubmit =
    !isPending &&
    trimmedName.length > 0 &&
    slugValid &&
    urlValid &&
    livenessValid &&
    customScheduleValid;

  const previewSlug = trimmedSlug || 'my-relay';
  const localOpenAiRoute = `http://127.0.0.1:${port}/p/${previewSlug}/v1`;
  const localRootRoute = `http://127.0.0.1:${port}/p/${previewSlug}`;

  const previewSnippet = useMemo(
    () =>
      buildProxyClientSnippet(
        customProviderId(previewSlug),
        snippetTab,
        port,
        proxyApiKey,
      ),
    [previewSlug, snippetTab, port, proxyApiKey],
  );

  const copySnippet = async (target: ProxyClientKind) => {
    const text = buildProxyClientSnippet(
      customProviderId(previewSlug),
      target,
      port,
      proxyApiKey,
    );
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedTarget(target);
      toast.success(t('pools.toast.snippetCopied'));
      window.setTimeout(() => {
        setCopiedTarget((cur) => (cur === target ? null : cur));
      }, 1500);
    } catch {
      toast.error(t('dashboard.copyFailed'));
    }
  };

  const handleDisplayNameChange = (next: string) => {
    setDisplayName(next);
    if (!isEdit && !slugEdited) {
      setSlug(slugifyPoolName(next));
    }
  };

  const handleSelectChannelPreset = (preset: CustomPoolChannelPreset) => {
    setSelectedPresetId(preset.id);
    setCopiedTarget(null);

    if (preset.isBlank) {
      setDisplayName('');
      setSlug('');
      setSlugEdited(false);
      setBaseUrl('');
      setProtocolPreset('openAiCompatible');
      setBalanceMode('none');
      setLivenessMode('trafficOnly');
      setLivenessModel('');
      setOpenaiAuthScheme('default');
      setAnthropicAuthScheme('default');
      setOpenaiPathPrefix('');
      setAnthropicMessagesPath('');
      setBalancePath('');
      setKeyPrefixHint('');
      setSnippetTab('openai');
      return;
    }

    const nextDisplayName = preset.displayNameKey
      ? t(preset.displayNameKey)
      : '';
    const nextSlug = allocateUniquePoolSlug(preset.defaultSlug, knownSlugs);

    setDisplayName(nextDisplayName);
    setSlug(nextSlug);
    setSlugEdited(true);
    setBaseUrl(preset.baseUrl);
    setProtocolPreset(preset.protocolPreset);
    setBalanceMode(preset.balanceMode);
    setLivenessMode(preset.livenessMode);
    setLivenessModel('');
    setOpenaiAuthScheme(preset.openaiAuthScheme ?? 'default');
    setAnthropicAuthScheme(preset.anthropicAuthScheme ?? 'default');
    setOpenaiPathPrefix(preset.openaiPathPrefix ?? '');
    setAnthropicMessagesPath(preset.anthropicMessagesPath ?? '');
    setBalancePath('');
    setKeyPrefixHint(preset.keyPrefixHint ?? '');
    setSnippetTab(snippetClientsFor(preset.protocolPreset)[0] ?? 'openai');

    if (preset.requiresCustomBaseUrl) {
      window.setTimeout(() => {
        const el = baseUrlInputRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }, 0);
    }
  };

  const buildPoolPayload = (): CreateCustomPoolInput => ({
    slug: trimmedSlug,
    displayName: trimmedName,
    baseUrl: trimmedUrl,
    protocolPreset,
    openaiAuthScheme: openaiAuthScheme === 'default' ? null : openaiAuthScheme,
    anthropicAuthScheme:
      anthropicAuthScheme === 'default' ? null : anthropicAuthScheme,
    openaiPathPrefix: openaiPathPrefix.trim() || null,
    anthropicMessagesPath: anthropicMessagesPath.trim() || null,
    balanceMode,
    balancePath: balancePath.trim() || null,
    livenessMode,
    livenessModel:
      livenessMode === 'oneTokenModel' ? trimmedLivenessModel : null,
    keyPrefixHint: keyPrefixHint.trim() || null,
    scheduledProbeIntervalSecs: resolvedScheduledProbeSecs,
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;

    const poolInput = buildPoolPayload();

    if (isEdit) {
      updatePool.mutate(
        {
          ...poolInput,
          balanceMode,
          livenessMode,
        },
        {
          onSuccess: (updated) => {
            toast.success(
              t('pools.toast.updated', { name: updated.displayName }),
            );
            onSaved?.(updated);
            onOpenChange(false);
          },
          onError: (err) => toast.error(err.message),
        },
      );
      return;
    }

    if (isPromote && promoteContext) {
      promotePool.mutate(
        {
          pool: poolInput,
          auth: promoteContext.auth,
          ...(promoteContext.extraApiKeys &&
          promoteContext.extraApiKeys.length > 0
            ? { extraApiKeys: promoteContext.extraApiKeys }
            : {}),
          ...(keyLabel.trim() ? { keyLabel: keyLabel.trim() } : {}),
        },
        {
          onSuccess: (res) => {
            onPromoted?.(res);
            onOpenChange(false);
          },
          onError: (err) => toast.error(err.message),
        },
      );
      return;
    }

    createPool.mutate(poolInput, {
      onSuccess: (created) => {
        toast.success(t('pools.toast.created', { name: created.displayName }));
        onSaved?.(created);
        onOpenChange(false);
      },
      onError: (err) => toast.error(err.message),
    });
  };

  const title = isEdit
    ? t('pools.dialog.editTitle')
    : isPromote
      ? t('pools.dialog.promoteTitle')
      : t('pools.dialog.createTitle');

  const description = isEdit
    ? t('pools.dialog.editDesc')
    : isPromote
      ? t('pools.dialog.promoteDesc')
      : t('pools.dialog.createDesc');

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (isPending) return;
        onOpenChange(next);
      }}
    >
      <DialogContent className="flex max-h-[min(88vh,820px)] max-w-[42rem] flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 border-b border-border/50 px-6 pb-4 pr-12 pt-5">
          <DialogTitle className="flex items-center gap-2">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary/12 text-primary">
              <PoolIcon pool={{ slug, displayName, baseUrl }} size={15} />
            </span>
            <span>{title}</span>
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overflow-x-hidden px-6 py-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {isCreate && (
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                  <Label>{t('pools.presets.title')}</Label>
                  <span className="text-[11px] text-muted-foreground">
                    {t('pools.presets.hint')}
                  </span>
                </div>
                <div
                  role="group"
                  aria-label={t('pools.presets.title')}
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {CUSTOM_POOL_CHANNEL_PRESETS.map((preset) => {
                    const active = activePresetId === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        aria-pressed={active}
                        data-preset-id={preset.id}
                        onClick={() => handleSelectChannelPreset(preset)}
                        className={cn(
                          'inline-flex h-[30px] items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition-all active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          active
                            ? 'border-primary/55 bg-primary/12 text-primary shadow-sm'
                            : 'glass-pill text-foreground/90 hover:border-primary/40 hover:text-primary',
                        )}
                      >
                        <span aria-hidden className="inline-flex shrink-0">
                          <ChannelPresetIcon icon={preset.icon} size={14} />
                        </span>
                        <span>{t(preset.labelKey)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {isPromote && promoteContext && (
              <div className="flex items-center gap-2 rounded-xl border border-primary/25 bg-primary/[0.06] px-3 py-2 text-[11.5px] text-foreground/90">
                <Lock
                  className="h-3.5 w-3.5 shrink-0 text-primary"
                  aria-hidden
                />
                <span className="min-w-0 flex-1">
                  {promoteContext.auth.kind === 'preset'
                    ? t('pools.promote.presetAuthNotice', {
                        key: promoteContext.keyMaskedHint ?? '•••',
                      })
                    : promoteContext.auth.kind === 'historyRun'
                      ? t('pools.promote.historyRunAuthNotice', {
                          key: promoteContext.keyMaskedHint ?? '•••',
                        })
                      : promoteContext.auth.kind === 'ephemeral'
                        ? t('pools.promote.ephemeralAuthNotice', {
                            count:
                              1 + (promoteContext.extraApiKeys?.length ?? 0),
                          })
                        : t('pools.promote.noAuthNotice')}
                </span>
              </div>
            )}

            {/* Name & Slug */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor="pool-display-name">
                  {t('pools.field.displayName')}
                </Label>
                <Input
                  id="pool-display-name"
                  value={displayName}
                  onChange={(e) => handleDisplayNameChange(e.target.value)}
                  placeholder={t('pools.field.displayNamePlaceholder')}
                  maxLength={64}
                  autoFocus
                />
              </div>

              <div className="min-w-0 space-y-1.5">
                <Label htmlFor="pool-slug">{t('pools.field.slug')}</Label>
                <Input
                  id="pool-slug"
                  value={slug}
                  disabled={isEdit}
                  onChange={(e) => {
                    setSlugEdited(true);
                    setSlug(e.target.value.toLowerCase());
                  }}
                  placeholder="new-api"
                  className="font-mono text-[12px]"
                  maxLength={32}
                />
                {trimmedSlug.length > 0 && !slugValid ? (
                  <p className="text-[11px] text-status-dead">
                    {t('pools.validation.slug')}
                  </p>
                ) : (
                  <p className="text-[11px] text-muted-foreground">
                    {isEdit
                      ? t('pools.field.slugImmutable')
                      : t('pools.field.slugHelp')}
                  </p>
                )}
              </div>
            </div>

            {/* Upstream Base URL */}
            <div className="space-y-1.5">
              <Label htmlFor="pool-base-url">{t('pools.field.baseUrl')}</Label>
              <Input
                ref={baseUrlInputRef}
                id="pool-base-url"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://relay.example.com"
                className="font-mono text-[12px]"
              />
              {isSchemeOnlyUrl ? (
                <p className="text-[11px] text-primary/90">
                  {t('pools.presets.enterHostHint')}
                </p>
              ) : trimmedUrl.length > 0 && !urlValid ? (
                <p className="text-[11px] text-status-dead">
                  {t('settings.validation.urlScheme')}
                </p>
              ) : (
                <p className="text-[11px] text-muted-foreground">
                  {t('pools.field.baseUrlHelp')}
                </p>
              )}
            </div>

            {/* Protocol Preset */}
            <div className="space-y-1.5">
              <Label>{t('pools.field.protocolPreset')}</Label>
              <div
                className={cn(
                  'grid grid-cols-1 gap-2',
                  protocolOptions.length === 2
                    ? 'sm:grid-cols-2'
                    : 'sm:grid-cols-3',
                )}
              >
                {protocolOptions.map((preset) => {
                  const active = protocolPreset === preset;
                  return (
                    <button
                      key={preset}
                      type="button"
                      aria-pressed={active}
                      onClick={() => handleSelectProtocol(preset)}
                      className={cn(
                        'min-w-0 rounded-xl border px-3 py-2.5 text-left transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        active
                          ? 'border-primary/50 bg-primary/10 text-foreground shadow-sm'
                          : 'border-border/65 bg-background/50 text-muted-foreground hover:border-foreground/25 hover:text-foreground',
                      )}
                    >
                      <div className="text-[12px] font-semibold">
                        {t(`pools.protocol.${preset}.title`)}
                      </div>
                      <div className="mt-0.5 text-[10.5px] leading-snug opacity-80">
                        {t(`pools.protocol.${preset}.desc`)}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Live Route Preview & Env Snippet */}
            <div className="min-w-0 overflow-hidden rounded-xl border border-border/65 bg-foreground/[0.025]">
              <div className="flex items-center justify-between gap-2 px-3 pb-2 pt-2.5">
                <div className="flex min-w-0 items-center gap-1.5 text-[12px] font-medium text-foreground">
                  <Terminal
                    className="h-3.5 w-3.5 shrink-0 text-primary"
                    aria-hidden
                  />
                  <span className="truncate">{t('pools.preview.title')}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {snippetClients.length > 1 ? (
                    <div
                      role="tablist"
                      className="flex items-center rounded-full border border-border/60 bg-background/50 p-0.5"
                    >
                      {snippetClients.map((tab) => (
                        <button
                          key={tab}
                          type="button"
                          role="tab"
                          aria-selected={snippetTab === tab}
                          onClick={() => setSnippetTab(tab)}
                          className={cn(
                            'rounded-full px-2.5 py-0.5 text-[10.5px] font-medium transition-colors',
                            snippetTab === tab
                              ? 'bg-primary/15 text-primary'
                              : 'text-muted-foreground hover:text-foreground',
                          )}
                        >
                          {SNIPPET_CLIENT_LABELS[tab]}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <span className="rounded-full bg-primary/12 px-2.5 py-0.5 text-[10.5px] font-medium text-primary">
                      {SNIPPET_CLIENT_LABELS[snippetTab]}
                    </span>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-6 gap-1 rounded-full px-2 text-[10.5px]"
                    onClick={() => void copySnippet(snippetTab)}
                  >
                    {copiedTarget === snippetTab ? (
                      <Check className="h-3 w-3 text-status-active" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    <span>{t('common.copy')}</span>
                  </Button>
                </div>
              </div>
              <div className="break-all px-3 pb-2 font-mono text-[11px] text-primary">
                {snippetTab === 'openai' ? localOpenAiRoute : localRootRoute}
              </div>
              <pre className="whitespace-pre-wrap break-all border-t border-border/50 bg-zinc-950/90 px-3 py-2.5 font-mono text-[10.5px] leading-relaxed text-zinc-200">
                <code>{previewSnippet}</code>
              </pre>
            </div>

            {/* Balance & Liveness Strategy */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor="pool-balance-mode">
                  {t('pools.field.balanceMode')}
                </Label>
                <Select
                  value={balanceMode}
                  onValueChange={(v) =>
                    setBalanceMode(v as CustomPoolBalanceMode)
                  }
                >
                  <SelectTrigger
                    id="pool-balance-mode"
                    className="h-9 text-[12px]"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {BALANCE_MODES.map((m) => (
                      <SelectItem key={m} value={m}>
                        {t(`pools.balance.${m}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="min-w-0 space-y-1.5">
                <Label htmlFor="pool-liveness-mode">
                  {t('pools.field.livenessMode')}
                </Label>
                <Select
                  value={livenessMode}
                  onValueChange={(v) =>
                    setLivenessMode(v as CustomPoolLivenessMode)
                  }
                >
                  <SelectTrigger
                    id="pool-liveness-mode"
                    className="h-9 text-[12px]"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {LIVENESS_MODES.map((m) => (
                      <SelectItem key={m} value={m}>
                        {t(`pools.liveness.${m}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {livenessMode === 'oneTokenModel' && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="pool-liveness-model">
                    {t('pools.field.livenessModel')}
                  </Label>
                  {hasFetchedModels && fetchedModels.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setModelsPickerOpen((v) => !v)}
                      className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10"
                    >
                      <span>
                        {t('pools.field.modelsCount', {
                          count: fetchedModels.length,
                        })}
                      </span>
                      <ChevronDown
                        className={cn(
                          'h-3 w-3 transition-transform duration-150',
                          !modelsPickerOpen && '-rotate-90',
                        )}
                        aria-hidden
                      />
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <Input
                    id="pool-liveness-model"
                    value={livenessModel}
                    onChange={(e) => setLivenessModel(e.target.value)}
                    placeholder={t('pools.field.livenessModelPlaceholder')}
                    className="min-w-0 flex-1 font-mono text-[12px]"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!urlValid || fetchPoolModels.isPending}
                    onClick={handleFetchModels}
                    className="h-9 shrink-0 gap-1.5 px-3 text-[12px]"
                  >
                    {fetchPoolModels.isPending ? (
                      <Loader2
                        className="h-3.5 w-3.5 animate-spin"
                        aria-hidden
                      />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5" aria-hidden />
                    )}
                    <span>
                      {fetchPoolModels.isPending
                        ? t('pools.field.fetchingModels')
                        : t('pools.field.fetchModels')}
                    </span>
                  </Button>
                </div>

                {modelsPickerOpen && fetchedModels.length > 0 && (
                  <div className="overflow-hidden rounded-xl border border-border/65 bg-background/70">
                    <div className="flex items-center gap-1.5 border-b border-border/50 px-2.5 py-1.5">
                      <Search
                        className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                        aria-hidden
                      />
                      <input
                        type="text"
                        value={modelsSearch}
                        onChange={(e) => setModelsSearch(e.target.value)}
                        placeholder={t('pools.field.modelsSearchPlaceholder')}
                        aria-label={t('pools.field.modelsSearchPlaceholder')}
                        className="min-w-0 flex-1 bg-transparent font-mono text-[11.5px] text-foreground placeholder:text-muted-foreground focus:outline-none"
                      />
                      {modelsSearch && (
                        <button
                          type="button"
                          onClick={() => setModelsSearch('')}
                          aria-label={t('common.clear')}
                          className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                    <div
                      role="listbox"
                      aria-label={t('pools.field.livenessModel')}
                      className="max-h-44 overflow-y-auto p-1"
                    >
                      {filteredFetchedModels.length === 0 ? (
                        <div className="py-3 text-center text-[11px] text-muted-foreground">
                          {t('pools.field.modelsNoMatch')}
                        </div>
                      ) : (
                        filteredFetchedModels.map((model) => {
                          const selected =
                            trimmedLivenessModel.toLowerCase() ===
                            model.id.toLowerCase();
                          return (
                            <button
                              key={model.id}
                              type="button"
                              role="option"
                              aria-selected={selected}
                              onClick={() => {
                                setLivenessModel(model.id);
                                setModelsPickerOpen(false);
                              }}
                              className={cn(
                                'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors',
                                selected
                                  ? 'bg-primary/12 text-primary'
                                  : 'text-foreground/90 hover:bg-foreground/[0.05]',
                              )}
                            >
                              <span className="min-w-0 truncate font-mono text-[11.5px]">
                                {model.id}
                              </span>
                              <span className="flex shrink-0 items-center gap-1.5">
                                {model.skipByDefault && (
                                  <span className="rounded bg-foreground/[0.06] px-1.5 py-0.5 text-[9.5px] text-muted-foreground">
                                    {t('pools.field.modelsNonChat')}
                                  </span>
                                )}
                                {selected && (
                                  <Check
                                    className="h-3.5 w-3.5 text-primary"
                                    aria-hidden
                                  />
                                )}
                              </span>
                            </button>
                          );
                        })
                      )}
                    </div>
                    <div className="border-t border-border/40 px-2.5 py-1 text-[10px] text-muted-foreground">
                      {t('pools.field.modelsSelectHint')}
                    </div>
                  </div>
                )}

                {modelsFetchError && (
                  <p className="text-[11px] text-status-dead">
                    {modelsFetchError}
                  </p>
                )}
                {!livenessValid && (
                  <p className="text-[11px] text-status-dead">
                    {t('pools.validation.livenessModel')}
                  </p>
                )}
              </div>
            )}

            {/* Scheduled Testing */}
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                <Label
                  htmlFor="pool-scheduled-probe"
                  className="flex items-center gap-1.5"
                >
                  <Clock
                    className="h-3.5 w-3.5 text-muted-foreground"
                    aria-hidden
                  />
                  <span>{t('pools.field.scheduledProbe')}</span>
                </Label>
                {isEdit && editingPool.lastScheduledProbeAt && (
                  <span className="tabular text-[10.5px] text-muted-foreground">
                    {t('pools.field.scheduledProbeLastRun', {
                      time: new Date(
                        editingPool.lastScheduledProbeAt,
                      ).toLocaleString(),
                    })}
                  </span>
                )}
              </div>
              <div
                className={cn(
                  'grid grid-cols-1 gap-2',
                  schedulePreset === 'custom' && 'sm:grid-cols-2',
                )}
              >
                <Select
                  value={schedulePreset}
                  onValueChange={(v) =>
                    setSchedulePreset(v as SchedulePresetValue)
                  }
                >
                  <SelectTrigger
                    id="pool-scheduled-probe"
                    className="h-9 text-[12px]"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SCHEDULE_PRESETS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {t(opt.labelKey)}
                      </SelectItem>
                    ))}
                    <SelectItem value="custom">
                      {t('pools.schedule.custom')}
                    </SelectItem>
                  </SelectContent>
                </Select>

                {schedulePreset === 'custom' && (
                  <Input
                    id="pool-scheduled-probe-custom"
                    type="number"
                    min={MIN_SCHEDULE_MINUTES}
                    max={MAX_SCHEDULE_MINUTES}
                    step={1}
                    value={customScheduleMinutes}
                    onChange={(e) => setCustomScheduleMinutes(e.target.value)}
                    placeholder={t('pools.field.scheduledProbeCustomMinutes')}
                    aria-label={t('pools.field.scheduledProbeCustomMinutes')}
                    className="h-9 font-mono text-[12px]"
                  />
                )}
              </div>
              {!customScheduleValid ? (
                <p className="text-[11px] text-status-dead">
                  {t('pools.validation.scheduledProbeMinutes')}
                </p>
              ) : (
                <p className="text-[11px] text-muted-foreground">
                  {t('pools.field.scheduledProbeHelp')}
                </p>
              )}
            </div>

            {isPromote &&
              promoteContext &&
              promoteContext.auth.kind !== 'none' && (
                <div className="space-y-1.5">
                  <Label htmlFor="pool-promote-key-label">
                    {t('pools.promote.keyLabel')}
                  </Label>
                  <Input
                    id="pool-promote-key-label"
                    value={keyLabel}
                    onChange={(e) => setKeyLabel(e.target.value)}
                    placeholder={t('pools.promote.keyLabelPlaceholder')}
                    maxLength={64}
                  />
                </div>
              )}

            {/* Optional Advanced Auth / Path Overrides */}
            <div className="min-w-0 rounded-xl border border-border/60">
              <button
                type="button"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((v) => !v)}
                className="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-[12px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <SlidersHorizontal
                    className="h-3.5 w-3.5 shrink-0"
                    aria-hidden
                  />
                  <span className="truncate">
                    {t('pools.field.advancedSection')}
                  </span>
                </span>
                <ChevronDown
                  className={cn(
                    'h-3.5 w-3.5 shrink-0 transition-transform duration-200',
                    !advancedOpen && '-rotate-90',
                  )}
                  aria-hidden
                />
              </button>
              {advancedOpen && (
                <div className="space-y-3 border-t border-border/50 px-3 pb-3 pt-2.5">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="min-w-0 space-y-1.5">
                      <Label htmlFor="pool-openai-auth">
                        {t('pools.field.openaiAuthScheme')}
                      </Label>
                      <Select
                        value={openaiAuthScheme}
                        onValueChange={(v) =>
                          setOpenaiAuthScheme(v as AuthSchemeOption)
                        }
                      >
                        <SelectTrigger
                          id="pool-openai-auth"
                          className="h-8 text-[12px]"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="default">
                            {t('pools.auth.defaultBearer')}
                          </SelectItem>
                          <SelectItem value="bearer">
                            Authorization: Bearer
                          </SelectItem>
                          <SelectItem value="xApiKey">x-api-key</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="min-w-0 space-y-1.5">
                      <Label htmlFor="pool-anthropic-auth">
                        {t('pools.field.anthropicAuthScheme')}
                      </Label>
                      <Select
                        value={anthropicAuthScheme}
                        onValueChange={(v) =>
                          setAnthropicAuthScheme(v as AuthSchemeOption)
                        }
                      >
                        <SelectTrigger
                          id="pool-anthropic-auth"
                          className="h-8 text-[12px]"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="default">
                            {t('pools.auth.defaultXApiKey')}
                          </SelectItem>
                          <SelectItem value="xApiKey">x-api-key</SelectItem>
                          <SelectItem value="bearer">
                            Authorization: Bearer
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="min-w-0 space-y-1.5">
                      <Label htmlFor="pool-openai-prefix">
                        {t('pools.field.openaiPathPrefix')}
                      </Label>
                      <Input
                        id="pool-openai-prefix"
                        value={openaiPathPrefix}
                        onChange={(e) => setOpenaiPathPrefix(e.target.value)}
                        placeholder="/v1"
                        className="h-8 font-mono text-[11.5px]"
                      />
                    </div>

                    <div className="min-w-0 space-y-1.5">
                      <Label htmlFor="pool-anthropic-path">
                        {t('pools.field.anthropicMessagesPath')}
                      </Label>
                      <Input
                        id="pool-anthropic-path"
                        value={anthropicMessagesPath}
                        onChange={(e) =>
                          setAnthropicMessagesPath(e.target.value)
                        }
                        placeholder="/v1/messages"
                        className="h-8 font-mono text-[11.5px]"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="min-w-0 space-y-1.5">
                      <Label htmlFor="pool-balance-path">
                        {t('pools.field.balancePath')}
                      </Label>
                      <Input
                        id="pool-balance-path"
                        value={balancePath}
                        onChange={(e) => setBalancePath(e.target.value)}
                        placeholder="/v1/dashboard/billing/subscription"
                        className="h-8 font-mono text-[11.5px]"
                      />
                    </div>

                    <div className="min-w-0 space-y-1.5">
                      <Label htmlFor="pool-key-prefix-hint">
                        {t('pools.field.keyPrefixHint')}
                      </Label>
                      <Input
                        id="pool-key-prefix-hint"
                        value={keyPrefixHint}
                        onChange={(e) => setKeyPrefixHint(e.target.value)}
                        placeholder="sk-"
                        className="h-8 font-mono text-[11.5px]"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          <DialogFooter className="shrink-0 gap-2 border-t border-border/50 px-6 py-3.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isPending}
              onClick={() => onOpenChange(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button type="submit" size="sm" disabled={!canSubmit}>
              {isPending && (
                <Loader2
                  className="mr-1.5 h-3.5 w-3.5 animate-spin"
                  aria-hidden
                />
              )}
              {isEdit
                ? t('common.save')
                : isPromote
                  ? t('pools.dialog.promoteSubmit')
                  : t('pools.dialog.createSubmit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
