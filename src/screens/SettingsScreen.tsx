import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import {
  Activity,
  ArrowUpCircle,
  Check,
  Copy,
  Database,
  Eye,
  EyeOff,
  FlaskConical,
  GitFork,
  Keyboard,
  Loader2,
  Monitor,
  Moon,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  Sun,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { TableSkeleton } from '@/components/Skeleton';
import { QueryErrorState } from '@/components/QueryErrorState';
import {
  useClearProbeHistory,
  useOpenRouterModels,
  useProbeHistory,
  useServerStatus,
  useServerToggle,
  useSettings,
  useUpdateSettings,
} from '@/hooks/useIpc';
import { useTheme } from '@/hooks/useTheme';
import { useOptionalUpdater } from '@/hooks/useUpdater';
import { LANGUAGES, setLanguage, useTranslation } from '@/lib/i18n';
import {
  CLAUDE_MODEL_ID_RE,
  DEFAULT_CLAUDE_PROBE_MODEL,
  QUICK_GENERAL_PROBE_MODELS,
  filterClaudeModels,
  filterOpenRouterProbeModels,
  isValidOpenRouterModelId,
} from '@/lib/openRouterModels';
import {
  resetUiPreferences,
  updateUiPreferences,
  useUiPreferences,
  type DefaultLabProfilePref,
  type DefaultScreenPref,
  type KeyRevealDurationSecs,
  type KeysTableDensity,
} from '@/lib/preferences';
import { generateProxyApiKey, PROXY_API_KEY_RE } from '@/lib/proxyApiKey';
import type { Language, Settings } from '@/lib/ipc';
import type { ReportFormat } from '@/lib/tester/report';
import { useWorkbenchActions } from '@/stores/workbenchStore';
import { cn } from '@/lib/utils';

type SettingsSection =
  'connection' | 'routing' | 'health' | 'lab' | 'desktop' | 'data';

const DEFAULT_OPENROUTER_UPSTREAM = 'https://openrouter.ai/api';
const DEFAULT_DEEPSEEK_UPSTREAM = 'https://api.deepseek.com';

const ROUTING_PRESETS = [
  {
    id: 'balanced',
    retryMax: 3,
    retryBudgetSecs: 20,
    cooldownRateLimitSecs: 60,
    cooldownServerErrorSecs: 15,
  },
  {
    id: 'resilient',
    retryMax: 5,
    retryBudgetSecs: 60,
    cooldownRateLimitSecs: 90,
    cooldownServerErrorSecs: 45,
  },
  {
    id: 'fastFail',
    retryMax: 2,
    retryBudgetSecs: 15,
    cooldownRateLimitSecs: 30,
    cooldownServerErrorSecs: 15,
  },
] as const;

const PORT_PRESETS = [3100, 8787, 11434] as const;
const PROBE_INTERVAL_PRESETS = [60, 300, 900, 3600] as const;
const CONCURRENCY_PRESETS = [5, 10, 20] as const;
const LAB_CONCURRENCY_OPTIONS = [1, 2, 3, 5, 8] as const;
const REVEAL_DURATION_OPTIONS: readonly KeyRevealDurationSecs[] = [
  5, 10, 30, 60,
];

function buildSchema(t: (key: string) => string) {
  return z.object({
    port: z
      .number()
      .int()
      .min(1024, t('settings.validation.portMin'))
      .max(65535, t('settings.validation.portMax')),
    upstreamBase: z
      .string()
      .trim()
      .refine(
        (v) => v.startsWith('http://') || v.startsWith('https://'),
        t('settings.validation.urlScheme'),
      )
      .refine(
        (v) => !v.replace(/\/+$/, '').endsWith('/v1'),
        t('settings.validation.openRouterNoV1'),
      ),
    deepseekUpstreamBase: z
      .string()
      .trim()
      .refine(
        (v) => v.startsWith('http://') || v.startsWith('https://'),
        t('settings.validation.urlScheme'),
      )
      .refine((v) => {
        const clean = v.replace(/\/+$/, '');
        return (
          !clean.endsWith('/v1') &&
          !clean.endsWith('/anthropic') &&
          !clean.endsWith('/anthropic/v1')
        );
      }, t('settings.validation.deepSeekNoSuffix')),
    proxyApiKey: z
      .string()
      .refine(
        (v) => PROXY_API_KEY_RE.test(v),
        t('settings.validation.proxyApiKey'),
      ),
    retryMax: z.number().int().min(1).max(20),
    retryBudgetSecs: z.number().int().min(1).max(300),
    cooldownRateLimitSecs: z.number().int().min(1).max(3600),
    cooldownServerErrorSecs: z.number().int().min(1).max(3600),
    probeIntervalSecs: z.number().int().min(5).max(86400),
    creditsConcurrency: z.number().int().min(1).max(50),
    sessionAffinity: z.boolean(),
    authFailureThreshold: z
      .number({
        error: t('settings.validation.authFailureThreshold'),
      })
      .int()
      .min(1, t('settings.validation.authFailureThreshold'))
      .max(10, t('settings.validation.authFailureThreshold')),
    claudeProbeModel: z
      .string()
      .trim()
      .refine(
        (v) => CLAUDE_MODEL_ID_RE.test(v),
        t('settings.validation.claudeProbeModel'),
      ),
    openrouterProbeModel: z
      .string()
      .trim()
      .refine(
        (v) => v === '' || isValidOpenRouterModelId(v),
        t('settings.validation.openrouterProbeModel'),
      ),
    autostartServer: z.boolean(),
    hideDockIcon: z.boolean(),
    launchAtLogin: z.boolean(),
    language: z.enum(['zh-CN', 'en']),
  });
}

type FormValues = z.infer<ReturnType<typeof buildSchema>>;

function toFormValues(s: Settings): FormValues {
  return {
    port: s.port,
    upstreamBase: s.upstreamBase,
    deepseekUpstreamBase: s.deepseekUpstreamBase,
    proxyApiKey: s.proxyApiKey,
    retryMax: s.retryMax,
    retryBudgetSecs: s.retryBudgetSecs,
    cooldownRateLimitSecs: s.cooldownRateLimitSecs,
    cooldownServerErrorSecs: s.cooldownServerErrorSecs,
    probeIntervalSecs: s.probeIntervalSecs,
    creditsConcurrency: s.creditsConcurrency,
    sessionAffinity: s.sessionAffinity ?? true,
    authFailureThreshold: s.authFailureThreshold ?? 2,
    claudeProbeModel: s.claudeProbeModel,
    openrouterProbeModel: s.openrouterProbeModel ?? '',
    autostartServer: s.autostartServer,
    hideDockIcon: s.hideDockIcon,
    launchAtLogin: s.launchAtLogin,
    language: s.language,
  };
}

function SettingsCard({
  title,
  description,
  icon,
  badge,
  action,
  children,
  className,
}: {
  title: string;
  description?: string;
  icon?: ReactNode;
  badge?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex flex-col rounded-2xl border border-border/55 bg-foreground/[0.02] dark:bg-white/[0.025]',
        className,
      )}
    >
      <div className="flex items-start justify-between gap-3 border-b border-border/45 px-4 py-3">
        <div className="flex min-w-0 items-start gap-2.5">
          {icon && (
            <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border/55 bg-background/70 text-primary dark:bg-white/[0.05]">
              {icon}
            </span>
          )}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-[13px] font-semibold tracking-tight text-foreground">
                {title}
              </h3>
              {badge}
            </div>
            {description && (
              <p className="mt-0.5 text-[11.5px] leading-snug text-muted-foreground">
                {description}
              </p>
            )}
          </div>
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
      <div className="flex-1 p-4">{children}</div>
    </div>
  );
}

function InstantBadge({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center rounded-full border border-status-active/25 bg-status-active/10 px-2 py-[1px] text-[10px] font-medium text-status-active">
      {label}
    </span>
  );
}

function CopyableEndpointRow({
  label,
  value,
  copyLabel,
  onCopy,
}: {
  label: string;
  value: string;
  copyLabel: string;
  onCopy: (text: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center justify-between gap-2 rounded-xl border border-border/45 bg-background/55 px-3 py-2 dark:bg-white/[0.03]">
      <div className="min-w-0">
        <div className="text-[10.5px] font-medium text-muted-foreground">
          {label}
        </div>
        <div
          className="mt-0.5 truncate font-mono text-[11.5px] text-foreground"
          title={value}
        >
          {value}
        </div>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
        aria-label={`${copyLabel} ${label}`}
        onClick={() => {
          onCopy(value);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1400);
        }}
      >
        {copied ? (
          <Check className="h-3.5 w-3.5 text-status-active" />
        ) : (
          <Copy className="h-3.5 w-3.5" />
        )}
      </Button>
    </div>
  );
}

