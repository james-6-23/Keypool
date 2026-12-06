/**
 * Error boundary primitives. Deliberately free of UI-kit imports (Button,
 * `cn`/tailwind-merge, lucide): `main.tsx` mounts the root boundary, so
 * anything imported here lands in the eagerly loaded entry chunk. The richer
 * per-screen fallback lives in `ScreenErrorBoundary.tsx` (lazy App chunk).
 */
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { useTranslation } from '@/lib/i18n';

export interface ErrorBoundaryFallbackProps {
  error: Error;
  reset: () => void;
}

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Render prop for the fallback UI. */
  fallback: (props: ErrorBoundaryFallbackProps) => ReactNode;
  /** When any of these change while showing the fallback, the boundary resets. */
  resetKeys?: readonly unknown[];
  onReset?: () => void;
  /** Distinguishes root vs screen boundaries in logs. */
  name?: string;
}

interface ErrorBoundaryState {
  error: Error | null;
}

function keysChanged(
  a: readonly unknown[] = [],
  b: readonly unknown[] = [],
): boolean {
  return a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * Catches render/lifecycle errors below it so one broken screen cannot blank
 * the entire window. Event-handler and async errors are not caught (React
 * limitation) — those surface through toasts / query error states instead.
 */
export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: toError(error) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error(
      `[ErrorBoundary${this.props.name ? `:${this.props.name}` : ''}]`,
      error,
      info.componentStack,
    );
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (
      this.state.error !== null &&
      keysChanged(prevProps.resetKeys, this.props.resetKeys)
    ) {
      this.reset();
    }
  }

  reset = (): void => {
    this.props.onReset?.();
    this.setState({ error: null });
  };

  render(): ReactNode {
    const { error } = this.state;
    if (error === null) return this.props.children;
    return this.props.fallback({ error, reset: this.reset });
  }
}

/** Whole-window fallback: nothing else is rendering, so offer a full reload. */
export function RootErrorFallback({ error }: ErrorBoundaryFallbackProps) {
  const { t } = useTranslation();
  return (
    <div
      role="alert"
      className="flex h-screen w-screen flex-col items-center justify-center gap-3 bg-background p-6 text-center text-foreground"
    >
      <div className="space-y-1">
        <div className="text-[15px] font-semibold">
          {t('errorBoundary.title')}
        </div>
        <div className="max-w-md text-[12.5px] text-muted-foreground">
          {t('errorBoundary.description')}
        </div>
      </div>
      <pre className="max-h-40 max-w-lg overflow-auto whitespace-pre-wrap break-words rounded-lg bg-foreground/[0.04] px-3 py-2 text-left font-mono text-[11px] text-muted-foreground">
        {error.message || error.name}
      </pre>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="inline-flex h-8 items-center rounded-md bg-primary px-3 text-[12.5px] font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {t('errorBoundary.reloadApp')}
      </button>
    </div>
  );
}
