import type React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  __setIpcForTests,
  type DetectedEndpoint,
  type IpcApi,
  type ProbeModelResult,
  type TesterDetectEndpointArgs,
  type TesterProbeModelsArgs,
  type TesterProbeModelsResult,
  type TesterProbeProgress,
} from '@/lib/ipc';
import { createMockIpc } from '@/lib/ipc/mock';
import { setLanguage } from '@/lib/i18n';
import { EndpointLabScreen } from '@/screens/EndpointLabScreen';
import { WorkbenchProvider, useWorkbench } from '@/stores/workbenchStore';

function renderLab(options?: {
  openHistoryOnMount?: boolean;
  extra?: React.ReactNode;
}) {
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
          {options?.extra}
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

  it('re-opens a history run with its preset, protocol, profile and models, and records the next run in full', async () => {
    const user = userEvent.setup();
    const detectSpy = vi.spyOn(ipc, 'testerDetectEndpoint');
    const probeSpy = vi.spyOn(ipc, 'testerProbeModels');
    const page = await ipc.testerHistoryQuery({});
    const run = page.items.find((r) => r.id === 'run-seed-2')!;

    function LoadRun() {
      const wb = useWorkbench();
      return (
        <button
          type="button"
          onClick={() =>
            wb.setPendingLabAction({
              kind: 'loadHistoryRun',
              run,
              models: ['gpt-6-astra', 'gpt-5.6-sol'],
            })
          }
        >
          Load run
        </button>
      );
    }
    renderLab({ extra: <LoadRun /> });

    await user.click(screen.getByRole('button', { name: 'Load run' }));
    await waitFor(() => expect(detectSpy).toHaveBeenCalledTimes(1));
    expect(detectSpy.mock.calls[0]![0]).toMatchObject({
      baseUrl: 'https://jojocode.com/v1',
      auth: { kind: 'preset', presetId: 'preset-newapi-demo' },
      protocolHint: 'openaiChat',
    });

    await user.click(
      await screen.findByRole('button', { name: /Test Selected \(2\)/i }),
    );
    await waitFor(() => expect(probeSpy).toHaveBeenCalledTimes(1));
    const args = probeSpy.mock.calls[0]![0];
    expect(args.models).toEqual(['gpt-6-astra', 'gpt-5.6-sol']);
    expect(args.profile).toBe('deep');
    expect(args.activeCapabilities).toEqual(['vision', 'tools']);
    expect(args.saveHistory).toBe(true);

    const out = await probeSpy.mock.results[0]!.value;
    const detail = await ipc.testerHistoryGet({ id: out.historyId! });
    expect(detail!.run.hasDetails).toBe(true);
    expect(detail!.run.profile).toBe('deep');
    expect(detail!.results.map((r) => r.modelId)).toEqual([
      'gpt-6-astra',
      'gpt-5.6-sol',
    ]);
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

  it('forwards selected reasoning effort level in Playground chat stream', async () => {
    const user = userEvent.setup();
    const streamSpy = vi.spyOn(ipc, 'testerChatStream');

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

    const effortTrigger = await screen.findByRole('combobox', {
      name: /Reasoning effort/i,
    });
    await user.click(effortTrigger);
    await user.click(
      await screen.findByRole('option', { name: /Extra High \(xhigh\)/i }),
    );

    const chatInput = await screen.findByPlaceholderText(/Send a test message/i);
    await user.type(chatInput, 'solve this{Enter}');

    await waitFor(() =>
      expect(streamSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          enableReasoning: true,
          reasoningEffort: 'xhigh',
        }),
        expect.any(Function),
      ),
    );
    expect(
      await screen.findByText(/effort: xhigh/i),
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

    // Quick-add a latest Claude model chip from models.dev -> appears in model list and enables Copy Report
    await user.click(
      await screen.findByRole('button', { name: /claude-sonnet-5-5/i }),
    );
    expect(await screen.findByText('claude-sonnet-5-5')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Copy Report/i })).toBeEnabled();

    // Add another model via inline manual adder and probe immediately
    await user.click(screen.getByRole('button', { name: /Add Model/i }));
    const manualInput = screen.getByPlaceholderText(/Enter model IDs/i);
    await user.type(manualInput, 'claude-opus-5-5');
    await user.click(screen.getByRole('button', { name: /Add & Test/i }));

    await waitFor(() =>
      expect(probeSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          protocol: 'anthropicMessages',
          models: ['claude-opus-5-5'],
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

  describe('probe-run and detect races', () => {
    type ProgressHandler = (p: TesterProbeProgress) => void;

    function controllable(base: IpcApi) {
      const progressHandlers = new Set<ProgressHandler>();
      const probeCalls: Array<{
        input: TesterProbeModelsArgs;
        resolve: (r: TesterProbeModelsResult) => void;
      }> = [];
      const detectCalls: Array<{
        input: TesterDetectEndpointArgs;
        resolve: (r: DetectedEndpoint) => void;
        reject: (e: Error) => void;
      }> = [];
      let holdDetect = false;
      const wrapped: IpcApi = {
        ...base,
        listen: (async (event: string, handler: unknown) => {
          if (event === 'tester:probe-progress') {
            progressHandlers.add(handler as ProgressHandler);
            return () => progressHandlers.delete(handler as ProgressHandler);
          }
          return base.listen(event as never, handler as never);
        }) as IpcApi['listen'],
        testerProbeModels: (input) =>
          new Promise((resolve) => probeCalls.push({ input, resolve })),
        testerDetectEndpoint: (input) =>
          holdDetect
            ? new Promise((resolve, reject) =>
                detectCalls.push({ input, resolve, reject }),
              )
            : base.testerDetectEndpoint(input),
      };
      const emitProgress = (p: TesterProbeProgress) => {
        for (const h of progressHandlers) h(p);
      };
      return {
        wrapped,
        probeCalls,
        detectCalls,
        emitProgress,
        setHoldDetect: (v: boolean) => {
          holdDetect = v;
        },
      };
    }

    function passedResult(
      modelId: string,
      replyPreview: string,
    ): ProbeModelResult {
      return {
        modelId,
        protocol: 'openaiChat',
        status: 'passed',
        ttftMs: 100,
        totalMs: 200,
        outputTokens: 5,
        inputTokens: 5,
        tokensPerSec: 25,
        replyPreview,
        fullReply: replyPreview,
        returnedModel: modelId,
        modelMismatch: false,
        repetitionWarning: false,
        httpStatus: 200,
        errorCategory: null,
        errorDetail: null,
        suggestedProtocol: null,
        activeProbes: [],
        responseHeaders: {},
      };
    }

    async function detectFromClipboard(user: ReturnType<typeof userEvent.setup>) {
      await user.click(
        await screen.findByRole('button', {
          name: /Clipboard endpoint detected · jojocode\.com/i,
        }),
      );
      expect(await screen.findByText('gpt-6-astra')).toBeInTheDocument();
    }

    it('generates a runId up front and ignores progress events from any other run', async () => {
      const user = userEvent.setup();
      const ctl = controllable(ipc);
      __setIpcForTests(ctl.wrapped);
      renderLab();
      await detectFromClipboard(user);

      await user.click(
        screen.getByRole('button', { name: /Test Selected \(3\)/i }),
      );
      await waitFor(() => expect(ctl.probeCalls).toHaveLength(1));
      const runId = ctl.probeCalls[0]!.input.runId;
      expect(runId).toMatch(/^[A-Za-z0-9-]{1,64}$/);

      // A stray event from another run (e.g. a cancelled earlier one).
      act(() =>
        ctl.emitProgress({
          runId: 'some-other-run',
          modelId: 'gpt-6-astra',
          phase: 'done',
          completed: 1,
          total: 3,
          result: passedResult('gpt-6-astra', 'FOREIGN-REPLY'),
        }),
      );
      expect(screen.queryByText('FOREIGN-REPLY')).not.toBeInTheDocument();

      // The very first event of OUR run is accepted.
      act(() =>
        ctl.emitProgress({
          runId: runId!,
          modelId: 'gpt-6-astra',
          phase: 'done',
          completed: 1,
          total: 3,
          result: passedResult('gpt-6-astra', 'OUR-REPLY'),
        }),
      );
      expect(await screen.findByText('OUR-REPLY')).toBeInTheDocument();

      // While probing, single-model test buttons are disabled.
      const testOneButtons = screen.getAllByRole('button', { name: /^Test$/i });
      expect(testOneButtons.length).toBeGreaterThan(0);
      for (const b of testOneButtons) expect(b).toBeDisabled();

      await act(async () => {
        ctl.probeCalls[0]!.resolve({ runId: runId!, results: [], historyId: null });
      });
    });

    it('cancels the active run when a new endpoint is detected and drops its late results', async () => {
      const user = userEvent.setup();
      const ctl = controllable(ipc);
      const cancelSpy = vi.spyOn(ctl.wrapped, 'testerCancelProbe');
      __setIpcForTests(ctl.wrapped);
      renderLab();
      await detectFromClipboard(user);

      await user.click(
        screen.getByRole('button', { name: /Test Selected \(3\)/i }),
      );
      await waitFor(() => expect(ctl.probeCalls).toHaveLength(1));
      const runId = ctl.probeCalls[0]!.input.runId!;

      // Re-detect (new endpoint) while the probe is still running.
      await user.click(screen.getByRole('button', { name: /^Detect$/i }));
      await waitFor(() =>
        expect(cancelSpy).toHaveBeenCalledWith({ runId }),
      );

      // Late progress + final results of the abandoned run are ignored.
      act(() =>
        ctl.emitProgress({
          runId,
          modelId: 'gpt-6-astra',
          phase: 'done',
          completed: 1,
          total: 3,
          result: passedResult('gpt-6-astra', 'STALE-PROGRESS'),
        }),
      );
      await act(async () => {
        ctl.probeCalls[0]!.resolve({
          runId,
          results: [passedResult('gpt-5.6-sol', 'STALE-FINAL')],
          historyId: null,
        });
      });
      expect(screen.queryByText('STALE-PROGRESS')).not.toBeInTheDocument();
      expect(screen.queryByText('STALE-FINAL')).not.toBeInTheDocument();
    });

    it('ignores a stale detect response and keeps detecting until the latest one settles', async () => {
      const user = userEvent.setup();
      const ctl = controllable(ipc);
      __setIpcForTests(ctl.wrapped);
      function PasteTrigger() {
        const wb = useWorkbench();
        return (
          <button
            type="button"
            data-testid="paste-trigger"
            onClick={() =>
              wb.openLabWithAction({
                kind: 'pasteText',
                text: 'https://jojocode.com/v1\nsk-z8kGcmFwTESTmockKEY0000000000000000000000hmlc',
              })
            }
          >
            paste
          </button>
        );
      }
      renderLab({ extra: <PasteTrigger /> });
      await detectFromClipboard(user);
      const real = await ipc.testerDetectEndpoint({
        baseUrl: 'https://jojocode.com/v1',
        rawUrlMode: false,
        auth: { kind: 'none' },
        protocolHint: null,
        vendorHint: null,
        candidateModels: [],
      });

      ctl.setHoldDetect(true);
      const detectBtn = screen.getByRole('button', { name: /^Detect$/i });
      await user.click(detectBtn);
      await waitFor(() => expect(ctl.detectCalls).toHaveLength(1));
      // A second detect (pasted endpoint) overtakes the first.
      await user.click(screen.getByTestId('paste-trigger'));
      await waitFor(() => expect(ctl.detectCalls).toHaveLength(2));

      // The OLDER request settles last-but-first: it must neither apply its
      // models nor clear the in-flight `detecting` state.
      await act(async () => {
        ctl.detectCalls[0]!.resolve({
          ...real,
          models: [
            {
              id: 'stale-model-from-old-detect',
              ownedBy: null,
              supportedProtocols: ['openaiChat'],
              capabilities: [],
              skipBatchByDefault: false,
            },
          ],
        });
      });
      expect(
        screen.queryByText('stale-model-from-old-detect'),
      ).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^Detect$/i })).toBeDisabled();

      await act(async () => {
        ctl.detectCalls[1]!.resolve(real);
      });
      await waitFor(() =>
        expect(
          screen.getByRole('button', { name: /^Detect$/i }),
        ).not.toBeDisabled(),
      );
      expect(screen.getByText('gpt-6-astra')).toBeInTheDocument();
    });
  });

  it('supports models.dev autocomplete, catalog refresh, and inspector reference specs', async () => {
    const user = userEvent.setup();
    vi.spyOn(ipc, 'testerDetectEndpoint').mockResolvedValueOnce({
      normalizedBaseUrl: 'https://api.deepseek.com/v1',
      rawUrlMode: false,
      vendorHint: 'DeepSeek',
      preferredProtocol: 'openaiChat',
      protocols: [
        {
          protocol: 'openaiChat',
          status: 'partial',
          endpointUrl: 'https://api.deepseek.com/v1/models',
          detail: 'HTTP 401 unauthorized',
        },
      ],
      models: [],
      balance: null,
      warnings: [],
    });
    const refreshSpy = vi.spyOn(ipc, 'testerModelsCatalogRefresh');

    renderLab();

    const textarea = await screen.findByPlaceholderText(
      /Paste chat snippet, URL \+ Key/i,
    );
    await user.type(textarea, 'https://api.deepseek.com/v1');
    await user.click(screen.getByRole('button', { name: /Parse & Detect/i }));

    // Provider-aware DeepSeek latest recommendation appears
    expect(
      await screen.findByText(/Latest DeepSeek models:/i),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole('button', { name: /deepseek-flash/i }),
    ).toBeInTheDocument();

    // Refresh button triggers live models.dev sync
    await user.click(
      screen.getByRole('button', {
        name: /Sync latest catalog from models\.dev/i,
      }),
    );
    await waitFor(() => expect(refreshSpy).toHaveBeenCalledTimes(1));

    // Typing into manual input surfaces models.dev autocomplete listbox
    const manualInput = screen.getByPlaceholderText(/Enter model IDs/i);
    await user.type(manualInput, 'gpt-6.2-a');
    const option = await screen.findByRole('option', {
      name: /gpt-6\.2-astra/i,
    });
    await user.click(option);
    expect(manualInput).toHaveValue('gpt-6.2-astra');

    // Submit and open inspector drawer -> shows models.dev Reference Specs card
    await user.click(screen.getByRole('button', { name: /^Add$/i }));
    expect(await screen.findByText('gpt-6.2-astra')).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: /Chat \/ Inspect/i }),
    );
    await user.click(screen.getByRole('tab', { name: /Inspect/i }));

    expect(
      await screen.findByText(/Reference Specs \(models\.dev\)/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/GPT-6\.2 Astra/i)).toBeInTheDocument();
  });

  it('selecting a built-in provider (Google Gemini) goes directly to API key entry instead of paste box', async () => {
    const user = userEvent.setup();
    const detectSpy = vi.spyOn(ipc, 'testerDetectEndpoint');

    renderLab();

    // Click the built-in Google Gemini quick-launch chip on the landing screen
    await user.click(
      await screen.findByRole('button', { name: /Google Gemini/i }),
    );

    // Must NOT keep the multi-line paste textarea open
    expect(
      screen.queryByPlaceholderText(/Paste chat snippet, URL \+ Key/i),
    ).not.toBeInTheDocument();

    // Must show the direct Google Gemini API Key entry prompt & input
    expect(
      await screen.findByText(/Google Gemini selected — enter API Key to detect/i),
    ).toBeInTheDocument();

    const keyInput = screen.getByPlaceholderText(
      /Paste or enter your Google Gemini API Key/i,
    );
    await user.type(keyInput, 'AIzaSyTestGeminiKey1234567890{Enter}');

    await waitFor(() =>
      expect(detectSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: 'https://generativelanguage.googleapis.com',
          protocolHint: 'geminiNative',
          auth: { kind: 'ephemeral', apiKey: 'AIzaSyTestGeminiKey1234567890' },
        }),
      ),
    );
  });

  it('promotes a saved preset to a custom pool via Rust IPC without exposing plaintext keys', async () => {
    const user = userEvent.setup();
    const promoteSpy = vi.spyOn(ipc, 'poolsPromoteFromPreset');

    renderLab({ openHistoryOnMount: true });

    await user.click(screen.getByTestId('open-history-rail'));
    const promotePresetBtn = await screen.findByRole('button', {
      name: /Promote to Pool/i,
    });
    await user.click(promotePresetBtn);

    // Promote dialog opens pre-filled from preset and indicates secret stays in Rust
    expect(
      await screen.findByText(/Promote to Proxy Pool/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/plaintext never crosses IPC/i),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/Upstream Base URL/i)).toHaveValue(
      'https://jojocode.com',
    );

    await user.click(screen.getByRole('button', { name: /Promote & Import/i }));

    await waitFor(() => expect(promoteSpy).toHaveBeenCalledTimes(1));
    expect(promoteSpy.mock.calls[0]?.[0]).toMatchObject({
      pool: expect.objectContaining({
        baseUrl: 'https://jojocode.com',
      }),
      auth: { kind: 'preset', presetId: 'preset-newapi-demo' },
    });

    const pools = await ipc.poolsList();
    expect(pools).toHaveLength(1);
    expect(pools[0]?.baseUrl).toBe('https://jojocode.com');
  });

  it('re-opens a non-preset history run with its stored key via historyRun auth without asking to re-paste', async () => {
    const user = userEvent.setup();
    const detectSpy = vi.spyOn(ipc, 'testerDetectEndpoint');
    const probeSpy = vi.spyOn(ipc, 'testerProbeModels');
    const page = await ipc.testerHistoryQuery({});
    const run = page.items.find((r) => r.id === 'run-seed-3')!;
    expect(run.presetId).toBeNull();
    expect(run.hasKey).toBe(true);

    function LoadHistoryWithKey() {
      const wb = useWorkbench();
      return (
        <button
          type="button"
          onClick={() =>
            wb.setPendingLabAction({
              kind: 'loadHistoryRun',
              run,
              models: ['claude-sonnet-4-5'],
            })
          }
        >
          Load non-preset run
        </button>
      );
    }
    renderLab({ extra: <LoadHistoryWithKey /> });

    await user.click(
      screen.getByRole('button', { name: 'Load non-preset run' }),
    );
    await waitFor(() => expect(detectSpy).toHaveBeenCalledTimes(1));
    expect(detectSpy.mock.calls[0]![0]).toMatchObject({
      baseUrl: 'https://api.anthropic.com',
      auth: { kind: 'historyRun', runId: 'run-seed-3' },
      protocolHint: 'anthropicMessages',
    });

    // Shows the locked masked key badge + Override button (plaintext stays in Rust)
    expect(await screen.findByText('sk-ant-…9012')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /^Override$/i }),
    ).toBeInTheDocument();

    // Probing passes historyRun auth and records a new run that also retains the key
    await user.click(
      await screen.findByRole('button', { name: /Test Selected \(1\)/i }),
    );
    await waitFor(() => expect(probeSpy).toHaveBeenCalledTimes(1));
    expect(probeSpy.mock.calls[0]![0]).toMatchObject({
      auth: { kind: 'historyRun', runId: 'run-seed-3' },
      models: ['claude-sonnet-4-5'],
    });
    const out = await probeSpy.mock.results[0]!.value;
    const detail = await ipc.testerHistoryGet({ id: out.historyId! });
    expect(detail!.run.hasKey).toBe(true);
  });

  it('falls back to keyless detect when re-opening a legacy history run without a saved key', async () => {
    const user = userEvent.setup();
    const detectSpy = vi.spyOn(ipc, 'testerDetectEndpoint');
    const page = await ipc.testerHistoryQuery({});
    const seed = page.items.find((r) => r.id === 'run-seed-3')!;
    const legacyRun = {
      ...seed,
      id: 'run-legacy-no-key',
      host: 'legacy-tunnel.trycloudflare.com',
      baseUrl: 'https://legacy-tunnel.trycloudflare.com/v1',
      keyMasked: 'sk-f009...b6bb',
      hasKey: false,
    };

    function LoadLegacyRun() {
      const wb = useWorkbench();
      return (
        <button
          type="button"
          onClick={() =>
            wb.setPendingLabAction({
              kind: 'loadHistoryRun',
              run: legacyRun,
              models: ['qwen4-35b-a3b-uncensored'],
            })
          }
        >
          Load legacy run
        </button>
      );
    }
    renderLab({ extra: <LoadLegacyRun /> });

    await user.click(screen.getByRole('button', { name: 'Load legacy run' }));
    await waitFor(() => expect(detectSpy).toHaveBeenCalledTimes(1));
    expect(detectSpy.mock.calls[0]![0]).toMatchObject({
      baseUrl: 'https://legacy-tunnel.trycloudflare.com/v1',
      auth: { kind: 'none' },
    });
  });
});
