import { useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { secondsUntil } from '@/lib/utils';
import type { KeyStatus } from '@/lib/ipc';

const LABELS: Record<KeyStatus, string> = {
  active: 'Active',
  cooling: 'Cooling',
  dead: 'Dead',
  disabled: 'Disabled',
};

const EXPLANATIONS: Record<KeyStatus, string> = {
  active: 'In rotation and serving requests.',
  cooling:
    'Temporarily benched after an upstream error. Probed automatically when the timer expires.',
  dead: 'Permanently benched — out of credit or revoked. Never auto-recovers; probe it manually.',
  disabled: 'Manually turned off. Will not be used until you re-enable it.',
};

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
}: {
  status: KeyStatus;
  cooldownUntil?: string | null;
}) {
  const remaining = useCountdown(status === 'cooling' ? cooldownUntil : null);

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge variant={status} className="cursor-help">
          <span
            className="h-1.5 w-1.5 rounded-full bg-current"
            aria-hidden="true"
          />
          {LABELS[status]}
          {status === 'cooling' && remaining > 0 && (
            <span className="tabular opacity-80">{remaining}s</span>
          )}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>{EXPLANATIONS[status]}</TooltipContent>
    </Tooltip>
  );
}

export function statusLabel(status: KeyStatus): string {
  return LABELS[status];
}
