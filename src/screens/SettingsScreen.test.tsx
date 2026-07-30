import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  let originalClipboard: PropertyDescriptor | undefined;

  beforeEach(() => {
    setLanguage('en');
    ipc = createMockIpc({ liveEvents: false, latency: 0 });
    __setIpcForTests(ipc);
    originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  });

  afterEach(() => {
    __setIpcForTests(null);
    if (originalClipboard === undefined) {
      Reflect.deleteProperty(navigator, 'clipboard');
    } else {
      Object.defineProperty(navigator, 'clipboard', originalClipboard);
    }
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

  it('groups controls by the decision the operator is making', async () => {
    renderScreen();

    expect(
      await screen.findByRole('heading', { name: 'Connection & access' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Routing & retries' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Health & credits' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Desktop experience' }),
    ).toBeInTheDocument();
  });

  it('configures, hides, and reveals the local proxy access key', async () => {
    const user = userEvent.setup();
    renderScreen();

    const input = await screen.findByLabelText('Proxy access key');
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

  it('persists the menu-bar-only Dock preference', async () => {
    const user = userEvent.setup();
    renderScreen();

    const toggle = await screen.findByRole('switch', {
      name: 'Show only in the menu bar after closing',
    });
    expect(toggle).toHaveAttribute('data-state', 'unchecked');
    await user.click(toggle);
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(async () => {
      expect((await ipc.settingsGet()).hideDockIcon).toBe(true);
    });
  });

  it('copies the current proxy access key and disables copy when it is blank', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    renderScreen();

    const copy = await screen.findByRole('button', {
      name: 'Copy access key',
    });
    expect(copy).toBeDisabled();

    const input = screen.getByLabelText('Proxy access key');
    await user.type(input, 'sk-kp-0123456789abcdef');
    expect(copy).toBeEnabled();

    await user.click(copy);
    expect(writeText).toHaveBeenCalledWith('sk-kp-0123456789abcdef');
  });
});
