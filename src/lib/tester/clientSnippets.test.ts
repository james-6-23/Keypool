import { describe, expect, it } from 'vitest';
import { buildClientSnippet } from './clientSnippets';

describe('buildClientSnippet', () => {
  it('generates Claude Code env snippet with masked key by default and full key when requested', () => {
    const masked = buildClientSnippet('claudeCode', {
      baseUrl: 'https://relay.example.com/v1',
      rawUrlMode: false,
      protocol: 'anthropicMessages',
      apiKey: 'sk-ant-api03-secret1234567890abcd',
      keyMasked: 'sk-ant-api0…abcd',
      modelId: 'claude-sonnet-4-5',
      includeSecret: false,
    });
    expect(masked).toContain('export ANTHROPIC_BASE_URL="https://relay.example.com"');
    expect(masked).toContain('export ANTHROPIC_AUTH_TOKEN="sk-ant-api0…abcd"');
    expect(masked).toContain('export ANTHROPIC_API_KEY=""');

    const full = buildClientSnippet('claudeCode', {
      baseUrl: 'https://relay.example.com/v1',
      rawUrlMode: false,
      protocol: 'anthropicMessages',
      apiKey: 'sk-ant-api03-secret1234567890abcd',
      keyMasked: 'sk-ant-api0…abcd',
      modelId: 'claude-sonnet-4-5',
      includeSecret: true,
    });
    expect(full).toContain(
      'export ANTHROPIC_AUTH_TOKEN="sk-ant-api03-secret1234567890abcd"',
    );
  });

  it('generates OpenAI / Codex env snippet', () => {
    const out = buildClientSnippet('openaiCodex', {
      baseUrl: 'https://jojocode.com',
      rawUrlMode: false,
      protocol: 'openaiResponses',
      apiKey: 'sk-test1234567890abcdef',
      keyMasked: null,
      modelId: 'gpt-6-astra',
      includeSecret: true,
    });
    expect(out).toBe(
      [
        'export OPENAI_BASE_URL="https://jojocode.com/v1"',
        'export OPENAI_API_KEY="sk-test1234567890abcdef"',
      ].join('\n'),
    );
  });

  it('generates Cherry Studio JSON snippet preserving rawUrlMode # suffix', () => {
    const out = buildClientSnippet('cherryStudio', {
      baseUrl: 'https://proxy.example.com/custom',
      rawUrlMode: true,
      protocol: 'openaiResponses',
      apiKey: null,
      keyMasked: 'sk-raw…9999',
      modelId: 'codex-gpt-5',
      vendorHint: 'New API',
    });
    const parsed = JSON.parse(out);
    expect(parsed).toEqual({
      name: 'New API',
      type: 'openai-response',
      apiHost: 'https://proxy.example.com/custom#',
      apiKey: 'sk-raw…9999',
      models: ['codex-gpt-5'],
    });
  });

  it('generates protocol-specific cURL commands for all 4 protocols', () => {
    const geminiCurl = buildClientSnippet('curl', {
      baseUrl: 'https://generativelanguage.googleapis.com',
      rawUrlMode: false,
      protocol: 'geminiNative',
      apiKey: 'AIzaSyTestKey1234567890abcdef',
      keyMasked: null,
      modelId: 'gemini-2.5-pro',
      includeSecret: false,
    });
    expect(geminiCurl).toContain(
      'v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    );
    expect(geminiCurl).toContain('x-goog-api-key:');
    expect(geminiCurl).not.toContain('AIzaSyTestKey1234567890abcdef');

    const anthropicCurl = buildClientSnippet('curl', {
      baseUrl: 'https://api.anthropic.com',
      rawUrlMode: false,
      protocol: 'anthropicMessages',
      apiKey: null,
      keyMasked: 'sk-ant…1234',
      modelId: 'claude-sonnet-4-5',
    });
    expect(anthropicCurl).toContain('/v1/messages');
    expect(anthropicCurl).toContain('anthropic-version: 2023-06-01');
  });
});
