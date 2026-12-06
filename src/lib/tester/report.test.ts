import { describe, expect, it } from 'vitest';
import type { DiscoveredModel, ProbeModelResult } from '@/lib/ipc/types';
import {
  API_KEY_PLACEHOLDER,
  buildCopyReportPayload,
  formatCapabilityEmojis,
  formatEndpointReport,
} from './report';

const SAMPLE_MODELS: DiscoveredModel[] = [
  {
    id: 'gpt-6-astra',
    ownedBy: 'openai',
    supportedProtocols: ['openaiChat', 'openaiResponses'],
    capabilities: [
      { capability: 'vision', source: 'inferred' },
      { capability: 'tools', source: 'inferred' },
      { capability: 'reasoning', source: 'inferred' },
      { capability: 'structuredOutput', source: 'inferred' },
      { capability: 'files', source: 'inferred' },
    ],
    skipBatchByDefault: false,
  },
  {
    id: 'gpt-5.6-sol',
    ownedBy: 'openai',
    supportedProtocols: ['openaiChat'],
    capabilities: [
      { capability: 'vision', source: 'metadata' },
      { capability: 'tools', source: 'metadata' },
    ],
    skipBatchByDefault: false,
  },
  {
    id: 'codex-auto-review',
    ownedBy: 'custom',
    supportedProtocols: ['openaiResponses'],
    capabilities: [],
    skipBatchByDefault: false,
  },
];

const SAMPLE_RESULTS: Record<string, ProbeModelResult> = {
  'gpt-6-astra': {
    modelId: 'gpt-6-astra',
    protocol: 'openaiChat',
    status: 'passed',
    ttftMs: 420,
    totalMs: 1250,
    outputTokens: 32,
    inputTokens: 14,
    tokensPerSec: 38.4,
    replyPreview: '我是 Codex（基于 GPT-5），一个面向软件开发的 AI 助手。',
    fullReply: '我是 Codex（基于 GPT-5），一个面向软件开发的 AI 助手。',
    returnedModel: 'codex-gpt-5',
    modelMismatch: true,
    repetitionWarning: false,
    httpStatus: 200,
    errorCategory: null,
    errorDetail: null,
    suggestedProtocol: null,
    activeProbes: [
      { capability: 'vision', passed: true, latencyMs: 650, detail: 'red' },
      { capability: 'tools', passed: false, latencyMs: 520, detail: 'no tool_calls' },
    ],
    responseHeaders: {},
  },
  'gpt-5.6-sol': {
    modelId: 'gpt-5.6-sol',
    protocol: 'openaiChat',
    status: 'failed',
    ttftMs: null,
    totalMs: 310,
    outputTokens: null,
    inputTokens: null,
    tokensPerSec: null,
    replyPreview: null,
    fullReply: null,
    returnedModel: null,
    modelMismatch: false,
    repetitionWarning: false,
    httpStatus: 404,
    errorCategory: 'wrongPathOrProtocol',
    errorDetail: 'Model requires /v1/responses',
    suggestedProtocol: 'openaiResponses',
    activeProbes: [],
    responseHeaders: {},
  },
};

describe('report formatter', () => {
  it('formats Telegram Compact report with masked key, mismatch note, replies, and emojis', () => {
    const out = formatEndpointReport({
      format: 'telegram',
      testedOnly: false,
      keyMasked: 'sk-z8kGc…hmlc',
      vendorHint: 'New API',
      baseUrl: 'https://jojocode.com/v1',
      protocol: 'openaiChat',
      models: SAMPLE_MODELS,
      results: SAMPLE_RESULTS,
      testedOrder: ['gpt-6-astra', 'gpt-5.6-sol'],
      language: 'zh-CN',
    });

    expect(out).toContain('供应商: New API');
    expect(out).toContain('API: https://jojocode.com/v1');
    expect(out).toContain('Key: sk-z8kGc…hmlc');
    expect(out).toContain('协议: OpenAI Chat');
    expect(out).toContain('测试顺序');
    expect(out).toContain('✅ gpt-6-astra (TTFT 420ms / 1.25s · 38.4 tok/s) (实际返回: codex-gpt-5)');
    expect(out).toContain('❌ gpt-5.6-sol (310ms)');
    expect(out).toContain('模型返回');
    expect(out).toContain('我是 Codex（基于 GPT-5）');
    expect(out).toContain('模型列表 (共 3 个)');
    // tools failed active probe, so 🛠️ is excluded for gpt-6-astra while 👁 🧠 🔣 📎 remain
    expect(out).toContain('1. gpt-6-astra ✅ 👁 🧠 🔣 📎');
    expect(out).toContain('2. gpt-5.6-sol ❌ 👁 🛠️');
    expect(out).toContain('3. codex-auto-review');
  });

  it('builds {{API_KEY}} placeholder payload alongside masked report', () => {
    const payload = buildCopyReportPayload({
      format: 'telegram',
      testedOnly: true,
      keyMasked: 'sk-z8kGc…hmlc',
      vendorHint: 'New API',
      baseUrl: 'https://jojocode.com/v1',
      protocol: 'openaiChat',
      models: SAMPLE_MODELS,
      results: SAMPLE_RESULTS,
      testedOrder: ['gpt-6-astra'],
      language: 'en',
    });

    expect(payload.reportMasked).toContain('Key: sk-z8kGc…hmlc');
    expect(payload.reportMasked).not.toContain('codex-auto-review');
    expect(payload.reportTemplateWithKeyPlaceholder).toContain(
      `Key: ${API_KEY_PLACEHOLDER}`,
    );
  });

  it('formats Markdown table report and respects testedOnly', () => {
    const md = formatEndpointReport({
      format: 'markdown',
      testedOnly: true,
      keyMasked: 'sk-test…1234',
      vendorHint: 'New API',
      baseUrl: 'https://jojocode.com/v1',
      protocol: 'openaiResponses',
      models: SAMPLE_MODELS,
      results: SAMPLE_RESULTS,
      testedOrder: ['gpt-6-astra', 'gpt-5.6-sol'],
      language: 'en',
    });

    expect(md).toContain('### New API — Endpoint Verification Report');
    expect(md).toContain('| # | Model | Status | TTFT | Total | tok/s | Capabilities | Reply / Note |');
    expect(md).toContain('`gpt-6-astra`');
    expect(md).toContain('Returned: `codex-gpt-5`');
    expect(md).not.toContain('codex-auto-review');
  });

  it('orders and filters capability emojis consistently', () => {
    expect(
      formatCapabilityEmojis([
        { capability: 'imageGen', source: 'metadata' },
        { capability: 'vision', source: 'inferred' },
        { capability: 'tools', source: 'failed' },
      ]),
    ).toBe('👁 🎨');
  });
});
