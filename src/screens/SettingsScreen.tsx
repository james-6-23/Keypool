import { useMemo } from 'react';
import {
  useForm,
  Controller,
  type Control,
  type FieldErrors,
} from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { toast } from 'sonner';
import { Loader2, RotateCcw, Save } from 'lucide-react';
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
import { useSettings, useUpdateSettings } from '@/hooks/useIpc';
import { cn } from '@/lib/utils';
import type { Settings } from '@/lib/ipc';
import { i18n, LANGUAGES, setLanguage, useTranslation } from '@/lib/i18n';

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
    autostartServer: z.boolean(),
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
    <div className="grid grid-cols-1 gap-1.5 border-b py-3 last:border-0 sm:grid-cols-[16rem_1fr] sm:gap-4">
      <div>
        <Label htmlFor={htmlFor}>{label}</Label>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          {help}
        </p>
      </div>
      <div className="max-w-sm">
        {children}
        {error !== undefined && (
          <p className="mt-1 text-xs text-destructive">{error}</p>
        )}
      </div>
    </div>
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
    | 'probeIntervalSecs';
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
              className="tabular w-32"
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

  return renderForm({
    t,
    control,
    errors,
    isDirty,
    isPending: update.isPending,
    onSubmit: handleSubmit(onSubmit),
    onReset: () => reset(initial),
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
  onSubmit,
  onReset,
}: {
  t: (key: string) => string;
  control: Control<SettingsForm>;
  errors: FieldErrors<SettingsForm>;
  isDirty: boolean;
  isPending: boolean;
  onSubmit: React.FormEventHandler<HTMLFormElement>;
  onReset: () => void;
}) {
  return (
    <form onSubmit={onSubmit} className="flex h-full flex-col" noValidate>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-4 py-2">
          <Field
            label={t('settings.language.label')}
            help={t('settings.language.help')}
            htmlFor="language"
          >
            <Controller
              name="language"
              control={control}
              render={({ field }) => (
                <Select value={field.value} onValueChange={field.onChange}>
                  <SelectTrigger id="language">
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

          <NumberField
            name="port"
            control={control}
            errors={errors}
            label={t('settings.port.label')}
            help={t('settings.port.help')}
          />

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
                  className="font-mono text-xs"
                  spellCheck={false}
                  aria-invalid={errors.upstreamBase !== undefined}
                  {...field}
                />
              )}
            />
          </Field>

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
                  <SelectTrigger id="rotation">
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
        </div>
      </div>

      <div
        className={cn(
          'flex shrink-0 items-center gap-2 border-t px-4 py-2 transition-colors',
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
