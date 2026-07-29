import { describe, expect, it } from 'vitest';
import {
  isValidKey,
  keyRejectionReason,
  maskKey,
  parseKeys,
} from './keyParser';

const A = `sk-or-v1-${'a'.repeat(64)}`;
const B = `sk-or-v1-${'b'.repeat(64)}`;
const C = `sk-or-v1-${'c'.repeat(64)}`;

/** Exactly the §3.2.1 minimum: prefix + 8 chars. */
const MIN_VALID = `sk-or-v1-${'x'.repeat(8)}`;
/** One char under the minimum. */
const TOO_SHORT = `sk-or-v1-${'x'.repeat(7)}`;

describe('parseKeys — CONTRACT.md §3.2.1', () => {
  it('returns an empty result for empty input', () => {
    expect(parseKeys('')).toEqual({
      valid: [],
      invalid: [],
      duplicatesInPaste: 0,
      totalFragments: 0,
    });
  });

  it('rule 1: splits on newlines', () => {
    expect(parseKeys(`${A}\n${B}`).valid).toEqual([A, B]);
  });

  it('rule 1: splits on commas', () => {
    expect(parseKeys(`${A},${B}`).valid).toEqual([A, B]);
  });

  it('rule 1: handles newlines and commas mixed', () => {
    const result = parseKeys(`${A},${B}\n${C}`);
    expect(result.valid).toEqual([A, B, C]);
    expect(result.totalFragments).toBe(3);
  });

  it('rule 2: trims surrounding whitespace', () => {
    expect(parseKeys(`   ${A}   \n\t${B}\t`).valid).toEqual([A, B]);
  });

  it('rule 3: drops empty fragments and does not count them', () => {
    const result = parseKeys(`${A}\n\n\n   \n${B},\n,`);
    expect(result.valid).toEqual([A, B]);
    expect(result.totalFragments).toBe(2);
  });

  it('rule 4: accepts exactly 8 chars after the prefix', () => {
    const result = parseKeys(MIN_VALID);
    expect(result.valid).toEqual([MIN_VALID]);
    expect(result.invalid).toEqual([]);
  });

  it('rule 4: rejects 7 chars after the prefix as tooShort', () => {
    const result = parseKeys(TOO_SHORT);
    expect(result.valid).toEqual([]);
    expect(result.invalid).toEqual([{ index: 0, reason: 'tooShort' }]);
  });

  it('rule 4: rejects a wrong prefix as badPrefix', () => {
    const result = parseKeys('sk-ant-abcdefghijkl');
    expect(result.invalid).toEqual([{ index: 0, reason: 'badPrefix' }]);
  });

  it('rule 4: the bare prefix is tooShort, not badPrefix', () => {
    expect(keyRejectionReason('sk-or-v1-')).toBe('tooShort');
  });

  it('rule 5: dedupes case-sensitively and counts repeats', () => {
    const result = parseKeys(`${A}\n${B}\n${A}\n${A}`);
    expect(result.valid).toEqual([A, B]);
    expect(result.duplicatesInPaste).toBe(2);
  });

  it('rule 5: an uppercase variant is invalid, not a duplicate', () => {
    const upper = A.toUpperCase();
    const result = parseKeys(`${A}\n${upper}`);
    expect(result.valid).toEqual([A]);
    expect(result.duplicatesInPaste).toBe(0);
    // The uppercased prefix no longer matches, so it fails the prefix test.
    expect(result.invalid).toEqual([{ index: 1, reason: 'badPrefix' }]);
  });

  it('rule 6: validity is judged before duplication', () => {
    // A repeated *invalid* fragment is invalid twice, never a duplicate.
    const result = parseKeys('nope\nnope');
    expect(result.duplicatesInPaste).toBe(0);
    expect(result.invalid).toEqual([
      { index: 0, reason: 'badPrefix' },
      { index: 1, reason: 'badPrefix' },
    ]);
  });

  it('indexes invalid entries by position among non-empty fragments', () => {
    // Blank lines are dropped first, so indices skip them.
    const result = parseKeys(`${A}\n\n\nbad\n${B}`);
    expect(result.invalid).toEqual([{ index: 1, reason: 'badPrefix' }]);
  });

  it('never returns the raw content of an invalid entry', () => {
    // A truncated near-miss is exactly the case the contract's security note
    // is about: it is usually a real key that lost its tail.
    const nearMiss = `sk-or-v1-${'9'.repeat(3)}`;
    const result = parseKeys(nearMiss);
    expect(JSON.stringify(result.invalid)).not.toContain('9');
    expect(result.invalid).toEqual([{ index: 0, reason: 'tooShort' }]);
  });

  it('totalFragments accounts for valid, duplicate and invalid', () => {
    const result = parseKeys(`${A}\n${A}\nnope`);
    expect(result.totalFragments).toBe(3);
    expect(
      result.valid.length + result.duplicatesInPaste + result.invalid.length,
    ).toBe(3);
  });
});

describe('isValidKey', () => {
  it('accepts a well-formed key', () => {
    expect(isValidKey(A)).toBe(true);
  });

  it('rejects other providers, short bodies and empty strings', () => {
    expect(isValidKey('sk-ant-abcdefghij')).toBe(false);
    expect(isValidKey('sk-or-v2-abcdefghij')).toBe(false);
    expect(isValidKey(TOO_SHORT)).toBe(false);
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
