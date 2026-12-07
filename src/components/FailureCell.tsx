/**
 * Renders the outcome of a request, branching on `origin` / `errorKind` —
 * never on the `error` free text, which CONTRACT.md §3.1 marks as display-only
 * and subject to rewording.
 *
 * The distinction this exists to draw: "your selected key pool is exhausted"
 * and "its upstream is down" both surface a 503 to the client, and they need
 * opposite responses from the user. Before v2 of the contract they were
 * indistinguishable.
 *
 * Translation touches labels and prose only. The `errorKind` values, the icon
 * choice and the tone all stay keyed on the untranslated discriminator — a UI
 * that branched on translated text would be the exact thing §3.1 forbids.
 */

import {
  Ban,
  CloudOff,
  FileWarning,
  KeyRound,
  RefreshCcwDot,
  Scissors,
  ServerCrash,
  ShieldX,
  SignpostBig,
  type LucideIcon,
} from 'lucide-react';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { allowedMethodFor } from '@/lib/ipc';
import { useTranslation } from '@/lib/i18n';
import type { ErrorKind, RequestLog } from '@/lib/ipc';

/**
 * Who has to act. `client` is its own tone because it is the only failure
 * fixed entirely in the user's own configuration rather than in the pool or
 * upstream — it should not read as an outage.
 */
type Tone = 'proxy' | 'upstream' | 'client';

interface KindPresentation {
  icon: LucideIcon;
  /** Locale key prefix; `.label` and `.help` hang off it. */
  key: string;
  tone: Tone;
}

const PRESENTATION: Record<Exclude<ErrorKind, null>, KindPresentation> = {
  noKeys: { icon: KeyRound, key: 'failure.noKeys', tone: 'proxy' },
  retriesExhausted: {
    icon: RefreshCcwDot,
    key: 'failure.retriesExhausted',
    tone: 'proxy',
  },
  connectFailed: {
    icon: CloudOff,
    key: 'failure.connectFailed',
    tone: 'proxy',
  },
  upstreamStatus: {
    icon: ServerCrash,
    key: 'failure.upstreamStatus',
    tone: 'upstream',
  },
  badRequest: { icon: FileWarning, key: 'failure.badRequest', tone: 'proxy' },
  unauthorized: {
    icon: ShieldX,
    key: 'failure.unauthorized',
    tone: 'client',
  },
  originBlocked: {
    icon: ShieldX,
    key: 'failure.originBlocked',
    tone: 'client',
  },
  // Only used for the 404 flavour; 405 is handled by presentationFor below.
  notRouted: { icon: SignpostBig, key: 'failure.notRouted', tone: 'client' },
  streamTruncated: {
    icon: Scissors,
    key: 'failure.streamTruncated',
    tone: 'upstream',
  },
};

/**
 * 405 shares `errorKind: 'notRouted'` with 404 but is a different user error,
 * and §1 requires showing them apart. A 404 means the path is wrong. A 405
 * means the path is *perfect* and only the verb is wrong — which is the
 * crueller mistake, because the URL reads as correct and gives the user no
 * signal at all. Rendering both as "No route" would send them re-checking the
 * one part of their config that is already right.
 */
const METHOD_NOT_ALLOWED: KindPresentation = {
  icon: Ban,
  key: 'failure.methodNotAllowed',
  tone: 'client',
};

export function presentationFor(log: RequestLog): KindPresentation | null {
  if (log.errorKind === null) return null;
  if (log.errorKind === 'notRouted' && log.clientStatus === 405) {
    return METHOD_NOT_ALLOWED;
  }
  return PRESENTATION[log.errorKind];
}

/** Takes `t` so it stays callable from outside a component. */
export function failureLabel(
  t: (key: string) => string,
  kind: ErrorKind,
): string | null {
  return kind === null ? null : t(`${PRESENTATION[kind].key}.label`);
}

/**
 * The status column. Shows what the client received, and — when the proxy
 * synthesised that status rather than relaying it — why.
 */
