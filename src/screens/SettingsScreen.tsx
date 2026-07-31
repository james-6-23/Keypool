import { useMemo, useState } from 'react';
import {
  useForm,
  Controller,
  type Control,
  type FieldErrors,
} from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Claude } from '@lobehub/icons';
import { toast } from 'sonner';
import {
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  useOpenRouterModels,
  useSettings,
  useUpdateSettings,
} from '@/hooks/useIpc';
import { cn } from '@/lib/utils';
import type { Settings } from '@/lib/ipc';
import { i18n, LANGUAGES, setLanguage, useTranslation } from '@/lib/i18n';
import { CLAUDE_MODEL_ID_RE, filterClaudeModels } from '@/lib/openRouterModels';
import { generateProxyApiKey, PROXY_API_KEY_RE } from '@/lib/proxyApiKey';

/**
 * A factory rather than a module constant: validation messages are the ones a
 * user reads while actively fighting the form, so leaving them English would
 * defeat the point of translating the labels above them.
 */
function makeSchema(t: (key: string) => string) {
  return z.object({
    port: z
      .number({ message: t('settings.err.portNumber') })
      .int(t('settings.err.portInt'))
      .min(1024, t('settings.err.portLow'))
      .max(65535, t('settings.err.portHigh')),
    upstreamBase: z
      .string()
      .trim()
      .min(1, t('settings.err.upstreamEmpty'))
      .url(t('settings.err.upstreamUrl')),
    deepseekUpstreamBase: z
      .string()
      .trim()
      .min(1, t('settings.err.deepseekUpstreamEmpty'))
      .url(t('settings.err.deepseekUpstreamUrl')),
    proxyApiKey: z
      .string()
      .trim()
      .regex(PROXY_API_KEY_RE, t('settings.err.proxyApiKey')),
    rotation: z.literal('roundRobin'),
    retryMax: z
      .number({ message: t('settings.err.number') })
      .int(t('settings.err.integer'))
      .min(1, t('settings.err.attemptsLow'))
      .max(10, t('settings.err.attemptsHigh')),
    retryBudgetSecs: z
      .number({ message: t('settings.err.number') })
      .int(t('settings.err.integer'))
      .min(1, t('settings.err.atLeast1s'))
      .max(300, t('settings.err.budgetHigh')),
    cooldownRateLimitSecs: z
      .number({ message: t('settings.err.number') })
      .int(t('settings.err.integer'))
      .min(1, t('settings.err.atLeast1s'))
      .max(3600, t('settings.err.capHour')),
    cooldownServerErrorSecs: z
      .number({ message: t('settings.err.number') })
      .int(t('settings.err.integer'))
      .min(1, t('settings.err.atLeast1s'))
      .max(3600, t('settings.err.capHour')),
    probeIntervalSecs: z
      .number({ message: t('settings.err.number') })
      .int(t('settings.err.integer'))
      .min(10, t('settings.err.probeLow'))
      .max(3600, t('settings.err.capHour')),
    creditsConcurrency: z
      .number({ message: t('settings.err.number') })
      .int(t('settings.err.integer'))
      .min(1, t('settings.err.creditsConcurrencyLow'))
      .max(50, t('settings.err.creditsConcurrencyHigh')),
    claudeProbeModel: z
      .string()
      .trim()
      .regex(CLAUDE_MODEL_ID_RE, t('settings.err.claudeProbeModel')),
    autostartServer: z.boolean(),
    hideDockIcon: z.boolean(),
    launchAtLogin: z.boolean(),
    language: z.enum(['zh-CN', 'en']),
  });
}

type SettingsForm = z.infer<ReturnType<typeof makeSchema>>;

