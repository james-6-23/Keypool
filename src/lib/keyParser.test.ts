import { describe, expect, it } from 'vitest';
import {
  byteLength,
  invalidLines,
  isValidKey,
  keyRejectionReason,
  maskKey,
  parseKeys,
} from './keyParser';

const A = `sk-or-v1-${'a'.repeat(64)}`;
const B = `sk-or-v1-${'b'.repeat(64)}`;
const C = `sk-or-v1-${'c'.repeat(64)}`;

/** Exactly the §3.2.1 minimum: prefix + 8 bytes. */
const MIN_VALID = `sk-or-v1-${'x'.repeat(8)}`;
/** One byte under the minimum. */
const TOO_SHORT = `sk-or-v1-${'x'.repeat(7)}`;

describe('parseKeys — CONTRACT.md §3.2.1', () => {
  it('returns an empty result for empty input', () => {
    expect(parseKeys('')).toEqual({
      valid: [],
      invalid: [],
      duplicatesInPaste: 0,
      totalSegments: 0,
    });
  });

  it('rule 1: splits on newlines', () => {
    expect(parseKeys(`${A}\n${B}`).valid).toEqual([A, B]);
  });

  it('rule 2: a single line may hold several comma-separated keys', () => {
    const result = parseKeys(`${A},${B},${C}`);
    expect(result.valid).toEqual([A, B, C]);
    expect(result.totalSegments).toBe(3);
  });

  it('rules 1+2: mixed newlines and commas', () => {
    const result = parseKeys(`${A},${B}\n${C}`);
    expect(result.valid).toEqual([A, B, C]);
    expect(result.totalSegments).toBe(3);
  });

  it('rule 3: trims each segment', () => {
    expect(parseKeys(`   ${A}   \n\t${B}\t`).valid).toEqual([A, B]);
    expect(parseKeys(` ${A} , ${B} `).valid).toEqual([A, B]);
  });

  it('rule 3: drops empty segments without counting them', () => {
    const result = parseKeys(`${A}\n\n\n   \n${B},\n,`);
    expect(result.valid).toEqual([A, B]);
    expect(result.totalSegments).toBe(2);
  });

  it('rule 4: accepts exactly 8 bytes after the prefix', () => {
    const result = parseKeys(MIN_VALID);
    expect(result.valid).toEqual([MIN_VALID]);
    expect(result.invalid).toEqual([]);
  });

  it('rule 4: rejects 7 bytes after the prefix as tooShort', () => {
    expect(parseKeys(TOO_SHORT).invalid).toEqual([
      { line: 0, reason: 'tooShort' },
    ]);
  });

  it('rule 4: measures BYTES, not characters', () => {
    // Four 3-byte characters = 12 bytes but only 4 chars. A character-based
    // check would wrongly reject this.
    const multibyte = `sk-or-v1-${'字'.repeat(4)}`;
    expect(multibyte.slice('sk-or-v1-'.length).length).toBe(4);
    expect(byteLength(multibyte.slice('sk-or-v1-'.length))).toBe(12);
    expect(parseKeys(multibyte).valid).toEqual([multibyte]);

    // Two 3-byte chars = 6 bytes, under the limit, so it is still tooShort.
    const short = `sk-or-v1-${'字'.repeat(2)}`;
    expect(parseKeys(short).invalid).toEqual([{ line: 0, reason: 'tooShort' }]);
  });

  it('rule 4: rejects a wrong prefix as badPrefix', () => {
    expect(parseKeys('sk-ant-abcdefghijkl').invalid).toEqual([
      { line: 0, reason: 'badPrefix' },
    ]);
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
    expect(result.invalid).toEqual([{ line: 1, reason: 'badPrefix' }]);
  });

  it('rule 6: validity is judged before duplication', () => {
    const result = parseKeys('nope\nnope');
    expect(result.duplicatesInPaste).toBe(0);
    expect(result.invalid).toEqual([
      { line: 0, reason: 'badPrefix' },
      { line: 1, reason: 'badPrefix' },
    ]);
  });
});

