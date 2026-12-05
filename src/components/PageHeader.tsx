import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * Unified toolbar row shared by every screen. The row is also the window's
 * drag region under the overlay macOS titlebar; Tauri's drag script skips
 * buttons, inputs and other interactive descendants on its own.
 */
export function PageHeader({
  title,
  subtitle,
  icon,
  actions,
  className,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  icon?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <header
      className={cn('page-header', className)}
      data-tauri-drag-region="deep"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        {icon !== undefined && (
          <span
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-card text-foreground/80 shadow-soft"
            aria-hidden
          >
            {icon}
          </span>
        )}
        <div className="min-w-0">
          <h1 className="page-title">{title}</h1>
          {subtitle !== undefined && (
            <p className="page-subtitle">{subtitle}</p>
          )}
        </div>
      </div>
      {actions !== undefined && (
        <div className="ml-auto flex min-w-0 shrink-0 items-center gap-2">
          {actions}
        </div>
      )}
    </header>
  );
}
