import { describe, expect, it } from 'vitest';
import { generateProxyApiKey, PROXY_API_KEY_RE } from './proxyApiKey';

describe('proxy API keys', () => {
  it('generates a header-safe key with 192 bits of random input', () => {
    const first = generateProxyApiKey();
    const second = generateProxyApiKey();

    expect(first).toMatch(PROXY_API_KEY_RE);
    expect(first).toMatch(/^sk-kp-[0-9a-f]{48}$/);
    expect(first).toHaveLength(54);
    expect(second).not.toBe(first);
  });

  it('allows blank to disable auth and rejects unsafe configured values', () => {
    expect(PROXY_API_KEY_RE.test('')).toBe(true);
    expect(PROXY_API_KEY_RE.test('short')).toBe(false);
    expect(PROXY_API_KEY_RE.test('contains space')).toBe(false);
    expect(PROXY_API_KEY_RE.test('contains\nnewline')).toBe(false);
  });
});