describe('invalid[].line is a PHYSICAL line number', () => {
  it('counts blank lines, so highlights stay aligned', () => {
    // If blank lines were skipped, `bad` would be reported as line 1 and the
    // UI would highlight the wrong row — defeating the field's whole purpose.
    const result = parseKeys(`${A}\n\n\nbad\n${B}`);
    expect(result.invalid).toEqual([{ line: 3, reason: 'badPrefix' }]);
  });

  it('counts leading blank lines', () => {
    expect(parseKeys(`\n\nbad`).invalid).toEqual([
      { line: 2, reason: 'badPrefix' },
    ]);
  });

  it('reports the same line once per bad segment on that line', () => {
    // Two bad segments on one physical line. The contract explicitly permits
    // duplicate `line` values here; the UI highlights the whole line.
    const result = parseKeys(`${A}\nbad1,bad2`);
    expect(result.invalid).toEqual([
      { line: 1, reason: 'badPrefix' },
      { line: 1, reason: 'badPrefix' },
    ]);
    expect(invalidLines(result.invalid)).toEqual([1]);
  });

  it('does not drift when a line holds several valid keys', () => {
    // Segment ordinal would say 3; the physical line is 1.
    const result = parseKeys(`${A},${B},${C}\nbad`);
    expect(result.invalid).toEqual([{ line: 1, reason: 'badPrefix' }]);
  });

  it('mixes valid and invalid segments on the same line', () => {
    const result = parseKeys(`${A},bad,${B}`);
    expect(result.valid).toEqual([A, B]);
    expect(result.invalid).toEqual([{ line: 0, reason: 'badPrefix' }]);
  });
});

describe('security constraint (§3.2)', () => {
  it('never returns the raw content of an invalid entry', () => {
    // A truncated near-miss is exactly the case the constraint is about: it is
    // usually a real key that lost its tail.
    const nearMiss = `sk-or-v1-${'9'.repeat(3)}`;
    const result = parseKeys(nearMiss);
    expect(JSON.stringify(result.invalid)).not.toContain('9');
    expect(result.invalid).toEqual([{ line: 0, reason: 'tooShort' }]);
  });

  it('leaks nothing even when every line is a near-miss', () => {
    const raw = ['sk-or-v1-abc', 'sk-or-v1-def', 'sk-or-v1-ghi'].join('\n');
    const serialized = JSON.stringify(parseKeys(raw).invalid);
    for (const fragment of ['abc', 'def', 'ghi']) {
      expect(serialized).not.toContain(fragment);
    }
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

describe('DeepSeek keys', () => {
  const deepSeek = `sk-${'d'.repeat(32)}`;

  it('accepts DeepSeek keys only in the DeepSeek pool', () => {
    expect(parseKeys(deepSeek, 'deepSeek').valid).toEqual([deepSeek]);
    expect(parseKeys(deepSeek, 'openRouter').invalid).toEqual([
      { line: 0, reason: 'badPrefix' },
    ]);
  });

  it('never accepts an OpenRouter key as a DeepSeek key', () => {
    expect(parseKeys(A, 'deepSeek').invalid).toEqual([
      { line: 0, reason: 'badPrefix' },
    ]);
  });

  it('measures the minimum after the DeepSeek prefix', () => {
    expect(parseKeys(`sk-${'x'.repeat(8)}`, 'deepSeek').valid).toHaveLength(1);
    expect(parseKeys(`sk-${'x'.repeat(7)}`, 'deepSeek').invalid).toEqual([
      { line: 0, reason: 'tooShort' },
    ]);
  });
});

describe('maskKey', () => {
  it('keeps the prefix and elides the middle', () => {
    expect(maskKey(A)).toBe('sk-or-v1-aaa...aaaa');
  });

  it('leaves very short bodies alone rather than producing nonsense', () => {
    expect(maskKey('sk-or-v1-abc')).toBe('************');
  });

  it('masks DeepSeek keys without assuming the OpenRouter prefix', () => {
    expect(maskKey('sk-1234567890abcdef')).toBe('sk-123456789...cdef');
  });
});

describe('Custom pool keys (§3.2.1)', () => {
  it('accepts arbitrary non-empty printable keys including local placeholders like ollama', () => {
    const parsed = parseKeys('ollama\ncustom-token-123,ollama', 'custom:local-llm');
    expect(parsed.valid).toEqual(['ollama', 'custom-token-123']);
    expect(parsed.duplicatesInPaste).toBe(1);
    expect(parsed.invalid).toEqual([]);
  });

  it('rejects keys containing control characters as badPrefix', () => {
    const parsed = parseKeys('valid-key\nbad\u0007key', 'custom:relay');
    expect(parsed.valid).toEqual(['valid-key']);
    expect(parsed.invalid).toEqual([{ line: 1, reason: 'badPrefix' }]);
  });
});
