import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Loader2,
  Lock,
  SlidersHorizontal,
  Terminal,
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
  type PromotePresetToPoolResult,
} from '@/lib/ipc';
import { buildProxyClientSnippet, slugifyPoolName } from '@/lib/providers';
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

const BALANCE_MODES: readonly CustomPoolBalanceMode[] = ['none', 'newApi'];

const LIVENESS_MODES: readonly CustomPoolLivenessMode[] = [
  'trafficOnly',
  'modelsEndpoint',
  'oneTokenModel',
];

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
  const [balanceMode, setBalanceMode] =
    useState<CustomPoolBalanceMode>('none');
  const [livenessMode, setLivenessMode] =
    useState<CustomPoolLivenessMode>('trafficOnly');
  const [livenessModel, setLivenessModel] = useState('');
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
  const [copiedTarget, setCopiedTarget] = useState<'openai' | 'claude' | null>(
    null,
  );
  const [snippetTab, setSnippetTab] = useState<'openai' | 'claude'>('openai');

  useEffect(() => {
    if (!open) return;
    setCopiedTarget(null);
    setSelectedPresetId('custom');
    if (editingPool) {
      setDisplayName(editingPool.displayName);
      setSlug(editingPool.slug);
      setSlugEdited(true);
      setBaseUrl(editingPool.baseUrl);
      setProtocolPreset(editingPool.protocolPreset);
      setBalanceMode(editingPool.balanceMode);
      setLivenessMode(editingPool.livenessMode);
      setLivenessModel(editingPool.livenessModel ?? '');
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
        editingPool.protocolPreset === 'anthropicCompatible'
          ? 'claude'
          : 'openai',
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
      setOpenaiAuthScheme('default');
      setAnthropicAuthScheme('default');
      setOpenaiPathPrefix('');
      setAnthropicMessagesPath('');
      setBalancePath('');
      setKeyPrefixHint('');
      setKeyLabel('');
      setAdvancedOpen(false);
      setSnippetTab(
        promoteContext.defaultProtocolPreset === 'anthropicCompatible'
          ? 'claude'
          : 'openai',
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

  useEffect(() => {
    if (protocolPreset === 'anthropicCompatible') {
      setSnippetTab('claude');
    } else if (protocolPreset === 'openAiCompatible') {
      setSnippetTab('openai');
    }
  }, [protocolPreset]);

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

  const isPending =
    createPool.isPending || updatePool.isPending || promotePool.isPending;

  const canSubmit =
    !isPending &&
    trimmedName.length > 0 &&
    slugValid &&
    urlValid &&
    livenessValid;

  const previewSlug = trimmedSlug || 'my-relay';
  const localOpenAiRoute = `http://127.0.0.1:${port}/p/${previewSlug}/v1`;
  const localClaudeRoute = `http://127.0.0.1:${port}/p/${previewSlug}`;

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

  const copySnippet = async (target: 'openai' | 'claude') => {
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
    setOpenaiPathPrefix('');
    setAnthropicMessagesPath('');
    setBalancePath('');
    setKeyPrefixHint(preset.keyPrefixHint ?? '');
    setSnippetTab(
      preset.protocolPreset === 'anthropicCompatible' ? 'claude' : 'openai',
    );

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
    openaiAuthScheme:
      openaiAuthScheme === 'default' ? null : openaiAuthScheme,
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

  const showOpenAiOption =
    protocolPreset === 'openAiCompatible' || protocolPreset === 'dualRelay';
  const showClaudeOption =
    protocolPreset === 'anthropicCompatible' || protocolPreset === 'dualRelay';

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (isPending) return;
        onOpenChange(next);
      }}
    >
      <DialogContent className="max-h-[88vh] max-w-[38rem] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary/12 text-primary">
              <PoolIcon
                pool={{ slug, displayName, baseUrl }}
                size={15}
              />
            </span>
            <span>{title}</span>
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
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
              <Lock className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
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
            <div className="space-y-1.5">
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

            <div className="space-y-1.5">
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
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {PROTOCOL_PRESETS.map((preset) => {
                const active = protocolPreset === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setProtocolPreset(preset)}
                    className={cn(
                      'rounded-xl border px-3 py-2 text-left transition-all',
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
          <div className="rounded-xl border border-border/65 bg-foreground/[0.025] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-foreground">
                <Terminal className="h-3.5 w-3.5 text-primary" aria-hidden />
                <span>{t('pools.preview.title')}</span>
              </div>
              <div className="flex items-center gap-1.5">
                {showOpenAiOption && (
                  <button
                    type="button"
                    onClick={() => setSnippetTab('openai')}
                    className={cn(
                      'rounded-full px-2 py-0.5 text-[10.5px] font-medium transition-colors',
                      snippetTab === 'openai'
                        ? 'bg-primary/15 text-primary'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    OpenAI SDK
                  </button>
                )}
                {showClaudeOption && (
                  <button
                    type="button"
                    onClick={() => setSnippetTab('claude')}
                    className={cn(
                      'rounded-full px-2 py-0.5 text-[10.5px] font-medium transition-colors',
                      snippetTab === 'claude'
                        ? 'bg-primary/15 text-primary'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    Claude Code
                  </button>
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
            <div className="mt-1.5 font-mono text-[11px] text-primary">
              {snippetTab === 'claude' ? localClaudeRoute : localOpenAiRoute}
            </div>
            <pre className="mt-2 overflow-x-auto rounded-lg bg-zinc-950/90 px-2.5 py-2 font-mono text-[10.5px] leading-relaxed text-zinc-200">
              <code>{previewSnippet}</code>
            </pre>
          </div>

          {/* Balance & Liveness Strategy */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="pool-balance-mode">
                {t('pools.field.balanceMode')}
              </Label>
              <Select
                value={balanceMode}
                onValueChange={(v) =>
                  setBalanceMode(v as CustomPoolBalanceMode)
                }
              >
                <SelectTrigger id="pool-balance-mode" className="h-9 text-[12px]">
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

            <div className="space-y-1.5">
              <Label htmlFor="pool-liveness-mode">
                {t('pools.field.livenessMode')}
              </Label>
              <Select
                value={livenessMode}
                onValueChange={(v) =>
                  setLivenessMode(v as CustomPoolLivenessMode)
                }
              >
                <SelectTrigger id="pool-liveness-mode" className="h-9 text-[12px]">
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
              <Label htmlFor="pool-liveness-model">
                {t('pools.field.livenessModel')}
              </Label>
              <Input
                id="pool-liveness-model"
                value={livenessModel}
                onChange={(e) => setLivenessModel(e.target.value)}
                placeholder={t('pools.field.livenessModelPlaceholder')}
                className="font-mono text-[12px]"
              />
              {!livenessValid && (
                <p className="text-[11px] text-status-dead">
                  {t('pools.validation.livenessModel')}
                </p>
              )}
            </div>
          )}

          {isPromote && promoteContext && promoteContext.auth.kind !== 'none' && (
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
          <div className="rounded-xl border border-border/60">
            <button
              type="button"
              onClick={() => setAdvancedOpen((v) => !v)}
              className="flex w-full items-center justify-between px-3 py-2 text-[12px] font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              <span>{t('pools.field.advancedSection')}</span>
              {advancedOpen ? (
                <ChevronDown className="h-3.5 w-3.5" aria-hidden />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" aria-hidden />
              )}
            </button>
            {advancedOpen && (
              <div className="space-y-3 border-t border-border/50 px-3 pb-3 pt-2.5">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="pool-openai-auth">
                      {t('pools.field.openaiAuthScheme')}
                    </Label>
                    <Select
                      value={openaiAuthScheme}
                      onValueChange={(v) =>
                        setOpenaiAuthScheme(v as AuthSchemeOption)
                      }
                    >
                      <SelectTrigger id="pool-openai-auth" className="h-8 text-[12px]">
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

                  <div className="space-y-1.5">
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
                  <div className="space-y-1.5">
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

                  <div className="space-y-1.5">
                    <Label htmlFor="pool-anthropic-path">
                      {t('pools.field.anthropicMessagesPath')}
                    </Label>
                    <Input
                      id="pool-anthropic-path"
                      value={anthropicMessagesPath}
                      onChange={(e) => setAnthropicMessagesPath(e.target.value)}
                      placeholder="/v1/messages"
                      className="h-8 font-mono text-[11.5px]"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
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

                  <div className="space-y-1.5">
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

          <DialogFooter className="gap-2 pt-1">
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
