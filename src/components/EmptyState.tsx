import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * Product-level empty / idle placeholder used by Usage, Logs, and Dashboard
 * activity. Keeps icon + title + optional detail + action in one place so
 * screens do not invent one-off grey text blocks.
 */
export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
  compact = false,
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
  /** Tighter padding for nested cards / table empties. */
  compact?: boolean;
}) {
  return (
    <div
      role="status"
      className={cn(
        'flex flex-col items-center justify-center text-center',
        compact ? 'px-5 py-10' : 'px-6 py-14',
        className,
      )}
    >
      {icon !== undefined && (
        <div
          className="mb-3.5 flex h-12 w-12 items-center justify-center rounded-[14px] border border-border/70 bg-gradient-to-b from-card to-muted/70 text-muted-foreground shadow-soft"
          aria-hidden
        >
          {icon}
        </div>
      )}
      <div className="max-w-sm text-[13px] font-semibold tracking-tight text-foreground/90">
        {title}
      </div>
      {description !== undefined && description.length > 0 && (
        <p className="mt-1.5 max-w-sm text-[12px] leading-relaxed text-muted-foreground">
          {description}
        </p>
      )}
      {action !== undefined && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function LoadingState({
  label,
  className,
  compact = false,
}: {
  label: string;
  className?: string;
  compact?: boolean;
}) {
  return (
    <div
      role="status"
      className={cn(
        'flex flex-col items-center justify-center gap-3 text-sm text-muted-foreground',
        compact ? 'px-5 py-10' : 'px-6 py-14',
        className,
      )}
    >
      <div className="flex items-center gap-1.5" aria-hidden>
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-primary/70 [animation-delay:0ms]" />
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-primary/55 [animation-delay:150ms]" />
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-primary/40 [animation-delay:300ms]" />
      </div>
      <span>{label}</span>
    </div>
  );
}

export function ErrorState({
  title,
  description,
  className,
}: {
  title: string;
  description?: string;
  className?: string;
}) {
  return (
    <div
      role="alert"
      className={cn(
        'flex flex-col items-center justify-center px-6 py-14 text-center',
        className,
      )}
    >
      <div className="max-w-sm text-[13px] font-medium text-destructive">
        {title}
      </div>
      {description !== undefined && description.length > 0 && (
        <p className="mt-1.5 max-w-md text-[12px] leading-relaxed text-muted-foreground">
          {description}
        </p>
      )}
    </div>
  );
}
