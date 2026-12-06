import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __setIpcForTests, type IpcApi } from '@/lib/ipc';
import { setLanguage } from '@/lib/i18n';
import { REVEAL_DURATION_MS, RevealableKeyText } from './RevealableKeyText';

const SECRET = 'sk-or-v1-0123456789abcdef0123456789abcdef';

function renderRow(onRowClick: () => void) {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <div onClick={onRowClick}>
          <RevealableKeyText keyId="k1">
            <span>sk-or-v1-012...cdef</span>
          </RevealableKeyText>
        </div>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe('RevealableKeyText', () => {
  let keysReveal: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setLanguage('en');
    keysReveal = vi.fn(async () => SECRET);
    __setIpcForTests({ keysReveal } as unknown as IpcApi);
  });

  afterEach(() => {
    __setIpcForTests(null);
    vi.useRealTimers();
  });

  it('reveals the full key on click without opening the row, then hides it again', async () => {
    const onRowClick = vi.fn();
    renderRow(onRowClick);

    expect(screen.queryByText(SECRET)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show full key' }));

    expect(await screen.findByText(SECRET)).toBeInTheDocument();
    expect(keysReveal).toHaveBeenCalledWith({ id: 'k1' });
    expect(onRowClick).not.toHaveBeenCalled();

    // Selecting / clicking the revealed text must not open the row either.
    fireEvent.click(screen.getByText(SECRET));
    expect(onRowClick).not.toHaveBeenCalled();

    // Manual hide.
    fireEvent.click(screen.getByRole('button', { name: 'Hide key' }));
    expect(screen.queryByText(SECRET)).toBeNull();
    expect(screen.getByText('sk-or-v1-012...cdef')).toBeInTheDocument();
  });

  it('auto-hides after the reveal window elapses', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderRow(() => {});
    fireEvent.click(screen.getByRole('button', { name: 'Show full key' }));
    expect(await screen.findByText(SECRET)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(REVEAL_DURATION_MS + 50);
    });
    expect(screen.queryByText(SECRET)).toBeNull();
  });
});
