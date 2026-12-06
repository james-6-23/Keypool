import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { KeyCreditRefreshTaskProvider } from '@/hooks/useKeyCreditRefreshTask';
import { KeyProbeTaskProvider } from '@/hooks/useKeyProbeTask';
import { __setIpcForTests, type IpcApi } from '@/lib/ipc';
import { createMockIpc } from '@/lib/ipc/mock';
import { setLanguage } from '@/lib/i18n';
import { WorkbenchProvider } from '@/stores/workbenchStore';
import { KeysScreen } from './KeysScreen';

function renderKeys() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <WorkbenchProvider>
          <KeyProbeTaskProvider>
            <KeyCreditRefreshTaskProvider>
              <KeysScreen />
            </KeyCreditRefreshTaskProvider>
          </KeyProbeTaskProvider>
        </WorkbenchProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe('KeysScreen', () => {
  let ipc: IpcApi;

  beforeEach(async () => {
    setLanguage('en');
    ipc = createMockIpc({
      latency: 0,
      liveEvents: false,
      keyCount: 5,
    });
    await ipc.settingsUpdate({ language: 'en' });
    __setIpcForTests(ipc);
  });

  afterEach(() => {
    __setIpcForTests(null);
  });

  it('supports clickable sortable column headers with aria-sort', async () => {
    const user = userEvent.setup();
    renderKeys();

    const statusHeaderBtn = await screen.findByRole('button', {
      name: 'Status',
    });
    await user.click(statusHeaderBtn);

    const statusColHeader = statusHeaderBtn.closest('[role="columnheader"]');
    expect(statusColHeader).toHaveAttribute('aria-sort', 'ascending');

    await user.click(statusHeaderBtn);
    expect(statusColHeader).toHaveAttribute('aria-sort', 'descending');
  });

  it('requires explicit confirmation before deleting a key', async () => {
    const user = userEvent.setup();
    renderKeys();

    const deleteButtons = await screen.findAllByRole('button', {
      name: 'Delete',
    });
    const beforeCount = (await ipc.keysList()).length;

    await user.click(deleteButtons[0]!);

    expect(
      await screen.findByText('Delete keys permanently?'),
    ).toBeInTheDocument();
    // Key must not be deleted until confirmed.
    expect((await ipc.keysList()).length).toBe(beforeCount);

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect((await ipc.keysList()).length).toBe(beforeCount);

    // Re-open and confirm deletion.
    await user.click(deleteButtons[0]!);
    const confirmButtons = screen.getAllByRole('button', { name: 'Delete' });
    await user.click(confirmButtons[confirmButtons.length - 1]!);

    await waitFor(async () => {
      expect((await ipc.keysList()).length).toBe(beforeCount - 1);
    });
  });

  it('filters keys live via search input', async () => {
    const user = userEvent.setup();
    const keys = await ipc.keysList();
    await ipc.keysSetLabel({ id: keys[0]!.id, label: 'Primary Production' });

    renderKeys();

    const search = await screen.findByPlaceholderText(/Search/i);
    await user.type(search, 'Primary Production');

    expect(await screen.findByText('Primary Production')).toBeInTheDocument();
    expect(screen.getByText(/1 \/ 5/)).toBeInTheDocument();
  });
});
