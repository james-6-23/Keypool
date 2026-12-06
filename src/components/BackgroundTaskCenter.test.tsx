import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useKeyCreditRefreshTask } from '@/hooks/useKeyCreditRefreshTask';
import { useKeys } from '@/hooks/useIpc';
import { KeyCreditRefreshTaskProvider } from '@/hooks/useKeyCreditRefreshTask';
import { KeyProbeTaskProvider } from '@/hooks/useKeyProbeTask';
import { setLanguage } from '@/lib/i18n';
import { __setIpcForTests } from '@/lib/ipc';
import { createMockIpc } from '@/lib/ipc/mock';
import { BackgroundTaskCenter } from './BackgroundTaskCenter';

function CreditRefreshHarness() {
  const keys = useKeys();
  const { refreshCredits } = useKeyCreditRefreshTask();
  const firstId = keys.data?.[0]?.id;

  return (
    <>
      <button
        type="button"
        disabled={firstId === undefined}
        onClick={() => {
          if (firstId !== undefined) refreshCredits([firstId], 'row');
        }}
      >
        Refresh one credit balance
      </button>
      <BackgroundTaskCenter />
    </>
  );
}

function renderHarness() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <KeyProbeTaskProvider>
          <KeyCreditRefreshTaskProvider>
            <CreditRefreshHarness />
          </KeyCreditRefreshTaskProvider>
        </KeyProbeTaskProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe('BackgroundTaskCenter', () => {
  beforeEach(() => {
    setLanguage('en');
  });

  afterEach(() => {
    __setIpcForTests(null);
  });

  it('keeps a credit refresh visible outside the Keys screen until it settles', async () => {
    const ipc = createMockIpc({ liveEvents: false, latency: 0, keyCount: 1 });
    const originalRefresh = ipc.keysRefreshCredits.bind(ipc);
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    vi.spyOn(ipc, 'keysRefreshCredits').mockImplementation(async (args) => {
      await refreshGate;
      return originalRefresh(args);
    });
    __setIpcForTests(ipc);
    const user = userEvent.setup();
    renderHarness();

    const trigger = await screen.findByRole('button', {
      name: 'Refresh one credit balance',
    });
    await waitFor(() => expect(trigger).toBeEnabled());
    await user.click(trigger);

    const taskCenter = await screen.findByTestId('background-task-center');
    expect(taskCenter).toHaveTextContent('Background tasks');
    expect(taskCenter).toHaveTextContent('Refreshing credits');
    expect(taskCenter).toHaveTextContent('0/1 complete');
    expect(
      screen.getByRole('progressbar', { name: 'Refreshing credits' }),
    ).toHaveAttribute('aria-valuenow', '0');

    releaseRefresh();
    await waitFor(() => {
      expect(
        screen.queryByTestId('background-task-center'),
      ).not.toBeInTheDocument();
    });
  });
});
