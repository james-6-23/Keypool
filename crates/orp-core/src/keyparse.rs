//! Bulk key-paste parsing — CONTRACT.md §3.2.1.
//!
//! This is a pure function with no database in sight, deliberately. The
//! frontend ships its own implementation of the same rules in
//! `src/lib/keyParser.ts` so it can preview a paste before submitting, and the
//! two must agree clause for clause or the preview and the result contradict
//! each other in front of the user.
//!
//! Steps 1-5 live here. Step 6's last stage — "already in the pool" — needs the
//! key store and is applied by [`crate::store`]; the frontend cannot do that
//! one at all, because it never sees plaintext.

use std::collections::HashSet;

use crate::provider::provider_spec;
use crate::types::{InvalidKeyLine, InvalidKeyReason, KeyProvider};

/// Bytes required after the prefix. **Bytes, not characters** — §3.2.1 clause 4
/// is explicit, and the two differ for any non-ASCII paste.
const MIN_REMAINDER_BYTES: usize = 8;

/// A segment that passed validation and in-paste dedupe.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    /// Physical 0-based line it came from, for the UI to highlight.
    pub line: usize,
    pub secret: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedImport {
    /// Valid and unique within the paste, in the order encountered.
    pub candidates: Vec<Candidate>,
    pub duplicates_in_paste: usize,
    pub invalid: Vec<InvalidKeyLine>,
}

/// §3.2.1 clause 4.
fn validate(segment: &str, provider: &KeyProvider) -> Result<(), InvalidKeyReason> {
    let Some(spec) = provider_spec(provider) else {
        // Custom pools accept any non-empty printable key (e.g. local Ollama
        // placeholder `"ollama"` or arbitrary relay tokens). Control characters
        // are rejected because they cannot travel safely in HTTP headers.
        if segment.chars().any(|c| c.is_control()) {
            return Err(InvalidKeyReason::BadPrefix);
        }
        return Ok(());
    };
    if spec
        .forbidden_prefixes
        .iter()
        .any(|forbidden| segment.starts_with(forbidden))
    {
        return Err(InvalidKeyReason::BadPrefix);
    }
    if !segment.starts_with(spec.key_prefix) {
        return Err(InvalidKeyReason::BadPrefix);
    }
    // Prefixes are pure ASCII and `starts_with` just matched, so this byte
    // index is guaranteed to be a char boundary.
    let remainder = &segment[spec.key_prefix.len()..];
    // `str::len()` is a byte count, which is exactly what clause 4 asks for.
    if remainder.len() < MIN_REMAINDER_BYTES {
        return Err(InvalidKeyReason::TooShort);
    }
    Ok(())
}

/// Parse a pasted blob into candidates, in-paste duplicates and rejects.
pub fn parse_bulk(raw: &str) -> ParsedImport {
    parse_bulk_for(raw, &KeyProvider::OpenRouter)
}

