import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __setIpcForTests, type IpcApi } from '@/lib/ipc';
import { createMockIpc } from '@/lib/ipc/mock';
import { setLanguage } from '@/lib/i18n';
import { WorkbenchProvider } from '@/stores/workbenchStore';
import { SettingsScreen } from './SettingsScreen';

function renderSettings() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <WorkbenchProvider>
          <SettingsScreen />
        </WorkbenchProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe('SettingsScreen', () => {
  let ipc: IpcApi;

  beforeEach(async () => {
    setLanguage('en');
    ipc = createMockIpc({ liveEvents: false, latency: 0 });
    await ipc.settingsUpdate({ language: 'en' });
    __setIpcForTests(ipc);
  });

  afterEach(() => {
    __setIpcForTests(null);
  });

  it('switches segmented sections and saves hot-applied settings', async () => {
    const user = userEvent.setup();
    renderSettings();

    const input = await screen.findByLabelText(/Proxy access key/i);
    expect(input).toHaveAttribute('type', 'password');
    await user.type(input, 'sk-kp-0123456789abcdef');

    await user.click(screen.getByRole('button', { name: 'Show access key' }));
    expect(input).toHaveAttribute('type', 'text');

    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(async () => {
      expect((await ipc.settingsGet()).proxyApiKey).toBe(
        'sk-kp-0123456789abcdef',
      );
    });
  });

  it('switches to Health & credits tab and updates Claude probe model', async () => {
    const user = userEvent.setup();
    renderSettings();

    const healthTab = await screen.findByRole('tab', {
      name: /Health|credits/i,
    });
    await user.click(healthTab);

    const modelInput = await screen.findByLabelText(/Claude probe model/i);
    await user.clear(modelInput);
    await user.type(modelInput, 'anthropic/claude-sonnet-4');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(async () => {
      expect((await ipc.settingsGet()).claudeProbeModel).toBe(
        'anthropic/claude-sonnet-4',
      );
    });
  });
});
