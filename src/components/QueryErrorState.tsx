import { AlertCircle, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useTranslation } from '@/lib/i18n';
import { cn } from '@/lib/utils';

interface QueryErrorStateProps {
  /** The query's error; its message is shown as secondary detail. */
  error?: unknown;
  onRetry?: () => void;
  /** Overrides the default "Could not load data" heading. */
  title?: string;
  retrying?: boolean;
  className?: string;
  compact?: boolean;
}

function errorMessage(error: unknown): string | null {
  if (error === null || error === undefined) return null;
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/**
 * Shared "this query failed" panel. Replaces skeletons that would otherwise
 * spin forever when the first fetch rejects.
 */
export function QueryErrorState({
  error,
  onRetry,
  title,
  retrying = false,
  className,
  compact = false,
}: QueryErrorStateProps) {
  const { t } = useTranslation();
  const detail = errorMessage(error);
  return (
    <div
      role="alert"
      className={cn(
        'flex flex-col items-center justify-center gap-2.5 rounded-xl border border-status-dead/25 bg-status-dead/[0.04] text-center',
        compact ? 'px-4 py-4' : 'px-6 py-10',
        className,
      )}
    >
      <AlertCircle className="h-5 w-5 text-status-dead" aria-hidden />
      <div className="text-[13px] font-medium text-foreground">
        {title ?? t('common.loadFailed')}
      </div>
      {detail && (
        <div className="max-w-md break-words font-mono text-[11.5px] text-muted-foreground">
          {detail}
        </div>
      )}
      {onRetry && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onRetry}
          disabled={retrying}
          className="mt-1 gap-1.5"
        >
          <RotateCcw
            className={cn('h-3.5 w-3.5', retrying && 'animate-spin')}
            aria-hidden
          />
          {t('common.retry')}
        </Button>
      )}
    </div>
  );
}
