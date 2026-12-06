import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { setLanguage } from '@/lib/i18n';
import { ErrorBoundary, RootErrorFallback } from './ErrorBoundary';
import { ScreenErrorBoundary } from './ScreenErrorBoundary';

let shouldThrow = true;
// jsdom reports errors React rethrows in dev as uncaught; silence that noise.
const swallow = (e: ErrorEvent) => e.preventDefault();

function Bomb() {
  if (shouldThrow) throw new Error('kaboom from render');
  return <div>screen content</div>;
}

describe('ErrorBoundary', () => {
  beforeEach(() => {
    setLanguage('en');
    shouldThrow = true;
    // React logs caught render errors; keep the test output readable.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    window.addEventListener('error', swallow);
  });

  afterEach(() => {
    window.removeEventListener('error', swallow);
    vi.restoreAllMocks();
  });

  it('renders the screen fallback with the error message instead of crashing', () => {
    render(
      <div>
        <span>shell stays</span>
        <ScreenErrorBoundary name="test">
          <Bomb />
        </ScreenErrorBoundary>
      </div>,
    );

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(
      screen.getByText('This screen hit an unexpected error'),
    ).toBeInTheDocument();
    expect(screen.getByText('kaboom from render')).toBeInTheDocument();
    expect(screen.getByText('shell stays')).toBeInTheDocument();
  });

  it('"Reload screen" re-mounts the children', async () => {
    const user = userEvent.setup();
    const onReset = vi.fn();
    render(
      <ErrorBoundary
        onReset={onReset}
        fallback={({ reset }) => (
          <button type="button" onClick={reset}>
            Reload screen
          </button>
        )}
      >
        <Bomb />
      </ErrorBoundary>,
    );

    shouldThrow = false;
    await user.click(screen.getByRole('button', { name: /Reload screen/i }));

    expect(onReset).toHaveBeenCalledTimes(1);
    expect(screen.getByText('screen content')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('resets automatically when resetKeys change (e.g. navigating away)', () => {
    const { rerender } = render(
      <ScreenErrorBoundary name="keys" resetKeys={['keys']}>
        <Bomb />
      </ScreenErrorBoundary>,
    );
    expect(screen.getByRole('alert')).toBeInTheDocument();

    shouldThrow = false;
    rerender(
      <ScreenErrorBoundary name="logs" resetKeys={['logs']}>
        <Bomb />
      </ScreenErrorBoundary>,
    );
    expect(screen.getByText('screen content')).toBeInTheDocument();
  });

  it('supports a custom fallback such as the root "Reload app" panel', () => {
    render(
      <ErrorBoundary
        name="root"
        fallback={(props) => <RootErrorFallback {...props} />}
      >
        <Bomb />
      </ErrorBoundary>,
    );
    expect(screen.getByText('Something went wrong')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /Reload app/i }),
    ).toBeInTheDocument();
  });
});
