import type { ReactNode } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useTranslation } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import {
  ErrorBoundary,
  type ErrorBoundaryFallbackProps,
} from './ErrorBoundary';

/**
 * Wraps one screen of the main content area. A render error shows an inline
 * "reload screen" panel; the sidebar, TopBar and other screens keep working.
 */
export function ScreenErrorBoundary({
  name,
  resetKeys,
  children,
}: {
  name: string;
  resetKeys?: readonly unknown[];
  children: ReactNode;
}) {
  return (
    <ErrorBoundary
      name={name}
      resetKeys={resetKeys}
      fallback={(props) => <ScreenErrorFallback {...props} />}
    >
      {children}
    </ErrorBoundary>
  );
}

/** Per-screen fallback: the rest of the shell keeps working. */
export function ScreenErrorFallback({
  error,
  reset,
  className,
}: ErrorBoundaryFallbackProps & { className?: string }) {
  const { t } = useTranslation();
  return (
    <div
      role="alert"
      className={cn(
        'flex h-full w-full flex-col items-center justify-center gap-3 p-6 text-center',
        className,
      )}
    >
      <AlertTriangle className="h-6 w-6 text-status-dead" aria-hidden />
      <div className="space-y-1">
        <div className="text-[14px] font-semibold text-foreground">
          {t('errorBoundary.screenTitle')}
        </div>
        <div className="max-w-md text-[12.5px] text-muted-foreground">
          {t('errorBoundary.description')}
        </div>
      </div>
      <pre className="max-h-32 max-w-lg overflow-auto whitespace-pre-wrap break-words rounded-lg bg-foreground/[0.04] px-3 py-2 text-left font-mono text-[11px] text-muted-foreground">
        {error.message || error.name}
      </pre>
      <Button type="button" size="sm" onClick={reset} className="gap-1.5">
        <RotateCcw className="h-3.5 w-3.5" aria-hidden />
        {t('errorBoundary.reloadScreen')}
      </Button>
    </div>
  );
}
