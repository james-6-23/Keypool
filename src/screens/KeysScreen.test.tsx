import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TopBar } from '@/components/layout/TopBar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { KeyCreditRefreshTaskProvider } from '@/hooks/useKeyCreditRefreshTask';
import { KeyProbeTaskProvider } from '@/hooks/useKeyProbeTask';
import { __setIpcForTests, type IpcApi } from '@/lib/ipc';
import { createMockIpc } from '@/lib/ipc/mock';
import { setLanguage } from '@/lib/i18n';
import { WorkbenchProvider } from '@/stores/workbenchStore';
import { KeysScreen } from './KeysScreen';

function renderKeys() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <WorkbenchProvider>
          <KeyProbeTaskProvider>
            <KeyCreditRefreshTaskProvider>
              {/* The pool switcher and its "+" live in the TopBar. */}
              <TopBar />
              <KeysScreen />
            </KeyCreditRefreshTaskProvider>
          </KeyProbeTaskProvider>
        </WorkbenchProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe('KeysScreen', () => {
  let ipc: IpcApi;

  beforeEach(async () => {
    setLanguage('en');
    ipc = createMockIpc({
      latency: 0,
      liveEvents: false,
      keyCount: 5,
    });
    await ipc.settingsUpdate({ language: 'en' });
    __setIpcForTests(ipc);
  });

  afterEach(() => {
    __setIpcForTests(null);
  });

  it('supports clickable sortable column headers with aria-sort', async () => {
    const user = userEvent.setup();
    renderKeys();

    const statusHeaderBtn = await screen.findByRole('button', {
      name: 'Status',
    });
    await user.click(statusHeaderBtn);

    const statusColHeader = statusHeaderBtn.closest('[role="columnheader"]');
    expect(statusColHeader).toHaveAttribute('aria-sort', 'ascending');

    await user.click(statusHeaderBtn);
    expect(statusColHeader).toHaveAttribute('aria-sort', 'descending');
  });

  it('requires explicit confirmation before deleting a key', async () => {
    const user = userEvent.setup();
    renderKeys();

    // Row delete lives in the row's "More actions" menu.
    const openRowDelete = async () => {
      const moreButtons = await screen.findAllByRole('button', {
        name: 'More actions',
      });
      await user.click(moreButtons[0]!);
      await user.click(
        await screen.findByRole('menuitem', { name: 'Delete' }),
      );
    };
    const beforeCount = (await ipc.keysList()).length;

    await openRowDelete();

    expect(
      await screen.findByText('Delete keys permanently?'),
    ).toBeInTheDocument();
    // Key must not be deleted until confirmed.
    expect((await ipc.keysList()).length).toBe(beforeCount);

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect((await ipc.keysList()).length).toBe(beforeCount);

    // Re-open and confirm deletion.
    await openRowDelete();
    const confirmButtons = screen.getAllByRole('button', { name: 'Delete' });
    await user.click(confirmButtons[confirmButtons.length - 1]!);

    await waitFor(async () => {
      expect((await ipc.keysList()).length).toBe(beforeCount - 1);
    });
  });

  it('filters keys live via search input', async () => {
    const user = userEvent.setup();
    const keys = await ipc.keysList();
    await ipc.keysSetLabel({ id: keys[0]!.id, label: 'Primary Production' });

    renderKeys();

    const search = await screen.findByPlaceholderText(/Search/i);
    await user.type(search, 'Primary Production');

    expect(await screen.findByText('Primary Production')).toBeInTheDocument();
    expect(screen.getByText(/1 \/ 5/)).toBeInTheDocument();
  });

  it('creates, edits, and deletes a custom pool with cascade warning confirmation', async () => {
    const user = userEvent.setup();
    renderKeys();

    // Open "+ New Custom Pool" dialog from dynamic pool tab bar
    const newPoolBtn = await screen.findByRole('button', {
      name: /New Custom Pool/i,
    });
    await user.click(newPoolBtn);

    const nameInput = await screen.findByLabelText(/Display Name/i);
    await user.type(nameInput, 'Local Ollama');

    // Slug auto-populates and live route preview updates to /p/local-ollama/v1
    const slugInput = screen.getByLabelText(/Route Slug/i);
    expect(slugInput).toHaveValue('local-ollama');
    expect(
      screen.getAllByText(/http:\/\/127\.0\.0\.1:3100\/p\/local-ollama\/v1/)
        .length,
    ).toBeGreaterThan(0);

    const baseUrlInput = screen.getByLabelText(/Upstream Base URL/i);
    await user.type(baseUrlInput, 'http://127.0.0.1:11434');

    await user.click(screen.getByRole('button', { name: /Create Pool/i }));

    // Pool is created and selected automatically in the tab bar & info strip
    await waitFor(async () => {
      expect((await ipc.poolsList()).map((p) => p.slug)).toEqual([
        'local-ollama',
      ]);
    });
    expect(await screen.findByText('/p/local-ollama/v1')).toBeInTheDocument();

    // Add a key to this custom pool to verify cascade count in ConfirmDialog
    await ipc.keysAddBulk({ raw: 'ollama', provider: 'custom:local-ollama' });

    // Edit the custom pool
    await user.click(screen.getByRole('button', { name: /Edit Pool/i }));
    const editNameInput = await screen.findByLabelText(/Display Name/i);
    await user.clear(editNameInput);
    await user.type(editNameInput, 'Ollama Updated');
    expect(screen.getByLabelText(/Route Slug/i)).toBeDisabled();
    await user.click(screen.getByRole('button', { name: /^Save$/i }));

    await waitFor(async () => {
      expect((await ipc.poolsList())[0]?.displayName).toBe('Ollama Updated');
    });

    // Delete the custom pool — ConfirmDialog warns about cascade key deletion while preserving logs
    await user.click(screen.getByRole('button', { name: /Delete Pool/i }));
    expect(
      await screen.findByText(/Delete custom pool "Ollama Updated"\?/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/cascade-delete.*Historical request logs will be preserved/i),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: /Delete Pool & Keys/i }),
    );
    await waitFor(async () => {
      expect(await ipc.poolsList()).toHaveLength(0);
    });
    expect(
      (await ipc.keysList()).some((k) => k.provider === 'custom:local-ollama'),
    ).toBe(false);
  });

  it('creates pools via one-click channel presets and auto-deduplicates colliding slugs', async () => {
    const user = userEvent.setup();
    renderKeys();

    // First OpenAI pool via preset
    await user.click(
      await screen.findByRole('button', { name: /New Custom Pool/i }),
    );
    await user.click(await screen.findByRole('button', { name: /^OpenAI$/i }));
    expect(screen.getByLabelText(/Route Slug/i)).toHaveValue('openai');
    await user.click(screen.getByRole('button', { name: /Create Pool/i }));

    await waitFor(async () => {
      expect((await ipc.poolsList()).map((p) => p.slug)).toEqual(['openai']);
    });

    // Second OpenAI pool via preset auto-deduplicates to openai-2
    await user.click(
      await screen.findByRole('button', { name: /New Custom Pool/i }),
    );
    await user.click(await screen.findByRole('button', { name: /^OpenAI$/i }));
    expect(screen.getByLabelText(/Route Slug/i)).toHaveValue('openai-2');
    await user.click(screen.getByRole('button', { name: /Create Pool/i }));

    await waitFor(async () => {
      expect((await ipc.poolsList()).map((p) => p.slug)).toEqual([
        'openai',
        'openai-2',
      ]);
    });
  });

  it('renders real vendor brand icons for custom pools in the tab bar and falls back to Server only for unknown relays', async () => {
    await ipc.poolsCreate({
      slug: 'anthropic',
      displayName: 'Anthropic',
      baseUrl: 'https://api.anthropic.com',
      protocolPreset: 'anthropicCompatible',
    });
    await ipc.poolsCreate({
      slug: 'openai-2',
      displayName: 'OpenAI Work',
      baseUrl: 'https://api.openai.com',
      protocolPreset: 'openAiCompatible',
    });
    await ipc.poolsCreate({
      slug: 'local-llm',
      displayName: 'Local LLM',
      baseUrl: 'http://127.0.0.1:11434',
      protocolPreset: 'openAiCompatible',
    });
    await ipc.poolsCreate({
      slug: 'mystery-relay',
      displayName: 'Mystery Relay',
      baseUrl: 'https://relay.example.com',
      protocolPreset: 'dualRelay',
    });

    const user = userEvent.setup();
    renderKeys();

    const anthropicTab = await screen.findByRole('tab', { name: /Anthropic/i });
    expect(
      anthropicTab.querySelector('[data-pool-icon="claude"]'),
    ).not.toBeNull();
    expect(anthropicTab.querySelector('svg.lucide-server')).toBeNull();

    const openaiTab = screen.getByRole('tab', { name: /OpenAI Work/i });
    expect(openaiTab.querySelector('[data-pool-icon="openai"]')).not.toBeNull();
    expect(openaiTab.querySelector('svg.lucide-server')).toBeNull();

    const ollamaTab = screen.getByRole('tab', { name: /Local LLM/i });
    expect(ollamaTab.querySelector('[data-pool-icon="ollama"]')).not.toBeNull();
    expect(ollamaTab.querySelector('svg.lucide-server')).toBeNull();

    const mysteryTab = screen.getByRole('tab', { name: /Mystery Relay/i });
    expect(
      mysteryTab.querySelector('[data-pool-icon="generic"]'),
    ).not.toBeNull();
    expect(mysteryTab.querySelector('svg.lucide-server')).not.toBeNull();

    // Selecting the Anthropic tab also renders the Claude brand icon in the summary bar
    await user.click(anthropicTab);
    expect(await screen.findByText('/p/anthropic/v1')).toBeInTheDocument();
    const summaryStrip = screen.getByText('/p/anthropic/v1').parentElement!;
    expect(
      summaryStrip.querySelector('[data-pool-icon="claude"]'),
    ).not.toBeNull();
    expect(summaryStrip.querySelector('svg.lucide-server')).toBeNull();
  });
});
