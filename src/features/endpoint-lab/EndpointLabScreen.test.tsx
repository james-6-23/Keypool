import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __setIpcForTests, createMockIpc, type IpcApi } from '@/lib/ipc';
import { setLanguage } from '@/lib/i18n';
import { EndpointLabScreen } from '@/screens/EndpointLabScreen';
import { WorkbenchProvider, useWorkbench } from '@/stores/workbenchStore';

function renderLab(options?: { openHistoryOnMount?: boolean }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  function HistoryOpener() {
    const wb = useWorkbench();
    return (
      <button
        type="button"
        onClick={() => wb.setLabHistoryOpen(true)}
        data-testid="open-history-rail"
      >
        Open History
      </button>
    );
  }
  return render(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <WorkbenchProvider>
          {options?.openHistoryOnMount && <HistoryOpener />}
          <EndpointLabScreen />
        </WorkbenchProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe('EndpointLabScreen', () => {
  let ipc: IpcApi;

  beforeEach(async () => {
    setLanguage('en');
    ipc = createMockIpc({
      latency: 0,
      liveEvents: false,
      mockClipboardText:
        '供应商: New API\nAPI: https://jojocode.com/v1\nkey: sk-z8kGcmFwTESTmockKEY0000000000000000000000hmlc',
    });
    await ipc.settingsUpdate({ language: 'en' });
    __setIpcForTests(ipc);
  });

  afterEach(() => {
    __setIpcForTests(null);
    vi.restoreAllMocks();
  });

  it('shows smart clipboard banner and runs zero-cost detect on click', async () => {
    const user = userEvent.setup();
    const detectSpy = vi.spyOn(ipc, 'testerDetectEndpoint');
    const probeSpy = vi.spyOn(ipc, 'testerProbeModels');

    renderLab();

    const bannerBtn = await screen.findByRole('button', {
      name: /Clipboard endpoint detected · jojocode\.com/i,
    });
    await user.click(bannerBtn);

    await waitFor(() => expect(detectSpy).toHaveBeenCalledTimes(1));
    // Default zero token spend: auto-test top 3 is OFF
    expect(probeSpy).not.toHaveBeenCalled();

    expect(await screen.findByText('gpt-6-astra')).toBeInTheDocument();
    expect(screen.getByText('gpt-5.6-sol')).toBeInTheDocument();
    expect(screen.getByText('$42.80 / $50.00')).toBeInTheDocument();
  });

  it('parses pasted text, probes models, surfaces model mismatch, and copies report via IPC', async () => {
    const user = userEvent.setup();
    const copyReportSpy = vi.spyOn(ipc, 'testerCopyReport');

    renderLab();

    const textarea = await screen.findByPlaceholderText(
      /Paste chat snippet, URL \+ Key/i,
    );
    await user.type(
      textarea,
      'https://jojocode.com/v1\nsk-z8kGcmFwTESTmockKEY0000000000000000000000hmlc',
    );
    await user.click(screen.getByRole('button', { name: /Parse & Detect/i }));

    expect(await screen.findByText('gpt-6-astra')).toBeInTheDocument();

    // Run Test Selected (top 3 selected by default)
    await user.click(
      screen.getByRole('button', { name: /Test Selected \(3\)/i }),
    );

    // Verify spoofed model mismatch badge appears for gpt-6-astra -> codex-gpt-5
    expect(
      await screen.findByText(/Returned: codex-gpt-5/i),
    ).toBeInTheDocument();

    // Copy report calls testerCopyReport with masked key by default
    await user.click(screen.getByRole('button', { name: /Copy Report/i }));
    await waitFor(() => expect(copyReportSpy).toHaveBeenCalledTimes(1));
    const callArg = copyReportSpy.mock.calls[0]![0];
    expect(callArg.includeFullKey).toBe(false);
    expect(callArg.reportMasked).toContain('gpt-6-astra');
    expect(callArg.reportMasked).not.toContain(
      'sk-z8kGcmFwTESTmockKEY0000000000000000000000hmlc',
    );
    expect(callArg.reportTemplateWithKeyPlaceholder).toContain('{{API_KEY}}');
  });

  it('shows protocol recovery button on Responses-only model and retries with Responses', async () => {
    const user = userEvent.setup();
    const probeSpy = vi.spyOn(ipc, 'testerProbeModels');

    renderLab();

    await user.click(
      await screen.findByRole('button', {
        name: /Clipboard endpoint detected · jojocode\.com/i,
      }),
    );

    expect(await screen.findByText('codex-auto-review')).toBeInTheDocument();

    // Filter to codex-auto-review and test it under OpenAI Chat
    const searchInput = screen.getByPlaceholderText(/Filter models/i);
    await user.type(searchInput, 'codex-auto-review');

    await user.click(screen.getByRole('button', { name: /^Test$/i }));

    // Expect failure diagnosis + 1-click "Retry with Responses" button
    const retryBtn = await screen.findByRole('button', {
      name: /Retry with Responses/i,
    });
    await user.click(retryBtn);

    await waitFor(() =>
      expect(probeSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          protocol: 'openaiResponses',
          models: ['codex-auto-review'],
        }),
      ),
    );
    expect(
      await screen.findByText(/responding normally over openaiResponses/i),
    ).toBeInTheDocument();
  });

  it('opens streaming Playground drawer and receives incremental chat response', async () => {
    const user = userEvent.setup();

    renderLab();

    await user.click(
      await screen.findByRole('button', {
        name: /Clipboard endpoint detected · jojocode\.com/i,
      }),
    );

    expect(await screen.findByText('gpt-6-astra')).toBeInTheDocument();

    const chatButtons = screen.getAllByRole('button', {
      name: /Chat \/ Inspect/i,
    });
    await user.click(chatButtons[0]!);

    const chatInput = await screen.findByPlaceholderText(/Send a test message/i);
    await user.type(chatInput, 'hello lab{Enter}');

    expect(
      await screen.findByText(/Echoing prompt: "hello lab"/i),
    ).toBeInTheDocument();
  });

  it('offers 1-click Import to Keypool when an OpenRouter key is loaded', async () => {
    const user = userEvent.setup();
    const importSpy = vi.spyOn(ipc, 'keysAddBulk');

    renderLab();

    const textarea = await screen.findByPlaceholderText(
      /Paste chat snippet, URL \+ Key/i,
    );
    await user.type(
      textarea,
      'https://openrouter.ai/api/v1\nsk-or-v1-labImportTestKey1234567890abcdef',
    );
    await user.click(screen.getByRole('button', { name: /Parse & Detect/i }));

    const importBtn = await screen.findByRole('button', {
      name: /Import to OpenRouter/i,
    });
    await user.click(importBtn);

    await waitFor(() =>
      expect(importSpy).toHaveBeenCalledWith({
        raw: 'sk-or-v1-labImportTestKey1234567890abcdef',
        provider: 'openRouter',
      }),
    );
  });

  it('sends auth kind=none after clearing a loaded preset key on Detect and Save Preset', async () => {
    const user = userEvent.setup();
    const detectSpy = vi.spyOn(ipc, 'testerDetectEndpoint');
    const saveSpy = vi.spyOn(ipc, 'testerPresetsSave');

    renderLab({ openHistoryOnMount: true });

    await user.click(screen.getByTestId('open-history-rail'));
    const loadPresetBtn = await screen.findByRole('button', {
      name: /Load preset/i,
    });
    await user.click(loadPresetBtn);

    await waitFor(() =>
      expect(detectSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          auth: { kind: 'preset', presetId: 'preset-newapi-demo' },
        }),
      ),
    );

    // Clear the stored preset key and leave key input blank
    const overrideBtn = await screen.findByRole('button', { name: /Override/i });
    await user.click(overrideBtn);

    // Re-detect should now send auth: { kind: 'none' }
    await user.click(screen.getByRole('button', { name: /^Detect$/i }));
    await waitFor(() =>
      expect(detectSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          auth: { kind: 'none' },
        }),
      ),
    );

    // Saving the preset should also pass auth: { kind: 'none' } so Rust clears stored key
    await user.click(screen.getByRole('button', { name: /Save Preset/i }));
    await user.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() =>
      expect(saveSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'preset-newapi-demo',
          auth: { kind: 'none' },
        }),
      ),
    );
  });

  it('shows actionable manual model entry when /models returns empty and lets user add & probe models', async () => {
    const user = userEvent.setup();
    vi.spyOn(ipc, 'testerDetectEndpoint').mockResolvedValueOnce({
      normalizedBaseUrl: 'https://agentrouter.org',
      rawUrlMode: false,
      vendorHint: null,
      preferredProtocol: 'anthropicMessages',
      protocols: [
        {
          protocol: 'openaiChat',
          status: 'partial',
          endpointUrl: 'https://agentrouter.org/v1/models',
          detail: 'HTTP 401 unauthorized',
        },
        {
          protocol: 'anthropicMessages',
          status: 'partial',
          endpointUrl: 'https://agentrouter.org/v1/messages',
          detail: 'HTTP 401 unauthorized',
        },
      ],
      models: [],
      balance: null,
      warnings: [
        'No models discovered from /models endpoint; you can enter model IDs manually.',
      ],
    });
    const probeSpy = vi.spyOn(ipc, 'testerProbeModels');

    renderLab();

    const textarea = await screen.findByPlaceholderText(
      /Paste chat snippet, URL \+ Key/i,
    );
    await user.type(textarea, 'https://agentrouter.org');
    await user.click(screen.getByRole('button', { name: /Parse & Detect/i }));

    // Actionable empty state appears; noisy model filter search bar is hidden; Copy Report disabled
    expect(
      await screen.findByText(/Endpoint reachable — API Key required/i),
    ).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/Filter models/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Copy Report/i })).toBeDisabled();

    // Quick-add a Claude model chip -> appears in model list and enables Copy Report
    await user.click(
      screen.getByRole('button', { name: /claude-sonnet-4-5/i }),
    );
    expect(await screen.findByText('claude-sonnet-4-5')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Copy Report/i })).toBeEnabled();

    // Add another model via inline manual adder and probe immediately
    await user.click(screen.getByRole('button', { name: /Add Model/i }));
    const manualInput = screen.getByPlaceholderText(/Enter model IDs/i);
    await user.type(manualInput, 'claude-opus-4-1');
    await user.click(screen.getByRole('button', { name: /Add & Test/i }));

    await waitFor(() =>
      expect(probeSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          protocol: 'anthropicMessages',
          models: ['claude-opus-4-1'],
        }),
      ),
    );
  });

  it('auto-matches exclusive key prefixes (Gemini/Claude) and opens 1-click picker for generic sk- keys', async () => {
    const user = userEvent.setup();
    const detectSpy = vi.spyOn(ipc, 'testerDetectEndpoint');

    renderLab();

    // 1) Bare generic sk- key should NOT trigger blind outbound detect; shows 1-click provider picker
    const textarea = await screen.findByPlaceholderText(
      /Paste chat snippet, URL \+ Key/i,
    );
    await user.type(textarea, 'sk-ambiguousGenericKeyTest1234567890');
    await user.click(screen.getByRole('button', { name: /Parse & Detect/i }));

    expect(detectSpy).not.toHaveBeenCalled();
    expect(
      await screen.findByText(/Generic API Key detected — pick a provider/i),
    ).toBeInTheDocument();

    // Clicking DeepSeek in the 1-click picker immediately detects DeepSeek with that key
    const deepSeekButtons = screen.getAllByRole('button', {
      name: /DeepSeek/i,
    });
    await user.click(deepSeekButtons[0]!);
    await waitFor(() =>
      expect(detectSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          baseUrl: 'https://api.deepseek.com/v1',
          auth: {
            kind: 'ephemeral',
            apiKey: 'sk-ambiguousGenericKeyTest1234567890',
          },
        }),
      ),
    );

    // 2) Exclusive Gemini AIza key pasted into Paste New auto-routes directly to Gemini
    await user.click(screen.getByRole('button', { name: /Paste new/i }));
    const nextTextarea = await screen.findByPlaceholderText(
      /Paste chat snippet, URL \+ Key/i,
    );
    await user.type(nextTextarea, 'AIzaSyExclusiveKeyOnlyTest1234567890ab');
    await user.click(screen.getByRole('button', { name: /Parse & Detect/i }));

    await waitFor(() =>
      expect(detectSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          baseUrl: 'https://generativelanguage.googleapis.com',
          protocolHint: 'geminiNative',
          auth: {
            kind: 'ephemeral',
            apiKey: 'AIzaSyExclusiveKeyOnlyTest1234567890ab',
          },
        }),
      ),
    );
  });

  it('expands all 15 built-in official providers and fills URL when clicked', async () => {
    const user = userEvent.setup();
    renderLab();

    // Featured providers shown initially
    expect(
      await screen.findByRole('button', { name: /Claude \(Anthropic\)/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /^Groq$/i }),
    ).not.toBeInTheDocument();

    // Expand all 15 providers
    await user.click(screen.getByRole('button', { name: /All \(15\)/i }));
    expect(screen.getByRole('button', { name: /Groq/i })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /NVIDIA NIM/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /SiliconFlow/i }),
    ).toBeInTheDocument();

    // Clicking Claude fills Anthropic base URL and focuses API key input
    await user.click(
      screen.getByRole('button', { name: /Claude \(Anthropic\)/i }),
    );
    expect(
      screen.getByLabelText(/Endpoint Base URL/i),
    ).toHaveValue('https://api.anthropic.com');
  });
});
