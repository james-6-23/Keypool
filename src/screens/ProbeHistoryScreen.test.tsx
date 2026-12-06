import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __setIpcForTests } from '@/lib/ipc';
import { createMockIpc } from '@/lib/ipc/mock';
import { setLanguage } from '@/lib/i18n';
import { getUiPreferences, resetUiPreferences } from '@/lib/preferences';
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
    resetUiPreferences();
    const ipc = createMockIpc({ latency: 0, liveEvents: false, keyCount: 2 });
    await ipc.settingsUpdate({ language: 'en' });
    __setIpcForTests(ipc);
  });

  afterEach(() => {
    __setIpcForTests(null);
    resetUiPreferences();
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
    expect(
      screen.getByText(/37\.60 USD left · 12\.40 used/),
    ).toBeInTheDocument();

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

  it('switches to By Host grouping, enters Compare mode, and supports batch selection', async () => {
    renderScreen(createWorkbenchStore({ screen: 'history' }));

    const list = await screen.findByRole('listbox', {
      name: 'Verification runs',
    });
    expect(within(list).getAllByRole('option')).toHaveLength(3);

    // Wait for the auto-selected run detail to finish loading so the detail
    // header actions are mounted before clicking its Compare button.
    await screen.findByText('Run parameters');

    // Switch to By Host grouping
    fireEvent.click(screen.getByRole('tab', { name: /By Host/ }));
    expect(within(list).getAllByRole('option')).toHaveLength(3);

    // Enter Compare mode from detail header (exclude row quick-compare buttons)
    const detailCompareButton = screen
      .getAllByRole('button', { name: /^Compare$/i })
      .find((btn) => !list.contains(btn));
    expect(detailCompareButton).toBeDefined();
    fireEvent.click(detailCompareButton!);
    expect(
      await screen.findByText(/Pick another run to compare/i),
    ).toBeInTheDocument();
    const options = within(list).getAllByRole('option');
    fireEvent.click(options[1]!);

    expect(await screen.findByText('Run Comparison')).toBeInTheDocument();

    // Exit compare and test batch multi-select mode
    fireEvent.click(screen.getByRole('button', { name: /Exit Compare/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Select$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^All$/i }));
    expect(screen.getByText('3 selected')).toBeInTheDocument();
  });

  it('switches across Split, Cards (with detail drawer), Table, and Stacked layouts and persists choice', async () => {
    renderScreen(createWorkbenchStore({ screen: 'history' }));
    await screen.findByText('Run parameters');

    // Collapse & expand sidebar in Split mode
    fireEvent.click(screen.getByRole('button', { name: /Collapse sidebar/i }));
    expect(
      screen.queryByRole('listbox', { name: 'Verification runs' }),
    ).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Expand sidebar/i }));
    expect(
      await screen.findByRole('listbox', { name: 'Verification runs' }),
    ).toBeInTheDocument();

    // Switch to Cards layout -> no card is highlighted while drawer is closed
    fireEvent.click(screen.getByRole('button', { name: /^Cards$/i }));
    expect(getUiPreferences().historyLayout).toBe('cards');
    const cardsList = await screen.findByRole('listbox', {
      name: 'Verification runs',
    });
    const cards = within(cardsList).getAllByRole('option');
    expect(cards).toHaveLength(3);
    expect(
      cards.every((c) => c.getAttribute('aria-selected') === 'false'),
    ).toBe(true);

    // Clicking a card opens the integrated slide-over detail drawer with prev/next stepping & close
    fireEvent.click(cards[0]!);
    const drawer = await screen.findByRole('dialog', {
      name: /Verification run detail drawer/i,
    });
    expect(within(drawer).getByText('1/3')).toBeInTheDocument();
    fireEvent.click(within(drawer).getByRole('button', { name: /Next run/i }));
    expect(await within(drawer).findByText('2/3')).toBeInTheDocument();
    fireEvent.click(within(drawer).getByRole('button', { name: /^Close$/i }));
    expect(
      screen.queryByRole('dialog', {
        name: /Verification run detail drawer/i,
      }),
    ).toBeNull();

    // Switch to Table layout -> pinned run floats first & full-row option is unselected until opened
    fireEvent.click(screen.getByRole('button', { name: /^Table$/i }));
    expect(getUiPreferences().historyLayout).toBe('table');
    expect(screen.getByText('Protocol / Profile')).toBeInTheDocument();
    const tableList = screen.getByRole('listbox', {
      name: 'Verification runs',
    });
    const tableRows = within(tableList).getAllByRole('option');
    expect(tableRows).toHaveLength(3);
    expect(
      tableRows.every((r) => r.getAttribute('aria-selected') === 'false'),
    ).toBe(true);

    // Switch to Stacked layout (table on top + detail below) + collapse/expand top table
    fireEvent.click(screen.getByRole('button', { name: /^Stacked$/i }));
    expect(getUiPreferences().historyLayout).toBe('stacked');
    expect(await screen.findByText('Run parameters')).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: /Collapse top table/i }),
    );
    expect(
      screen.queryByRole('listbox', { name: 'Verification runs' }),
    ).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Expand top table/i }));
    expect(
      await screen.findByRole('listbox', { name: 'Verification runs' }),
    ).toBeInTheDocument();
  });
});
