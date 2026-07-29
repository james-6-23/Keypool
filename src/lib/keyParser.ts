/**
 * Client-side parser for the bulk-import paste box.
 *
 * WHY THIS EXISTS AND WHY IT IS A RISK
 * ------------------------------------
 * `keys_add_bulk` takes `{ raw: string }` and does its own parsing on the Rust
 * side (CONTRACT.md §3.2). This parser exists only so the import dialog can
 * show a count *before* submitting. That means two independent implementations
 * of "is this a valid key", and CONTRACT.md never defines the rule.
 *
 * Assumed rule, pending a contract amendment:
 *   - split on newlines and commas
 *   - trim surrounding whitespace, drop empty fragments
 *   - valid iff it starts with `sk-or-v1-` and has a non-empty remainder
 *   - dedupe is exact and case-sensitive
 *
 * The backend MUST implement the identical rule or the preview count will
 * disagree with the `{added, duplicates, invalid}` the user gets back.
 *
 * Note also that `duplicates` here can only ever mean "repeated within this
 * paste". Duplicates against keys already in the pool are undetectable on the
 * client, because `keyMasked` never returns plaintext (§3.1) so there is
 * nothing to compare against. Only the backend can report those.
 */

export const KEY_PREFIX = 'sk-or-v1-';

export interface ParsedKeys {
  /** Unique, valid keys in first-seen order. This is what gets submitted. */
  valid: string[];
  /** Fragments that failed the prefix test, in order, deduped for display. */
  invalid: string[];
  /** Count of valid keys that repeated a key already seen in this paste. */
  duplicates: number;
  /** Non-empty fragments found, i.e. valid.length + duplicates + invalidTotal. */
  totalFragments: number;
}

export function isValidKey(candidate: string): boolean {
  return (
    candidate.startsWith(KEY_PREFIX) && candidate.length > KEY_PREFIX.length
  );
}

export function parseKeys(raw: string): ParsedKeys {
  const fragments = raw
    .split(/[\n,]/)
    .map((fragment) => fragment.trim())
    .filter((fragment) => fragment.length > 0);

  const seen = new Set<string>();
  const valid: string[] = [];
  const invalidSeen = new Set<string>();
  const invalid: string[] = [];
  let duplicates = 0;

  for (const fragment of fragments) {
    if (!isValidKey(fragment)) {
      if (!invalidSeen.has(fragment)) {
        invalidSeen.add(fragment);
        invalid.push(fragment);
      }
      continue;
    }
    if (seen.has(fragment)) {
      duplicates += 1;
      continue;
    }
    seen.add(fragment);
    valid.push(fragment);
  }

  return { valid, invalid, duplicates, totalFragments: fragments.length };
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
