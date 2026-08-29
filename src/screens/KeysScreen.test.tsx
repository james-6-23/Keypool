import { useState, type ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  createMockIpc,
  __setIpcForTests,
  type BulkImportResult,
} from '@/lib/ipc';
import { useIpcEventBridge } from '@/hooks/useIpcEvents';
import { KeyCreditRefreshTaskProvider } from '@/hooks/useKeyCreditRefreshTask';
import { KeyProbeTaskProvider, useKeyProbeTask } from '@/hooks/useKeyProbeTask';
import { KeysScreen } from './KeysScreen';

function IpcEventBridge() {
  useIpcEventBridge();
  return null;
}

function renderScreen(props: ComponentProps<typeof KeysScreen> = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <IpcEventBridge />
        <KeyProbeTaskProvider>
          <KeyCreditRefreshTaskProvider>
            <KeysScreen {...props} />
          </KeyCreditRefreshTaskProvider>
        </KeyProbeTaskProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

function NavigationHarness() {
  const [showKeys, setShowKeys] = useState(true);
  const task = useKeyProbeTask();
  return (
    <>
      <button type="button" onClick={() => setShowKeys((value) => !value)}>
        {showKeys ? 'Open dashboard' : 'Open keys'}
      </button>
      <output aria-label="Persistent probe progress">
        {task.progress === null
          ? 'idle'
          : `${task.progress.completed}/${task.progress.total}`}
      </output>
      {showKeys ? <KeysScreen /> : <div>Dashboard placeholder</div>}
    </>
  );
}

function renderNavigationHarness() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <IpcEventBridge />
        <KeyProbeTaskProvider>
          <KeyCreditRefreshTaskProvider>
            <NavigationHarness />
          </KeyCreditRefreshTaskProvider>
        </KeyProbeTaskProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

/**
 * jsdom gives every element zero height, so the virtualizer would render no
 * rows at all. Force a real viewport height on the scroll container.
 */
function stubLayout() {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get: () => 800,
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get: () => 1200,
  });
  Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      width: 1200,
      height: 800,
      top: 0,
      left: 0,
      bottom: 800,
      right: 1200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
  });
}

const rows = () => screen.queryAllByTestId('key-row');

