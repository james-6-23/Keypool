import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __setIpcForTests, createMockIpc, type ApiKey } from '@/lib/ipc';
import { setLanguage } from '@/lib/i18n';
import { DashboardScreen } from './DashboardScreen';

function renderScreen(
  props: React.ComponentProps<typeof DashboardScreen> = {},
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <DashboardScreen {...props} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe('DashboardScreen key metrics', () => {
  beforeEach(() => {
    setLanguage('en');
  });

  afterEach(() => {
    __setIpcForTests(null);
  });

  it('uses one key snapshot and separates pool, Claude, and routing counts', async () => {
    const ipc = createMockIpc({
      liveEvents: false,
      latency: 0,
      keyCount: 5,
      logCount: 0,
    });
    const seeded = await ipc.keysList();
    const seedAt = (index: number): ApiKey => {
      const key = seeded[index];
      if (key === undefined) throw new Error(`missing mock key ${index}`);
      return key;
    };
    const probeModel = 'anthropic/claude-haiku-4.5';
    const checkedAt = '2026-07-30T08:00:00.000Z';
    const keys: ApiKey[] = [
      {
        ...seedAt(0),
        status: 'active',
        creditsRemaining: 6,
        claudeUsable: true,
        claudeCheckedAt: checkedAt,
        claudeModel: probeModel,
      },
      {
        ...seedAt(1),
        status: 'active',
        creditsRemaining: 5,
        claudeUsable: true,
        claudeCheckedAt: checkedAt,
        claudeModel: probeModel,
      },
      {
        ...seedAt(2),
        status: 'active',
        creditsRemaining: 100,
        claudeUsable: false,
        claudeCheckedAt: checkedAt,
        claudeModel: probeModel,
      },
      {
        ...seedAt(3),
        status: 'disabled',
        creditsRemaining: 100,
        claudeUsable: true,
        claudeCheckedAt: checkedAt,
        claudeModel: probeModel,
      },
      {
        ...seedAt(4),
        status: 'active',
        creditsRemaining: 100,
        claudeUsable: true,
        claudeCheckedAt: checkedAt,
        claudeModel: 'anthropic/claude-sonnet-4',
      },
    ];
    const originalSettingsGet = ipc.settingsGet.bind(ipc);
    const originalServerStatus = ipc.serverStatus.bind(ipc);

    __setIpcForTests({
      ...ipc,
      keysList: async () => keys,
      settingsGet: async () => ({
        ...(await originalSettingsGet()),
        claudeProbeModel: probeModel,
      }),
      // Deliberately stale and wrong: no displayed key metric may use this
      // independently-polled snapshot.
      serverStatus: async () => ({
        ...(await originalServerStatus()),
        totalKeys: 999,
        activeKeys: 999,
      }),
    });

    renderScreen();

    await waitFor(() => {
      expect(
        within(screen.getByTestId('dashboard-metric-total')).getByText('5'),
      ).toBeInTheDocument();
      expect(
        within(screen.getByTestId('dashboard-metric-active')).getByText('4'),
      ).toBeInTheDocument();
      expect(
        within(
          screen.getByTestId('dashboard-metric-claude-available'),
        ).getByText('3'),
      ).toBeInTheDocument();
      expect(
        within(
          screen.getByTestId('dashboard-metric-claude-routable'),
        ).getByText('1'),
      ).toBeInTheDocument();
      expect(
        within(screen.getByTestId('dashboard-metric-disabled')).getByText('1'),
      ).toBeInTheDocument();
    });

    expect(screen.queryByText('999')).not.toBeInTheDocument();
  });

  it('does not ask a DeepSeek-only pool to run the OpenRouter Claude check', async () => {
    const ipc = createMockIpc({
      liveEvents: false,
      latency: 0,
      keyCount: 1,
      logCount: 0,
    });
    const [seeded] = await ipc.keysList();
    if (seeded === undefined) throw new Error('missing mock key');
    const deepSeekKey: ApiKey = {
      ...seeded,
      provider: 'deepSeek',
      status: 'active',
      creditsError: null,
      claudeUsable: null,
      claudeError: null,
      claudeCheckedAt: null,
      claudeModel: null,
    };
    __setIpcForTests({
      ...ipc,
      keysList: async () => [deepSeekKey],
    });

    renderScreen();

    await waitFor(() =>
      expect(
        within(screen.getByTestId('dashboard-metric-total')).getByText('1'),
      ).toBeInTheDocument(),
    );
    expect(
      screen.queryByText('No verified Claude key is available'),
    ).not.toBeInTheDocument();
  });

  it('turns metrics and the client guide into actionable navigation', async () => {
    const ipc = createMockIpc({ liveEvents: false, latency: 0 });
    __setIpcForTests(ipc);
    const onOpenKeys = vi.fn();
    const onOpenSettings = vi.fn();
    const user = userEvent.setup();

    renderScreen({ onOpenKeys, onOpenSettings });

    await user.click(
      await screen.findByRole('button', { name: 'View Pool active' }),
    );
    expect(onOpenKeys).toHaveBeenCalledWith('active');

    await user.click(screen.getByRole('button', { name: 'Manage access key' }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('client-connection-guide')).toHaveTextContent(
      'Claude Code',
    );
  });

  it('opens the import flow directly when the pool is empty', async () => {
    const ipc = createMockIpc({
      keyCount: 1,
      logCount: 0,
      liveEvents: false,
      latency: 0,
    });
    __setIpcForTests({ ...ipc, keysList: async () => [] });
    const onOpenImport = vi.fn();
    const user = userEvent.setup();

    renderScreen({ onOpenImport });

    await user.click(
      await screen.findByRole('button', { name: 'Go to import' }),
    );
    expect(onOpenImport).toHaveBeenCalledTimes(1);
  });
});
