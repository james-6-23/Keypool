import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { PoolIcon, matchVendorIconId, resolvePoolBrandIcon } from './PoolIcon';
import { CUSTOM_POOL_CHANNEL_PRESETS } from '@/lib/customPoolPresets';
import type { CustomPool } from '@/lib/ipc';

function makePool(overrides: Partial<CustomPool>): CustomPool {
  const now = new Date().toISOString();
  return {
    slug: 'custom-relay',
    displayName: 'Custom Relay',
    baseUrl: 'https://relay.example.com',
    protocolPreset: 'openAiCompatible',
    openaiAuthScheme: null,
    anthropicAuthScheme: null,
    openaiPathPrefix: null,
    anthropicMessagesPath: null,
    balanceMode: 'none',
    balancePath: null,
    livenessMode: 'modelsEndpoint',
    livenessModel: null,
    keyPrefixHint: null,
    scheduledProbeIntervalSecs: null,
    lastScheduledProbeAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('matchVendorIconId', () => {
  it('matches all supported channel presets and major AI vendors', () => {
    expect(matchVendorIconId('https://api.anthropic.com')).toBe('claude');
    expect(matchVendorIconId('anthropic')).toBe('claude');
    expect(matchVendorIconId('Claude Official')).toBe('claude');

    expect(matchVendorIconId('https://api.openai.com')).toBe('openai');
    expect(matchVendorIconId('openai-2')).toBe('openai');

    expect(matchVendorIconId('https://api.x.ai')).toBe('grok');
    expect(matchVendorIconId('xai')).toBe('grok');
    expect(matchVendorIconId('xai-2')).toBe('grok');
    expect(matchVendorIconId('xAI / Grok')).toBe('grok');

    // Groq's official OpenAI-compatible URL contains `/openai` — Groq must win.
    expect(matchVendorIconId('https://api.groq.com/openai')).toBe('groq');
    expect(matchVendorIconId('groq')).toBe('groq');

    expect(matchVendorIconId('http://127.0.0.1:11434')).toBe('ollama');
    expect(matchVendorIconId('ollama')).toBe('ollama');

    expect(matchVendorIconId('https://api.siliconflow.cn')).toBe('siliconflow');
    expect(matchVendorIconId('硅基流动')).toBe('siliconflow');

    expect(matchVendorIconId('https://api.minimaxi.com')).toBe('minimax');
    expect(matchVendorIconId('https://api.cerebras.ai')).toBe('cerebras');
    expect(matchVendorIconId('https://api.z.ai')).toBe('zai');
    expect(matchVendorIconId('Z.ai')).toBe('zai');
    expect(matchVendorIconId('zai-2')).toBe('zai');
    expect(matchVendorIconId('https://opencode.ai/zen/go')).toBe('opencode');
    expect(matchVendorIconId('https://open.bigmodel.cn')).toBe('zhipu');
    // `zai` must not match inside unrelated words.
    expect(matchVendorIconId('mosaic-relay')).toBeNull();
    expect(matchVendorIconId('https://integrate.api.nvidia.com')).toBe(
      'nvidia',
    );
    expect(matchVendorIconId('https://generativelanguage.googleapis.com')).toBe(
      'gemini',
    );

    expect(matchVendorIconId('newapi')).toBe('newapi');
    expect(matchVendorIconId('new-api')).toBe('newapi');
    expect(matchVendorIconId('New API')).toBe('newapi');
    expect(matchVendorIconId('One API Relay')).toBe('newapi');

    expect(matchVendorIconId('https://generativelanguage.googleapis.com')).toBe(
      'gemini',
    );
    expect(matchVendorIconId('nvidia')).toBe('nvidia');
    expect(matchVendorIconId('dashscope.aliyuncs.com')).toBe('qwen');
    expect(matchVendorIconId('通义千问')).toBe('qwen');
    expect(matchVendorIconId('mistral')).toBe('mistral');
    expect(matchVendorIconId('kimi')).toBe('moonshot');
    expect(matchVendorIconId('bigmodel.cn')).toBe('zhipu');
    expect(matchVendorIconId('huggingface')).toBe('huggingface');
    expect(matchVendorIconId('openrouter.ai')).toBe('openrouter');
    expect(matchVendorIconId('api.deepseek.com')).toBe('deepseek');
  });

  it('returns null for generic unknown relays and avoids xai substring false positives', () => {
    expect(matchVendorIconId('https://relay.example.com')).toBeNull();
    expect(matchVendorIconId('my-company-relay')).toBeNull();
    expect(matchVendorIconId('https://maxai.example.com')).toBeNull();
    expect(matchVendorIconId('', null, undefined)).toBeNull();
  });
});

describe('resolvePoolBrandIcon', () => {
  it('resolves built-in providers directly', () => {
    expect(resolvePoolBrandIcon({ provider: 'openRouter' })).toBe('openrouter');
    expect(resolvePoolBrandIcon({ provider: 'deepSeek' })).toBe('deepseek');
  });

  it('resolves custom pools from provider slug when pool metadata is unavailable', () => {
    expect(resolvePoolBrandIcon({ provider: 'custom:anthropic' })).toBe(
      'claude',
    );
    expect(resolvePoolBrandIcon({ provider: 'custom:openai-2' })).toBe(
      'openai',
    );
    expect(resolvePoolBrandIcon({ provider: 'custom:ollama' })).toBe('ollama');
    expect(resolvePoolBrandIcon({ provider: 'custom:groq' })).toBe('groq');
    expect(resolvePoolBrandIcon({ provider: 'custom:xai' })).toBe('grok');
    expect(resolvePoolBrandIcon({ provider: 'custom:siliconflow' })).toBe(
      'siliconflow',
    );
    expect(resolvePoolBrandIcon({ provider: 'custom:newapi' })).toBe('newapi');
    expect(resolvePoolBrandIcon({ provider: 'custom:my-relay' })).toBeNull();
  });

  it('prefers pool.baseUrl over slug when both exist, and falls back to slug/displayName', () => {
    const editedPool = makePool({
      slug: 'my-relay',
      displayName: 'My Relay',
      baseUrl: 'https://api.anthropic.com',
    });
    expect(resolvePoolBrandIcon({ pool: editedPool })).toBe('claude');

    const newApiPool = makePool({
      slug: 'newapi',
      displayName: 'New API',
      baseUrl: 'https://relay.example.com',
    });
    expect(resolvePoolBrandIcon({ pool: newApiPool })).toBe('newapi');

    expect(
      resolvePoolBrandIcon({
        provider: 'custom:my-relay',
        pools: [editedPool],
      }),
    ).toBe('claude');
  });

  it('matches every non-blank CustomPoolDialog channel preset icon identically', () => {
    for (const preset of CUSTOM_POOL_CHANNEL_PRESETS) {
      if (preset.isBlank || preset.icon === 'custom') continue;
      const pool = makePool({
        slug: preset.defaultSlug,
        displayName: preset.id,
        baseUrl: preset.requiresCustomBaseUrl
          ? 'https://relay.example.com'
          : preset.baseUrl,
      });
      expect(resolvePoolBrandIcon({ pool })).toBe(preset.icon);
    }
  });
});

describe('<PoolIcon />', () => {
  it('renders brand SVG icons for Anthropic, OpenAI, and Ollama custom pools (not generic Server)', () => {
    const anthropicPool = makePool({
      slug: 'anthropic',
      displayName: 'Anthropic',
      baseUrl: 'https://api.anthropic.com',
      protocolPreset: 'anthropicCompatible',
    });
    const { container: anthropicView } = render(
      <PoolIcon provider="custom:anthropic" pool={anthropicPool} size={14} />,
    );
    expect(
      anthropicView.querySelector('[data-pool-icon="claude"]'),
    ).not.toBeNull();
    expect(anthropicView.querySelector('svg.lucide-server')).toBeNull();

    const openaiPool = makePool({
      slug: 'openai-2',
      displayName: 'OpenAI',
      baseUrl: 'https://api.openai.com',
    });
    const { container: openaiView } = render(
      <PoolIcon provider="custom:openai-2" pool={openaiPool} size={14} />,
    );
    expect(
      openaiView.querySelector('[data-pool-icon="openai"]'),
    ).not.toBeNull();
    expect(openaiView.querySelector('svg.lucide-server')).toBeNull();

    const ollamaPool = makePool({
      slug: 'local-llm',
      displayName: 'Local LLM',
      baseUrl: 'http://127.0.0.1:11434',
    });
    const { container: ollamaView } = render(
      <PoolIcon provider="custom:local-llm" pool={ollamaPool} size={14} />,
    );
    expect(
      ollamaView.querySelector('[data-pool-icon="ollama"]'),
    ).not.toBeNull();
    expect(ollamaView.querySelector('svg.lucide-server')).toBeNull();
  });

  it('falls back to generic Server icon only for unknown custom relays', () => {
    const unknownPool = makePool({
      slug: 'my-relay',
      displayName: 'My Relay',
      baseUrl: 'https://relay.example.com',
    });
    const { container } = render(
      <PoolIcon provider="custom:my-relay" pool={unknownPool} size={14} />,
    );
    expect(
      container.querySelector('[data-pool-icon="generic"]'),
    ).not.toBeNull();
    expect(container.querySelector('svg.lucide-server')).not.toBeNull();
  });
});
