import { useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import { Eye, EyeOff, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { useRevealKey } from '@/hooks/useIpc';
import { useTranslation } from '@/lib/i18n';
import { useUiPreferences } from '@/lib/preferences';
import { cn } from '@/lib/utils';

/** How long a revealed key stays on screen before it is masked again. */
export const REVEAL_DURATION_MS = 10_000;

interface RevealableKeyTextProps {
  keyId: string;
  /** The normal (masked) presentation, shown whenever the key is hidden. */
  children: ReactNode;
  className?: string;
}

const stop = (e: MouseEvent) => e.stopPropagation();

/**
 * Masked key text with an eye toggle that shows the full key.
 *
 * The plaintext comes from `keys_reveal` — the one deliberate exception to
 * "pool plaintext never crosses IPC" (CONTRACT.md §3.2) — so it is handled
 * as narrowly as possible: fetched only on an explicit click, held in this
 * component's state alone (never the react-query cache), re-masked after
 * {@link REVEAL_DURATION_MS}, and dropped when the row unmounts (including
 * when the virtualized list scrolls it away).
 */
export function RevealableKeyText({
  keyId,
  children,
  className,
}: RevealableKeyTextProps) {
  const { t } = useTranslation();
  const reveal = useRevealKey();
  const { keyRevealDurationSecs } = useUiPreferences();
  const [secret, setSecret] = useState<string | null>(null);

  // Re-mask automatically.
  useEffect(() => {
    if (secret === null) return;
    const durationMs = keyRevealDurationSecs * 1000 || REVEAL_DURATION_MS;
    const timer = window.setTimeout(() => setSecret(null), durationMs);
    return () => window.clearTimeout(timer);
  }, [secret, keyRevealDurationSecs]);

  // A recycled row must never show the previous key's secret.
  useEffect(() => {
    setSecret(null);
  }, [keyId]);

  const revealed = secret !== null;
  const label = t(revealed ? 'keys.hideKey' : 'keys.showKey');

  const toggle = (e: MouseEvent) => {
    e.stopPropagation();
    if (revealed) {
      setSecret(null);
      return;
    }
    if (reveal.isPending) return;
    const requestedFor = keyId;
    reveal.mutate(requestedFor, {
      onSuccess: (plaintext) => {
        if (requestedFor === keyId) setSecret(plaintext);
      },
      onError: (err) => {
        toast.error(t('keys.toast.revealFailed'), {
          description: err.message,
        });
      },
    });
  };

  return (
    <div className={cn('flex min-w-0 flex-1 items-center gap-1.5', className)}>
      <div className={cn('min-w-0', revealed && 'flex-1')}>
        {revealed ? (
          <span
            onClick={stop}
            onDoubleClick={stop}
            className="line-clamp-2 cursor-text select-text break-all font-mono text-[10.5px] leading-[13px] text-foreground"
          >
            {secret}
          </span>
        ) : (
          children
        )}
      </div>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={toggle}
            onDoubleClick={stop}
            aria-label={label}
            aria-pressed={revealed}
            className={cn(
              'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors',
              'hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              revealed
                ? 'text-foreground opacity-100'
                : 'opacity-45 group-hover:opacity-85 hover:!opacity-100',
            )}
          >
            {reveal.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : revealed ? (
              <EyeOff className="h-3.5 w-3.5" />
            ) : (
              <Eye className="h-3.5 w-3.5" />
            )}
          </button>
        </TooltipTrigger>
        <TooltipContent side="top">{label}</TooltipContent>
      </Tooltip>
    </div>
  );
}
