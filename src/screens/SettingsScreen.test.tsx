import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __setIpcForTests, type IpcApi } from '@/lib/ipc';
import { createMockIpc } from '@/lib/ipc/mock';
import { setLanguage } from '@/lib/i18n';
import { getUiPreferences, resetUiPreferences } from '@/lib/preferences';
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
    resetUiPreferences();
    ipc = createMockIpc({ liveEvents: false, latency: 0 });
    await ipc.settingsUpdate({ language: 'en' });
    __setIpcForTests(ipc);
  });

  afterEach(() => {
    __setIpcForTests(null);
    resetUiPreferences();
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

  it('switches to Health & credits tab and updates both Claude and OpenRouter general probe models', async () => {
    const user = userEvent.setup();
    renderSettings();

    const healthTab = await screen.findByRole('tab', {
      name: /Health|credits/i,
    });
    await user.click(healthTab);

    const claudeInput = await screen.findByLabelText(/Claude probe model/i);
    await user.clear(claudeInput);
    await user.type(claudeInput, 'anthropic/claude-sonnet-4');

    const generalInput = await screen.findByLabelText(
      /OpenRouter general probe model/i,
    );
    await user.clear(generalInput);
    await user.type(generalInput, 'google/gemini-2.5-flash');

    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(async () => {
      const saved = await ipc.settingsGet();
      expect(saved.claudeProbeModel).toBe('anthropic/claude-sonnet-4');
      expect(saved.openrouterProbeModel).toBe('google/gemini-2.5-flash');
    });
  });

  it('exposes Endpoint Lab defaults in its own dedicated settings tab', async () => {
    const user = userEvent.setup();
    renderSettings();

    const labTab = await screen.findByRole('tab', {
      name: /Endpoint Lab/i,
    });
    await user.click(labTab);

    expect(
      await screen.findByRole('heading', { name: /Endpoint Lab Defaults/i }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '8' }));
    expect(getUiPreferences().defaultLabConcurrency).toBe(8);
  });

  it('applies routing presets and persists instant-apply UI preferences', async () => {
    const user = userEvent.setup();
    renderSettings();

    // Switch to Routing & retries and apply Resilience First preset
    await user.click(await screen.findByRole('tab', { name: /Routing/i }));
    await user.click(screen.getByRole('button', { name: /Resilience First/i }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(async () => {
      const saved = await ipc.settingsGet();
      expect(saved.retryMax).toBe(5);
      expect(saved.cooldownRateLimitSecs).toBe(90);
    });

    // Switch to Desktop & appearance and change reveal timeout & density
    await user.click(screen.getByRole('tab', { name: /Desktop/i }));
    await user.click(screen.getByRole('button', { name: '30s' }));
    await user.click(screen.getByRole('button', { name: 'Comfortable' }));

    expect(getUiPreferences().keyRevealDurationSecs).toBe(30);
    expect(getUiPreferences().keysTableDensity).toBe('comfortable');

    // Switch to Data & shortcuts and reset UI preferences
    await user.click(screen.getByRole('tab', { name: /Data/i }));
    const resetButtons = screen.getAllByRole('button', { name: /^Reset$/i });
    await user.click(resetButtons[0]!);
    expect(getUiPreferences().keyRevealDurationSecs).toBe(10);
    expect(getUiPreferences().keysTableDensity).toBe('compact');
  });
});
