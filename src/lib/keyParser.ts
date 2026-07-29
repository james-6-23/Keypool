/**
 * Client-side parser for the bulk-import paste box.
 *
 * Implements CONTRACT.md §3.2.1 verbatim. That section is normative and the
 * Rust side implements the same six rules, so the pre-submit preview and the
 * post-submit result agree:
 *
 *   1. split on `\n` and `,`
 *   2. trim() each fragment
 *   3. drop empty fragments (they count towards nothing)
 *   4. valid iff it starts with `sk-or-v1-` AND has >= 8 chars after the
 *      prefix; otherwise `badPrefix` / `tooShort`
 *   5. dedupe case-sensitively, byte for byte
 *   6. order of checks: validity, then duplicate-within-paste, then
 *      already-in-pool (backend only)
 *
 * Per §3.2.1 the client cannot evaluate rule 6's third step: stored keys are
 * masked, so there is no plaintext to compare against. The import dialog says
 * so rather than pretending otherwise.
 */

import type { InvalidKeyEntry, InvalidKeyReason } from './ipc/types';

export const KEY_PREFIX = 'sk-or-v1-';
/** §3.2.1 rule 4. */
export const MIN_BODY_LENGTH = 8;

export interface ParsedKeys {
  /** Unique, valid keys in first-seen order. This is what gets submitted. */
  valid: string[];
  /** Rejected fragments as {index, reason}. Never carries the raw content. */
  invalid: InvalidKeyEntry[];
  /** Valid keys that repeated one already seen in this paste. */
  duplicatesInPaste: number;
  /** Non-empty fragments seen, i.e. valid + duplicatesInPaste + invalid. */
  totalFragments: number;
}

/** Returns null when the candidate is valid. */
export function keyRejectionReason(candidate: string): InvalidKeyReason | null {
  if (!candidate.startsWith(KEY_PREFIX)) return 'badPrefix';
  if (candidate.length - KEY_PREFIX.length < MIN_BODY_LENGTH) return 'tooShort';
  return null;
}

export function isValidKey(candidate: string): boolean {
  return keyRejectionReason(candidate) === null;
}

export function parseKeys(raw: string): ParsedKeys {
  // Rules 1-3. Empty fragments are dropped before indexing, so `index` is a
  // position among non-empty fragments.
  const fragments = raw
    .split(/[\n,]/)
    .map((fragment) => fragment.trim())
    .filter((fragment) => fragment.length > 0);

  const seen = new Set<string>();
  const valid: string[] = [];
  const invalid: InvalidKeyEntry[] = [];
  let duplicatesInPaste = 0;

  fragments.forEach((fragment, index) => {
    // Rule 6: validity first.
    const reason = keyRejectionReason(fragment);
    if (reason !== null) {
      invalid.push({ index, reason });
      return;
    }
    // Then duplicate-within-paste. Rule 5: exact, case-sensitive.
    if (seen.has(fragment)) {
      duplicatesInPaste += 1;
      return;
    }
    seen.add(fragment);
    valid.push(fragment);
  });

  return {
    valid,
    invalid,
    duplicatesInPaste,
    totalFragments: fragments.length,
  };
}

/**
 * Mirrors the backend's masking so mock-added keys look like real ones.
 * CONTRACT.md §3.1 gives the shape as `"sk-or-v1-abc...xyz"`.
 */
export function maskKey(plaintext: string): string {
  const body = plaintext.slice(KEY_PREFIX.length);
  if (body.length <= 6) return `${KEY_PREFIX}${body}`;
  return `${KEY_PREFIX}${body.slice(0, 3)}...${body.slice(-4)}`;
}

export const INVALID_REASON_LABEL: Record<InvalidKeyReason, string> = {
  badPrefix: 'does not start with sk-or-v1-',
  tooShort: 'too short to be a key',
};
