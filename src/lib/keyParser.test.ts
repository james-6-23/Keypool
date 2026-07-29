import { describe, expect, it } from 'vitest';
import { isValidKey, maskKey, parseKeys } from './keyParser';

const A = `sk-or-v1-${'a'.repeat(64)}`;
const B = `sk-or-v1-${'b'.repeat(64)}`;
const C = `sk-or-v1-${'c'.repeat(64)}`;

describe('parseKeys', () => {
  it('returns an empty result for empty input', () => {
    expect(parseKeys('')).toEqual({
      valid: [],
      invalid: [],
      duplicates: 0,
      totalFragments: 0,
    });
  });

  it('parses newline-separated keys', () => {
    const result = parseKeys(`${A}\n${B}`);
    expect(result.valid).toEqual([A, B]);
    expect(result.invalid).toEqual([]);
    expect(result.duplicates).toBe(0);
  });

  it('parses comma-separated keys', () => {
    expect(parseKeys(`${A},${B}`).valid).toEqual([A, B]);
  });

  it('parses newlines and commas mixed together', () => {
    const result = parseKeys(`${A},${B}\n${C}`);
    expect(result.valid).toEqual([A, B, C]);
    expect(result.totalFragments).toBe(3);
  });

  it('trims surrounding whitespace on every fragment', () => {
    const result = parseKeys(`   ${A}   \n\t${B}\t`);
    expect(result.valid).toEqual([A, B]);
  });

  it('ignores blank lines and trailing separators', () => {
    const result = parseKeys(`${A}\n\n\n   \n${B},\n,`);
    expect(result.valid).toEqual([A, B]);
    expect(result.totalFragments).toBe(2);
  });

  it('dedupes repeats within the paste and counts them', () => {
    const result = parseKeys(`${A}\n${B}\n${A}\n${A}`);
    expect(result.valid).toEqual([A, B]);
    expect(result.duplicates).toBe(2);
  });

  it('rejects fragments without the sk-or-v1- prefix', () => {
    const result = parseKeys(`${A}\nsk-ant-nope\nhello world`);
    expect(result.valid).toEqual([A]);
    expect(result.invalid).toEqual(['sk-ant-nope', 'hello world']);
  });

  it('rejects the bare prefix with no body', () => {
    const result = parseKeys('sk-or-v1-');
    expect(result.valid).toEqual([]);
    expect(result.invalid).toEqual(['sk-or-v1-']);
  });

  it('dedupes the invalid list for display but keeps first-seen order', () => {
    const result = parseKeys('bad\nbad\nworse');
    expect(result.invalid).toEqual(['bad', 'worse']);
  });

  it('is case-sensitive when deduping', () => {
    const upper = A.toUpperCase();
    const result = parseKeys(`${A}\n${upper}`);
    // The uppercase variant fails the prefix test, so it is invalid, not a dupe.
    expect(result.valid).toEqual([A]);
    expect(result.duplicates).toBe(0);
    expect(result.invalid).toEqual([upper]);
  });

  it('counts totalFragments across valid, duplicate and invalid', () => {
    const result = parseKeys(`${A}\n${A}\nnope`);
    expect(result.totalFragments).toBe(3);
    expect(
      result.valid.length + result.duplicates + result.invalid.length,
    ).toBe(3);
  });
});

describe('isValidKey', () => {
  it('accepts a well-formed key', () => {
    expect(isValidKey(A)).toBe(true);
  });

  it('rejects other providers and empty strings', () => {
    expect(isValidKey('sk-ant-abc')).toBe(false);
    expect(isValidKey('sk-or-v2-abc')).toBe(false);
    expect(isValidKey('')).toBe(false);
  });
});

describe('maskKey', () => {
  it('keeps the prefix and elides the middle', () => {
    expect(maskKey(A)).toBe('sk-or-v1-aaa...aaaa');
  });

  it('leaves very short bodies alone rather than producing nonsense', () => {
    expect(maskKey('sk-or-v1-abc')).toBe('sk-or-v1-abc');
  });
});