describe('KeysScreen', () => {
  beforeEach(() => {
    stubLayout();
    __setIpcForTests(createMockIpc({ liveEvents: false, latency: 0 }));
  });

  afterEach(() => {
    __setIpcForTests(null);
  });

  it('renders a row for every seeded key', async () => {
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));
  });

  it('shows the total count in the toolbar', async () => {
    renderScreen();
    expect(await screen.findByText('12 of 12')).toBeInTheDocument();
  });

  it('shows the configured Claude availability test model in the page header', async () => {
    renderScreen();

    const badge = await screen.findByLabelText(
      'Availability test model: anthropic/claude-haiku-4.5',
    );
    expect(badge).toHaveTextContent('anthropic/claude-haiku-4.5');
  });

  it('applies a Dashboard Claude-routable view as a visible key-table filter', async () => {
    const ipc = createMockIpc({ liveEvents: false, latency: 0, keyCount: 3 });
    const seeded = await ipc.keysList();
    const checkedAt = '2026-07-30T08:00:00.000Z';
    const probeModel = 'anthropic/claude-haiku-4.5';
    __setIpcForTests({
      ...ipc,
      keysList: async () =>
        seeded.map((key, index) => ({
          ...key,
          status: 'active',
          claudeUsable: true,
          claudeCheckedAt: checkedAt,
          claudeModel: probeModel,
          creditsRemaining: index === 0 ? 6 : 5,
        })),
    });

    renderScreen({
      viewIntent: { id: 1, view: 'claudeRoutable' },
      providerFilter: 'openRouter',
    });

    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(screen.getByText('Claude routable')).toBeInTheDocument();
  });

  it('shows the next scheduled credit refresh with a countdown and time', async () => {
    renderScreen();

    const schedule = await screen.findByTestId('credit-refresh-schedule');
    expect(schedule).toHaveTextContent('Next credit refresh');
    expect(schedule).toHaveTextContent(/\d{1,2}:\d{2}/);
    expect(schedule).toHaveAttribute(
      'aria-label',
      expect.stringContaining('Next scheduled credit refresh'),
    );
  });

  it('closes the key editor immediately while import checks continue', async () => {
    const ipc = createMockIpc({ liveEvents: false, latency: 0 });
    let finishImport!: (result: BulkImportResult) => void;
    const pendingImport = new Promise<BulkImportResult>((resolve) => {
      finishImport = resolve;
    });
    const importSpy = vi
      .spyOn(ipc, 'keysAddBulk')
      .mockReturnValue(pendingImport);
    __setIpcForTests(ipc);
    const user = userEvent.setup();
    const key = `sk-or-v1-${'a'.repeat(64)}`;

    renderScreen();
    await user.click(
      await screen.findByRole('button', { name: 'Bulk import' }),
    );
    await user.type(
      screen.getByRole('textbox', { name: 'Keys to import' }),
      key,
    );
    await user.click(screen.getByRole('button', { name: 'Import 1' }));

    expect(importSpy).toHaveBeenCalledWith({
      raw: key,
      provider: 'openRouter',
    });
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('button', { name: 'Bulk import' })).toBeDisabled();

    finishImport({
      added: [],
      unauthorizedRemoved: 0,
      duplicatesInPaste: 0,
      duplicatesExisting: 0,
      invalid: [],
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Bulk import' })).toBeEnabled(),
    );
  });

  it('opens the bulk-import editor when requested by the Dashboard', async () => {
    renderScreen({ importIntent: 1 });

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(
      screen.getByRole('textbox', { name: 'Keys to import' }),
    ).toBeInTheDocument();
  });

  it('renders masked keys, never plaintext', async () => {
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));
    for (const row of rows()) {
      expect(row.textContent).toMatch(/sk-or-v1-\w{3}\.\.\.\w{4}/);
    }
  });

  it('shows the persisted Claude tri-state with the tested model', async () => {
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    expect(screen.getByLabelText('Claude')).toBeInTheDocument();
    expect(
      screen.getAllByLabelText('Claude: Available').length,
    ).toBeGreaterThan(0);
    expect(
      screen.getAllByLabelText('Claude: Unavailable').length,
    ).toBeGreaterThan(0);
    expect(
      screen.getAllByLabelText('Claude: Not checked').length,
    ).toBeGreaterThan(0);

    const unavailable = screen.getAllByLabelText('Claude: Unavailable')[0];
    expect(unavailable).toHaveAttribute(
      'title',
      expect.stringContaining('anthropic/claude-haiku-4.5'),
    );
  });

  it('shows 401 in the status column when a credit refresh returns HTTP 401', async () => {
    const ipc = createMockIpc({ liveEvents: false, latency: 0 });
    const seeded = await ipc.keysList();
    const unauthorizedId = seeded[0]?.id;
    expect(unauthorizedId).toBeDefined();
    __setIpcForTests({
      ...ipc,
      async keysList() {
        const keys = await ipc.keysList();
        return keys.map((key) =>
          key.id === unauthorizedId
            ? {
                ...key,
                status: 'active',
                creditsError:
                  'HTTP 401: Authentication Fails, Your api key: ****b975 is invalid',
                creditsAttemptedAt: '2026-08-29T07:18:31.000Z',
              }
            : key,
        );
      },
    });

    renderScreen();
    const badge = await screen.findByLabelText('401');
    const row = badge.closest('[data-testid="key-row"]');
    expect(row).not.toBeNull();
    expect(
      within(row as HTMLElement).queryByText('Active'),
    ).not.toBeInTheDocument();
    expect(
      within(row as HTMLElement).getByLabelText(
        /Credit refresh failed: HTTP 401: Authentication Fails/,
      ),
    ).toBeInTheDocument();
  });

  it('filters 401 keys and deletes all of them in one action', async () => {
    const ipc = createMockIpc({ liveEvents: false, latency: 0 });
    const seeded = await ipc.keysList();
    const unauthorizedIds = new Set(seeded.slice(0, 2).map((key) => key.id));
    expect(unauthorizedIds.size).toBe(2);
    const keysDelete = vi.spyOn(ipc, 'keysDelete');
    __setIpcForTests({
      ...ipc,
      async keysList() {
        const keys = await ipc.keysList();
        return keys.map((key) =>
          unauthorizedIds.has(key.id)
            ? {
                ...key,
                status: 'active',
                creditsError:
                  'HTTP 401: Authentication Fails, Your api key is invalid',
                creditsAttemptedAt: '2026-08-29T07:18:31.000Z',
              }
            : key,
        );
      },
    });

    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.click(screen.getByLabelText('Filter by status'));
    await user.click(await screen.findByRole('option', { name: '401' }));
    await waitFor(() => expect(rows().length).toBe(2));
    expect(screen.getByText('2 of 12')).toBeInTheDocument();
    for (const row of rows()) {
      expect(within(row as HTMLElement).getByText('401')).toBeInTheDocument();
    }

    await user.click(
      screen.getByRole('button', {
        name: 'Delete all keys whose credit check returned HTTP 401 (2)',
      }),
    );
    await waitFor(() => {
      expect(keysDelete).toHaveBeenCalledWith({
        ids: expect.arrayContaining([...unauthorizedIds]),
      });
    });
    expect(keysDelete.mock.calls[0]?.[0].ids).toHaveLength(2);
    await waitFor(() => expect(rows().length).toBe(0));
  });

  it('keeps the last balance visible when a credit refresh fails', async () => {
    const ipc = createMockIpc({ liveEvents: false, latency: 0 });
    const listKeys = ipc.keysList.bind(ipc);
    __setIpcForTests({
      ...ipc,
      async keysList() {
        const keys = await listKeys();
        return keys.map((key, index) =>
          index === 0
            ? {
                ...key,
                creditsRemaining: 12.34,
                creditsCheckedAt: '2026-07-29T08:00:00.000Z',
                creditsError: 'quota endpoint unavailable',
                creditsAttemptedAt: '2026-07-30T08:00:00.000Z',
              }
            : key,
        );
      },
    });

    renderScreen();

    const failed = await screen.findByLabelText(
      /Credit refresh failed: quota endpoint unavailable/,
    );
    expect(failed).toHaveTextContent('12.34');
    expect(failed).toHaveAttribute(
      'title',
      expect.stringContaining('Showing the last successful balance'),
    );
  });

  it('marks old Claude results for retesting when the configured model changes', async () => {
    const ipc = createMockIpc({ liveEvents: false, latency: 0 });
    await ipc.settingsUpdate({
      claudeProbeModel: 'anthropic/claude-sonnet-4',
    });
    __setIpcForTests(ipc);
    const user = userEvent.setup();

    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    const stale = screen.getAllByLabelText('Claude: Retest needed');
    expect(stale.length).toBeGreaterThan(0);
    expect(stale[0]).toHaveAttribute(
      'title',
      expect.stringContaining('anthropic/claude-haiku-4.5'),
    );
    expect(stale[0]).toHaveAttribute(
      'title',
      expect.stringContaining('anthropic/claude-sonnet-4'),
    );

    const firstRow = rows()[0] as HTMLElement;
    await user.click(within(firstRow).getByLabelText('Probe key'));
    await waitFor(() => {
      const updatedRow = rows()[0] as HTMLElement;
      expect(
        within(updatedRow).queryByLabelText('Claude: Retest needed'),
      ).not.toBeInTheDocument();
      expect(
        within(updatedRow).queryByLabelText('Claude: Available') ??
          within(updatedRow).queryByLabelText('Claude: Unavailable'),
      ).toBeInTheDocument();
    });
  });

  it('renders a dedicated table for the independent DeepSeek pool', async () => {
    const ipc = createMockIpc({ liveEvents: false, latency: 0 });
    const secret = `sk-${'d'.repeat(32)}`;
    await ipc.keysAddBulk({ raw: secret, provider: 'deepSeek' });
    __setIpcForTests(ipc);
    const user = userEvent.setup();
    renderScreen({ providerFilter: 'deepSeek' });

    await waitFor(() => expect(rows()).toHaveLength(1));
    const row = rows()[0] as HTMLElement;
    expect(within(row).getByLabelText('DeepSeek')).toBeInTheDocument();
    expect(
      within(row).queryByTitle(
        'Claude availability is an OpenRouter pool capability and does not apply to direct DeepSeek keys.',
      ),
    ).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Claude')).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText('Filter by Claude status'),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText(/Availability test model:/),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('Used')).not.toBeInTheDocument();
    expect(screen.queryByText('Total')).not.toBeInTheDocument();
    expect(screen.getByText('1 of 1')).toBeInTheDocument();
    expect(row).toHaveTextContent('$');

    await user.click(screen.getByLabelText('Sort by'));
    expect(
      screen.queryByRole('option', { name: 'Claude availability' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('option', { name: 'Used high→low' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('option', { name: 'Total high→low' }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('option', { name: 'Balance high→low' }),
    ).toBeInTheDocument();
  });

  it('converts non-negative DeepSeek USD balances to CNY and adds CNY balances', async () => {
    const ipc = createMockIpc({
      liveEvents: false,
      latency: 0,
      keyCount: 0,
      logCount: 0,
    });
    await ipc.keysAddBulk({
      raw: ['c', 'u', 'n', 'm']
        .map((suffix) => `sk-${suffix.repeat(32)}`)
        .join('\n'),
      provider: 'deepSeek',
    });
    const deepSeekKeys = await ipc.keysList();
    const balances = [
      { currency: 'CNY', value: 100 },
      { currency: 'USD', value: 10 },
      { currency: 'CNY', value: -50 },
      { currency: 'USD', value: -5 },
    ] as const;
    __setIpcForTests({
      ...ipc,
      keysList: async () =>
        deepSeekKeys.map((key, index) => {
          const balance = balances[index];
          if (balance === undefined) throw new Error('missing test balance');
          return {
            ...key,
            creditsRemaining: balance.value,
            creditsCurrency: balance.currency,
            creditsByCurrency: {
              [balance.currency]: balance.value,
            },
          };
        }),
    });

    renderScreen({ providerFilter: 'deepSeek' });

    const total = await screen.findByTestId('provider-total-balance');
    expect(total).toHaveTextContent('Total credits');
    expect(total).toHaveTextContent('¥172.00');
    expect(total).toHaveAttribute(
      'aria-label',
      expect.stringContaining('1 USD = 7.20 CNY'),
    );
  });

  it('adds non-negative OpenRouter USD balances without currency conversion', async () => {
    const ipc = createMockIpc({
      liveEvents: false,
      latency: 0,
      keyCount: 3,
      logCount: 0,
    });
    const openRouterKeys = await ipc.keysList();
    const balances = [10.5, 2, -99];
    __setIpcForTests({
      ...ipc,
      keysList: async () =>
        openRouterKeys.map((key, index) => {
          const balance = balances[index];
          if (balance === undefined) throw new Error('missing test balance');
          return {
            ...key,
            creditsRemaining: balance,
            creditsCurrency: 'USD',
            creditsByCurrency: { USD: balance },
          };
        }),
    });

    renderScreen({ providerFilter: 'openRouter' });

    const total = await screen.findByTestId('provider-total-balance');
    expect(total).toHaveTextContent('Total credits');
    expect(total).toHaveTextContent('$12.50');
    expect(total).toHaveAttribute(
      'aria-label',
      expect.stringContaining('non-negative USD balances'),
    );
  });

  it('shows and filters by every currency returned for a DeepSeek key', async () => {
    const ipc = createMockIpc({
      liveEvents: false,
      latency: 0,
      keyCount: 0,
      logCount: 0,
    });
    await ipc.keysAddBulk({
      raw: [`sk-${'c'.repeat(32)}`, `sk-${'u'.repeat(32)}`].join('\n'),
      provider: 'deepSeek',
    });
    const deepSeekKeys = await ipc.keysList();
    __setIpcForTests({
      ...ipc,
      keysList: async () =>
        deepSeekKeys.map((key, index) => {
          const creditsByCurrency: Record<string, number> =
            index === 0 ? { CNY: 88.5, USD: 12.34 } : { USD: 8 };
          return {
            ...key,
            creditsRemaining: index === 0 ? 12.34 : 8,
            creditsCurrency: 'USD',
            creditsByCurrency,
          };
        }),
    });
    const user = userEvent.setup();

    renderScreen({ providerFilter: 'deepSeek' });
    await waitFor(() => expect(rows()).toHaveLength(2));

    await user.click(screen.getByLabelText('Filter by currency'));
    expect(
      screen.getByRole('option', { name: 'All currencies' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'CNY' })).toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: 'CNY' }));

    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(rows()[0]).toHaveTextContent('sk-cccc');
    expect(rows()[0]).toHaveTextContent('¥88.50');
    expect(screen.getByText('1 of 2')).toBeInTheDocument();
  });

  it('tracks DeepSeek probe completion from its final balance update', async () => {
    const ipc = createMockIpc({
      liveEvents: false,
      latency: 0,
      keyCount: 0,
      logCount: 0,
    });
    await ipc.keysAddBulk({
      raw: `sk-${'p'.repeat(32)}`,
      provider: 'deepSeek',
    });
    const originalProbe = ipc.keysProbe.bind(ipc);
    __setIpcForTests({
      ...ipc,
      keysProbe: async (args) => {
        const updated = await originalProbe(args);
        // Keep the mutation open after key:updated so the progress state is
        // observable rather than being cleared in the same render batch.
        await new Promise((resolve) => setTimeout(resolve, 150));
        return updated;
      },
    });
    const user = userEvent.setup();

    renderNavigationHarness();
    await waitFor(() => expect(rows()).toHaveLength(1));
    await user.click(screen.getByRole('button', { name: 'Probe all' }));

    await waitFor(
      () =>
        expect(
          screen.getByLabelText('Persistent probe progress'),
        ).toHaveTextContent('1/1'),
      { timeout: 3000 },
    );
    await waitFor(() =>
      expect(
        screen.getByLabelText('Persistent probe progress'),
      ).toHaveTextContent('idle'),
    );
  });

  it('submits the provider selected in the bulk import dialog', async () => {
    const ipc = createMockIpc({ liveEvents: false, latency: 0 });
    const importSpy = vi.spyOn(ipc, 'keysAddBulk').mockResolvedValue({
      added: [],
      unauthorizedRemoved: 0,
      duplicatesInPaste: 0,
      duplicatesExisting: 0,
      invalid: [],
    });
    __setIpcForTests(ipc);
    const user = userEvent.setup();
    const secret = `sk-${'e'.repeat(32)}`;

    renderScreen();
    await user.click(
      await screen.findByRole('button', { name: 'Bulk import' }),
    );
    await user.click(screen.getByRole('combobox', { name: 'Key pool' }));
    await user.click(await screen.findByRole('option', { name: 'DeepSeek' }));
    await user.type(
      screen.getByRole('textbox', { name: 'Keys to import' }),
      secret,
    );
    await user.click(screen.getByRole('button', { name: 'Import 1' }));

    expect(importSpy).toHaveBeenCalledWith({
      raw: secret,
      provider: 'deepSeek',
    });
  });

  it('reports how many unauthorized DeepSeek keys were removed during import', async () => {
    const ipc = createMockIpc({ liveEvents: false, latency: 0 });
    vi.spyOn(ipc, 'keysAddBulk').mockResolvedValue({
      added: [],
      unauthorizedRemoved: 3,
      duplicatesInPaste: 0,
      duplicatesExisting: 0,
      invalid: [],
    });
    const warning = vi.spyOn(toast, 'warning');
    __setIpcForTests(ipc);
    const user = userEvent.setup();
    const secret = `sk-${'f'.repeat(32)}`;

    renderScreen();
    await user.click(
      await screen.findByRole('button', { name: 'Bulk import' }),
    );
    await user.click(screen.getByRole('combobox', { name: 'Key pool' }));
    await user.click(await screen.findByRole('option', { name: 'DeepSeek' }));
    await user.type(
      screen.getByRole('textbox', { name: 'Keys to import' }),
      secret,
    );
    await user.click(screen.getByRole('button', { name: 'Import 1' }));

    await waitFor(() =>
      expect(warning).toHaveBeenCalledWith(
        'Invalid DeepSeek keys removed',
        expect.objectContaining({
          description: expect.stringContaining(
            '3 rejected by DeepSeek (HTTP 401) and removed',
          ),
        }),
      ),
    );
    warning.mockRestore();
  });

  it('only animates the row action during a single-key probe', async () => {
    __setIpcForTests(
      createMockIpc({ liveEvents: false, latency: 1, keyCount: 12 }),
    );
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    const firstRow = rows()[0] as HTMLElement;
    const rowProbe = within(firstRow).getByLabelText('Probe key');
    const secondRowProbe = within(rows()[1] as HTMLElement).getByLabelText(
      'Probe key',
    );
    const probeAll = screen.getByRole('button', {
      name: 'Probe all',
    });

    await user.click(rowProbe);

    expect(rowProbe.querySelector('.animate-spin')).not.toBeNull();
    expect(secondRowProbe).toBeDisabled();
    expect(probeAll).toBeDisabled();
    expect(probeAll.querySelector('.animate-spin')).toBeNull();
    const checking = within(firstRow).getByLabelText('Claude: Checking');
    expect(checking).toHaveTextContent('Checking');
    expect(checking).toHaveAttribute(
      'title',
      'Checking Claude availability with anthropic/claude-haiku-4.5',
    );

    await waitFor(() => {
      const updatedRow = rows()[0] as HTMLElement;
      expect(
        within(updatedRow).queryByLabelText('Claude: Checking'),
      ).not.toBeInTheDocument();
      expect(
        within(updatedRow).queryByLabelText('Claude: Available') ??
          within(updatedRow).queryByLabelText('Claude: Unavailable'),
      ).toBeInTheDocument();
    });
  });

  it('refreshes only one row credit balance with a local spinner', async () => {
    const ipc = createMockIpc({ liveEvents: false, latency: 0, keyCount: 3 });
    const target = (await ipc.keysList())[0];
    const refreshCredits = ipc.keysRefreshCredits.bind(ipc);
    let finishRefresh!: () => void;
    const refreshPending = new Promise<void>((resolve) => {
      finishRefresh = resolve;
    });
    const refreshSpy = vi
      .spyOn(ipc, 'keysRefreshCredits')
      .mockImplementation(async (args) => {
        await refreshPending;
        return refreshCredits(args);
      });
    const probeSpy = vi.spyOn(ipc, 'keysProbe');
    __setIpcForTests(ipc);
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(3));

    const firstRow = rows()[0] as HTMLElement;
    const secondRow = rows()[1] as HTMLElement;
    const firstRefresh = within(firstRow).getByLabelText('Refresh credits');
    const secondRefresh = within(secondRow).getByLabelText('Refresh credits');
    const probeAll = screen.getByRole('button', {
      name: 'Probe all',
    });
    const refreshAll = screen.getByRole('button', {
      name: 'Refresh all credits',
    });

    await user.click(firstRefresh);

    expect(firstRefresh.querySelector('.animate-spin')).not.toBeNull();
    expect(firstRefresh).toBeDisabled();
    expect(secondRefresh).toBeEnabled();
    expect(within(secondRow).getByLabelText('Probe key')).toBeEnabled();
    expect(
      within(secondRow).getByLabelText(/^(Enable|Disable) key$/),
    ).toBeEnabled();
    expect(within(secondRow).getByLabelText('Delete key')).toBeEnabled();
    expect(within(secondRow).getByRole('checkbox')).toBeEnabled();
    expect(refreshAll).toBeDisabled();
    expect(refreshAll.querySelector('.animate-spin')).toBeNull();
    expect(probeAll).toBeDisabled();
    expect(probeAll.querySelector('.animate-spin')).toBeNull();
    expect(probeSpy).not.toHaveBeenCalled();

    finishRefresh();
    await waitFor(() => {
      expect(refreshSpy).toHaveBeenCalledWith({ ids: [target?.id] });
      expect(
        within(rows()[0] as HTMLElement)
          .getByLabelText('Refresh credits')
          .querySelector('.animate-spin'),
      ).toBeNull();
    });
  });

  it('refreshes every key from the toolbar in one batch', async () => {
    const ipc = createMockIpc({ liveEvents: false, latency: 0, keyCount: 4 });
    const targetIds = (await ipc.keysList()).map((key) => key.id);
    const refreshCredits = ipc.keysRefreshCredits.bind(ipc);
    let finishRefresh!: () => void;
    const refreshPending = new Promise<void>((resolve) => {
      finishRefresh = resolve;
    });
    const refreshSpy = vi
      .spyOn(ipc, 'keysRefreshCredits')
      .mockImplementation(async (args) => {
        await refreshPending;
        return refreshCredits(args);
      });
    __setIpcForTests(ipc);
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows()).toHaveLength(4));

    await user.click(
      screen.getByRole('button', { name: 'Refresh all credits' }),
    );

    const refreshing = screen.getByRole('button', {
      name: 'Refreshing credits (4)',
    });
    expect(refreshing).toBeDisabled();
    expect(refreshing.querySelector('.animate-spin')).not.toBeNull();
    expect(
      screen
        .getByRole('button', { name: 'Probe all' })
        .querySelector('.animate-spin'),
    ).toBeNull();
    for (const row of rows()) {
      expect(
        within(row as HTMLElement)
          .getByLabelText('Refresh credits')
          .querySelector('.animate-spin'),
      ).not.toBeNull();
    }

    finishRefresh();
    await waitFor(() => {
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(refreshSpy).toHaveBeenCalledWith({ ids: targetIds });
      expect(
        screen.getByRole('button', { name: 'Refresh all credits' }),
      ).toBeEnabled();
    });
  });

  it('refreshes only selected key credits from the bulk action bar', async () => {
    const ipc = createMockIpc({ liveEvents: false, latency: 0, keyCount: 3 });
    const targetIds = (await ipc.keysList()).slice(0, 2).map((key) => key.id);
    const refreshCredits = ipc.keysRefreshCredits.bind(ipc);
    let finishRefresh!: () => void;
    const refreshPending = new Promise<void>((resolve) => {
      finishRefresh = resolve;
    });
    const refreshSpy = vi
      .spyOn(ipc, 'keysRefreshCredits')
      .mockImplementation(async (args) => {
        await refreshPending;
        return refreshCredits(args);
      });
    __setIpcForTests(ipc);
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows()).toHaveLength(3));

    await user.click(within(rows()[0] as HTMLElement).getByRole('checkbox'));
    await user.click(within(rows()[1] as HTMLElement).getByRole('checkbox'));
    await user.click(
      screen.getByRole('button', { name: 'Refresh selected credits' }),
    );

    const refreshing = screen.getByRole('button', {
      name: 'Refreshing credits (2)',
    });
    expect(refreshing).toBeDisabled();
    expect(refreshing.querySelector('.animate-spin')).not.toBeNull();
    expect(
      within(rows()[0] as HTMLElement)
        .getByLabelText('Refresh credits')
        .querySelector('.animate-spin'),
    ).not.toBeNull();
    expect(
      within(rows()[1] as HTMLElement)
        .getByLabelText('Refresh credits')
        .querySelector('.animate-spin'),
    ).not.toBeNull();
    expect(
      within(rows()[2] as HTMLElement)
        .getByLabelText('Refresh credits')
        .querySelector('.animate-spin'),
    ).toBeNull();

    finishRefresh();
    await waitFor(() => {
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(refreshSpy).toHaveBeenCalledWith({ ids: targetIds });
      expect(
        screen.getByRole('button', { name: 'Refresh selected credits' }),
      ).toBeEnabled();
    });
  });

  it('finishes batch rows one at a time and reports aggregate progress', async () => {
    __setIpcForTests(
      createMockIpc({ liveEvents: false, latency: 2, keyCount: 3 }),
    );
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(3));

    await user.click(screen.getByLabelText('Select all keys on this page'));
    await user.click(screen.getByRole('button', { name: 'Probe' }));

    expect(screen.getByRole('button', { name: 'Checking 0/3' })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Checking 0/3');
    for (const row of rows()) {
      expect(
        within(row as HTMLElement).getByLabelText('Claude: Checking'),
      ).toBeInTheDocument();
    }

    await waitFor(
      () => {
        const currentRows = rows();
        expect(
          within(currentRows[0] as HTMLElement).queryByLabelText(
            'Claude: Checking',
          ),
        ).not.toBeInTheDocument();
        expect(
          within(currentRows[1] as HTMLElement).getByLabelText(
            'Claude: Checking',
          ),
        ).toBeInTheDocument();
        expect(
          screen.getByRole('button', { name: 'Checking 1/3' }),
        ).toBeDisabled();
      },
      { timeout: 3000 },
    );

    await waitFor(
      () => {
        expect(
          screen.queryByLabelText('Claude: Checking'),
        ).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Probe' })).toBeEnabled();
      },
      { timeout: 5000 },
    );
  });

  it('keeps a filtered batch stable until every result is visible', async () => {
    __setIpcForTests(
      createMockIpc({ liveEvents: false, latency: 2, keyCount: 8 }),
    );
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(8));

    await user.click(screen.getByLabelText('Filter by Claude status'));
    await user.click(
      await screen.findByRole('option', { name: 'Not checked' }),
    );
    await waitFor(() => expect(rows().length).toBe(2));

    await user.click(
      screen.getByRole('button', {
        name: 'Probe filtered (2)',
      }),
    );

    expect(screen.getByLabelText('Filter by Claude status')).toBeDisabled();
    await waitFor(
      () => {
        expect(
          screen.getByRole('button', { name: 'Checking 1/2' }),
        ).toBeDisabled();
        expect(rows()).toHaveLength(2);
        expect(screen.getAllByLabelText('Claude: Checking')).toHaveLength(1);
      },
      { timeout: 3000 },
    );

    await waitFor(
      () => {
        expect(rows()).toHaveLength(0);
        expect(
          screen.getByText('No keys match this filter.'),
        ).toBeInTheDocument();
      },
      { timeout: 5000 },
    );
  });

  it('keeps a probe task alive while the Keys screen is unmounted', async () => {
    __setIpcForTests(
      createMockIpc({ liveEvents: false, latency: 2, keyCount: 5 }),
    );
    const user = userEvent.setup();
    renderNavigationHarness();
    await waitFor(() => expect(rows().length).toBe(5));

    await user.click(screen.getByRole('button', { name: 'Probe all' }));
    await user.click(screen.getByRole('button', { name: 'Open dashboard' }));
    expect(screen.getByText('Dashboard placeholder')).toBeInTheDocument();

    await waitFor(
      () => {
        const value = screen.getByLabelText('Persistent probe progress');
        expect(value).not.toHaveTextContent('0/5');
        expect(value).not.toHaveTextContent('idle');
      },
      { timeout: 3000 },
    );

    await user.click(screen.getByRole('button', { name: 'Open keys' }));
    await waitFor(() =>
      expect(
        screen.getByRole('button', {
          name: /^Checking [1-4]\/5$/,
        }),
      ).toBeDisabled(),
    );

    await waitFor(
      () =>
        expect(screen.getByRole('button', { name: 'Probe all' })).toBeEnabled(),
      { timeout: 7000 },
    );
  });

  it('renders a row for each seeded key without a label column', async () => {
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));
    expect(screen.queryByText('main-01')).not.toBeInTheDocument();
    expect(screen.queryByText('add label…')).not.toBeInTheDocument();
    expect(screen.queryByText('Label')).not.toBeInTheDocument();
  });

  it('filters by search term against the label', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.type(screen.getByLabelText('Search keys'), 'trial');
    await waitFor(() => expect(rows().length).toBe(3));
    expect(screen.getByText('3 of 12')).toBeInTheDocument();
    expect(
      screen.getByRole('button', {
        name: 'Probe filtered (3)',
      }),
    ).toBeInTheDocument();
  });

  it('search is case-insensitive', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.type(screen.getByLabelText('Search keys'), 'MAIN-01');
    await waitFor(() => expect(rows().length).toBe(1));
  });

  it('shows an empty state when nothing matches', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.type(screen.getByLabelText('Search keys'), 'zzzznomatch');
    await waitFor(() =>
      expect(
        screen.getByText('No keys match this filter.'),
      ).toBeInTheDocument(),
    );
    expect(rows()).toHaveLength(0);
  });

  it('clears the search with the clear button', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.type(screen.getByLabelText('Search keys'), 'trial');
    await waitFor(() => expect(rows().length).toBe(3));

    await user.click(screen.getByLabelText('Clear search'));
    await waitFor(() => expect(rows().length).toBe(12));
  });

  it('filters by status', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.click(screen.getByLabelText('Filter by status'));
    await user.click(await screen.findByRole('option', { name: 'Cooling' }));

    await waitFor(() => expect(rows().length).toBe(3));
    expect(screen.getByText('3 of 12')).toBeInTheDocument();
  });

  it('filters and sorts by Claude availability', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.click(screen.getByLabelText('Filter by Claude status'));
    await user.click(
      await screen.findByRole('option', { name: 'Not checked' }),
    );

    await waitFor(() => expect(rows().length).toBeGreaterThan(0));
    for (const row of rows()) {
      expect(
        within(row as HTMLElement).getByLabelText('Claude: Not checked'),
      ).toBeInTheDocument();
    }

    await user.click(screen.getByLabelText('Filter by Claude status'));
    await user.click(
      await screen.findByRole('option', {
        name: 'All Claude states',
      }),
    );
    await user.click(screen.getByLabelText('Sort by'));
    await user.click(
      await screen.findByRole('option', {
        name: 'Claude availability',
      }),
    );

    await waitFor(() => {
      expect(
        within(rows()[0] as HTMLElement).getByLabelText('Claude: Available'),
      ).toBeInTheDocument();
    });
  });

  it('combines the status filter with the search term', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.click(screen.getByLabelText('Filter by status'));
    await user.click(await screen.findByRole('option', { name: 'Dead' }));
    await waitFor(() => expect(rows().length).toBe(2));

    await user.type(screen.getByLabelText('Search keys'), 'revoked');
    await waitFor(() => expect(rows().length).toBe(1));
  });

  it('selects a row and reveals the bulk action bar', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    const firstRow = rows()[0] as HTMLElement;
    await user.click(within(firstRow).getByRole('checkbox'));

    expect(await screen.findByText('1 selected')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /^Delete$/ }),
    ).toBeInTheDocument();
  });

  it('copies selected keys in their current table order', async () => {
    const ipc = createMockIpc({ liveEvents: false, latency: 0 });
    const keysCopy = vi.fn().mockResolvedValue(undefined);
    const keysCopyBulk = vi.fn().mockResolvedValue(undefined);
    __setIpcForTests({ ...ipc, keysCopy, keysCopyBulk });
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.click(
      within(rows()[0] as HTMLElement).getByRole('button', {
        name: 'Copy full key',
      }),
    );
    await user.click(
      within(rows()[2] as HTMLElement).getByRole('button', {
        name: 'Copy full key',
      }),
    );
    await waitFor(() => expect(keysCopy).toHaveBeenCalledTimes(2));
    const firstRowId = keysCopy.mock.calls[0]?.[0].id as string;
    const thirdRowId = keysCopy.mock.calls[1]?.[0].id as string;

    await user.click(within(rows()[2] as HTMLElement).getByRole('checkbox'));
    await user.click(within(rows()[0] as HTMLElement).getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Copy selected' }));

    await waitFor(() => {
      expect(keysCopyBulk).toHaveBeenCalledOnce();
      expect(keysCopyBulk).toHaveBeenCalledWith({
        ids: [firstRowId, thirdRowId],
      });
    });
  });

  it('select-all covers only the filtered rows', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.click(screen.getByLabelText('Filter by status'));
    await user.click(await screen.findByRole('option', { name: 'Cooling' }));
    await waitFor(() => expect(rows().length).toBe(3));

    await user.click(screen.getByLabelText('Select all keys on this page'));
    expect(await screen.findByText('3 selected')).toBeInTheDocument();
  });

  it('deletes the selected rows', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.click(within(rows()[0] as HTMLElement).getByRole('checkbox'));
    await screen.findByText('1 selected');
    await user.click(screen.getByRole('button', { name: /^Delete$/ }));

    await waitFor(() => expect(rows().length).toBe(11));
  });

  it('toggles a key between enabled and disabled from the row action', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.click(screen.getByLabelText('Filter by status'));
    await user.click(await screen.findByRole('option', { name: 'Disabled' }));
    await waitFor(() => expect(rows().length).toBe(2));

    // Enabling a disabled key removes it from the "disabled" filter.
    await user.click(
      within(rows()[0] as HTMLElement).getByLabelText('Enable key'),
    );
    await waitFor(() => expect(rows().length).toBe(1));
  });

  describe('at a realistic pool size', () => {
    beforeEach(() => {
      __setIpcForTests(
        createMockIpc({ liveEvents: false, latency: 0, keyCount: 500 }),
      );
    });

    it('windows the DOM instead of rendering all 500 rows', async () => {
      // The whole point of @tanstack/react-virtual. With only 12 seeded keys
      // and overscan 12 the virtualizer renders everything, so windowing is
      // not actually exercised until the pool is realistically large.
      renderScreen();

      await waitFor(() => expect(rows().length).toBeGreaterThan(0));
      expect(await screen.findByText('500 of 500')).toBeInTheDocument();

      // 800px viewport / 40px rows = 20 visible, plus overscan either side.
      const rendered = rows().length;
      expect(rendered).toBeGreaterThan(10);
      expect(rendered).toBeLessThan(60);
    });

    it('filters across the whole pool, not just the rendered window', async () => {
      const user = userEvent.setup();
      renderScreen();
      await waitFor(() => expect(rows().length).toBeGreaterThan(0));

      await user.click(screen.getByLabelText('Filter by status'));
      await user.click(await screen.findByRole('option', { name: 'Dead' }));

      const label = await screen.findByText(/^\d+ of 500$/);
      const matched = Number((label.textContent ?? '').split(' ')[0]);
      // Far more dead keys than could fit in one window, proving the filter
      // ran over all 500 rather than over what happened to be mounted.
      expect(matched).toBeGreaterThan(50);
      expect(rows().length).toBeLessThan(60);
    });
  });
});
