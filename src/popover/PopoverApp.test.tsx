import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PopoverApp } from './PopoverApp';
import { buildClientEnvSnippet } from './PopoverQuickActions';
import { __setIpcForTests, type IpcApi } from '@/lib/ipc';
import { createMockIpc } from '@/lib/ipc/mock';
import { setLanguage } from '@/lib/i18n';

function renderPopover() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <PopoverApp />
    </QueryClientProvider>,
  );
}

describe('Menu Bar Popover', () => {
  let ipc: IpcApi;

  beforeEach(async () => {
    setLanguage('en');
    ipc = createMockIpc({ latency: 0, liveEvents: false });
    await ipc.settingsUpdate({ language: 'en', proxyApiKey: 'sk-kp-test123' });
    __setIpcForTests(ipc);
  });

  afterEach(() => {
    __setIpcForTests(null);
    vi.restoreAllMocks();
  });

  it('renders proxy status, dual provider cards, and 24h activity metrics', async () => {
    renderPopover();

    expect(await screen.findByText('127.0.0.1:3100')).toBeInTheDocument();
    expect(
      await screen.findByText('OpenRouter', { selector: 'span' }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText('DeepSeek', { selector: 'span' }),
    ).toBeInTheDocument();
    expect(screen.getByText('24h Reqs')).toBeInTheDocument();
    expect(screen.getByText('Recent activity')).toBeInTheDocument();
  });

  it('toggles the proxy server via the header switch', async () => {
    const user = userEvent.setup();
    const stopSpy = vi.spyOn(ipc, 'serverStop');
    const startSpy = vi.spyOn(ipc, 'serverStart');
    renderPopover();

    const toggle = await screen.findByRole('switch', {
      name: 'Stop local proxy',
    });
    await user.click(toggle);
    await waitFor(() => expect(stopSpy).toHaveBeenCalledTimes(1));

    const restartToggle = await screen.findByRole('switch', {
      name: 'Start local proxy',
    });
    await user.click(restartToggle);
    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(1));
  });

  it('opens the main window filtered to the clicked provider pool', async () => {
    const user = userEvent.setup();
    const openSpy = vi.spyOn(ipc, 'windowOpenMain');
    renderPopover();

    const deepSeekCard = (
      await screen.findByText('DeepSeek', { selector: 'span' })
    ).closest('button');
    expect(deepSeekCard).not.toBeNull();
    await user.click(deepSeekCard!);

    expect(openSpy).toHaveBeenCalledWith({
      screen: 'keys',
      provider: 'deepSeek',
    });
  });

  it('hides on Escape and quits gracefully via footer button', async () => {
    const user = userEvent.setup();
    const hideSpy = vi.spyOn(ipc, 'windowHidePopover');
    const quitSpy = vi.spyOn(ipc, 'appQuit');
    renderPopover();

    await screen.findByText('Keypool');
    await user.keyboard('{Escape}');
    expect(hideSpy).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Quit' }));
    expect(quitSpy).toHaveBeenCalledTimes(1);
  });

  it('builds accurate client env snippets for OpenRouter and DeepSeek', () => {
    expect(
      buildClientEnvSnippet('openRouter', 'claude', 3100, 'sk-kp-abc'),
    ).toBe(
      [
        'export ANTHROPIC_BASE_URL="http://127.0.0.1:3100"',
        'export ANTHROPIC_AUTH_TOKEN="sk-kp-abc"',
        'export ANTHROPIC_API_KEY=""',
      ].join('\n'),
    );

    expect(buildClientEnvSnippet('deepSeek', 'openai', 3200, '')).toBe(
      [
        'export OPENAI_BASE_URL="http://127.0.0.1:3200/deepseek/v1"',
        'export OPENAI_API_KEY="dummy"',
      ].join('\n'),
    );

    expect(
      buildClientEnvSnippet('custom:my-relay', 'openai', 3100, 'sk-kp-abc'),
    ).toBe(
      [
        'export OPENAI_BASE_URL="http://127.0.0.1:3100/p/my-relay/v1"',
        'export OPENAI_API_KEY="sk-kp-abc"',
      ].join('\n'),
    );

    expect(
      buildClientEnvSnippet('custom:my-relay', 'claude', 3100, 'sk-kp-abc'),
    ).toBe(
      [
        'export ANTHROPIC_BASE_URL="http://127.0.0.1:3100/p/my-relay"',
        'export ANTHROPIC_AUTH_TOKEN="sk-kp-abc"',
        'export ANTHROPIC_API_KEY=""',
      ].join('\n'),
    );
  });

  it('renders custom pool cards with brand icons and navigates to the clicked custom pool', async () => {
    const user = userEvent.setup();
    await ipc.poolsCreate({
      slug: 'new-api',
      displayName: 'New API Relay',
      baseUrl: 'https://relay.example.com',
      protocolPreset: 'dualRelay',
    });
    await ipc.poolsCreate({
      slug: 'anthropic',
      displayName: 'Anthropic',
      baseUrl: 'https://api.anthropic.com',
      protocolPreset: 'anthropicCompatible',
    });
    const openSpy = vi.spyOn(ipc, 'windowOpenMain');
    renderPopover();

    const customCard = (
      await screen.findByText('New API Relay', { selector: 'span' })
    ).closest('button');
    expect(customCard).not.toBeNull();
    expect(
      customCard!.querySelector('[data-pool-icon="newapi"]'),
    ).not.toBeNull();

    const anthropicCard = (
      await screen.findByText('Anthropic', { selector: 'span' })
    ).closest('button');
    expect(anthropicCard).not.toBeNull();
    expect(
      anthropicCard!.querySelector('[data-pool-icon="claude"]'),
    ).not.toBeNull();
    expect(anthropicCard!.querySelector('svg.lucide-server')).toBeNull();

    await user.click(customCard!);

    expect(openSpy).toHaveBeenCalledWith({
      screen: 'keys',
      provider: 'custom:new-api',
    });
  });

  it('renders clipboard quick-test banner when clipboard contains an endpoint and opens Lab on click', async () => {
    const clipIpc = createMockIpc({
      latency: 0,
      liveEvents: false,
      mockClipboardText:
        'https://jojocode.com/v1\nsk-z8kGcmFwTESTmockKEY0000000000000000000000hmlc',
    });
    await clipIpc.settingsUpdate({ language: 'en' });
    __setIpcForTests(clipIpc);
    const openSpy = vi.spyOn(clipIpc, 'windowOpenMain');
    const user = userEvent.setup();

    renderPopover();

    const banner = await screen.findByRole('button', {
      name: /Quick test clipboard · jojocode\.com/i,
    });
    await user.click(banner);

    expect(openSpy).toHaveBeenCalledWith({
      screen: 'lab',
      action: 'consumeClipboard',
    });

    await user.click(screen.getByRole('button', { name: 'Lab' }));
    expect(openSpy).toHaveBeenCalledWith({ screen: 'lab' });
  });
});
