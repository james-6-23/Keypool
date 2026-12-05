import { useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { secondsUntil } from '@/lib/utils';
import { useTranslation } from '@/lib/i18n';
import type { KeyStatus } from '@/lib/ipc';

/** Live countdown for cooling keys, so the timer visibly ticks down. */
function useCountdown(until: string | null): number {
  const [secs, setSecs] = useState(() => secondsUntil(until));

  useEffect(() => {
    setSecs(secondsUntil(until));
    if (until === null) return;
    const id = window.setInterval(() => {
      setSecs(secondsUntil(until));
    }, 1000);
    return () => window.clearInterval(id);
  }, [until]);

  return secs;
}

export function StatusBadge({
  status,
  cooldownUntil = null,
  creditsHttpStatus = null,
}: {
  status: KeyStatus;
  cooldownUntil?: string | null;
  creditsHttpStatus?: number | null;
}) {
  const { t } = useTranslation();
  const remaining = useCountdown(status === 'cooling' ? cooldownUntil : null);
  const unauthorized = creditsHttpStatus === 401;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* `status` stays the untranslated discriminator — it drives the variant
            and every filter. Only its label is translated (§3.2.0). A credits
            401 is a display override: the pool row is still `active`, but the
            credential already failed auth. */}
        <Badge
          variant={unauthorized ? 'dead' : status}
          className="cursor-help"
          aria-label={
            unauthorized ? t('keyStatus.unauthorized.label') : undefined
          }
        >
          <span
            className="h-[5px] w-[5px] shrink-0 rounded-full bg-current"
            aria-hidden="true"
          />
          {unauthorized
            ? t('keyStatus.unauthorized.label')
            : t(`keyStatus.${status}.label`)}
          {!unauthorized && status === 'cooling' && remaining > 0 && (
            <span className="tabular opacity-80">
              {t('keyStatus.cooling.remaining', { secs: remaining })}
            </span>
          )}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>
        {unauthorized
          ? t('keyStatus.unauthorized.help')
          : t(`keyStatus.${status}.help`)}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * For places that need the bare label without the badge (filter menus, aria).
 * Takes `t` rather than calling `useTranslation` so it stays a plain function
 * usable outside a component.
 */
export function statusLabel(
  t: (key: string) => string,
  status: KeyStatus,
): string {
  return t(`keyStatus.${status}.label`);
}
