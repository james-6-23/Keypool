import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __setIpcForTests } from '@/lib/ipc';
import { createMockIpc } from '@/lib/ipc/mock';
import { setLanguage } from '@/lib/i18n';
import {
  WorkbenchProvider,
  createWorkbenchStore,
  type WorkbenchStore,
} from '@/stores/workbenchStore';
import { ProbeHistoryScreen } from './ProbeHistoryScreen';

function renderScreen(store: WorkbenchStore) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <WorkbenchProvider store={store}>
          <ProbeHistoryScreen />
        </WorkbenchProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe('ProbeHistoryScreen', () => {
  beforeEach(async () => {
    setLanguage('en');
    const ipc = createMockIpc({ latency: 0, liveEvents: false, keyCount: 2 });
    await ipc.settingsUpdate({ language: 'en' });
    __setIpcForTests(ipc);
  });

  afterEach(() => {
    __setIpcForTests(null);
  });

  it('lists runs and shows the newest run in full', async () => {
    renderScreen(createWorkbenchStore({ screen: 'history' }));

    const list = await screen.findByRole('listbox', {
      name: 'Verification runs',
    });
    expect(within(list).getAllByRole('option')).toHaveLength(3);

    // Newest run auto-selected: parameters and per-model results.
    expect(await screen.findByText('Run parameters')).toBeInTheDocument();
    expect(screen.getByText('gpt-6-astra')).toBeInTheDocument();
    expect(screen.getByText('Returned: gpt-6-astra-mini')).toBeInTheDocument();
    expect(screen.getByText(/37\.60 USD left · 12\.40 used/)).toBeInTheDocument();

    // Expanding a row reveals the stored reply.
    fireEvent.click(screen.getByText('gpt-5.6-sol'));
    expect(
      await screen.findByText('I am gpt-5.6-sol, a large language model.'),
    ).toBeInTheDocument();
  });

  it('opens legacy runs with a notice and focuses deep-linked runs', async () => {
    renderScreen(
      createWorkbenchStore({
        screen: 'history',
        historyFocusRunId: 'run-seed-1',
      }),
    );
    expect(
      await screen.findByText(/Recorded before detailed history existed/),
    ).toBeInTheDocument();
  });

  it('re-tests a run by handing it to the Lab', async () => {
    const store = createWorkbenchStore({ screen: 'history' });
    renderScreen(store);

    fireEvent.click(
      await screen.findByRole('button', { name: /Re-test in Lab/ }),
    );
    const state = store.getState();
    expect(state.screen).toBe('lab');
    expect(state.pendingLabAction).toMatchObject({
      kind: 'loadHistoryRun',
      models: ['gpt-6-astra', 'gpt-5.6-sol', 'codex-auto-review'],
    });
  });

  it('filters to pinned runs', async () => {
    renderScreen(createWorkbenchStore({ screen: 'history' }));
    const list = await screen.findByRole('listbox', {
      name: 'Verification runs',
    });
    expect(within(list).getAllByRole('option')).toHaveLength(3);

    fireEvent.click(screen.getByRole('button', { name: /Pinned/ }));
    await screen.findByText('1 runs');
    expect(within(list).getAllByRole('option')).toHaveLength(1);
  });
});
