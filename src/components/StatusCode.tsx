import { cn } from '@/lib/utils';

/**
 * A request log with `statusCode === null` never reached upstream at all
 * (CONTRACT.md §3.1), which is a meaningfully different failure from a 5xx.
 * Render it as "—" rather than as a zero or a blank.
 */
export function StatusCode({ code }: { code: number | null }) {
  if (code === null) {
    return (
      <span
        className="tabular text-muted-foreground"
        title="No upstream response"
      >
        —
      </span>
    );
  }
  return (
    <span
      className={cn(
        'tabular font-medium',
        code < 300 && 'text-status-active',
        code >= 300 && code < 400 && 'text-muted-foreground',
        code >= 400 && code < 500 && 'text-status-cooling',
        code >= 500 && 'text-status-dead',
      )}
    >
      {code}
    </span>
  );
}
