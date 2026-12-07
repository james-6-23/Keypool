import { describe, expect, it } from 'vitest';
import { isEndpointForProvider } from '@/lib/ipc/types';
import {
  buildProxyClientSnippet,
  inferCustomPoolPreset,
  normalizePoolBaseUrl,
} from '@/lib/providers';

describe('normalizePoolBaseUrl', () => {
  it('strips OpenAI and Gemini version suffixes to the pool root', () => {
    expect(normalizePoolBaseUrl('https://relay.example.com/v1/')).toBe(
      'https://relay.example.com',
    );
    expect(
      normalizePoolBaseUrl(
        'https://generativelanguage.googleapis.com/v1beta/openai',
      ),
    ).toBe('https://generativelanguage.googleapis.com');
    expect(
      normalizePoolBaseUrl('https://generativelanguage.googleapis.com/v1beta'),
    ).toBe('https://generativelanguage.googleapis.com');
    expect(normalizePoolBaseUrl('https://api.z.ai/api/paas/v4')).toBe(
      'https://api.z.ai/api/paas/v4',
    );
  });
});

describe('inferCustomPoolPreset', () => {
  it('maps a Gemini native hint to the geminiNative preset', () => {
    expect(inferCustomPoolPreset(null, 'geminiNative')).toBe('geminiNative');
    expect(inferCustomPoolPreset(null, 'anthropicMessages')).toBe(
      'anthropicCompatible',
    );
    expect(inferCustomPoolPreset(null, null)).toBe('openAiCompatible');
  });
});

describe('isEndpointForProvider', () => {
  it('attributes Gemini native endpoints to their custom pool', () => {
    expect(
      isEndpointForProvider(
        '/p/gemini/v1beta/models/gemini-2.5-flash:generateContent',
        'custom:gemini',
      ),
    ).toBe(true);
    expect(
      isEndpointForProvider('/p/gemini/v1/chat/completions', 'custom:gemini'),
    ).toBe(true);
    expect(
      isEndpointForProvider(
        '/p/gemini-2/v1beta/models/x:generateContent',
        'custom:gemini',
      ),
    ).toBe(false);
  });
});

describe('buildProxyClientSnippet', () => {
  it('emits Gemini CLI exports pointing at the pool root', () => {
    expect(
      buildProxyClientSnippet('custom:gemini', 'gemini', 3100, 'sk-kp-x'),
    ).toBe(
      [
        'export GOOGLE_GEMINI_BASE_URL="http://127.0.0.1:3100/p/gemini"',
        'export GEMINI_API_KEY="sk-kp-x"',
      ].join('\n'),
    );
  });
});