/// Provider-aware variant used by the IPC and CLI import surfaces.
pub fn parse_bulk_for(raw: &str, provider: &KeyProvider) -> ParsedImport {
    let mut out = ParsedImport::default();
    // Byte-exact and case-sensitive (clause 5): two keys differing only in case
    // are two different keys as far as OpenRouter is concerned.
    let mut seen: HashSet<&str> = HashSet::new();

    // Clause 1: physical lines first, and `enumerate` numbers blank ones too.
    // Splitting on both delimiters at once would make `line` a segment ordinal,
    // which is the bug §3.2.1 calls out — the UI highlights lines, not segments.
    for (line, text) in raw.split('\n').enumerate() {
        // Clause 2: a single line may carry several comma-separated keys.
        for segment in text.split(',') {
            // Clause 3. `trim` also disposes of the `\r` in CRLF pastes, which
            // is why Windows input needs no special case.
            let segment = segment.trim();
            if segment.is_empty() {
                continue;
            }

            // Clause 6: validity is decided before duplication. A malformed
            // segment is reported as malformed even if it repeats.
            match validate(segment, provider) {
                Err(reason) => out.invalid.push(InvalidKeyLine { line, reason }),
                Ok(()) => {
                    if seen.insert(segment) {
                        out.candidates.push(Candidate {
                            line,
                            secret: segment.to_string(),
                        });
                    } else {
                        out.duplicates_in_paste += 1;
                    }
                }
            }
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn secrets(p: &ParsedImport) -> Vec<&str> {
        p.candidates.iter().map(|c| c.secret.as_str()).collect()
    }

    #[test]
    fn accepts_a_plain_list() {
        let p = parse_bulk("sk-or-v1-aaaaaaaa\nsk-or-v1-bbbbbbbb");
        assert_eq!(secrets(&p), ["sk-or-v1-aaaaaaaa", "sk-or-v1-bbbbbbbb"]);
        assert_eq!(p.duplicates_in_paste, 0);
        assert!(p.invalid.is_empty());
    }

    #[test]
    fn line_is_the_physical_line_not_the_segment_ordinal() {
        // Three keys on line 0, one bad segment on line 1. Under a segment
        // ordinal the bad one would be numbered 3; §3.2.1 requires 1.
        let p = parse_bulk("sk-or-v1-aaaaaaaa,sk-or-v1-bbbbbbbb,sk-or-v1-cccccccc\nnope");
        assert_eq!(p.candidates.len(), 3);
        assert!(p.candidates.iter().all(|c| c.line == 0));
        assert_eq!(p.invalid.len(), 1);
        assert_eq!(p.invalid[0].line, 1);
    }

    #[test]
    fn blank_lines_still_occupy_a_line_number() {
        // Dropping blanks before numbering would report line 1 and the UI would
        // highlight the wrong row — the exact failure §3.2.1 warns about.
        let p = parse_bulk("\n\n\nnope");
        assert_eq!(p.invalid.len(), 1);
        assert_eq!(p.invalid[0].line, 3);
    }

    #[test]
    fn whitespace_only_segments_are_dropped_without_being_counted() {
        let p = parse_bulk("   \n\t\n  ,  ,  \nsk-or-v1-aaaaaaaa");
        assert_eq!(secrets(&p), ["sk-or-v1-aaaaaaaa"]);
        assert!(p.invalid.is_empty(), "blank input must not be 'invalid'");
        assert_eq!(p.duplicates_in_paste, 0);
        assert_eq!(p.candidates[0].line, 3);
    }

    #[test]
    fn length_is_measured_in_bytes_not_characters() {
        // The discriminating case, and the one the frontend also tests: four
        // CJK characters are 4 chars but 12 UTF-8 bytes. Clause 4 says bytes,
        // so this is VALID. A `chars().count()` implementation calls it
        // `tooShort` and the two sides disagree in front of the user.
        let key = "sk-or-v1-中文中文";
        let prefix_len = provider_spec(&KeyProvider::OpenRouter)
            .unwrap()
            .key_prefix
            .len();
        assert_eq!(key[prefix_len..].chars().count(), 4);
        assert_eq!(key[prefix_len..].len(), 12);

        let p = parse_bulk(key);
        assert_eq!(secrets(&p), [key], "byte rule must accept 4 CJK chars");
        assert!(p.invalid.is_empty());
    }

    #[test]
    fn rejects_a_remainder_under_eight_bytes() {
        let p = parse_bulk("sk-or-v1-1234567");
        assert_eq!(p.invalid[0].reason, InvalidKeyReason::TooShort);
        // Exactly eight is fine — the rule is `>= 8`.
        assert!(parse_bulk("sk-or-v1-12345678").invalid.is_empty());
    }

    #[test]
    fn rejects_a_wrong_prefix() {
        for bad in ["sk-ant-api03-xxxxxxxx", "SK-OR-V1-aaaaaaaa", "", "  x  "] {
            let p = parse_bulk(bad);
            if bad.trim().is_empty() {
                assert!(p.invalid.is_empty());
            } else {
                assert_eq!(
                    p.invalid[0].reason,
                    InvalidKeyReason::BadPrefix,
                    "input {bad:?}"
                );
            }
        }
    }

    #[test]
    fn dedupe_is_case_sensitive() {
        // Clause 5. These are two distinct keys, not a duplicate pair.
        let p = parse_bulk("sk-or-v1-AAAAAAAA\nsk-or-v1-aaaaaaaa");
        assert_eq!(p.candidates.len(), 2);
        assert_eq!(p.duplicates_in_paste, 0);
    }

    #[test]
    fn counts_in_paste_duplicates_without_re_adding_them() {
        let p = parse_bulk("sk-or-v1-aaaaaaaa\nsk-or-v1-aaaaaaaa\nsk-or-v1-aaaaaaaa");
        assert_eq!(secrets(&p), ["sk-or-v1-aaaaaaaa"]);
        assert_eq!(p.duplicates_in_paste, 2);
    }

    #[test]
    fn validity_is_decided_before_duplication() {
        // Clause 6's ordering: a repeated *invalid* segment is reported twice
        // as invalid, never once as a duplicate.
        let p = parse_bulk("nope\nnope");
        assert_eq!(p.invalid.len(), 2);
        assert_eq!(p.duplicates_in_paste, 0);
    }

    #[test]
    fn several_bad_segments_on_one_line_repeat_that_line() {
        // §3.2.1 permits duplicate `line` values; the UI reddens the whole row.
        let p = parse_bulk("nope,also-nope");
        assert_eq!(p.invalid.len(), 2);
        assert!(p.invalid.iter().all(|i| i.line == 0));
    }

    #[test]
    fn handles_crlf_without_a_special_case() {
        let p = parse_bulk("sk-or-v1-aaaaaaaa\r\nsk-or-v1-bbbbbbbb\r\n");
        assert_eq!(secrets(&p), ["sk-or-v1-aaaaaaaa", "sk-or-v1-bbbbbbbb"]);
    }

    #[test]
    fn never_retains_the_offending_text() {
        // The §3.2.2 security constraint, enforced by the type: `InvalidKeyLine`
        // has nowhere to put content even if someone wanted to.
        let p = parse_bulk("sk-or-v1-TRUNCATED_REAL_KEY_TAIL");
        let rendered = format!("{:?}", p.invalid);
        assert!(!rendered.contains("TRUNCATED"), "{rendered}");
    }

    #[test]
    fn deepseek_keys_use_their_own_prefix_and_reject_openrouter_keys() {
        let parsed = parse_bulk_for("sk-deepseek1234", &KeyProvider::DeepSeek);
        assert_eq!(secrets(&parsed), ["sk-deepseek1234"]);

        let wrong_pool = parse_bulk_for("sk-or-v1-aaaaaaaa", &KeyProvider::DeepSeek);
        assert_eq!(wrong_pool.invalid[0].reason, InvalidKeyReason::BadPrefix);

        let wrong_pool = parse_bulk_for("sk-deepseek1234", &KeyProvider::OpenRouter);
        assert_eq!(wrong_pool.invalid[0].reason, InvalidKeyReason::BadPrefix);
    }

    #[test]
    fn custom_pools_accept_arbitrary_printable_keys_and_dedupe_case_sensitively() {
        let provider = KeyProvider::Custom("local-ollama".into());
        let parsed = parse_bulk_for(
            "ollama\nollama\nOllama\ncustom-token-123\nbad\x07key",
            &provider,
        );
        assert_eq!(secrets(&parsed), ["ollama", "Ollama", "custom-token-123"]);
        assert_eq!(parsed.duplicates_in_paste, 1);
        assert_eq!(parsed.invalid.len(), 1);
        assert_eq!(parsed.invalid[0].line, 4);
        assert_eq!(parsed.invalid[0].reason, InvalidKeyReason::BadPrefix);
    }
}
