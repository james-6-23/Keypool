import { useEffect, useMemo, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import {
  ArrowUpCircle,
  Check,
  Copy,
  Eye,
  EyeOff,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  Sparkles,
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
import { TableSkeleton } from '@/components/Skeleton';
import { QueryErrorState } from '@/components/QueryErrorState';
import {
  useOpenRouterModels,
  useSettings,
  useUpdateSettings,
} from '@/hooks/useIpc';
import { useOptionalUpdater } from '@/hooks/useUpdater';
import { LANGUAGES, setLanguage, useTranslation } from '@/lib/i18n';
import {
  CLAUDE_MODEL_ID_RE,
  filterClaudeModels,
} from '@/lib/openRouterModels';
import {
  generateProxyApiKey,
  PROXY_API_KEY_RE,
} from '@/lib/proxyApiKey';
import type { Language, Settings } from '@/lib/ipc';
import { useWorkbenchActions } from '@/stores/workbenchStore';
import { cn } from '@/lib/utils';

type SettingsSection = 'connection' | 'routing' | 'health' | 'desktop';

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
      .refine((v) => PROXY_API_KEY_RE.test(v), t('settings.validation.proxyApiKey')),
    retryMax: z.number().int().min(1).max(20),
    retryBudgetSecs: z.number().int().min(1).max(300),
    cooldownRateLimitSecs: z.number().int().min(1).max(3600),
    cooldownServerErrorSecs: z.number().int().min(1).max(3600),
    probeIntervalSecs: z.number().int().min(5).max(86400),
    creditsConcurrency: z.number().int().min(1).max(50),
    claudeProbeModel: z
      .string()
      .trim()
      .refine((v) => CLAUDE_MODEL_ID_RE.test(v), t('settings.validation.claudeProbeModel')),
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
    claudeProbeModel: s.claudeProbeModel,
    autostartServer: s.autostartServer,
    hideDockIcon: s.hideDockIcon,
    launchAtLogin: s.launchAtLogin,
    language: s.language,
  };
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
  const updateSettings = useUpdateSettings();
  const catalogue = useOpenRouterModels();
  const [section, setSection] = useState<SettingsSection>('connection');
  const [showKey, setShowKey] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);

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
    formState: { errors, isDirty },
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

  const proxyKeyVal = watch('proxyApiKey');

  const sections: Array<{ id: SettingsSection; label: string }> = [
    { id: 'connection', label: t('settings.section.connection.title') },
    { id: 'routing', label: t('settings.section.routing.title') },
    { id: 'health', label: t('settings.section.health.title') },
    { id: 'desktop', label: t('settings.section.desktop.title') },
  ];

  return (
    <form
      onSubmit={onSubmit}
      className="flex h-full flex-col overflow-hidden"
    >
      {/* Section tabs share the content column so tabs, panels and save bar
          all start on the same left edge (no full-bleed band). */}
      <div className="mx-auto w-full max-w-[48rem] shrink-0 px-5 pb-1 pt-3.5">
        <div className="seg-track" role="tablist">
          {sections.map((s) => (
            <button
              key={s.id}
              type="button"
              role="tab"
              aria-selected={section === s.id}
              data-active={section === s.id}
              onClick={() => setSection(s.id)}
              className="seg-item"
            >
              {s.label}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="page-inner max-w-[48rem] pt-2.5">
          <section
            className={
              section === 'connection'
                ? 'panel divide-y divide-border/60'
                : 'hidden'
            }
          >
              <div className="space-y-2 p-4">
                <Label htmlFor="port">{t('settings.port.label')}</Label>
                <Input
                  id="port"
                  type="number"
                  className="max-w-[10rem] tabular"
                  {...register('port', { valueAsNumber: true })}
                />
                {errors.port && (
                  <p className="text-[11.5px] text-destructive">
                    {errors.port.message}
                  </p>
                )}
                <p className="text-[11.5px] text-muted-foreground">
                  {t('settings.port.help')}
                </p>
              </div>

              <div className="space-y-2 p-4">
                <Label htmlFor="proxyApiKey">
                  {t('settings.proxyApiKey.label')}
                </Label>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    id="proxyApiKey"
                    type={showKey ? 'text' : 'password'}
                    autoComplete="off"
                    spellCheck={false}
                    className="min-w-[14rem] flex-1 font-mono text-[12px]"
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
                      void navigator.clipboard?.writeText(proxyKeyVal);
                      setCopiedKey(true);
                      window.setTimeout(() => setCopiedKey(false), 1500);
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
                <p className="text-[11.5px] text-muted-foreground">
                  {t('settings.proxyApiKey.help')}
                </p>
              </div>

              <div className="space-y-2 p-4">
                <Label htmlFor="upstreamBase">
                  {t('settings.upstreamBase.label')}
                </Label>
                <Input
                  id="upstreamBase"
                  className="font-mono text-[12px]"
                  {...register('upstreamBase')}
                />
                {errors.upstreamBase && (
                  <p className="text-[11.5px] text-destructive">
                    {errors.upstreamBase.message}
                  </p>
                )}
              </div>

              <div className="space-y-2 p-4">
                <Label htmlFor="deepseekUpstreamBase">
                  {t('settings.deepseekUpstreamBase.label')}
                </Label>
                <Input
                  id="deepseekUpstreamBase"
                  className="font-mono text-[12px]"
                  {...register('deepseekUpstreamBase')}
                />
                {errors.deepseekUpstreamBase && (
                  <p className="text-[11.5px] text-destructive">
                    {errors.deepseekUpstreamBase.message}
                  </p>
                )}
              </div>
            </section>

          <section
            className={
              section === 'routing'
                ? 'panel divide-y divide-border/60'
                : 'hidden'
            }
          >
              <div className="space-y-1 p-4">
                <div className="text-[12.5px] font-medium">
                  {t('settings.rotation.label')}
                </div>
                <p className="text-[12px] leading-relaxed text-muted-foreground">
                  {t('workbench.settings.rotationNote')}
                </p>
              </div>

              <div className="grid gap-4 p-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="retryMax">
                    {t('settings.retryMax.label')}
                  </Label>
                  <Input
                    id="retryMax"
                    type="number"
                    className="tabular"
                    {...register('retryMax', { valueAsNumber: true })}
                  />
                  {errors.retryMax && (
                    <p className="text-[11.5px] text-destructive">
                      {errors.retryMax.message}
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
                    className="tabular"
                    {...register('retryBudgetSecs', { valueAsNumber: true })}
                  />
                </div>
              </div>
            </section>

          <section
            className={
              section === 'health'
                ? 'panel divide-y divide-border/60'
                : 'hidden'
            }
          >
              <div className="grid gap-4 p-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="cooldownRateLimitSecs">
                    {t('settings.cooldownRateLimit.label')}
                  </Label>
                  <Input
                    id="cooldownRateLimitSecs"
                    type="number"
                    className="tabular"
                    {...register('cooldownRateLimitSecs', { valueAsNumber: true })}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="cooldownServerErrorSecs">
                    {t('settings.cooldownServerError.label')}
                  </Label>
                  <Input
                    id="cooldownServerErrorSecs"
                    type="number"
                    className="tabular"
                    {...register('cooldownServerErrorSecs', { valueAsNumber: true })}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="probeIntervalSecs">
                    {t('settings.probeInterval.label')}
                  </Label>
                  <Input
                    id="probeIntervalSecs"
                    type="number"
                    className="tabular"
                    {...register('probeIntervalSecs', { valueAsNumber: true })}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="creditsConcurrency">
                    {t('settings.creditsConcurrency.label')}
                  </Label>
                  <Input
                    id="creditsConcurrency"
                    type="number"
                    className="tabular"
                    {...register('creditsConcurrency', { valueAsNumber: true })}
                  />
                </div>
              </div>

              <div className="space-y-2 p-4">
                <Label htmlFor="claudeProbeModel">
                  {t('settings.claudeProbeModel.label')}
                </Label>
                <div className="flex flex-wrap gap-2">
                  <Input
                    id="claudeProbeModel"
                    className="min-w-[14rem] flex-1 font-mono text-[12px]"
                    {...register('claudeProbeModel')}
                  />
                  {claudeModels.length > 0 && (
                    <Select
                      value={
                        claudeModels.some(
                          (m) => m.id === watch('claudeProbeModel'),
                        )
                          ? watch('claudeProbeModel')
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
                      <SelectTrigger className="w-[14rem] text-[12px]">
                        <SelectValue />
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
                  )}
                </div>
                {errors.claudeProbeModel && (
                  <p className="text-[11.5px] text-destructive">
                    {errors.claudeProbeModel.message}
                  </p>
                )}
              </div>
            </section>

          <section
            className={
              section === 'desktop'
                ? 'panel divide-y divide-border/60'
                : 'hidden'
            }
          >
              <div className="flex items-center justify-between gap-4 p-4">
                <div>
                  <div className="text-[13px] font-medium">
                    {t('settings.autostart.label')}
                  </div>
                  <p className="text-[11.5px] text-muted-foreground">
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

              <div className="flex items-center justify-between gap-4 p-4">
                <div>
                  <div className="text-[13px] font-medium">
                    {t('settings.launchAtLogin.label')}
                  </div>
                  <p className="text-[11.5px] text-muted-foreground">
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

              <div className="flex items-center justify-between gap-4 p-4">
                <div>
                  <div className="text-[13px] font-medium">
                    {t('settings.hideDockIcon.label')}
                  </div>
                  <p className="text-[11.5px] text-muted-foreground">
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

              <div className="flex items-center justify-between gap-4 p-4">
                <div>
                  <div className="text-[13px] font-medium">
                    {t('settings.language.label')}
                  </div>
                </div>
                <Controller
                  control={control}
                  name="language"
                  render={({ field }) => (
                    <Select
                      value={field.value}
                      onValueChange={(v) => field.onChange(v as Language)}
                    >
                      <SelectTrigger className="w-[10rem] text-[12px]">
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

              {updater && (
                <>
                  <div className="flex items-center justify-between gap-4 p-4">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 text-[13px] font-medium">
                        <span>{t('updater.settingsTitle')}</span>
                        <span className="rounded-full bg-foreground/[0.06] px-2 py-0.5 font-mono text-[11px] font-normal text-muted-foreground">
                          v{updater.currentVersion}
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11.5px] text-muted-foreground">
                        {updater.available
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
                            : t('updater.settingsHelp')}
                      </p>
                    </div>
                    {updater.available ? (
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => updater.setDialogOpen(true)}
                        className="shrink-0 gap-1.5"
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
                        className="shrink-0 gap-1.5"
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
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-4 p-4">
                    <div>
                      <div className="text-[13px] font-medium">
                        {t('updater.autoCheckLabel')}
                      </div>
                      <p className="text-[11.5px] text-muted-foreground">
                        {t('updater.autoCheckHelp')}
                      </p>
                    </div>
                    <Switch
                      checked={updater.autoCheck}
                      onCheckedChange={updater.setAutoCheck}
                    />
                  </div>
                </>
              )}
            </section>
        </div>
      </div>

      {/* Floating Liquid Glass Save Bar (aligned with the content column) */}
      <div className="mx-auto w-full max-w-[48rem] shrink-0 px-5 pb-3 pt-1">
      <footer className="glass-elevated flex items-center justify-between rounded-2xl py-2 pl-4 pr-2">
        <span
          className={cn(
            'inline-flex items-center gap-2 text-[12px]',
            isDirty ? 'text-status-cooling' : 'text-muted-foreground',
          )}
          aria-live="polite"
        >
          {isDirty ? (
            <span className="h-1.5 w-1.5 rounded-full bg-status-cooling" aria-hidden />
          ) : (
            <Check className="h-3.5 w-3.5 text-status-active" aria-hidden />
          )}
          {isDirty ? t('settings.bar.unsaved') : t('settings.bar.saved')}
        </span>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!isDirty || updateSettings.isPending}
            onClick={() => reset(toFormValues(initial))}
            className="gap-1.5"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden />
            <span>{t('settings.bar.reset')}</span>
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={!isDirty || updateSettings.isPending}
            className="gap-1.5"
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
    </form>
  );
}