function Field({
  label,
  help,
  error,
  htmlFor,
  children,
}: {
  label: string;
  help: string;
  error?: string;
  htmlFor: string;
  children: React.ReactNode;
}) {
  return (
    <div className="inset-row grid grid-cols-1 gap-3 px-5 py-4 sm:grid-cols-[minmax(12rem,0.85fr)_minmax(18rem,1.15fr)] sm:items-center sm:gap-8">
      <div className="min-w-0">
        <Label htmlFor={htmlFor} className="text-[13px] font-medium">
          {label}
        </Label>
        <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
          {help}
        </p>
      </div>
      <div className="min-w-0 w-full sm:justify-self-stretch">
        <div className="w-full">{children}</div>
        {error !== undefined && (
          <p className="mt-1.5 text-xs text-destructive">{error}</p>
        )}
      </div>
    </div>
  );
}

function SettingsSection({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <section className="inset-group overflow-hidden">
      <header className="border-b border-border/45 px-5 py-3.5">
        <h2 className="text-[13px] font-semibold text-foreground">{title}</h2>
        <p className="mt-0.5 text-[12px] leading-relaxed text-muted-foreground">
          {description}
        </p>
      </header>
      {children}
    </section>
  );
}

function NumberField({
  name,
  control,
  errors,
  label,
  help,
  suffix,
}: {
  name:
    | 'port'
    | 'retryMax'
    | 'retryBudgetSecs'
    | 'cooldownRateLimitSecs'
    | 'cooldownServerErrorSecs'
    | 'probeIntervalSecs'
    | 'creditsConcurrency';
  control: Control<SettingsForm>;
  errors: FieldErrors<SettingsForm>;
  label: string;
  help: string;
  suffix?: string;
}) {
  return (
    <Field
      label={label}
      help={help}
      htmlFor={name}
      error={errors[name]?.message}
    >
      <div className="flex items-center gap-2">
        <Controller
          name={name}
          control={control}
          render={({ field }) => (
            <Input
              id={name}
              type="number"
              inputMode="numeric"
              className="tabular w-36"
              aria-invalid={errors[name] !== undefined}
              value={Number.isNaN(field.value) ? '' : field.value}
              onChange={(e) =>
                field.onChange(
                  e.target.value === '' ? Number.NaN : e.target.valueAsNumber,
                )
              }
              onBlur={field.onBlur}
              ref={field.ref}
            />
          )}
        />
        {suffix !== undefined && (
          <span className="text-xs text-muted-foreground">{suffix}</span>
        )}
      </div>
    </Field>
  );
}

function ProxyApiKeyField({
  control,
  errors,
}: {
  control: Control<SettingsForm>;
  errors: FieldErrors<SettingsForm>;
}) {
  const { t } = useTranslation();
  const [revealed, setRevealed] = useState(false);

  const copyProxyApiKey = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(t('settings.proxyApiKey.copied'));
    } catch {
      toast.error(t('settings.proxyApiKey.copyFailed'));
    }
  };

  return (
    <Field
      label={t('settings.proxyApiKey.label')}
      help={t('settings.proxyApiKey.help')}
      htmlFor="proxyApiKey"
      error={errors.proxyApiKey?.message}
    >
      <Controller
        name="proxyApiKey"
        control={control}
        render={({ field }) => (
          <div className="flex min-w-0 items-center gap-2">
            <Input
              id="proxyApiKey"
              type={revealed ? 'text' : 'password'}
              autoComplete="new-password"
              className="min-w-0 flex-1 font-mono text-xs"
              placeholder={t('settings.proxyApiKey.placeholder')}
              aria-invalid={errors.proxyApiKey !== undefined}
              {...field}
            />
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label={
                revealed
                  ? t('settings.proxyApiKey.hide')
                  : t('settings.proxyApiKey.show')
              }
              title={
                revealed
                  ? t('settings.proxyApiKey.hide')
                  : t('settings.proxyApiKey.show')
              }
              onClick={() => setRevealed((value) => !value)}
            >
              {revealed ? (
                <EyeOff className="h-3.5 w-3.5" />
              ) : (
                <Eye className="h-3.5 w-3.5" />
              )}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label={t('settings.proxyApiKey.copy')}
              title={t('settings.proxyApiKey.copy')}
              disabled={field.value.trim().length === 0}
              onClick={() => void copyProxyApiKey(field.value)}
            >
              <Copy className="h-3.5 w-3.5" />
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                field.onChange(generateProxyApiKey());
                setRevealed(true);
              }}
            >
              <KeyRound className="h-3.5 w-3.5" />
              {t('settings.proxyApiKey.generate')}
            </Button>
          </div>
        )}
      />
    </Field>
  );
}

