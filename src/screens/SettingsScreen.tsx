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

const settingsSchema = z.object({
  port: z
    .number({ message: 'Port must be a number' })
    .int('Port must be a whole number')
    .min(1024, 'Ports below 1024 need root privileges')
    .max(65535, 'The highest valid port is 65535'),
  upstreamBase: z
    .string()
    .trim()
    .min(1, 'Upstream base cannot be empty')
    .url('Must be a full URL, e.g. https://openrouter.ai/api'),
  rotation: z.literal('roundRobin'),
  retryMax: z
    .number({ message: 'Must be a number' })
    .int('Must be a whole number')
    .min(1, 'At least one attempt is required — 1 means no retrying')
    .max(10, 'More than 10 attempts just delays the error'),
  retryBudgetSecs: z
    .number({ message: 'Must be a number' })
    .int('Must be a whole number')
    .min(1, 'Must be at least 1 second')
    .max(300, 'Beyond 5 minutes the client has almost certainly given up'),
  cooldownRateLimitSecs: z
    .number({ message: 'Must be a number' })
    .int('Must be a whole number')
    .min(1, 'Must be at least 1 second')
    .max(3600, 'Cap is 1 hour'),
  cooldownServerErrorSecs: z
    .number({ message: 'Must be a number' })
    .int('Must be a whole number')
    .min(1, 'Must be at least 1 second')
    .max(3600, 'Cap is 1 hour'),
  probeIntervalSecs: z
    .number({ message: 'Must be a number' })
    .int('Must be a whole number')
    .min(10, 'Probing more often than every 10s wastes quota')
    .max(3600, 'Cap is 1 hour'),
  autostartServer: z.boolean(),
  launchAtLogin: z.boolean(),
});

type SettingsForm = z.infer<typeof settingsSchema>;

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
  const update = useUpdateSettings();

  const {
    control,
    handleSubmit,
    reset,
    formState: { errors, isDirty },
  } = useForm<SettingsForm>({
    resolver: zodResolver(settingsSchema),
    defaultValues: initial,
  });

  const onSubmit = (values: SettingsForm) => {
    update.mutate(values, {
      onSuccess: (saved) => {
        reset(saved);
        toast.success('Settings saved', {
          description: 'Port and upstream changes apply on next server start.',
        });
      },
      onError: (error: Error) =>
        toast.error('Could not save settings', { description: error.message }),
    });
  };

  return renderForm({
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
  control,
  errors,
  isDirty,
  isPending,
  onSubmit,
  onReset,
}: {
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
          <NumberField
            name="port"
            control={control}
            errors={errors}
            label="Listen port"
            help="The local port the proxy binds to on 127.0.0.1. Your clients point at this. Must be 1024–65535; anything lower needs root."
          />

          <Field
            label="Upstream base URL"
            help="Where requests get forwarded. Only change this if you are pointing at an OpenRouter-compatible mirror."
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
            label="Rotation strategy"
            help="How the next key is chosen for each request. Round-robin cycles evenly through every active key; it is the only strategy in v1."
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
                    <SelectItem value="roundRobin">Round robin</SelectItem>
                  </SelectContent>
                </Select>
              )}
            />
          </Field>

          <NumberField
            name="retryMax"
            control={control}
            errors={errors}
            label="Max attempts"
            help="Total tries a single request gets, counting the first one — so 3 means one attempt plus two retries, not four tries. Each attempt uses a different key. Retrying only happens before the upstream starts responding; once bytes are flowing to your client, a failure is final."
            suffix="attempts total"
          />

          <NumberField
            name="retryBudgetSecs"
            control={control}
            errors={errors}
            label="Retry time budget"
            help="Wall-clock ceiling on retrying. Whichever limit is hit first wins: with 3 attempts and a 20s budget, a request that burns 20 seconds on two slow attempts stops there and never makes the third. Keeps a pile of slow failures from stacking into a request your client already abandoned."
            suffix="seconds"
          />

          <NumberField
            name="cooldownRateLimitSecs"
            control={control}
            errors={errors}
            label="Rate-limit cooldown"
            help="How long a key sits out after the upstream returns 429. Repeated failures double this, up to 30 minutes."
            suffix="seconds"
          />

          <NumberField
            name="cooldownServerErrorSecs"
            control={control}
            errors={errors}
            label="Server-error cooldown"
            help="How long a key sits out after a timeout or a 5xx. Shorter than the rate-limit cooldown because these are usually transient upstream blips, not your key's fault."
            suffix="seconds"
          />

          <NumberField
            name="probeIntervalSecs"
            control={control}
            errors={errors}
            label="Probe interval"
            help="How often the background task checks whether cooled-down keys are usable again. Dead keys are never probed automatically — you have to trigger those by hand."
            suffix="seconds"
          />

          <Field
            label="Start proxy on app launch"
            help="Bring the proxy up automatically when or-proxy opens, so you do not have to press Start every time."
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
            label="Launch at login"
            help="Register or-proxy as a macOS login item so it starts with your session."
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
          {isDirty ? 'Unsaved changes' : 'All changes saved'}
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
            Reset
          </Button>
          <Button type="submit" size="sm" disabled={!isDirty || isPending}>
            {isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            Save
          </Button>
        </div>
      </div>
    </form>
  );
}