export function SettingsScreen() {
  const { t } = useTranslation();
  const settingsQuery = useSettings();

  if (settingsQuery.isError && !settingsQuery.data) {
    return (
      <div className="page-shell">
        <div className="page-inner">
          <QueryErrorState
            error={settingsQuery.error}
            onRetry={() => void settingsQuery.refetch()}
            retrying={settingsQuery.isFetching}
          />
        </div>
      </div>
    );
  }

  if (settingsQuery.isLoading || !settingsQuery.data) {
    return (
      <div className="page-shell">
        <div className="page-inner">
          <TableSkeleton label={t('settings.loading')} rows={8} />
        </div>
      </div>
    );
  }

  return <SettingsForm initial={settingsQuery.data} />;
}

function SettingsForm({ initial }: { initial: Settings }) {
  const { t, i18n } = useTranslation();
  const wb = useWorkbenchActions();
  const updater = useOptionalUpdater();
  const [theme, toggleTheme] = useTheme();
  const uiPrefs = useUiPreferences();
  const updateSettings = useUpdateSettings();
  const catalogue = useOpenRouterModels();
  const serverStatus = useServerStatus();
  const serverToggle = useServerToggle();
  const historySummary = useProbeHistory({ limit: 1 });
  const clearProbeHistory = useClearProbeHistory();

  const [section, setSection] = useState<SettingsSection>('connection');
  const [searchQuery, setSearchQuery] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);

  const schema = useMemo(() => buildSchema(t), [t]);
  const form = useForm<FormValues>({
    resolver: zodResolver(schema),
    defaultValues: toFormValues(initial),
    mode: 'onChange',
  });

  const {
    register,
    control,
    handleSubmit,
    reset,
    watch,
    setValue,
    formState: { errors, isDirty, dirtyFields },
  } = form;

  // Keep form synced when backend emits settings:updated while form is clean.
  useEffect(() => {
    if (!isDirty) {
      reset(toFormValues(initial));
    }
  }, [initial, isDirty, reset]);

  // Register unsaved-changes guard with WorkbenchStore.
  useEffect(() => {
    return wb.registerDirtyGuard(() => form.formState.isDirty);
  }, [wb, form]);

  const claudeModels = useMemo(
    () => filterClaudeModels(catalogue.data ?? []),
    [catalogue.data],
  );
  const probeModels = useMemo(
    () => filterOpenRouterProbeModels(catalogue.data ?? []),
    [catalogue.data],
  );

  const onSubmit = handleSubmit((values) => {
    const portChanged = values.port !== initial.port;
    const patch: Partial<Settings> = {
      ...values,
      rotation: initial.rotation,
    };
    updateSettings.mutate(patch, {
      onSuccess: (saved) => {
        if (saved.language !== initial.language) {
          setLanguage(saved.language);
        }
        reset(toFormValues(saved));
        toast.success(
          portChanged
            ? t('workbench.settings.portRestarted', { port: saved.port })
            : t('workbench.settings.hotApplied'),
        );
      },
      onError: (err) => {
        toast.error(err.message);
      },
    });
  });

  // ⌘S saves dirty settings immediately.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (form.formState.isDirty && !updateSettings.isPending) {
          void onSubmit();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [form, onSubmit, updateSettings.isPending]);

  const portVal = watch('port');
  const proxyKeyVal = watch('proxyApiKey');
  const retryMaxVal = watch('retryMax');
  const retryBudgetVal = watch('retryBudgetSecs');
  const cooldownRateVal = watch('cooldownRateLimitSecs');
  const cooldownServerVal = watch('cooldownServerErrorSecs');
  const probeIntervalVal = watch('probeIntervalSecs');
  const creditsConcurrencyVal = watch('creditsConcurrency');
  const claudeProbeModelVal = watch('claudeProbeModel');
  const openrouterProbeModelVal = watch('openrouterProbeModel');

  const effectivePort = Number.isFinite(portVal) ? portVal : initial.port;
  const localBase = `http://127.0.0.1:${effectivePort}`;

  const copyText = (text: string, message?: string) => {
    void navigator.clipboard?.writeText(text);
    toast.success(message ?? t('settings.toast.copied'));
  };

  const sectionDirty: Record<SettingsSection, boolean> = {
    connection: Boolean(
      dirtyFields.port ||
      dirtyFields.proxyApiKey ||
      dirtyFields.upstreamBase ||
      dirtyFields.deepseekUpstreamBase,
    ),
    routing: Boolean(
      dirtyFields.retryMax ||
      dirtyFields.retryBudgetSecs ||
      dirtyFields.cooldownRateLimitSecs ||
      dirtyFields.cooldownServerErrorSecs ||
      dirtyFields.sessionAffinity ||
      dirtyFields.authFailureThreshold,
    ),
    health: Boolean(
      dirtyFields.probeIntervalSecs ||
      dirtyFields.creditsConcurrency ||
      dirtyFields.claudeProbeModel ||
      dirtyFields.openrouterProbeModel,
    ),
    lab: false,
    desktop: Boolean(
      dirtyFields.autostartServer ||
      dirtyFields.launchAtLogin ||
      dirtyFields.hideDockIcon ||
      dirtyFields.language,
    ),
    data: false,
  };

  const sections: Array<{
    id: SettingsSection;
    label: string;
    subtitle: string;
    icon: typeof Server;
    keywords: string;
  }> = [
    {
      id: 'connection',
      label: t('settings.section.connection.title'),
      subtitle: t('settings.section.connection.desc'),
      icon: Server,
      keywords:
        'port proxy key auth api upstream openrouter deepseek curl claude code 端口 密钥 鉴权 上游 地址',
    },
    {
      id: 'routing',
      label: t('settings.section.routing.title'),
      subtitle: t('settings.section.routing.desc'),
      icon: GitFork,
      keywords:
        'rotation retry budget cooldown 429 5xx preset round robin 轮询 重试 冷却 容灾 预设',
    },
    {
      id: 'health',
      label: t('settings.section.health.title'),
      subtitle: t('settings.section.health.desc'),
      icon: Activity,
      keywords:
        'health probe interval credits concurrency claude openrouter model 探活 额度 巡检 并发 模型',
    },
    {
      id: 'lab',
      label: t('settings.section.lab.title'),
      subtitle: t('settings.section.lab.desc'),
      icon: FlaskConical,
      keywords:
        'lab endpoint verify profile concurrency report format markdown clipboard auto test 验真 接口 探测 并发 报告 格式 剪贴板',
    },
    {
      id: 'desktop',
      label: t('settings.section.desktop.title'),
      subtitle: t('settings.section.desktop.desc'),
      icon: Monitor,
      keywords:
        'theme dark light language startup density reveal autostart login dock 主题 深色 浅色 语言 密度 明文 启动 托盘',
    },
    {
      id: 'data',
      label: t('settings.section.data.title'),
      subtitle: t('settings.section.data.desc'),
      icon: Database,
      keywords:
        'update version release check data clear history reset defaults shortcuts keyboard hotkey 更新 版本 检查 数据 清理 历史 重置 快捷键',
    },
  ];

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visibleSections = normalizedQuery
    ? sections.filter(
        (s) =>
          s.label.toLowerCase().includes(normalizedQuery) ||
          s.subtitle.toLowerCase().includes(normalizedQuery) ||
          s.keywords.toLowerCase().includes(normalizedQuery),
      )
    : sections;

  useEffect(() => {
    if (
      normalizedQuery &&
      visibleSections.length > 0 &&
      !visibleSections.some((s) => s.id === section)
    ) {
      setSection(visibleSections[0]!.id);
    }
  }, [normalizedQuery, visibleSections, section]);

  const activeSectionMeta =
    sections.find((s) => s.id === section) ?? sections[0]!;
  const ActiveSectionIcon = activeSectionMeta.icon;

  const isRunning = serverStatus.data?.running ?? false;

  const curlSnippet = proxyKeyVal
    ? `curl ${localBase}/v1/models -H "Authorization: Bearer ${proxyKeyVal}"`
    : `curl ${localBase}/v1/models`;

  const claudeCodeSnippet = [
    `export ANTHROPIC_BASE_URL="${localBase}"`,
    `export ANTHROPIC_AUTH_TOKEN="${proxyKeyVal || 'keypool-local'}"`,
  ].join('\n');

  const applyRoutingPreset = (preset: (typeof ROUTING_PRESETS)[number]) => {
    setValue('retryMax', preset.retryMax, {
      shouldDirty: true,
      shouldValidate: true,
    });
    setValue('retryBudgetSecs', preset.retryBudgetSecs, {
      shouldDirty: true,
      shouldValidate: true,
    });
    setValue('cooldownRateLimitSecs', preset.cooldownRateLimitSecs, {
      shouldDirty: true,
      shouldValidate: true,
    });
    setValue('cooldownServerErrorSecs', preset.cooldownServerErrorSecs, {
      shouldDirty: true,
      shouldValidate: true,
    });
  };

  const restoreFactoryProxyDefaults = () => {
    setValue('port', 3100, { shouldDirty: true, shouldValidate: true });
    setValue('upstreamBase', DEFAULT_OPENROUTER_UPSTREAM, {
      shouldDirty: true,
      shouldValidate: true,
    });
    setValue('deepseekUpstreamBase', DEFAULT_DEEPSEEK_UPSTREAM, {
      shouldDirty: true,
      shouldValidate: true,
    });
    setValue('retryMax', 3, { shouldDirty: true, shouldValidate: true });
    setValue('retryBudgetSecs', 20, {
      shouldDirty: true,
      shouldValidate: true,
    });
    setValue('cooldownRateLimitSecs', 60, {
      shouldDirty: true,
      shouldValidate: true,
    });
    setValue('cooldownServerErrorSecs', 15, {
      shouldDirty: true,
      shouldValidate: true,
    });
    setValue('probeIntervalSecs', 60, {
      shouldDirty: true,
      shouldValidate: true,
    });
    setValue('creditsConcurrency', 10, {
      shouldDirty: true,
      shouldValidate: true,
    });
    setValue('sessionAffinity', true, {
      shouldDirty: true,
      shouldValidate: true,
    });
    setValue('authFailureThreshold', 2, {
      shouldDirty: true,
      shouldValidate: true,
    });
    setValue('claudeProbeModel', DEFAULT_CLAUDE_PROBE_MODEL, {
      shouldDirty: true,
      shouldValidate: true,
    });
    setValue('openrouterProbeModel', '', {
      shouldDirty: true,
      shouldValidate: true,
    });
    setValue('autostartServer', false, {
      shouldDirty: true,
      shouldValidate: true,
    });
    toast.success(t('settings.data.defaultsLoaded'));
  };

  const shortcuts: ReadonlyArray<{ keys: string[]; label: string }> = [
    { keys: ['⌘', 'K'], label: t('settings.shortcuts.commandPalette') },
    { keys: ['⌘', 'T'], label: t('settings.shortcuts.endpointLab') },
    { keys: ['⌘', 'S'], label: t('settings.shortcuts.saveSettings') },
    { keys: ['/'], label: t('settings.shortcuts.focusSearch') },
    { keys: ['⌘', '1–7'], label: t('settings.shortcuts.switchScreens') },
    { keys: ['↑', '↓'], label: t('settings.shortcuts.navigateHistory') },
    { keys: ['Esc'], label: t('settings.shortcuts.dismiss') },
  ];

  return (
    <form
      onSubmit={onSubmit}
      className="flex h-full flex-col overflow-hidden px-4 pb-3 pt-1"
    >
      <div className="surface-card flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl md:flex-row">
        {/* Left Settings Navigation Rail */}
        <aside className="flex shrink-0 flex-col border-b border-border/50 bg-foreground/[0.015] md:w-[232px] md:border-b-0 md:border-r">
          <div className="p-3 pb-2">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/75"
                aria-hidden
              />
              <Input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('settings.searchPlaceholder')}
                className="h-8 rounded-full pl-8 pr-7 text-[12px]"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label={t('common.clear')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>

          <nav
            role="tablist"
            aria-label={t('app.nav.settings')}
            className="flex gap-1 overflow-x-auto px-2 pb-2 md:flex-1 md:flex-col md:overflow-y-auto md:overflow-x-hidden"
          >
            {visibleSections.map((s) => {
              const Icon = s.icon;
              const active = section === s.id;
              const dirty = sectionDirty[s.id];
              return (
                <button
                  key={s.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-active={active}
                  onClick={() => setSection(s.id)}
                  className={cn(
                    'group flex shrink-0 items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-all duration-150 md:w-full',
                    active
                      ? 'bg-primary/12 text-foreground shadow-[inset_0_0_0_1px_hsl(var(--primary)/0.25)]'
                      : 'text-muted-foreground hover:bg-foreground/[0.045] hover:text-foreground',
                  )}
                >
                  <span
                    className={cn(
                      'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border transition-colors',
                      active
                        ? 'border-primary/30 bg-primary/15 text-primary'
                        : 'border-border/50 bg-background/60 text-muted-foreground group-hover:text-foreground dark:bg-white/[0.04]',
                    )}
                  >
                    <Icon className="h-3.5 w-3.5" aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[12.5px] font-medium leading-tight">
                        {s.label}
                      </span>
                      {dirty && (
                        <span
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-status-cooling"
                          aria-hidden
                        />
                      )}
                      {s.id === 'data' && updater?.available && (
                        <span
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
                          aria-hidden
                        />
                      )}
                    </div>
                    <div className="mt-0.5 hidden truncate text-[10.5px] leading-tight text-muted-foreground/80 md:block">
                      {s.subtitle}
                    </div>
                  </div>
                </button>
              );
            })}
            {visibleSections.length === 0 && (
              <div className="px-3 py-4 text-center text-[11.5px] text-muted-foreground">
                {t('settings.noMatchingSection')}
              </div>
            )}
          </nav>

          {/* Live Proxy Status Card at Bottom of Rail */}
          <div className="hidden border-t border-border/45 p-3 md:block">
            <div className="rounded-xl border border-border/50 bg-background/60 p-2.5 dark:bg-white/[0.03]">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-[11.5px] font-medium">
                  <span
                    className={cn(
                      'h-2 w-2 rounded-full',
                      isRunning
                        ? 'bg-status-active shadow-[0_0_6px_hsl(var(--status-active)/0.7)]'
                        : 'bg-status-disabled',
                    )}
                    aria-hidden
                  />
                  <span>
                    {isRunning
                      ? t('settings.rail.proxyRunning')
                      : t('settings.rail.proxyStopped')}
                  </span>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  disabled={serverToggle.isPending}
                  onClick={() => serverToggle.mutate(!isRunning)}
                  className={cn(
                    'h-6 w-6 rounded-md',
                    isRunning
                      ? 'text-status-active hover:bg-status-dead/10 hover:text-status-dead'
                      : 'text-muted-foreground hover:bg-status-active/10 hover:text-status-active',
                  )}
                  aria-label={
                    isRunning
                      ? t('settings.rail.stopProxy')
                      : t('settings.rail.startProxy')
                  }
                  title={
                    isRunning
                      ? t('settings.rail.stopProxy')
                      : t('settings.rail.startProxy')
                  }
                >
                  {serverToggle.isPending ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Power className="h-3.5 w-3.5" />
                  )}
                </Button>
              </div>
              <div className="mt-1.5 flex items-center justify-between gap-1 text-[11px] text-muted-foreground">
                <span className="truncate font-mono">
                  127.0.0.1:{serverStatus.data?.port ?? effectivePort}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    copyText(
                      `http://127.0.0.1:${serverStatus.data?.port ?? effectivePort}/v1`,
                    )
                  }
                  className="rounded px-1 py-0.5 text-[10px] hover:bg-foreground/[0.06] hover:text-foreground"
                >
                  {t('common.copy')}
                </button>
              </div>
              {serverStatus.data && (
                <div className="mt-1 text-[10.5px] text-muted-foreground/80">
                  {t('settings.rail.activeKeys', {
                    active: serverStatus.data.activeKeys,
                    total: serverStatus.data.totalKeys,
                  })}
                </div>
              )}
            </div>
          </div>
        </aside>

        {/* Right Structured Multi-Card Workspace */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 lg:px-6">
            <div className="mx-auto flex w-full max-w-[58rem] flex-col gap-4">
              {/* Section Header Banner */}
              <div className="flex flex-wrap items-center justify-between gap-2 pb-0.5">
                <div className="flex items-center gap-2.5">
                  <span className="flex h-8 w-8 items-center justify-center rounded-xl border border-primary/25 bg-primary/10 text-primary">
                    <ActiveSectionIcon className="h-4 w-4" aria-hidden />
                  </span>
                  <div>
                    <h2 className="text-[15px] font-semibold tracking-tight text-foreground">
                      {activeSectionMeta.label}
                    </h2>
                    <p className="text-[11.5px] text-muted-foreground">
                      {activeSectionMeta.subtitle}
                    </p>
                  </div>
                </div>
                {sectionDirty[section] && (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-status-cooling/30 bg-status-cooling/10 px-2.5 py-0.5 text-[11px] font-medium text-status-cooling">
                    <span className="h-1.5 w-1.5 rounded-full bg-status-cooling" />
                    {t('settings.bar.unsaved')}
                  </span>
                )}
              </div>

              {/* ── SECTION 1: CONNECTION & AUTH ── */}
              <section
                className={
                  section === 'connection' ? 'flex flex-col gap-4' : 'hidden'
                }
              >
                <div className="grid gap-4 lg:grid-cols-12">
                  <SettingsCard
                    title={t('settings.card.localProxy.title')}
                    description={t('settings.card.localProxy.desc')}
                    icon={<ShieldCheck className="h-3.5 w-3.5" />}
                    className="lg:col-span-7"
                  >
                    <div className="space-y-4">
                      <div className="space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <Label htmlFor="port">
                            {t('settings.port.label')}
                          </Label>
                          <div className="flex items-center gap-1">
                            {PORT_PRESETS.map((p) => (
                              <button
                                key={p}
                                type="button"
                                onClick={() =>
                                  setValue('port', p, {
                                    shouldDirty: true,
                                    shouldValidate: true,
                                  })
                                }
                                className={cn(
                                  'tabular rounded-full border px-2 py-0.5 font-mono text-[10.5px] transition-colors',
                                  effectivePort === p
                                    ? 'border-primary/40 bg-primary/12 text-primary'
                                    : 'border-border/50 bg-foreground/[0.03] text-muted-foreground hover:text-foreground',
                                )}
                              >
                                :{p}
                              </button>
                            ))}
                          </div>
                        </div>
                        <Input
                          id="port"
                          type="number"
                          className="max-w-[11rem] font-mono tabular"
                          {...register('port', { valueAsNumber: true })}
                        />
                        {errors.port && (
                          <p className="text-[11.5px] text-destructive">
                            {errors.port.message}
                          </p>
                        )}
                        <p className="text-[11.5px] leading-relaxed text-muted-foreground">
                          {t('settings.port.help')}
                        </p>
                      </div>

                      <div className="h-px bg-border/45" />

                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <Label htmlFor="proxyApiKey">
                            {t('settings.proxyApiKey.label')}
                          </Label>
                          {proxyKeyVal && (
                            <button
                              type="button"
                              onClick={() =>
                                setValue('proxyApiKey', '', {
                                  shouldDirty: true,
                                  shouldValidate: true,
                                })
                              }
                              className="text-[11px] text-muted-foreground transition-colors hover:text-destructive"
                            >
                              {t('settings.proxyApiKey.clear')}
                            </button>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Input
                            id="proxyApiKey"
                            type={showKey ? 'text' : 'password'}
                            autoComplete="off"
                            spellCheck={false}
                            className="min-w-[12rem] flex-1 font-mono text-[12px]"
                            placeholder={t('settings.proxyApiKey.placeholder')}
                            {...register('proxyApiKey')}
                          />
                          <Button
                            type="button"
                            variant="outline"
                            size="icon"
                            className="h-9 w-9"
                            onClick={() => setShowKey((v) => !v)}
                            aria-label={
                              showKey
                                ? t('settings.proxyApiKey.hide')
                                : t('settings.proxyApiKey.show')
                            }
                          >
                            {showKey ? (
                              <EyeOff className="h-4 w-4" />
                            ) : (
                              <Eye className="h-4 w-4" />
                            )}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="icon"
                            className="h-9 w-9"
                            disabled={!proxyKeyVal}
                            onClick={() => {
                              copyText(proxyKeyVal);
                              setCopiedKey(true);
                              window.setTimeout(
                                () => setCopiedKey(false),
                                1500,
                              );
                            }}
                            aria-label={t('common.copy')}
                          >
                            {copiedKey ? (
                              <Check className="h-4 w-4 text-status-active" />
                            ) : (
                              <Copy className="h-4 w-4" />
                            )}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-9 gap-1.5"
                            onClick={() =>
                              setValue('proxyApiKey', generateProxyApiKey(), {
                                shouldDirty: true,
                                shouldValidate: true,
                              })
                            }
                          >
                            <Sparkles className="h-3.5 w-3.5" aria-hidden />
                            <span>{t('settings.proxyApiKey.generate')}</span>
                          </Button>
                        </div>
                        {errors.proxyApiKey && (
                          <p className="text-[11.5px] text-destructive">
                            {errors.proxyApiKey.message}
                          </p>
                        )}
                        <p className="text-[11.5px] leading-relaxed text-muted-foreground">
                          {t('settings.proxyApiKey.help')}
                        </p>
                      </div>
                    </div>
                  </SettingsCard>

                  <SettingsCard
                    title={t('settings.card.quickConnect.title')}
                    description={t('settings.card.quickConnect.desc')}
                    icon={<Terminal className="h-3.5 w-3.5" />}
                    className="lg:col-span-5"
                  >
                    <div className="flex h-full flex-col justify-between gap-3">
                      <div className="space-y-2">
                        <CopyableEndpointRow
                          label="OpenAI / OpenRouter"
                          value={`${localBase}/v1`}
                          copyLabel={t('common.copy')}
                          onCopy={(v) => copyText(v)}
                        />
                        <CopyableEndpointRow
                          label="Anthropic / Claude Code"
                          value={localBase}
                          copyLabel={t('common.copy')}
                          onCopy={(v) => copyText(v)}
                        />
                        <CopyableEndpointRow
                          label="DeepSeek"
                          value={`${localBase}/deepseek/v1`}
                          copyLabel={t('common.copy')}
                          onCopy={(v) => copyText(v)}
                        />
                      </div>
                      <div className="flex flex-wrap gap-2 pt-1">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-8 flex-1 gap-1.5 whitespace-nowrap text-[11.5px]"
                          onClick={() =>
                            copyText(
                              curlSnippet,
                              t('settings.card.quickConnect.curlCopied'),
                            )
                          }
                        >
                          <Copy className="h-3 w-3" aria-hidden />
                          <span>
                            {t('settings.card.quickConnect.copyCurl')}
                          </span>
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-8 flex-1 gap-1.5 whitespace-nowrap text-[11.5px]"
                          onClick={() =>
                            copyText(
                              claudeCodeSnippet,
                              t('settings.card.quickConnect.claudeCopied'),
                            )
                          }
                        >
                          <Copy className="h-3 w-3" aria-hidden />
                          <span>
                            {t('settings.card.quickConnect.copyClaudeEnv')}
                          </span>
                        </Button>
                      </div>
                    </div>
                  </SettingsCard>
                </div>

                <SettingsCard
                  title={t('settings.card.upstreams.title')}
                  description={t('settings.card.upstreams.desc')}
                  icon={<Server className="h-3.5 w-3.5" />}
                  action={
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 gap-1 text-[11.5px] text-muted-foreground hover:text-foreground"
                      onClick={() => {
                        setValue('upstreamBase', DEFAULT_OPENROUTER_UPSTREAM, {
                          shouldDirty: true,
                          shouldValidate: true,
                        });
                        setValue(
                          'deepseekUpstreamBase',
                          DEFAULT_DEEPSEEK_UPSTREAM,
                          {
                            shouldDirty: true,
                            shouldValidate: true,
                          },
                        );
                      }}
                    >
                      <RotateCcw className="h-3 w-3" aria-hidden />
                      <span>
                        {t('settings.card.upstreams.restoreDefaults')}
                      </span>
                    </Button>
                  }
                >
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="upstreamBase">
                        {t('settings.upstreamBase.label')}
                      </Label>
                      <Input
                        id="upstreamBase"
                        className="font-mono text-[12px]"
                        {...register('upstreamBase')}
                      />
                      {errors.upstreamBase ? (
                        <p className="text-[11.5px] text-destructive">
                          {errors.upstreamBase.message}
                        </p>
                      ) : (
                        <p className="text-[11px] text-muted-foreground">
                          {t('settings.upstreamBase.hint')}
                        </p>
                      )}
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor="deepseekUpstreamBase">
                        {t('settings.deepseekUpstreamBase.label')}
                      </Label>
                      <Input
                        id="deepseekUpstreamBase"
                        className="font-mono text-[12px]"
                        {...register('deepseekUpstreamBase')}
                      />
                      {errors.deepseekUpstreamBase ? (
                        <p className="text-[11.5px] text-destructive">
                          {errors.deepseekUpstreamBase.message}
                        </p>
                      ) : (
                        <p className="text-[11px] text-muted-foreground">
                          {t('settings.deepseekUpstreamBase.hint')}
                        </p>
                      )}
                    </div>
                  </div>
                </SettingsCard>
              </section>

              {/* ── SECTION 2: ROUTING & RETRY ── */}
              <section
                className={
                  section === 'routing' ? 'flex flex-col gap-4' : 'hidden'
                }
              >
                <SettingsCard
                  title={t('settings.rotation.label')}
                  description={t('workbench.settings.rotationNote')}
                  icon={<GitFork className="h-3.5 w-3.5" />}
                >
                  <div className="space-y-2.5">
                    <div className="text-[11.5px] font-medium text-muted-foreground">
                      {t('settings.routingPresets.title')}
                    </div>
                    <div className="grid gap-2.5 sm:grid-cols-3">
                      {ROUTING_PRESETS.map((preset) => {
                        const selected =
                          retryMaxVal === preset.retryMax &&
                          retryBudgetVal === preset.retryBudgetSecs &&
                          cooldownRateVal === preset.cooldownRateLimitSecs &&
                          cooldownServerVal === preset.cooldownServerErrorSecs;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            onClick={() => applyRoutingPreset(preset)}
                            className={cn(
                              'flex flex-col rounded-xl border p-3 text-left transition-all duration-150',
                              selected
                                ? 'border-primary/45 bg-primary/10 shadow-[inset_0_0_0_1px_hsl(var(--primary)/0.18)]'
                                : 'border-border/50 bg-background/50 hover:border-border hover:bg-foreground/[0.03] dark:bg-white/[0.02]',
                            )}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[12.5px] font-semibold text-foreground">
                                {t(
                                  `settings.routingPresets.${preset.id}.title`,
                                )}
                              </span>
                              {selected && (
                                <Check className="h-3.5 w-3.5 text-primary" />
                              )}
                            </div>
                            <p className="mt-1 text-[11px] leading-snug text-muted-foreground">
                              {t(`settings.routingPresets.${preset.id}.desc`)}
                            </p>
                            <div className="mt-2 font-mono text-[10.5px] text-muted-foreground/85 tabular">
                              {preset.retryMax}x · {preset.retryBudgetSecs}s ·{' '}
                              {preset.cooldownRateLimitSecs}s /{' '}
                              {preset.cooldownServerErrorSecs}s
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </SettingsCard>

                <div className="grid gap-4 lg:grid-cols-2">
                  <SettingsCard
                    title={t('settings.card.retryBudget.title')}
                    description={t('settings.card.retryBudget.desc')}
                  >
                    <div className="space-y-3.5">
                      <div className="space-y-1.5">
                        <Label htmlFor="retryMax">
                          {t('settings.retryMax.label')}
                        </Label>
                        <Input
                          id="retryMax"
                          type="number"
                          className="font-mono tabular"
                          {...register('retryMax', { valueAsNumber: true })}
                        />
                        {errors.retryMax ? (
                          <p className="text-[11.5px] text-destructive">
                            {errors.retryMax.message}
                          </p>
                        ) : (
                          <p className="text-[11px] text-muted-foreground">
                            {t('settings.retryMax.hint')}
                          </p>
                        )}
                      </div>

                      <div className="space-y-1.5">
                        <Label htmlFor="retryBudgetSecs">
                          {t('settings.retryBudget.label')}
                        </Label>
                        <Input
                          id="retryBudgetSecs"
                          type="number"
                          className="font-mono tabular"
                          {...register('retryBudgetSecs', {
                            valueAsNumber: true,
                          })}
                        />
                        <p className="text-[11px] text-muted-foreground">
                          {t('settings.retryBudget.hint')}
                        </p>
                      </div>
                    </div>
                  </SettingsCard>

                  <SettingsCard
                    title={t('settings.card.cooldowns.title')}
                    description={t('settings.card.cooldowns.desc')}
                  >
                    <div className="space-y-3.5">
                      <div className="space-y-1.5">
                        <Label htmlFor="cooldownRateLimitSecs">
                          {t('settings.cooldownRateLimit.label')}
                        </Label>
                        <Input
                          id="cooldownRateLimitSecs"
                          type="number"
                          className="font-mono tabular"
                          {...register('cooldownRateLimitSecs', {
                            valueAsNumber: true,
                          })}
                        />
                        <p className="text-[11px] text-muted-foreground">
                          {t('settings.cooldownRateLimit.hint')}
                        </p>
                      </div>

                      <div className="space-y-1.5">
                        <Label htmlFor="cooldownServerErrorSecs">
                          {t('settings.cooldownServerError.label')}
                        </Label>
                        <Input
                          id="cooldownServerErrorSecs"
                          type="number"
                          className="font-mono tabular"
                          {...register('cooldownServerErrorSecs', {
                            valueAsNumber: true,
                          })}
                        />
                        <p className="text-[11px] text-muted-foreground">
                          {t('settings.cooldownServerError.hint')}
                        </p>
                      </div>
                    </div>
                  </SettingsCard>
                </div>
                <SettingsCard
                  title={t('settings.card.keyHealth.title')}
                  description={t('settings.card.keyHealth.desc')}
                >
                  <div className="divide-y divide-border/45">
                    <div className="flex items-center justify-between gap-4 pb-3.5">
                      <div>
                        <div className="text-[12.5px] font-medium">
                          {t('settings.sessionAffinity.label')}
                        </div>
                        <p className="mt-0.5 text-[11px] text-muted-foreground">
                          {t('settings.sessionAffinity.help')}
                        </p>
                      </div>
                      <Controller
                        control={control}
                        name="sessionAffinity"
                        render={({ field }) => (
                          <Switch
                            aria-label={t('settings.sessionAffinity.label')}
                            checked={field.value}
                            onCheckedChange={field.onChange}
                          />
                        )}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-4 pt-3.5">
                      <div>
                        <Label
                          htmlFor="authFailureThreshold"
                          className="text-[12.5px] font-medium"
                        >
                          {t('settings.authFailureThreshold.label')}
                        </Label>
                        {errors.authFailureThreshold ? (
                          <p className="mt-0.5 text-[11.5px] text-destructive">
                            {errors.authFailureThreshold.message}
                          </p>
                        ) : (
                          <p className="mt-0.5 text-[11px] text-muted-foreground">
                            {t('settings.authFailureThreshold.hint')}
                          </p>
                        )}
                      </div>
                      <Input
                        id="authFailureThreshold"
                        type="number"
                        min={1}
                        max={10}
                        className="w-20 shrink-0 font-mono tabular"
                        {...register('authFailureThreshold', {
                          valueAsNumber: true,
                        })}
                      />
                    </div>
                  </div>
                </SettingsCard>
              </section>

              {/* ── SECTION 3: HEALTH, CREDITS & LAB DEFAULTS ── */}
              <section
                className={
                  section === 'health' ? 'flex flex-col gap-4' : 'hidden'
                }
              >
                <div className="grid gap-4 lg:grid-cols-2">
                  <SettingsCard
                    title={t('settings.card.poolSweep.title')}
                    description={t('settings.card.poolSweep.desc')}
                    icon={<Activity className="h-3.5 w-3.5" />}
                  >
                    <div className="space-y-4">
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <Label htmlFor="probeIntervalSecs">
                            {t('settings.probeInterval.label')}
                          </Label>
                          <div className="flex items-center gap-1">
                            {PROBE_INTERVAL_PRESETS.map((secs) => (
                              <button
                                key={secs}
                                type="button"
                                onClick={() =>
                                  setValue('probeIntervalSecs', secs, {
                                    shouldDirty: true,
                                    shouldValidate: true,
                                  })
                                }
                                className={cn(
                                  'tabular rounded-full border px-2 py-0.5 font-mono text-[10.5px] transition-colors',
                                  probeIntervalVal === secs
                                    ? 'border-primary/40 bg-primary/12 text-primary'
                                    : 'border-border/50 bg-foreground/[0.03] text-muted-foreground hover:text-foreground',
                                )}
                              >
                                {secs < 3600 ? `${secs / 60}m` : '1h'}
                              </button>
                            ))}
                          </div>
                        </div>
                        <Input
                          id="probeIntervalSecs"
                          type="number"
                          className="font-mono tabular"
                          {...register('probeIntervalSecs', {
                            valueAsNumber: true,
                          })}
                        />
                      </div>

                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <Label htmlFor="creditsConcurrency">
                            {t('settings.creditsConcurrency.label')}
                          </Label>
                          <div className="flex items-center gap-1">
                            {CONCURRENCY_PRESETS.map((c) => (
                              <button
                                key={c}
                                type="button"
                                onClick={() =>
                                  setValue('creditsConcurrency', c, {
                                    shouldDirty: true,
                                    shouldValidate: true,
                                  })
                                }
                                className={cn(
                                  'tabular rounded-full border px-2 py-0.5 font-mono text-[10.5px] transition-colors',
                                  creditsConcurrencyVal === c
                                    ? 'border-primary/40 bg-primary/12 text-primary'
                                    : 'border-border/50 bg-foreground/[0.03] text-muted-foreground hover:text-foreground',
                                )}
                              >
                                {c}
                              </button>
                            ))}
                          </div>
                        </div>
                        <Input
                          id="creditsConcurrency"
                          type="number"
                          className="font-mono tabular"
                          {...register('creditsConcurrency', {
                            valueAsNumber: true,
                          })}
                        />
                      </div>
                    </div>
                  </SettingsCard>

                  <SettingsCard
                    title={t('settings.claudeProbeModel.label')}
                    description={t('settings.claudeProbeModel.hint')}
                    action={
                      claudeProbeModelVal !== DEFAULT_CLAUDE_PROBE_MODEL ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                          onClick={() =>
                            setValue(
                              'claudeProbeModel',
                              DEFAULT_CLAUDE_PROBE_MODEL,
                              { shouldDirty: true, shouldValidate: true },
                            )
                          }
                        >
                          <RotateCcw className="h-3 w-3" aria-hidden />
                          <span>{t('settings.bar.reset')}</span>
                        </Button>
                      ) : null
                    }
                  >
                    <div className="space-y-3">
                      <div className="space-y-1.5">
                        <Label htmlFor="claudeProbeModel">
                          {t('settings.claudeProbeModel.label')}
                        </Label>
                        <Input
                          id="claudeProbeModel"
                          className="font-mono text-[12px]"
                          {...register('claudeProbeModel')}
                        />
                        {errors.claudeProbeModel && (
                          <p className="text-[11.5px] text-destructive">
                            {errors.claudeProbeModel.message}
                          </p>
                        )}
                      </div>
                      {claudeModels.length > 0 && (
                        <div className="space-y-1.5">
                          <span className="text-[11px] text-muted-foreground">
                            {t('settings.claudeProbeModel.pickFromCatalogue')}
                          </span>
                          <Select
                            value={
                              claudeModels.some(
                                (m) => m.id === claudeProbeModelVal,
                              )
                                ? claudeProbeModelVal
                                : ''
                            }
                            onValueChange={(v) => {
                              if (!v) return;
                              setValue('claudeProbeModel', v, {
                                shouldDirty: true,
                                shouldValidate: true,
                              });
                            }}
                          >
                            <SelectTrigger className="w-full font-mono text-[11.5px]">
                              <SelectValue
                                placeholder={t(
                                  'settings.claudeProbeModel.pickPlaceholder',
                                )}
                              />
                            </SelectTrigger>
                            <SelectContent>
                              {claudeModels.map((m) => (
                                <SelectItem
                                  key={m.id}
                                  value={m.id}
                                  className="font-mono text-[11.5px]"
                                >
                                  {m.id}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      )}
                    </div>
                  </SettingsCard>
                </div>

                <SettingsCard
                  title={t('settings.openrouterProbeModel.label')}
                  description={t('settings.openrouterProbeModel.hint')}
                  action={
                    openrouterProbeModelVal ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                        onClick={() =>
                          setValue('openrouterProbeModel', '', {
                            shouldDirty: true,
                            shouldValidate: true,
                          })
                        }
                      >
                        <RotateCcw className="h-3 w-3" aria-hidden />
                        <span>{t('common.clear')}</span>
                      </Button>
                    ) : null
                  }
                >
                  <div className="space-y-3">
                    <div className="grid gap-3 lg:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label htmlFor="openrouterProbeModel">
                          {t('settings.openrouterProbeModel.label')}
                        </Label>
                        <Input
                          id="openrouterProbeModel"
                          placeholder={t(
                            'settings.openrouterProbeModel.placeholder',
                          )}
                          className="font-mono text-[12px]"
                          {...register('openrouterProbeModel')}
                        />
                        {errors.openrouterProbeModel && (
                          <p className="text-[11.5px] text-destructive">
                            {errors.openrouterProbeModel.message}
                          </p>
                        )}
                      </div>

                      {probeModels.length > 0 && (
                        <div className="space-y-1.5">
                          <Label className="text-[12px]">
                            {t(
                              'settings.openrouterProbeModel.pickFromCatalogue',
                            )}
                          </Label>
                          <Select
                            value={
                              probeModels.some(
                                (m) => m.id === openrouterProbeModelVal,
                              )
                                ? openrouterProbeModelVal
                                : ''
                            }
                            onValueChange={(v) => {
                              if (!v) return;
                              setValue('openrouterProbeModel', v, {
                                shouldDirty: true,
                                shouldValidate: true,
                              });
                            }}
                          >
                            <SelectTrigger className="w-full font-mono text-[11.5px]">
                              <SelectValue
                                placeholder={t(
                                  'settings.openrouterProbeModel.pickPlaceholder',
                                )}
                              />
                            </SelectTrigger>
                            <SelectContent>
                              {probeModels.map((m) => (
                                <SelectItem
                                  key={m.id}
                                  value={m.id}
                                  className="font-mono text-[11.5px]"
                                >
                                  {m.id}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      )}
                    </div>

                    <div className="space-y-1.5">
                      <span className="text-[11px] text-muted-foreground">
                        {t('settings.openrouterProbeModel.quickPresets')}
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        {QUICK_GENERAL_PROBE_MODELS.map((preset) => {
                          const active = openrouterProbeModelVal === preset.id;
                          return (
                            <button
                              key={preset.id}
                              type="button"
                              onClick={() =>
                                setValue('openrouterProbeModel', preset.id, {
                                  shouldDirty: true,
                                  shouldValidate: true,
                                })
                              }
                              className={cn(
                                'inline-flex items-center rounded-full border px-2.5 py-1 font-mono text-[11px] transition-colors',
                                active
                                  ? 'border-primary/45 bg-primary/12 font-medium text-primary'
                                  : 'border-border/60 bg-background/50 text-muted-foreground hover:border-border hover:text-foreground',
                              )}
                            >
                              {preset.id}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </SettingsCard>
              </section>

              {/* ── SECTION 4: ENDPOINT LAB ── */}
              <section
                className={section === 'lab' ? 'flex flex-col gap-4' : 'hidden'}
              >
                <SettingsCard
                  title={t('settings.card.labDefaults.title')}
                  description={t('settings.card.labDefaults.desc')}
                  icon={<FlaskConical className="h-3.5 w-3.5" />}
                  badge={<InstantBadge label={t('settings.instantApply')} />}
                >
                  <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                    <div className="space-y-1.5">
                      <Label className="text-[12px]">
                        {t('settings.labDefaults.profile')}
                      </Label>
                      <Select
                        value={uiPrefs.defaultLabProfile}
                        onValueChange={(v) =>
                          updateUiPreferences({
                            defaultLabProfile: v as DefaultLabProfilePref,
                          })
                        }
                      >
                        <SelectTrigger className="h-9 text-[12px]">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="identity">
                            {t('lab.profile.identity')}
                          </SelectItem>
                          <SelectItem value="ping">
                            {t('lab.profile.ping')}
                          </SelectItem>
                          <SelectItem value="deep">
                            {t('lab.profile.deep')}
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="space-y-1.5">
                      <Label className="text-[12px]">
                        {t('settings.labDefaults.concurrency')}
                      </Label>
                      <div className="flex h-9 items-center gap-1 rounded-xl border border-border/55 bg-background/60 p-1 dark:bg-white/[0.03]">
                        {LAB_CONCURRENCY_OPTIONS.map((c) => {
                          const active = uiPrefs.defaultLabConcurrency === c;
                          return (
                            <button
                              key={c}
                              type="button"
                              onClick={() =>
                                updateUiPreferences({
                                  defaultLabConcurrency: c,
                                })
                              }
                              className={cn(
                                'tabular flex-1 rounded-lg py-1 font-mono text-[11.5px] font-medium transition-colors',
                                active
                                  ? 'bg-primary text-primary-foreground shadow-sm'
                                  : 'text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground',
                              )}
                            >
                              {c}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <Label className="text-[12px]">
                        {t('settings.labDefaults.reportFormat')}
                      </Label>
                      <Select
                        value={uiPrefs.defaultReportFormat}
                        onValueChange={(v) =>
                          updateUiPreferences({
                            defaultReportFormat: v as ReportFormat,
                          })
                        }
                      >
                        <SelectTrigger className="h-9 text-[12px]">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="telegram">
                            {t('lab.actionBar.formatTelegram')}
                          </SelectItem>
                          <SelectItem value="markdown">
                            {t('lab.actionBar.formatMarkdown')}
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  <div className="mt-4 grid gap-3 border-t border-border/45 pt-4 sm:grid-cols-2">
                    <div className="flex items-center justify-between gap-3 rounded-xl border border-border/45 bg-background/50 px-3.5 py-2.5 dark:bg-white/[0.02]">
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-medium">
                          {t('settings.labDefaults.autoTestTop3')}
                        </div>
                        <p className="text-[11px] text-muted-foreground">
                          {t('settings.labDefaults.autoTestTop3Help')}
                        </p>
                      </div>
                      <Switch
                        checked={uiPrefs.defaultLabAutoTestTop3}
                        onCheckedChange={(checked) =>
                          updateUiPreferences({
                            defaultLabAutoTestTop3: checked,
                          })
                        }
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3 rounded-xl border border-border/45 bg-background/50 px-3.5 py-2.5 dark:bg-white/[0.02]">
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-medium">
                          {t('settings.labDefaults.clipboardPeek')}
                        </div>
                        <p className="text-[11px] text-muted-foreground">
                          {t('settings.labDefaults.clipboardPeekHelp')}
                        </p>
                      </div>
                      <Switch
                        checked={uiPrefs.labClipboardPeek}
                        onCheckedChange={(checked) =>
                          updateUiPreferences({ labClipboardPeek: checked })
                        }
                      />
                    </div>
                  </div>
                </SettingsCard>
              </section>

              {/* ── SECTION 4: DESKTOP & APPEARANCE ── */}
              <section
                className={
                  section === 'desktop' ? 'flex flex-col gap-4' : 'hidden'
                }
              >
                <div className="grid gap-4 lg:grid-cols-2">
                  <SettingsCard
                    title={t('settings.card.appearance.title')}
                    description={t('settings.card.appearance.desc')}
                    icon={<Monitor className="h-3.5 w-3.5" />}
                    badge={<InstantBadge label={t('settings.instantApply')} />}
                  >
                    <div className="space-y-4">
                      {/* Visual Theme Selector */}
                      <div className="space-y-1.5">
                        <Label className="text-[12px]">
                          {t('settings.appearance.theme')}
                        </Label>
                        <div className="grid grid-cols-2 gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              if (theme !== 'dark') toggleTheme();
                            }}
                            className={cn(
                              'flex items-center gap-2 rounded-xl border px-3 py-2 text-[12px] font-medium transition-all',
                              theme === 'dark'
                                ? 'border-primary/45 bg-primary/10 text-foreground'
                                : 'border-border/50 bg-background/50 text-muted-foreground hover:text-foreground',
                            )}
                          >
                            <Moon className="h-3.5 w-3.5 text-primary" />
                            <span>{t('settings.appearance.dark')}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              if (theme !== 'light') toggleTheme();
                            }}
                            className={cn(
                              'flex items-center gap-2 rounded-xl border px-3 py-2 text-[12px] font-medium transition-all',
                              theme === 'light'
                                ? 'border-primary/45 bg-primary/10 text-foreground'
                                : 'border-border/50 bg-background/50 text-muted-foreground hover:text-foreground',
                            )}
                          >
                            <Sun className="h-3.5 w-3.5 text-amber-500" />
                            <span>{t('settings.appearance.light')}</span>
                          </button>
                        </div>
                      </div>

                      {/* Language + Startup Screen */}
                      <div className="grid gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                          <Label className="text-[12px]">
                            {t('settings.language.label')}
                          </Label>
                          <Controller
                            control={control}
                            name="language"
                            render={({ field }) => (
                              <Select
                                value={field.value}
                                onValueChange={(v) =>
                                  field.onChange(v as Language)
                                }
                              >
                                <SelectTrigger className="h-9 text-[12px]">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {LANGUAGES.map((l) => (
                                    <SelectItem key={l.value} value={l.value}>
                                      {l.label}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            )}
                          />
                        </div>

                        <div className="space-y-1.5">
                          <Label className="text-[12px]">
                            {t('settings.appearance.defaultScreen')}
                          </Label>
                          <Select
                            value={uiPrefs.defaultScreen}
                            onValueChange={(v) =>
                              updateUiPreferences({
                                defaultScreen: v as DefaultScreenPref,
                              })
                            }
                          >
                            <SelectTrigger className="h-9 text-[12px]">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="dashboard">
                                {t('app.nav.dashboard')}
                              </SelectItem>
                              <SelectItem value="keys">
                                {t('app.nav.keys')}
                              </SelectItem>
                              <SelectItem value="lab">
                                {t('app.nav.lab')}
                              </SelectItem>
                              <SelectItem value="history">
                                {t('app.nav.history')}
                              </SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                      </div>

                      {/* Table Density + Key Reveal Timeout */}
                      <div className="grid gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                          <Label className="text-[12px]">
                            {t('settings.appearance.tableDensity')}
                          </Label>
                          <div className="flex h-9 items-center gap-1 rounded-xl border border-border/55 bg-background/60 p-1 dark:bg-white/[0.03]">
                            {(
                              ['compact', 'comfortable'] as KeysTableDensity[]
                            ).map((d) => {
                              const active = uiPrefs.keysTableDensity === d;
                              return (
                                <button
                                  key={d}
                                  type="button"
                                  onClick={() =>
                                    updateUiPreferences({
                                      keysTableDensity: d,
                                    })
                                  }
                                  className={cn(
                                    'flex-1 rounded-lg py-1 text-[11.5px] font-medium transition-colors',
                                    active
                                      ? 'bg-primary text-primary-foreground shadow-sm'
                                      : 'text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground',
                                  )}
                                >
                                  {t(`settings.appearance.density.${d}`)}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        <div className="space-y-1.5">
                          <Label className="text-[12px]">
                            {t('settings.appearance.revealDuration')}
                          </Label>
                          <div className="flex h-9 items-center gap-1 rounded-xl border border-border/55 bg-background/60 p-1 dark:bg-white/[0.03]">
                            {REVEAL_DURATION_OPTIONS.map((secs) => {
                              const active =
                                uiPrefs.keyRevealDurationSecs === secs;
                              return (
                                <button
                                  key={secs}
                                  type="button"
                                  onClick={() =>
                                    updateUiPreferences({
                                      keyRevealDurationSecs: secs,
                                    })
                                  }
                                  className={cn(
                                    'tabular flex-1 rounded-lg py-1 font-mono text-[11px] font-medium transition-colors',
                                    active
                                      ? 'bg-primary text-primary-foreground shadow-sm'
                                      : 'text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground',
                                  )}
                                >
                                  {secs}s
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    </div>
                  </SettingsCard>

                  <SettingsCard
                    title={t('settings.card.systemBehavior.title')}
                    description={t('settings.card.systemBehavior.desc')}
                  >
                    <div className="divide-y divide-border/45">
                      <div className="flex items-center justify-between gap-4 pb-3.5">
                        <div>
                          <div className="text-[12.5px] font-medium">
                            {t('settings.autostart.label')}
                          </div>
                          <p className="mt-0.5 text-[11px] text-muted-foreground">
                            {t('settings.autostart.help')}
                          </p>
                        </div>
                        <Controller
                          control={control}
                          name="autostartServer"
                          render={({ field }) => (
                            <Switch
                              checked={field.value}
                              onCheckedChange={field.onChange}
                            />
                          )}
                        />
                      </div>

                      <div className="flex items-center justify-between gap-4 py-3.5">
                        <div>
                          <div className="text-[12.5px] font-medium">
                            {t('settings.launchAtLogin.label')}
                          </div>
                          <p className="mt-0.5 text-[11px] text-muted-foreground">
                            {t('settings.launchAtLogin.help')}
                          </p>
                        </div>
                        <Controller
                          control={control}
                          name="launchAtLogin"
                          render={({ field }) => (
                            <Switch
                              checked={field.value}
                              onCheckedChange={field.onChange}
                            />
                          )}
                        />
                      </div>

                      <div className="flex items-center justify-between gap-4 pt-3.5">
                        <div>
                          <div className="text-[12.5px] font-medium">
                            {t('settings.hideDockIcon.label')}
                          </div>
                          <p className="mt-0.5 text-[11px] text-muted-foreground">
                            {t('settings.hideDockIcon.help')}
                          </p>
                        </div>
                        <Controller
                          control={control}
                          name="hideDockIcon"
                          render={({ field }) => (
                            <Switch
                              checked={field.value}
                              onCheckedChange={field.onChange}
                            />
                          )}
                        />
                      </div>
                    </div>
                  </SettingsCard>
                </div>
              </section>

              {/* ── SECTION 5: DATA, UPDATES & SHORTCUTS ── */}
              <section
                className={
                  section === 'data' ? 'flex flex-col gap-4' : 'hidden'
                }
              >
                {updater && (
                  <SettingsCard
                    title={t('updater.settingsTitle')}
                    description={
                      updater.available
                        ? t('updater.settingsAvailable', {
                            version: updater.available.version,
                          })
                        : updater.lastCheckedAt
                          ? t('updater.settingsLastChecked', {
                              time: new Date(
                                updater.lastCheckedAt,
                              ).toLocaleTimeString(i18n.language, {
                                hour: '2-digit',
                                minute: '2-digit',
                              }),
                            })
                          : t('updater.settingsHelp')
                    }
                    icon={<RefreshCw className="h-3.5 w-3.5" />}
                    badge={
                      <span className="rounded-full bg-foreground/[0.06] px-2 py-0.5 font-mono text-[10.5px] text-muted-foreground">
                        v{updater.currentVersion}
                      </span>
                    }
                    action={
                      updater.available ? (
                        <Button
                          type="button"
                          size="sm"
                          onClick={() => updater.setDialogOpen(true)}
                          className="h-8 gap-1.5"
                        >
                          <ArrowUpCircle className="h-3.5 w-3.5" aria-hidden />
                          <span>
                            {t('updater.viewUpdate', {
                              version: updater.available.version,
                            })}
                          </span>
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={updater.status === 'checking'}
                          onClick={() =>
                            void updater.checkForUpdates({ silent: false })
                          }
                          className="h-8 gap-1.5"
                        >
                          {updater.status === 'checking' ? (
                            <Loader2
                              className="h-3.5 w-3.5 animate-spin"
                              aria-hidden
                            />
                          ) : (
                            <RefreshCw className="h-3.5 w-3.5" aria-hidden />
                          )}
                          <span>
                            {updater.status === 'checking'
                              ? t('updater.checking')
                              : t('updater.checkNow')}
                          </span>
                        </Button>
                      )
                    }
                  >
                    <div className="flex items-center justify-between gap-4">
                      <div>
                        <div className="text-[12.5px] font-medium">
                          {t('updater.autoCheckLabel')}
                        </div>
                        <p className="mt-0.5 text-[11px] text-muted-foreground">
                          {t('updater.autoCheckHelp')}
                        </p>
                      </div>
                      <Switch
                        checked={updater.autoCheck}
                        onCheckedChange={updater.setAutoCheck}
                      />
                    </div>
                  </SettingsCard>
                )}

                <div className="grid gap-4 lg:grid-cols-2">
                  <SettingsCard
                    title={t('settings.card.maintenance.title')}
                    description={t('settings.card.maintenance.desc')}
                    icon={<Database className="h-3.5 w-3.5" />}
                  >
                    <div className="divide-y divide-border/45">
                      <div className="flex items-center justify-between gap-3 pb-3.5">
                        <div className="min-w-0">
                          <div className="text-[12.5px] font-medium">
                            {t('settings.data.clearHistory')}
                          </div>
                          <p className="mt-0.5 text-[11px] text-muted-foreground">
                            {t('settings.data.clearHistoryHelp', {
                              count: historySummary.data?.total ?? 0,
                            })}
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={
                            clearProbeHistory.isPending ||
                            (historySummary.data?.total ?? 0) === 0
                          }
                          onClick={() => setConfirmClearHistory(true)}
                          className="h-8 shrink-0 gap-1.5 border-status-dead/30 text-status-dead hover:bg-status-dead/10 hover:text-status-dead"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden />
                          <span>{t('settings.data.clearBtn')}</span>
                        </Button>
                      </div>

                      <div className="flex items-center justify-between gap-3 py-3.5">
                        <div className="min-w-0">
                          <div className="text-[12.5px] font-medium">
                            {t('settings.data.resetUiPrefs')}
                          </div>
                          <p className="mt-0.5 text-[11px] text-muted-foreground">
                            {t('settings.data.resetUiPrefsHelp')}
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            resetUiPreferences();
                            toast.success(t('settings.data.uiPrefsReset'));
                          }}
                          className="h-8 shrink-0 gap-1.5"
                        >
                          <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                          <span>{t('settings.bar.reset')}</span>
                        </Button>
                      </div>

                      <div className="flex items-center justify-between gap-3 pt-3.5">
                        <div className="min-w-0">
                          <div className="text-[12.5px] font-medium">
                            {t('settings.data.restoreProxyDefaults')}
                          </div>
                          <p className="mt-0.5 text-[11px] text-muted-foreground">
                            {t('settings.data.restoreProxyDefaultsHelp')}
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={restoreFactoryProxyDefaults}
                          className="h-8 shrink-0 gap-1.5"
                        >
                          <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                          <span>{t('settings.data.loadDefaultsBtn')}</span>
                        </Button>
                      </div>
                    </div>
                  </SettingsCard>

                  <SettingsCard
                    title={t('settings.card.shortcuts.title')}
                    description={t('settings.card.shortcuts.desc')}
                    icon={<Keyboard className="h-3.5 w-3.5" />}
                  >
                    <div className="divide-y divide-border/40">
                      {shortcuts.map((item) => (
                        <div
                          key={item.label}
                          className="flex items-center justify-between gap-3 py-2 first:pt-0 last:pb-0"
                        >
                          <span className="text-[12px] text-foreground/90">
                            {item.label}
                          </span>
                          <span className="flex shrink-0 items-center gap-1">
                            {item.keys.map((k) => (
                              <kbd
                                key={k}
                                className="inline-flex min-w-[22px] items-center justify-center rounded-md border border-border/65 bg-background/80 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-muted-foreground shadow-soft dark:bg-white/[0.06]"
                              >
                                {k}
                              </kbd>
                            ))}
                          </span>
                        </div>
                      ))}
                    </div>
                  </SettingsCard>
                </div>
              </section>
            </div>
          </div>

          {/* Docked Save Footer inside Right Workspace */}
          <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border/45 bg-foreground/[0.02] px-5 py-2.5 lg:px-6">
            <span
              className={cn(
                'inline-flex items-center gap-2 text-[12px]',
                isDirty ? 'text-status-cooling' : 'text-muted-foreground',
              )}
              aria-live="polite"
            >
              {isDirty ? (
                <span
                  className="h-1.5 w-1.5 rounded-full bg-status-cooling"
                  aria-hidden
                />
              ) : (
                <Check className="h-3.5 w-3.5 text-status-active" aria-hidden />
              )}
              <span>
                {isDirty ? t('settings.bar.unsaved') : t('settings.bar.saved')}
              </span>
              <span className="hidden text-[11px] text-muted-foreground/70 sm:inline">
                · {t('settings.bar.shortcutHint')}
              </span>
            </span>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!isDirty || updateSettings.isPending}
                onClick={() => reset(toFormValues(initial))}
                className="h-8 gap-1.5"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                <span>{t('settings.bar.reset')}</span>
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={!isDirty || updateSettings.isPending}
                className="h-8 gap-1.5"
              >
                {updateSettings.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                ) : (
                  <Save className="h-3.5 w-3.5" aria-hidden />
                )}
                <span>{t('settings.bar.save')}</span>
              </Button>
            </div>
          </footer>
        </div>
      </div>

      <ConfirmDialog
        open={confirmClearHistory}
        onOpenChange={setConfirmClearHistory}
        title={t('settings.data.clearHistory')}
        description={t('settings.data.clearHistoryConfirm')}
        confirmLabel={t('settings.data.clearBtn')}
        cancelLabel={t('workbench.confirm.cancel')}
        destructive
        pending={clearProbeHistory.isPending}
        onConfirm={() => {
          clearProbeHistory.mutate(
            { includePinned: false },
            {
              onSuccess: (deleted) => {
                setConfirmClearHistory(false);
                toast.success(
                  t('settings.data.clearHistoryDone', { count: deleted }),
                );
              },
              onError: (err) => toast.error(err.message),
            },
          );
        }}
      />
    </form>
  );
}