function ClaudeModelField({
  control,
  errors,
  savedModel,
}: {
  control: Control<SettingsForm>;
  errors: FieldErrors<SettingsForm>;
  savedModel: string;
}) {
  const { t } = useTranslation();
  const catalogue = useOpenRouterModels();
  const models = useMemo(() => {
    const filtered = filterClaudeModels(catalogue.data ?? []);
    if (!filtered.some((model) => model.id === savedModel)) {
      filtered.unshift({ id: savedModel, name: '' });
    }
    return filtered;
  }, [catalogue.data, savedModel]);

  return (
    <Field
      label={t('settings.claudeProbeModel.label')}
      help={t('settings.claudeProbeModel.help')}
      htmlFor="claudeProbeModel"
      error={errors.claudeProbeModel?.message}
    >
      <div className="flex items-center gap-2">
        <Controller
          name="claudeProbeModel"
          control={control}
          render={({ field }) => (
            <Select value={field.value} onValueChange={field.onChange}>
              <SelectTrigger
                id="claudeProbeModel"
                className="min-w-0 flex-1 font-mono text-xs"
                aria-invalid={errors.claudeProbeModel !== undefined}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="max-w-[min(38rem,calc(100vw-3rem))]">
                {models.map((model) => (
                  <SelectItem key={model.id} value={model.id}>
                    <span className="flex min-w-0 items-center gap-2">
                      <Claude.Color
                        size={15}
                        aria-hidden
                        className="shrink-0"
                      />
                      <span className="min-w-0 truncate">
                        {model.name || model.id}
                      </span>
                      {model.name !== '' && (
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                          {model.id}
                        </span>
                      )}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        />
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label={t('settings.claudeProbeModel.refresh')}
          title={t('settings.claudeProbeModel.refresh')}
          onClick={() => void catalogue.refetch()}
          disabled={catalogue.isFetching}
        >
          {catalogue.isFetching ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <RefreshCw className="h-3.5 w-3.5" />
          )}
        </Button>
      </div>
      <p
        className={cn(
          'mt-1.5 text-[11px] text-muted-foreground',
          catalogue.isError && 'text-destructive',
        )}
      >
        {catalogue.isFetching
          ? t('settings.claudeProbeModel.loading')
          : catalogue.isError
            ? t('settings.claudeProbeModel.error')
            : t('settings.claudeProbeModel.loaded', {
                count: filterClaudeModels(catalogue.data ?? []).length,
              })}
      </p>
    </Field>
  );
}

/**
 * Split from `SettingsScreen` so the form only ever mounts once real settings
 * exist. Passing a possibly-undefined `values` to useForm instead would leave
 * every field undefined on first render and flip each input from uncontrolled
 * to controlled a render later, which React logs as an error.
 */
function SettingsForm({ initial }: { initial: Settings }) {
  const { t } = useTranslation();
  const update = useUpdateSettings();

  const {
    control,
    handleSubmit,
    reset,
    getValues,
    formState: { errors, isDirty },
  } = useForm<SettingsForm>({
    // Rebuilt when the language changes so a validation error already on
    // screen re-renders in the new language rather than staying stale.
    resolver: zodResolver(useMemo(() => makeSchema(t), [t])),
    defaultValues: initial,
  });

  const onSubmit = (values: SettingsForm) => {
    update.mutate(values, {
      onSuccess: (saved) => {
        reset(saved);
        // Switch before the toast, and read from the i18n instance rather than
        // the `t` captured at render: otherwise the confirmation for "I changed
        // the language" arrives in the language you just left, which reads like
        // the setting did not take. Same reason the tray is relabelled on the
        // Rust side rather than at next launch.
        setLanguage(saved.language);
        toast.success(i18n.t('settings.toast.saved'), {
          description: i18n.t('settings.toast.savedHint'),
        });
      },
      onError: (error: Error) =>
        toast.error(t('settings.toast.failed'), { description: error.message }),
    });
  };

  /** Language applies immediately; other fields still go through Save. */
  const onLanguageChange = (next: SettingsForm['language']) => {
    setLanguage(next);
    update.mutate(
      { language: next },
      {
        onSuccess: (saved) => {
          reset({ ...getValues(), language: saved.language });
        },
      },
    );
  };

  return renderForm({
    t,
    control,
    errors,
    isDirty,
    isPending: update.isPending,
    savedModel: initial.claudeProbeModel,
    onSubmit: handleSubmit(onSubmit),
    onReset: () => reset(initial),
    onLanguageChange,
  });
}

export function SettingsScreen() {
  const settings = useSettings();

  if (settings.isLoading || settings.data === undefined) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading settings…
      </div>
    );
  }

  if (settings.isError) {
    return (
      <div className="p-8 text-center text-sm text-destructive">
        {(settings.error as Error).message}
      </div>
    );
  }

  return <SettingsForm initial={settings.data} />;
}

function renderForm({
  t,
  control,
  errors,
  isDirty,
  isPending,
  savedModel,
  onSubmit,
  onReset,
  onLanguageChange,
}: {
  t: (key: string) => string;
  control: Control<SettingsForm>;
  errors: FieldErrors<SettingsForm>;
  isDirty: boolean;
  isPending: boolean;
  savedModel: string;
  onSubmit: React.FormEventHandler<HTMLFormElement>;
  onReset: () => void;
  onLanguageChange: (next: SettingsForm['language']) => void;
}) {
  return (
    <form onSubmit={onSubmit} className="flex h-full flex-col" noValidate>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl px-6 py-6">
          <header className="mb-5">
            <h1 className="page-title">{t('app.nav.settings')}</h1>
          </header>

          <div className="space-y-4">
            <SettingsSection
              title={t('settings.section.connection.title')}
              description={t('settings.section.connection.description')}
            >
              <NumberField
                name="port"
                control={control}
                errors={errors}
                label={t('settings.port.label')}
                help={t('settings.port.help')}
              />

              <ProxyApiKeyField control={control} errors={errors} />

              <Field
                label={t('settings.upstream.label')}
                help={t('settings.upstream.help')}
                htmlFor="upstreamBase"
                error={errors.upstreamBase?.message}
              >
                <Controller
                  name="upstreamBase"
                  control={control}
                  render={({ field }) => (
                    <Input
                      id="upstreamBase"
                      className="w-full min-w-0 font-mono text-xs"
                      spellCheck={false}
                      aria-invalid={errors.upstreamBase !== undefined}
                      {...field}
                    />
                  )}
                />
              </Field>

              <Field
                label={t('settings.deepseekUpstream.label')}
                help={t('settings.deepseekUpstream.help')}
                htmlFor="deepseekUpstreamBase"
                error={errors.deepseekUpstreamBase?.message}
              >
                <Controller
                  name="deepseekUpstreamBase"
                  control={control}
                  render={({ field }) => (
                    <Input
                      id="deepseekUpstreamBase"
                      className="w-full min-w-0 font-mono text-xs"
                      spellCheck={false}
                      aria-invalid={errors.deepseekUpstreamBase !== undefined}
                      {...field}
                    />
                  )}
                />
              </Field>
            </SettingsSection>

            <SettingsSection
              title={t('settings.section.routing.title')}
              description={t('settings.section.routing.description')}
            >
              <Field
                label={t('settings.rotation.label')}
                help={t('settings.rotation.help')}
                htmlFor="rotation"
              >
                <Controller
                  name="rotation"
                  control={control}
                  render={({ field }) => (
                    <Select value={field.value} onValueChange={field.onChange}>
                      <SelectTrigger
                        id="rotation"
                        className="w-full min-w-[12rem]"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="roundRobin">
                          {t('settings.rotation.roundRobin')}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  )}
                />
              </Field>

              <NumberField
                name="retryMax"
                control={control}
                errors={errors}
                label={t('settings.retryMax.label')}
                help={t('settings.retryMax.help')}
                suffix={t('settings.retryMax.suffix')}
              />

              <NumberField
                name="retryBudgetSecs"
                control={control}
                errors={errors}
                label={t('settings.retryBudget.label')}
                help={t('settings.retryBudget.help')}
                suffix={t('settings.seconds')}
              />
            </SettingsSection>

            <SettingsSection
              title={t('settings.section.health.title')}
              description={t('settings.section.health.description')}
            >
              <ClaudeModelField
                control={control}
                errors={errors}
                savedModel={savedModel}
              />

              <NumberField
                name="cooldownRateLimitSecs"
                control={control}
                errors={errors}
                label={t('settings.cooldownRate.label')}
                help={t('settings.cooldownRate.help')}
                suffix={t('settings.seconds')}
              />

              <NumberField
                name="cooldownServerErrorSecs"
                control={control}
                errors={errors}
                label={t('settings.cooldownServer.label')}
                help={t('settings.cooldownServer.help')}
                suffix={t('settings.seconds')}
              />

              <NumberField
                name="probeIntervalSecs"
                control={control}
                errors={errors}
                label={t('settings.probe.label')}
                help={t('settings.probe.help')}
                suffix={t('settings.seconds')}
              />

              <NumberField
                name="creditsConcurrency"
                control={control}
                errors={errors}
                label={t('settings.creditsConcurrency.label')}
                help={t('settings.creditsConcurrency.help')}
              />
            </SettingsSection>

            <SettingsSection
              title={t('settings.section.desktop.title')}
              description={t('settings.section.desktop.description')}
            >
              <Field
                label={t('settings.language.label')}
                help={t('settings.language.help')}
                htmlFor="language"
              >
                <Controller
                  name="language"
                  control={control}
                  render={({ field }) => (
                    <Select
                      value={field.value}
                      onValueChange={(v) => {
                        const next = v as SettingsForm['language'];
                        field.onChange(next);
                        onLanguageChange(next);
                      }}
                    >
                      <SelectTrigger
                        id="language"
                        className="w-full min-w-[12rem]"
                      >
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
              </Field>

              <Field
                label={t('settings.autostart.label')}
                help={t('settings.autostart.help')}
                htmlFor="autostartServer"
              >
                <Controller
                  name="autostartServer"
                  control={control}
                  render={({ field }) => (
                    <Switch
                      id="autostartServer"
                      checked={field.value}
                      onCheckedChange={field.onChange}
                    />
                  )}
                />
              </Field>

              <Field
                label={t('settings.menuBarOnly.label')}
                help={t('settings.menuBarOnly.help')}
                htmlFor="hideDockIcon"
              >
                <Controller
                  name="hideDockIcon"
                  control={control}
                  render={({ field }) => (
                    <Switch
                      id="hideDockIcon"
                      checked={field.value}
                      onCheckedChange={field.onChange}
                    />
                  )}
                />
              </Field>

              <Field
                label={t('settings.loginItem.label')}
                help={t('settings.loginItem.help')}
                htmlFor="launchAtLogin"
              >
                <Controller
                  name="launchAtLogin"
                  control={control}
                  render={({ field }) => (
                    <Switch
                      id="launchAtLogin"
                      checked={field.value}
                      onCheckedChange={field.onChange}
                    />
                  )}
                />
              </Field>
            </SettingsSection>
          </div>
        </div>
      </div>

      <div
        className={cn(
          'surface-glass flex shrink-0 items-center gap-2 border-t border-border/50 px-5 py-2.5 transition-colors',
          isDirty && 'bg-status-cooling/10',
        )}
      >
        <span className="text-xs text-muted-foreground">
          {isDirty ? t('settings.dirty') : t('settings.clean')}
        </span>
        <div className="ml-auto flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onReset}
            disabled={!isDirty || isPending}
          >
            <RotateCcw className="h-3.5 w-3.5" />
            {t('common.reset')}
          </Button>
          <Button type="submit" size="sm" disabled={!isDirty || isPending}>
            {isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            {t('common.save')}
          </Button>
        </div>
      </div>
    </form>
  );
}
