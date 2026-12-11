import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  allocateUniquePoolSlug,
  resolveActivePresetId,
} from '@/lib/customPoolPresets';
import { __setIpcForTests, type CustomPool, type IpcApi } from '@/lib/ipc';
import { createMockIpc } from '@/lib/ipc/mock';
import { setLanguage } from '@/lib/i18n';
import enLocale from '@/locales/en.json';
import zhLocale from '@/locales/zh-CN.json';
import {
  CustomPoolDialog,
  type CustomPoolDialogProps,
} from './CustomPoolDialog';

function renderDialog(props: Partial<CustomPoolDialogProps> = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const onOpenChange = props.onOpenChange ?? vi.fn();
  const result = render(
    <QueryClientProvider client={client}>
      <CustomPoolDialog
        open={props.open ?? true}
        onOpenChange={onOpenChange}
        editingPool={props.editingPool}
        promoteContext={props.promoteContext}
        existingSlugs={props.existingSlugs}
        onSaved={props.onSaved}
        onPromoted={props.onPromoted}
      />
    </QueryClientProvider>,
  );
  return { ...result, onOpenChange };
}

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v as Record<string, unknown>, full));
    } else {
      keys.push(full);
    }
  }
  return keys.sort();
}

describe('customPoolPresets helpers', () => {
  it('allocates the base slug when unused and increments suffix on collisions', () => {
    expect(allocateUniquePoolSlug('openai', [])).toBe('openai');
    expect(allocateUniquePoolSlug('openai', ['openai'])).toBe('openai-2');
    expect(allocateUniquePoolSlug('openai', ['openai', 'openai-2'])).toBe(
      'openai-3',
    );
    expect(allocateUniquePoolSlug('openai', ['OpenAI'])).toBe('openai-2');
    expect(allocateUniquePoolSlug('openai', ['openai', 'openai-3'])).toBe(
      'openai-2',
    );
  });

  it('keeps deduplicated slugs within the 32-character limit', () => {
    const maxSlug = 'a'.repeat(32);
    const next = allocateUniquePoolSlug(maxSlug, [maxSlug]);
    expect(next).toBe(`${'a'.repeat(30)}-2`);
    expect(next.length).toBeLessThanOrEqual(32);
  });

  it('tracks active preset highlight and falls back to custom on divergence', () => {
    expect(
      resolveActivePresetId('openai', {
        baseUrl: 'https://api.openai.com/',
        protocolPreset: 'openAiCompatible',
        balanceMode: 'none',
      }),
    ).toBe('openai');

    expect(
      resolveActivePresetId('openai', {
        baseUrl: 'https://relay.example.com',
        protocolPreset: 'openAiCompatible',
        balanceMode: 'none',
      }),
    ).toBe('custom');

    expect(
      resolveActivePresetId('openai', {
        baseUrl: 'https://api.openai.com',
        protocolPreset: 'dualRelay',
        balanceMode: 'none',
      }),
    ).toBe('custom');

    // New API template stays active as the user fills in their hostname.
    expect(
      resolveActivePresetId('newapi', {
        baseUrl: 'https://relay.example.com',
        protocolPreset: 'dualRelay',
        balanceMode: 'newApi',
      }),
    ).toBe('newapi');
  });

  it('keeps en.json and zh-CN.json pools.presets keys in 100% parity', () => {
    expect(collectLeafKeys(enLocale.pools.presets)).toEqual(
      collectLeafKeys(zhLocale.pools.presets),
    );
  });
});

