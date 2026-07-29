/**
 * Renders the outcome of a request, branching on `origin` / `errorKind` —
 * never on the `error` free text, which CONTRACT.md §3.1 marks as display-only
 * and subject to rewording.
 *
 * The distinction this exists to draw: "your key pool is exhausted" and
 * "OpenRouter is down" both surface a 503 to the client, and they need
 * opposite responses from the user. Before v2 of the contract they were
 * indistinguishable.
 */

import {
  Ban,
  CloudOff,
  FileWarning,
  KeyRound,
  RefreshCcwDot,
  Scissors,
  ServerCrash,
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
import type { ErrorKind, RequestLog } from '@/lib/ipc';

interface KindPresentation {
  icon: LucideIcon;
  /** Short enough for a dense table cell. */
  label: string;
  /** What the user should actually do about it. */
  explanation: string;
  /**
   * Who has to act. `client` is its own tone because it is the only failure
   * fixed entirely in the user's own configuration rather than in the pool or
   * upstream — it should not read as an outage.
   */
  tone: 'proxy' | 'upstream' | 'client';
}

const PRESENTATION: Record<Exclude<ErrorKind, null>, KindPresentation> = {
  noKeys: {
    icon: KeyRound,
    label: 'No keys',
    explanation:
      'The pool had nothing usable, so this request never left the proxy. Import more keys, or wait for cooling ones to recover.',
    tone: 'proxy',
  },
  retriesExhausted: {
    icon: RefreshCcwDot,
    label: 'Retries out',
    explanation:
      'Every key the proxy tried failed. Check the attempted keys below — if they all went dead at once, something is wrong with the account, not the request.',
    tone: 'proxy',
  },
  connectFailed: {
    icon: CloudOff,
    label: 'Unreachable',
    explanation:
      'The proxy could not reach OpenRouter at all (DNS, TLS, or timeout). Your keys are fine; the network or the upstream is not.',
    tone: 'proxy',
  },
  upstreamStatus: {
    icon: ServerCrash,
    label: 'Upstream',
    explanation:
      'OpenRouter returned this error itself and the proxy passed it through untouched.',
    tone: 'upstream',
  },
  badRequest: {
    icon: FileWarning,
    label: 'Rejected',
    explanation:
      'The proxy refused this request before contacting OpenRouter — usually an oversized body. Nothing was spent and no key was touched. Fix what the client is sending.',
    tone: 'proxy',
  },
  // Only used for the 404 flavour; 405 is handled by presentationFor below.
  notRouted: {
    icon: SignpostBig,
    label: 'No route',
    explanation:
      'This path is not served by the proxy, so the request was turned away before any key was touched. Almost always a client base-URL mistake: /api versus /api/v1, or a client appending /v1/... to a base that already ends in /v1. Compare the path in this row against the base URL your client is configured with.',
    tone: 'client',
  },
  streamTruncated: {
    icon: Scissors,
    label: 'Cut off',
    explanation:
      'The response started successfully and then died partway through, so the client got partial output. Retrying is impossible once a stream has begun, so this was recorded rather than repaired — and it is still billable, because the tokens were generated.',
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
  label: 'Bad method',
  explanation:
    'The path is correct — only the HTTP method is wrong, so this is neither a key nor an upstream problem. The URL reading as correct is exactly what makes this one confusing.',
  tone: 'client',
};

export function presentationFor(log: RequestLog): KindPresentation | null {
  if (log.errorKind === null) return null;
  if (log.errorKind === 'notRouted' && log.clientStatus === 405) {
    return METHOD_NOT_ALLOWED;
  }
  return PRESENTATION[log.errorKind];
}

export function failureLabel(kind: ErrorKind): string | null {
  return kind === null ? null : PRESENTATION[kind].label;
}

/**
 * The status column. Shows what the client received, and — when the proxy
 * synthesised that status rather than relaying it — why.
 */
export function OutcomeCell({ log }: { log: RequestLog }) {
  const { clientStatus, statusCode, origin, errorKind } = log;

  if (errorKind === null) {
    return (
      <span className="tabular font-medium text-status-active">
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
    ? 'Client configuration'
    : origin === 'proxy'
      ? 'Proxy-side failure'
      : 'Upstream error';

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="flex cursor-help items-center gap-1">
          <span
            className={cn(
              'tabular font-medium',
              clientFault
                ? 'text-primary'
                : clientStatus >= 500
                  ? 'text-status-dead'
                  : 'text-status-cooling',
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
          {heading} · {presentation.label}
        </div>
        {/* For a routing miss the path IS the diagnosis, so lead with it. */}
        {clientFault && (
          <p className="mb-1 font-mono text-2xs">
            {log.method} {log.endpoint}
            {allowed !== null && allowed !== log.method && (
              <span className="ml-1 font-sans font-medium">
                — this path only accepts {allowed}
              </span>
            )}
          </p>
        )}
        <p className="leading-relaxed text-muted-foreground">
          {presentation.explanation}
        </p>
        {burned > 1 && (
          <p className="mt-1 font-medium">
            Tried {burned} keys before this — all failed the same way.
          </p>
        )}
        <p className="mt-1 leading-relaxed text-muted-foreground">
          Client received {clientStatus}.{' '}
          {statusCode === null
            ? 'Upstream never responded.'
            : `Upstream returned ${statusCode}, relayed as-is.`}
        </p>
      </TooltipContent>
    </Tooltip>
  );
}

/** Compact origin tag for the Logs table. */
export function OriginTag({ log }: { log: RequestLog }) {
  const presentation = presentationFor(log);
  if (presentation === null) {
    return <span className="text-muted-foreground">—</span>;
  }
  return (
    <span
      className={cn(
        'rounded px-1.5 py-0.5 text-2xs font-medium',
        presentation.tone === 'client'
          ? 'bg-primary/15 text-primary'
          : presentation.tone === 'proxy'
            ? 'bg-status-cooling/15 text-status-cooling'
            : 'bg-status-dead/15 text-status-dead',
      )}
    >
      {presentation.label}
    </span>
  );
}
