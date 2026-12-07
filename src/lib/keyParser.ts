/**
 * Client-side parser for the bulk-import paste box.
 *
 * Implements CONTRACT.md §3.2.1 verbatim. That section is normative and the
 * Rust side implements the same six rules, so the pre-submit preview and the
 * post-submit result agree:
 *
 *   1. split on `\n` into PHYSICAL LINES, 0-based. Blank lines still consume a
 *      line number — they are not skipped.
 *   2. split each line on `,` into segments; one line may hold several keys
 *   3. trim() each segment; drop empty ones (they count towards nothing and do
 *      not affect line numbering)
 *   4. OpenRouter keys start with `sk-or-v1-`; DeepSeek keys start with `sk-`
 *      but explicitly exclude the OpenRouter prefix. Both need >= 8 **UTF-8
 *      bytes** after their prefix; otherwise `badPrefix` / `tooShort`
 *   5. dedupe case-sensitively, byte for byte
 *   6. order of checks: validity, then duplicate-within-paste, then
 *      already-in-pool (backend only)
 *
 * `line` is a physical line number rather than a segment ordinal because its
 * only job is highlighting the offending line in the textarea the user is
 * looking at. The two numbers diverge the moment a line holds comma-separated
 * keys, and dropping blank lines before numbering would shift every subsequent
 * highlight onto the wrong row.
 *
 * Per §3.2.1 the client cannot evaluate rule 6's third step: stored keys are
 * masked, so there is no plaintext to compare against. The import dialog says
 * so rather than pretending otherwise.
 */

import {
  isCustomProvider,
  type InvalidKeyEntry,
  type InvalidKeyReason,
  type KeyProvider,
} from './ipc/types';

export const KEY_PREFIX = 'sk-or-v1-';
export const DEEPSEEK_KEY_PREFIX = 'sk-';
/** §3.2.1 rule 4 — bytes, not characters. */
export const MIN_BODY_BYTES = 8;

export interface ParsedKeys {
  /** Unique, valid keys in first-seen order. This is what gets submitted. */
  valid: string[];
  /**
   * Rejected segments as {line, reason}. Never carries raw content. A line
   * with several bad segments appears once per bad segment.
   */
  invalid: InvalidKeyEntry[];
  /** Valid keys that repeated one already seen in this paste. */
  duplicatesInPaste: number;
  /** Non-empty segments seen, i.e. valid + duplicatesInPaste + invalid. */
  totalSegments: number;
}

const encoder = new TextEncoder();

/** UTF-8 byte length, which is what §3.2.1 rule 4 measures. */
export function byteLength(value: string): number {
  return encoder.encode(value).length;
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

/** Returns null when the candidate is valid. */
export function keyRejectionReason(
  candidate: string,
  provider: KeyProvider = 'openRouter',
): InvalidKeyReason | null {
  if (isCustomProvider(provider)) {
    if (candidate.length === 0 || CONTROL_CHAR_RE.test(candidate)) {
      return 'badPrefix';
    }
    return null;
  }
  const prefix = provider === 'openRouter' ? KEY_PREFIX : DEEPSEEK_KEY_PREFIX;
  if (
    !candidate.startsWith(prefix) ||
    (provider === 'deepSeek' && candidate.startsWith(KEY_PREFIX))
  ) {
    return 'badPrefix';
  }
  if (byteLength(candidate.slice(prefix.length)) < MIN_BODY_BYTES) {
    return 'tooShort';
  }
  return null;
}

export function isValidKey(
  candidate: string,
  provider: KeyProvider = 'openRouter',
): boolean {
  return keyRejectionReason(candidate, provider) === null;
}

export function parseKeys(
  raw: string,
  provider: KeyProvider = 'openRouter',
): ParsedKeys {
  const seen = new Set<string>();
  const valid: string[] = [];
  const invalid: InvalidKeyEntry[] = [];
  let duplicatesInPaste = 0;
  let totalSegments = 0;

  // Rule 1: physical lines, blank ones included so line numbers stay aligned
  // with what the user sees in the textarea.
  const lines = raw.split('\n');

  lines.forEach((rawLine, line) => {
    // Rule 2 then rule 3.
    for (const segment of rawLine.split(',')) {
      const trimmed = segment.trim();
      if (trimmed.length === 0) continue;
      totalSegments += 1;

      // Rule 6: validity first.
      const reason = keyRejectionReason(trimmed, provider);
      if (reason !== null) {
        invalid.push({ line, reason });
        continue;
      }
      // Then duplicate-within-paste. Rule 5: exact, case-sensitive.
      if (seen.has(trimmed)) {
        duplicatesInPaste += 1;
        continue;
      }
      seen.add(trimmed);
      valid.push(trimmed);
    }
  });

  return { valid, invalid, duplicatesInPaste, totalSegments };
}

/**
 * Mirrors the backend's provider-neutral masking so mock-added keys look like
 * real ones without assuming a prefix length.
 */
export function maskKey(plaintext: string): string {
  const chars = [...plaintext];
  if (chars.length <= 12) return '*'.repeat(chars.length);
  return `${chars.slice(0, 12).join('')}...${chars.slice(-4).join('')}`;
}

/**
 * Locale keys, not prose. The reason itself is a discriminator from the
 * contract and must stay untranslated; only its rendering is looked up.
 */
export const INVALID_REASON_KEY: Record<InvalidKeyReason, string> = {
  badPrefix: 'import.reason.badPrefix',
  tooShort: 'import.reason.tooShort',
};

/** Distinct line numbers, for summarising "3 lines will be skipped". */
export function invalidLines(entries: readonly InvalidKeyEntry[]): number[] {
  return [...new Set(entries.map((e) => e.line))].sort((a, b) => a - b);
}