export function OutcomeCell({ log }: { log: RequestLog }) {
  const { t } = useTranslation();
  const { clientStatus, statusCode, origin, errorKind } = log;

  if (errorKind === null) {
    return (
      // Success is the common case: keep it quiet so the coloured failures
      // are what the eye lands on when scanning a long log.
      <span className="tabular inline-flex px-1.5 py-[3px] text-[11px] font-medium leading-none text-muted-foreground">
        {clientStatus}
      </span>
    );
  }

  const presentation = presentationFor(log) as KindPresentation;
  const Icon = presentation.icon;
  const clientFault = presentation.tone === 'client';
  /** The verb this path does accept, when we serve the path at all. */
  const allowed = allowedMethodFor(log.endpoint);
  // §1: a relayed upstream error can carry a whole burned retry chain. "Tried
  // 3 keys, all rate-limited" is strictly more useful than the 502 this used
  // to be synthesised into.
  const burned = log.attemptedKeyIds.length;

  // Headline names who has to act. `notRouted` has origin 'proxy' but calling
  // it a proxy-side failure would point the user at the wrong thing entirely.
  const heading = clientFault
    ? t('failure.heading.client')
    : origin === 'proxy'
      ? t('failure.heading.proxy')
      : t('failure.heading.upstream');

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="flex cursor-help items-center gap-1">
          <span
            className={cn(
              'tabular inline-flex rounded-md px-1.5 py-[3px] text-[11px] font-semibold leading-none',
              clientFault
                ? 'bg-primary/12 text-primary'
                : clientStatus >= 500
                  ? 'bg-status-dead/12 text-status-dead'
                  : 'bg-status-cooling/12 text-status-cooling',
            )}
          >
            {clientStatus}
          </span>
          <Icon
            className={cn(
              'h-3 w-3 shrink-0',
              clientFault
                ? 'text-primary'
                : origin === 'proxy'
                  ? 'text-status-cooling'
                  : 'text-muted-foreground',
            )}
          />
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-sm">
        <div className="mb-1 font-medium">
          {heading} · {t(`${presentation.key}.label`)}
        </div>
        {/* For a routing miss the path IS the diagnosis, so lead with it. */}
        {clientFault && (
          <p className="mb-1 font-mono text-2xs">
            {log.method} {log.endpoint}
            {allowed !== null && allowed !== log.method && (
              <span className="ml-1 font-sans font-medium">
                {t('failure.onlyAccepts', { method: allowed })}
              </span>
            )}
          </p>
        )}
        <p className="leading-relaxed text-muted-foreground">
          {t(`${presentation.key}.help`)}
        </p>
        {burned > 1 && (
          <p className="mt-1 font-medium">
            {t('failure.burned', { count: burned })}
          </p>
        )}
        <p className="mt-1 leading-relaxed text-muted-foreground">
          {t('failure.clientReceived', { status: clientStatus })}{' '}
          {statusCode === null
            ? t('failure.upstreamSilent')
            : t('failure.upstreamRelayed', { status: statusCode })}
        </p>
      </TooltipContent>
    </Tooltip>
  );
}

/** Compact origin tag for the Logs table. */
export function OriginTag({ log }: { log: RequestLog }) {
  const { t } = useTranslation();
  const presentation = presentationFor(log);
  if (presentation === null) {
    return <span className="text-muted-foreground">—</span>;
  }
  return (
    <span
      className={cn(
        'inline-flex whitespace-nowrap rounded-md px-1.5 py-[3px] text-[11px] font-medium leading-none',
        presentation.tone === 'client'
          ? 'bg-primary/12 text-primary'
          : presentation.tone === 'proxy'
            ? 'bg-status-cooling/12 text-status-cooling'
            : 'bg-status-dead/12 text-status-dead',
      )}
    >
      {t(`${presentation.key}.label`)}
    </span>
  );
}

/** Response latency, tinted once it is slow enough to be worth noticing. */
export function LatencyValue({ ms }: { ms: number }) {
  return (
    <span
      className={cn(
        'tabular',
        ms >= 10_000
          ? 'font-medium text-status-dead'
          : ms >= 3_000
            ? 'font-medium text-status-cooling'
            : 'text-muted-foreground',
      )}
    >
      {ms >= 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`}
    </span>
  );
}