describe('CustomPoolDialog channel presets', () => {
  let ipc: IpcApi;

  beforeEach(async () => {
    setLanguage('en');
    ipc = createMockIpc({
      latency: 0,
      liveEvents: false,
      keyCount: 2,
    });
    await ipc.settingsUpdate({ language: 'en' });
    __setIpcForTests(ipc);
  });

  afterEach(() => {
    __setIpcForTests(null);
  });

  it('populates built-in channel presets in order with exact fields and route preview', async () => {
    const user = userEvent.setup();
    renderDialog({ existingSlugs: [] });

    const presetGroup = await screen.findByRole('group', {
      name: /Quick Channel Presets/i,
    });

    // OpenAI
    const openaiBtn = within(presetGroup).getByRole('button', {
      name: /^OpenAI$/i,
    });
    await user.click(openaiBtn);
    expect(openaiBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText(/Display Name/i)).toHaveValue('OpenAI');
    expect(screen.getByLabelText(/Route Slug/i)).toHaveValue('openai');
    expect(screen.getByLabelText(/Upstream Base URL/i)).toHaveValue(
      'https://api.openai.com',
    );
    expect(
      screen.getByRole('button', { name: /OpenAI Compatible/i }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(
      screen.getAllByText(/http:\/\/127\.0\.0\.1:3100\/p\/openai\/v1/).length,
    ).toBeGreaterThan(0);

    // Anthropic
    const anthropicBtn = within(presetGroup).getByRole('button', {
      name: /^Anthropic$/i,
    });
    await user.click(anthropicBtn);
    expect(anthropicBtn).toHaveAttribute('aria-pressed', 'true');
    expect(openaiBtn).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByLabelText(/Display Name/i)).toHaveValue('Anthropic');
    expect(screen.getByLabelText(/Route Slug/i)).toHaveValue('anthropic');
    expect(screen.getByLabelText(/Upstream Base URL/i)).toHaveValue(
      'https://api.anthropic.com',
    );
    expect(
      screen.getByRole('button', { name: /Anthropic Compatible/i }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(
      screen.getAllByText(/http:\/\/127\.0\.0\.1:3100\/p\/anthropic/).length,
    ).toBeGreaterThan(0);

    // New API / One API
    const newApiBtn = within(presetGroup).getByRole('button', {
      name: /New API \/ One API/i,
    });
    await user.click(newApiBtn);
    expect(newApiBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText(/Display Name/i)).toHaveValue('New API');
    expect(screen.getByLabelText(/Route Slug/i)).toHaveValue('newapi');
    expect(screen.getByLabelText(/Upstream Base URL/i)).toHaveValue('https://');
    expect(screen.getByRole('button', { name: /Dual Relay/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(
      screen.getAllByText(/http:\/\/127\.0\.0\.1:3100\/p\/newapi\/v1/).length,
    ).toBeGreaterThan(0);
    // Submit stays disabled until a hostname is entered after https://
    expect(screen.getByRole('button', { name: /Create Pool/i })).toBeDisabled();

    // Presets render in order, with New API just before Custom.
    const presetIds = Array.from(
      presetGroup.querySelectorAll('[data-preset-id]'),
    ).map((el) => el.getAttribute('data-preset-id'));
    expect(presetIds).toEqual([
      'openai',
      'anthropic',
      'gemini',
      'xai',
      'groq',
      'nvidia',
      'cerebras',
      'minimax',
      'zhipu',
      'zai',
      'opencodeGo',
      'ollama',
      'newapi',
      'custom',
    ]);

    // Gemini: native protocol (OpenAI-compatible prefix is a backend default)
    await user.click(
      within(presetGroup).getByRole('button', { name: /^Gemini$/i }),
    );
    expect(screen.getByLabelText(/Display Name/i)).toHaveValue('Google Gemini');
    expect(screen.getByLabelText(/Route Slug/i)).toHaveValue('gemini');
    expect(screen.getByLabelText(/Upstream Base URL/i)).toHaveValue(
      'https://generativelanguage.googleapis.com',
    );
    expect(
      screen.getByRole('button', { name: /Gemini Native/i }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('tab', { name: 'Gemini CLI' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(
      screen.getByText(
        /GOOGLE_GEMINI_BASE_URL="http:\/\/127\.0\.0\.1:3100\/p\/gemini"/,
      ),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: /Advanced auth & path overrides/i }),
    );
    expect(screen.getByLabelText(/OpenAI Path Prefix/i)).toHaveValue('');
    expect(screen.getByLabelText(/Key Prefix/i)).toHaveValue('AIza');

    // Gemini channel offers only Gemini Native + OpenAI Compatible.
    expect(
      screen.queryByRole('button', { name: /Dual Relay/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Anthropic Compatible/i }),
    ).not.toBeInTheDocument();
    // Switching to OpenAI Compatible fills Gemini's compat prefix, and back.
    await user.click(
      screen.getByRole('button', { name: /OpenAI Compatible/i }),
    );
    expect(screen.getByLabelText(/OpenAI Path Prefix/i)).toHaveValue(
      '/v1beta/openai',
    );
    await user.click(screen.getByRole('button', { name: /Gemini Native/i }));
    expect(screen.getByLabelText(/OpenAI Path Prefix/i)).toHaveValue('');

    // Cerebras
    await user.click(
      within(presetGroup).getByRole('button', { name: /^Cerebras$/i }),
    );
    expect(screen.getByLabelText(/Route Slug/i)).toHaveValue('cerebras');
    expect(screen.getByLabelText(/Upstream Base URL/i)).toHaveValue(
      'https://api.cerebras.ai',
    );
    expect(screen.getByLabelText(/Key Prefix/i)).toHaveValue('csk-');
    expect(
      screen.queryByRole('button', { name: /Gemini Native/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /Dual Relay/i }),
    ).toBeInTheDocument();

    // Z.ai (dual relay with GLM OpenAI + Anthropic paths)
    await user.click(
      within(presetGroup).getByRole('button', { name: /^Z\.ai$/i }),
    );
    expect(screen.getByLabelText(/Route Slug/i)).toHaveValue('zai');
    expect(screen.getByLabelText(/Upstream Base URL/i)).toHaveValue(
      'https://api.z.ai',
    );
    expect(screen.getByLabelText(/OpenAI Path Prefix/i)).toHaveValue(
      '/api/paas/v4',
    );
    expect(screen.getByLabelText(/Anthropic Messages Path/i)).toHaveValue(
      '/api/anthropic/v1/messages',
    );

    // OpenCode Go
    await user.click(
      within(presetGroup).getByRole('button', { name: /OpenCode Go/i }),
    );
    expect(screen.getByLabelText(/Route Slug/i)).toHaveValue('opencode-go');
    expect(screen.getByRole('button', { name: /Dual Relay/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByLabelText(/Upstream Base URL/i)).toHaveValue(
      'https://opencode.ai/zen/go',
    );
    expect(screen.getByLabelText(/OpenAI Path Prefix/i)).toHaveValue('');

    // NVIDIA NIM
    await user.click(
      within(presetGroup).getByRole('button', { name: /NVIDIA NIM/i }),
    );
    expect(screen.getByLabelText(/Route Slug/i)).toHaveValue('nvidia');
    expect(screen.getByLabelText(/Upstream Base URL/i)).toHaveValue(
      'https://integrate.api.nvidia.com',
    );
    expect(screen.getByLabelText(/OpenAI Path Prefix/i)).toHaveValue('');
    expect(screen.getByLabelText(/Key Prefix/i)).toHaveValue('nvapi-');

    // MiniMax (dual relay, Anthropic messages under /anthropic)
    await user.click(
      within(presetGroup).getByRole('button', { name: /^MiniMax$/i }),
    );
    expect(screen.getByLabelText(/Route Slug/i)).toHaveValue('minimax');
    expect(screen.getByLabelText(/Upstream Base URL/i)).toHaveValue(
      'https://api.minimaxi.com',
    );
    expect(screen.getByRole('button', { name: /Dual Relay/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByLabelText(/Anthropic Messages Path/i)).toHaveValue(
      '/anthropic/v1/messages',
    );
    expect(
      within(presetGroup).queryByRole('button', { name: /SiliconFlow/i }),
    ).toBeNull();

    // xAI / Grok
    await user.click(
      within(presetGroup).getByRole('button', { name: /xAI \/ Grok/i }),
    );
    expect(screen.getByLabelText(/Route Slug/i)).toHaveValue('xai');
    expect(screen.getByLabelText(/Upstream Base URL/i)).toHaveValue(
      'https://api.x.ai',
    );
    expect(
      screen.getAllByText(/http:\/\/127\.0\.0\.1:3100\/p\/xai\/v1/).length,
    ).toBeGreaterThan(0);

    // Groq
    await user.click(
      within(presetGroup).getByRole('button', { name: /^Groq$/i }),
    );
    expect(screen.getByLabelText(/Route Slug/i)).toHaveValue('groq');
    expect(screen.getByLabelText(/Upstream Base URL/i)).toHaveValue(
      'https://api.groq.com/openai',
    );
    expect(
      screen.getAllByText(/http:\/\/127\.0\.0\.1:3100\/p\/groq\/v1/).length,
    ).toBeGreaterThan(0);

    // Ollama (Local)
    await user.click(
      within(presetGroup).getByRole('button', { name: /Ollama/i }),
    );
    expect(screen.getByLabelText(/Display Name/i)).toHaveValue(
      'Ollama (Local)',
    );
    expect(screen.getByLabelText(/Route Slug/i)).toHaveValue('ollama');
    expect(screen.getByLabelText(/Upstream Base URL/i)).toHaveValue(
      'http://127.0.0.1:11434',
    );
    expect(
      screen.getAllByText(/http:\/\/127\.0\.0\.1:3100\/p\/ollama\/v1/).length,
    ).toBeGreaterThan(0);

    // Custom resets form to blank
    const customBtn = within(presetGroup).getByRole('button', {
      name: /^Custom$/i,
    });
    await user.click(customBtn);
    expect(customBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText(/Display Name/i)).toHaveValue('');
    expect(screen.getByLabelText(/Route Slug/i)).toHaveValue('');
    expect(screen.getByLabelText(/Upstream Base URL/i)).toHaveValue('');
  });

  it('clears provider preset highlight and marks Custom when baseUrl or protocolPreset changes away', async () => {
    const user = userEvent.setup();
    renderDialog({ existingSlugs: [] });

    const presetGroup = await screen.findByRole('group', {
      name: /Quick Channel Presets/i,
    });
    const openaiBtn = within(presetGroup).getByRole('button', {
      name: /^OpenAI$/i,
    });
    const customBtn = within(presetGroup).getByRole('button', {
      name: /^Custom$/i,
    });

    await user.click(openaiBtn);
    expect(openaiBtn).toHaveAttribute('aria-pressed', 'true');

    const baseUrlInput = screen.getByLabelText(/Upstream Base URL/i);
    await user.clear(baseUrlInput);
    await user.type(baseUrlInput, 'https://custom-relay.example.com');

    expect(openaiBtn).toHaveAttribute('aria-pressed', 'false');
    expect(customBtn).toHaveAttribute('aria-pressed', 'true');

    // Re-pick OpenAI then change protocolPreset away
    await user.click(openaiBtn);
    expect(openaiBtn).toHaveAttribute('aria-pressed', 'true');

    await user.click(screen.getByRole('button', { name: /Dual Relay/i }));
    expect(openaiBtn).toHaveAttribute('aria-pressed', 'false');
    expect(customBtn).toHaveAttribute('aria-pressed', 'true');
  });

  it('auto-deduplicates preset slugs when existing pools already use them', async () => {
    const user = userEvent.setup();
    renderDialog({ existingSlugs: ['openai', 'openai-2'] });

    const presetGroup = await screen.findByRole('group', {
      name: /Quick Channel Presets/i,
    });
    await user.click(
      within(presetGroup).getByRole('button', { name: /^OpenAI$/i }),
    );

    expect(screen.getByLabelText(/Route Slug/i)).toHaveValue('openai-3');
    expect(
      screen.getAllByText(/http:\/\/127\.0\.0\.1:3100\/p\/openai-3\/v1/).length,
    ).toBeGreaterThan(0);
  });

  it('creates OpenAI, Anthropic, and Ollama pools cleanly right after picking a preset', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();

    // 1. Create OpenAI pool directly from preset
    const first = renderDialog({ existingSlugs: [], onSaved });
    const group1 = await screen.findByRole('group', {
      name: /Quick Channel Presets/i,
    });
    await user.click(within(group1).getByRole('button', { name: /^OpenAI$/i }));
    await user.click(screen.getByRole('button', { name: /Create Pool/i }));

    await waitFor(async () => {
      const pools = await ipc.poolsList();
      expect(pools).toHaveLength(1);
      expect(pools[0]).toMatchObject({
        slug: 'openai',
        displayName: 'OpenAI',
        baseUrl: 'https://api.openai.com',
        protocolPreset: 'openAiCompatible',
        openaiAuthScheme: 'bearer',
        anthropicAuthScheme: null,
        balanceMode: 'none',
        livenessMode: 'modelsEndpoint',
        keyPrefixHint: 'sk-',
      });
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
    first.unmount();

    // 2. Create a second OpenAI pool -> auto-deduplicates to openai-2
    const second = renderDialog({ existingSlugs: ['openai'] });
    const group2 = await screen.findByRole('group', {
      name: /Quick Channel Presets/i,
    });
    await user.click(within(group2).getByRole('button', { name: /^OpenAI$/i }));
    expect(screen.getByLabelText(/Route Slug/i)).toHaveValue('openai-2');
    await user.click(screen.getByRole('button', { name: /Create Pool/i }));

    await waitFor(async () => {
      const pools = await ipc.poolsList();
      expect(pools.map((p) => p.slug)).toContain('openai-2');
    });
    second.unmount();

    // 3. Create Anthropic pool directly from preset
    const third = renderDialog({ existingSlugs: ['openai', 'openai-2'] });
    const group3 = await screen.findByRole('group', {
      name: /Quick Channel Presets/i,
    });
    await user.click(
      within(group3).getByRole('button', { name: /^Anthropic$/i }),
    );
    await user.click(screen.getByRole('button', { name: /Create Pool/i }));

    await waitFor(async () => {
      const pools = await ipc.poolsList();
      const anthropic = pools.find((p) => p.slug === 'anthropic');
      expect(anthropic).toMatchObject({
        slug: 'anthropic',
        displayName: 'Anthropic',
        baseUrl: 'https://api.anthropic.com',
        protocolPreset: 'anthropicCompatible',
        openaiAuthScheme: null,
        anthropicAuthScheme: 'xApiKey',
        balanceMode: 'none',
        livenessMode: 'modelsEndpoint',
        keyPrefixHint: 'sk-ant-',
      });
    });
    third.unmount();

    // 4. Create Ollama pool directly from preset (keyPrefixHint = null)
    const fourth = renderDialog({
      existingSlugs: ['openai', 'openai-2', 'anthropic'],
    });
    const group4 = await screen.findByRole('group', {
      name: /Quick Channel Presets/i,
    });
    await user.click(within(group4).getByRole('button', { name: /Ollama/i }));
    await user.click(screen.getByRole('button', { name: /Create Pool/i }));

    await waitFor(async () => {
      const pools = await ipc.poolsList();
      const ollama = pools.find((p) => p.slug === 'ollama');
      expect(ollama).toMatchObject({
        slug: 'ollama',
        displayName: 'Ollama (Local)',
        baseUrl: 'http://127.0.0.1:11434',
        protocolPreset: 'openAiCompatible',
        balanceMode: 'none',
        livenessMode: 'modelsEndpoint',
        keyPrefixHint: null,
      });
    });
    fourth.unmount();

    // 5. Create New API pool after completing hostname
    renderDialog({
      existingSlugs: ['openai', 'openai-2', 'anthropic', 'ollama'],
    });
    const group5 = await screen.findByRole('group', {
      name: /Quick Channel Presets/i,
    });
    await user.click(
      within(group5).getByRole('button', { name: /New API \/ One API/i }),
    );
    const urlInput = screen.getByLabelText(/Upstream Base URL/i);
    await user.type(urlInput, 'relay.example.com');
    await user.click(screen.getByRole('button', { name: /Create Pool/i }));

    await waitFor(async () => {
      const pools = await ipc.poolsList();
      const newapi = pools.find((p) => p.slug === 'newapi');
      expect(newapi).toMatchObject({
        slug: 'newapi',
        displayName: 'New API',
        baseUrl: 'https://relay.example.com',
        protocolPreset: 'dualRelay',
        balanceMode: 'newApi',
        livenessMode: 'modelsEndpoint',
        keyPrefixHint: 'sk-',
      });
    });
  });

  it('hides channel presets in edit and promote modes', async () => {
    const existingPool: CustomPool = {
      slug: 'openai',
      displayName: 'OpenAI',
      baseUrl: 'https://api.openai.com',
      protocolPreset: 'openAiCompatible',
      openaiAuthScheme: 'bearer',
      anthropicAuthScheme: null,
      openaiPathPrefix: null,
      anthropicMessagesPath: null,
      balanceMode: 'none',
      balancePath: null,
      livenessMode: 'modelsEndpoint',
      livenessModel: null,
      keyPrefixHint: 'sk-',
      scheduledProbeIntervalSecs: null,
      lastScheduledProbeAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const editView = renderDialog({ editingPool: existingPool });
    expect(await screen.findByText(/Edit Custom Pool/i)).toBeInTheDocument();
    expect(
      screen.queryByRole('group', { name: /Quick Channel Presets/i }),
    ).not.toBeInTheDocument();
    editView.unmount();

    renderDialog({
      promoteContext: {
        defaultDisplayName: 'Relay',
        defaultSlug: 'relay',
        defaultBaseUrl: 'https://relay.example.com',
        defaultProtocolPreset: 'dualRelay',
        defaultBalanceMode: 'newApi',
        auth: { kind: 'none' },
      },
    });
    expect(
      await screen.findByText(/Promote to Proxy Pool/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('group', { name: /Quick Channel Presets/i }),
    ).not.toBeInTheDocument();
  });

  it('renders localized zh-CN preset labels and display names', async () => {
    const user = userEvent.setup();
    setLanguage('zh-CN');
    renderDialog({ existingSlugs: [] });

    const presetGroup = await screen.findByRole('group', {
      name: '快捷渠道预设',
    });
    expect(
      within(presetGroup).queryByRole('button', { name: '硅基流动' }),
    ).toBeNull();
    await user.click(
      within(presetGroup).getByRole('button', { name: 'Gemini' }),
    );
    expect(screen.getByLabelText(/池名称/)).toHaveValue('Google Gemini');
    expect(screen.getByLabelText(/路由标识/)).toHaveValue('gemini');
    await user.click(
      within(presetGroup).getByRole('button', { name: '智谱开放平台' }),
    );
    expect(screen.getByLabelText(/池名称/)).toHaveValue('智谱开放平台');
    expect(screen.getByLabelText(/路由标识/)).toHaveValue('zhipu');
    expect(screen.getByLabelText(/上游 Base URL/)).toHaveValue(
      'https://open.bigmodel.cn',
    );

    await user.click(
      within(presetGroup).getByRole('button', { name: 'Ollama 本地' }),
    );
    expect(screen.getByLabelText(/池名称/)).toHaveValue('Ollama 本地');
    expect(screen.getByLabelText(/路由标识/)).toHaveValue('ollama');
  });

  it('keeps en.json and zh-CN.json pools keys in 100% parity', () => {
    expect(collectLeafKeys(enLocale.pools)).toEqual(
      collectLeafKeys(zhLocale.pools),
    );
  });

  it('fetches upstream models and lets the user pick a 1-token probe model', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    const created = await ipc.poolsCreate({
      slug: 'openai',
      displayName: 'OpenAI',
      baseUrl: 'https://api.openai.com',
      protocolPreset: 'openAiCompatible',
      openaiAuthScheme: 'bearer',
      balanceMode: 'none',
      livenessMode: 'oneTokenModel',
      livenessModel: 'gpt-4o-mini',
    });

    renderDialog({ editingPool: created, onSaved });

    const modelInput = await screen.findByLabelText(/1-Token Probe Model/i);
    expect(modelInput).toHaveValue('gpt-4o-mini');

    await user.click(screen.getByRole('button', { name: /Fetch Models/i }));

    const listbox = await screen.findByRole('listbox', {
      name: /1-Token Probe Model/i,
    });
    expect(within(listbox).getByText('gpt-5-mini')).toBeInTheDocument();
    expect(
      within(listbox).getByText('text-embedding-3-small'),
    ).toBeInTheDocument();

    // Filter down to gpt-5-mini and pick it
    const filterInput = screen.getByPlaceholderText(/Filter model IDs/i);
    await user.type(filterInput, 'gpt-5-mini');
    await user.click(within(listbox).getByRole('option', { name: /gpt-5-mini/i }));

    expect(modelInput).toHaveValue('gpt-5-mini');

    await user.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(async () => {
      const pools = await ipc.poolsList();
      expect(pools[0]?.livenessModel).toBe('gpt-5-mini');
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('persists preset and custom scheduled test intervals on a pool', async () => {
    const user = userEvent.setup();
    const existing = await ipc.poolsCreate({
      slug: 'openai-sched',
      displayName: 'OpenAI Scheduled',
      baseUrl: 'https://api.openai.com',
      protocolPreset: 'openAiCompatible',
      balanceMode: 'none',
      livenessMode: 'modelsEndpoint',
      scheduledProbeIntervalSecs: 900,
    });

    const view1 = renderDialog({ editingPool: existing });
    expect(await screen.findByText(/Edit Custom Pool/i)).toBeInTheDocument();
    // Existing 900s interval loads as "Every 15 minutes"
    expect(
      screen.getByRole('combobox', { name: /Scheduled Testing/i }),
    ).toHaveTextContent(/Every 15 minutes/i);
    view1.unmount();

    // Also verify updating a pool with a custom interval works via update
    const updated = await ipc.poolsUpdate({
      slug: existing.slug,
      displayName: existing.displayName,
      baseUrl: existing.baseUrl,
      protocolPreset: existing.protocolPreset,
      balanceMode: existing.balanceMode,
      livenessMode: existing.livenessMode,
      scheduledProbeIntervalSecs: 1800,
    });
    expect(updated.scheduledProbeIntervalSecs).toBe(1800);

    // Re-open dialog with a non-preset interval (45 minutes = 2700s) -> custom input appears
    const customPool = await ipc.poolsUpdate({
      slug: existing.slug,
      displayName: existing.displayName,
      baseUrl: existing.baseUrl,
      protocolPreset: existing.protocolPreset,
      balanceMode: existing.balanceMode,
      livenessMode: existing.livenessMode,
      scheduledProbeIntervalSecs: 2700,
    });
    renderDialog({ editingPool: customPool });
    const customMinutesInput = await screen.findByLabelText(
      /Custom interval \(minutes\)/i,
    );
    expect(customMinutesInput).toHaveValue(45);

    await user.clear(customMinutesInput);
    await user.type(customMinutesInput, '120');
    await user.click(screen.getByRole('button', { name: /^Save$/i }));

    await waitFor(async () => {
      const pools = await ipc.poolsList();
      expect(
        pools.find((p) => p.slug === 'openai-sched')
          ?.scheduledProbeIntervalSecs,
      ).toBe(7200);
    });
  });
});
