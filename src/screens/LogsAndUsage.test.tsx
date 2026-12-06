import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __setIpcForTests } from '@/lib/ipc';
import { createMockIpc } from '@/lib/ipc/mock';
import { setLanguage } from '@/lib/i18n';
import { WorkbenchProvider } from '@/stores/workbenchStore';
import { LogsScreen } from './LogsScreen';
import { UsageScreen } from './UsageScreen';

function renderWithProviders(ui: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <WorkbenchProvider>{ui}</WorkbenchProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe('LogsScreen & UsageScreen', () => {
  beforeEach(async () => {
    setLanguage('en');
    const ipc = createMockIpc({
      latency: 0,
      liveEvents: false,
      keyCount: 4,
      logCount: 15,
    });
    await ipc.settingsUpdate({ language: 'en' });
    __setIpcForTests(ipc);
  });

  afterEach(() => {
    __setIpcForTests(null);
  });

  it('renders LogsScreen with search box and request rows', async () => {
    renderWithProviders(<LogsScreen />);

    expect(
      await screen.findByPlaceholderText(/Search model, error text/i),
    ).toBeInTheDocument();
    expect(await screen.findByText('15 requests')).toBeInTheDocument();
  });

  it('renders UsageScreen with real token KPI and breakdowns', async () => {
    renderWithProviders(<UsageScreen />);

    expect(await screen.findByText('Tokens')).toBeInTheDocument();
    expect(screen.getByText('Requests')).toBeInTheDocument();
    expect(screen.getByText('Error rate')).toBeInTheDocument();
  });
});
