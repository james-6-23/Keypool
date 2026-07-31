import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from './App';
import { __setIpcForTests, createMockIpc } from '@/lib/ipc';
import { setLanguage } from '@/lib/i18n';

const SIDEBAR_COLLAPSED_STORAGE_KEY = 'keypool:sidebar-collapsed';

function renderApp() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>,
  );
}

describe('App sidebar', () => {
  beforeEach(async () => {
    localStorage.removeItem(SIDEBAR_COLLAPSED_STORAGE_KEY);
    setLanguage('en');

    const ipc = createMockIpc({ latency: 0, liveEvents: false });
    await ipc.settingsUpdate({ language: 'en' });
    __setIpcForTests(ipc);
  });

  afterEach(() => {
    localStorage.removeItem(SIDEBAR_COLLAPSED_STORAGE_KEY);
    __setIpcForTests(null);
  });

  it('shows proxy running state and port in the sidebar footer', async () => {
    renderApp();

    const status = await screen.findByTestId('sidebar-proxy-status');
    await waitFor(() => {
      expect(status).toHaveTextContent(/:\d+/);
    });
    // Mock IPC starts the proxy running on the default listen port.
    expect(status).toHaveTextContent(/Running|运行中/);
  });

  it('collapses and restores the sidebar with a persisted preference', async () => {
    const user = userEvent.setup();
    renderApp();

    await user.click(
      await screen.findByRole('button', { name: 'Collapse sidebar' }),
    );

    await waitFor(() => {
      expect(localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBe('true');
    });
    expect(
      await screen.findByRole('button', { name: 'Expand sidebar' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Dashboard' }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Expand sidebar' }));

    await waitFor(() => {
      expect(localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBe('false');
    });
  });

  it('opens the Keys screen when a Dashboard metric is selected', async () => {
    const user = userEvent.setup();
    renderApp();

    await user.click(
      await screen.findByRole('button', { name: 'View Pool active' }),
    );

    expect(
      await screen.findByRole('heading', { name: 'Keys' }),
    ).toBeInTheDocument();
  });

  it('switches provider pools from the expandable Keys navigation', async () => {
    const ipc = createMockIpc({
      latency: 0,
      liveEvents: false,
      keyCount: 1,
    });
    await ipc.settingsUpdate({ language: 'en' });
    await ipc.keysAddBulk({
      raw: `sk-${'d'.repeat(32)}`,
      provider: 'deepSeek',
    });
    __setIpcForTests(ipc);
    const user = userEvent.setup();

    renderApp();

    const keysNavigation = await screen.findByRole('button', { name: 'Keys' });
    expect(keysNavigation).toHaveAttribute('aria-expanded', 'true');
    expect(
      screen.queryByRole('button', { name: 'All keys' }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'DeepSeek' }));

    const main = screen.getByRole('main');
    expect(
      await within(main).findByRole('heading', { name: 'Keys' }),
    ).toBeInTheDocument();
    expect(await within(main).findByText('1 of 1')).toBeInTheDocument();
    expect(
      within(main).queryByLabelText('Filter by key provider'),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'DeepSeek' })).toHaveAttribute(
      'aria-current',
      'page',
    );

    await user.click(keysNavigation);
    expect(
      screen.queryByRole('button', { name: 'DeepSeek' }),
    ).not.toBeInTheDocument();
  });
});
