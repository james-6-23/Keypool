import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMockIpc, __setIpcForTests, type IpcApi } from '@/lib/ipc';
import { setLanguage } from '@/lib/i18n';
import { SettingsScreen } from './SettingsScreen';

function renderScreen() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <SettingsScreen />
    </QueryClientProvider>,
  );
}

describe('SettingsScreen', () => {
  let ipc: IpcApi;

  beforeEach(() => {
    setLanguage('en');
    ipc = createMockIpc({ liveEvents: false, latency: 0 });
    __setIpcForTests(ipc);
  });

  afterEach(() => {
    __setIpcForTests(null);
  });

  it('filters the OpenRouter catalogue to selectable Claude models', async () => {
    const user = userEvent.setup();
    renderScreen();

    const trigger = await screen.findByLabelText('Claude probe model');
    await screen.findByText('Found 3 Claude models');
    await waitFor(() => expect(trigger).toHaveTextContent('Claude Haiku 4.5'));
    await user.click(trigger);

    const optionText = screen
      .getAllByRole('option')
      .map((option) => option.textContent);
    expect(optionText.some((text) => text?.includes('Claude Sonnet 4'))).toBe(
      true,
    );
    expect(optionText.some((text) => text?.includes('GPT-4o'))).toBe(false);
    expect(optionText.some((text) => text?.includes('(Batch)'))).toBe(false);

    await user.click(
      screen.getByRole('option', {
        name: /Claude Sonnet 4.*anthropic\/claude-sonnet-4/,
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(async () => {
      expect((await ipc.settingsGet()).claudeProbeModel).toBe(
        'anthropic/claude-sonnet-4',
      );
    });
  });
});
