import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __setIpcForTests } from '@/lib/ipc';
import { createMockIpc } from '@/lib/ipc/mock';
import { setLanguage } from '@/lib/i18n';
import { LiveFeedProvider } from '@/stores/LiveFeedProvider';
import { WorkbenchProvider } from '@/stores/workbenchStore';
import { DashboardScreen } from './DashboardScreen';

function renderDashboard() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <WorkbenchProvider>
          <LiveFeedProvider>
            <DashboardScreen />
          </LiveFeedProvider>
        </WorkbenchProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe('DashboardScreen', () => {
  beforeEach(async () => {
    setLanguage('en');
    const ipc = createMockIpc({
      latency: 0,
      liveEvents: false,
      keyCount: 4,
    });
    await ipc.settingsUpdate({ language: 'en' });
    await ipc.keysAddBulk({
      raw: `sk-${'a'.repeat(32)}`,
      provider: 'deepSeek',
    });
    __setIpcForTests(ipc);
  });

  afterEach(() => {
    __setIpcForTests(null);
  });

  it('renders isolated OpenRouter and DeepSeek pool cards in All scope', async () => {
    renderDashboard();

    expect((await screen.findAllByText('OpenRouter')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('DeepSeek').length).toBeGreaterThan(0);
    expect(
      screen.getAllByText(/http:\/\/127\.0\.0\.1:3100/).length,
    ).toBeGreaterThan(0);
  });

  it('shows quick client connection snippets for Claude Code and OpenAI', async () => {
    renderDashboard();

    expect(
      await screen.findByText(/export ANTHROPIC_BASE_URL="http:\/\/127\.0\.0\.1:3100"/),
    ).toBeInTheDocument();
  });
});
