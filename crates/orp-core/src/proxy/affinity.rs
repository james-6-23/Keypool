//! Session affinity: keep one conversation on one key.
//!
//! Upstream prompt caches (Anthropic, OpenAI, Gemini, most relays) are scoped
//! to the account behind a key. Plain LRU rotation sends every turn of a
//! conversation to a different key, so a pool of keys from different
//! accounts almost never hits the cache — long-context clients such as Claude
//! Code then pay full input price and latency on every turn.
//!
//! A conversation is recognised, in order of preference, by:
//!
//! 1. an explicit client cache key (`prompt_cache_key`);
//! 2. Claude Code's per-session `metadata.user_id`;
//! 3. a hash of the system prompt plus the first non-system message, which
//!    every later turn of the same conversation repeats verbatim.
//!
//! The binding is a *preference*, never a constraint: if the bound key is
//! cooling, dead, excluded, or benched for the model, normal rotation picks
//! another key and the binding moves to it on success. Nothing here is
//! persisted, and only a 64-bit keyed hash of the prompt is held in memory.

use std::collections::hash_map::RandomState;
use std::collections::HashMap;
use std::hash::{BuildHasher, Hash, Hasher};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::de::{IgnoredAny, SeqAccess, Visitor};
use serde::Deserialize;
use serde_json::value::RawValue;

use crate::provider::ApiFormat;
use crate::types::KeyProvider;

/// How long a binding survives without a successful request refreshing it.
/// Comfortably above the 5-minute default prompt-cache TTL of the major
/// upstreams, so an idle-then-resumed conversation still lands on its key.
pub const AFFINITY_TTL: Duration = Duration::from_secs(10 * 60);

/// Upper bound on live bindings; oldest are evicted first beyond it.
pub const AFFINITY_CAPACITY: usize = 4096;

/// How many leading conversation items are inspected to find the first
/// non-system message.
const MAX_LEADING_ITEMS: usize = 4;

#[derive(Deserialize)]
struct AffinityHint<'a> {
    #[serde(borrow, default)]
    prompt_cache_key: Option<&'a RawValue>,
    #[serde(borrow, default)]
    metadata: Option<Metadata<'a>>,
    // Anthropic Messages / OpenAI Responses / Gemini native system prompts.
    #[serde(borrow, default)]
    system: Option<&'a RawValue>,
    #[serde(borrow, default)]
    instructions: Option<&'a RawValue>,
    #[serde(borrow, default, rename = "systemInstruction")]
    system_instruction: Option<&'a RawValue>,
    #[serde(borrow, default, rename = "system_instruction")]
    system_instruction_snake: Option<&'a RawValue>,
    // Conversation items: Chat/Anthropic `messages`, Responses `input`,
    // Gemini `contents`.
    #[serde(borrow, default)]
    messages: Option<&'a RawValue>,
    #[serde(borrow, default)]
    input: Option<&'a RawValue>,
    #[serde(borrow, default)]
    contents: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct Metadata<'a> {
    #[serde(borrow, default)]
    user_id: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct RoleOnly<'a> {
    #[serde(borrow, default)]
    role: Option<&'a str>,
}

/// The first [`MAX_LEADING_ITEMS`] elements of a JSON array, skipping the
/// rest without materialising them.
struct LeadingItems<'a>(Vec<&'a RawValue>);

impl<'de: 'a, 'a> Deserialize<'de> for LeadingItems<'a> {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Leading<'a>(std::marker::PhantomData<&'a ()>);
        impl<'de: 'a, 'a> Visitor<'de> for Leading<'a> {
            type Value = LeadingItems<'a>;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("an array")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut items = Vec::with_capacity(MAX_LEADING_ITEMS);
                while items.len() < MAX_LEADING_ITEMS {
                    match seq.next_element::<&'de RawValue>()? {
                        Some(item) => items.push(item),
                        None => return Ok(LeadingItems(items)),
                    }
                }
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(LeadingItems(items))
            }
        }
        deserializer.deserialize_seq(Leading(std::marker::PhantomData))
    }
}

fn is_system_role(item: &RawValue) -> bool {
    serde_json::from_str::<RoleOnly<'_>>(item.get())
        .ok()
        .and_then(|r| r.role)
        .is_some_and(|role| matches!(role, "system" | "developer"))
}

/// Feed the conversation anchor into `hasher`: leading system/developer items
/// plus the first other item. Returns whether anything was hashed.
fn hash_leading_items(raw: &RawValue, hasher: &mut impl Hasher) -> bool {
    let text = raw.get();
    if !text.trim_start().starts_with('[') {
        // Responses `input` may be a plain string: the whole prompt.
        text.hash(hasher);
        return true;
    }
    let Ok(LeadingItems(items)) = serde_json::from_str::<LeadingItems<'_>>(text) else {
        return false;
    };
    let mut hashed = false;
    for item in items {
        item.get().hash(hasher);
        hashed = true;
        if !is_system_role(item) {
            break;
        }
    }
    hashed
}

/// Stable per-conversation fingerprint for a request body, or `None` when the
/// body names no conversation (model listings, malformed JSON).
pub(crate) fn conversation_fingerprint(
    format: ApiFormat,
    body: &[u8],
    hasher_seed: &RandomState,
) -> Option<u64> {
    if format == ApiFormat::Models || body.is_empty() {
        return None;
    }
    let hint: AffinityHint<'_> = serde_json::from_slice(body).ok()?;
    let mut hasher = hasher_seed.build_hasher();

    if let Some(key) = hint.prompt_cache_key.filter(|v| v.get() != "null") {
        ("prompt_cache_key", key.get()).hash(&mut hasher);
        return Some(hasher.finish());
    }
    if let Some(user) = hint
        .metadata
        .and_then(|m| m.user_id)
        .filter(|v| v.get() != "null")
    {
        ("metadata.user_id", user.get()).hash(&mut hasher);
        return Some(hasher.finish());
    }

    "prompt".hash(&mut hasher);
    for system in [
        hint.system,
        hint.instructions,
        hint.system_instruction,
        hint.system_instruction_snake,
    ]
    .into_iter()
    .flatten()
    {
        system.get().hash(&mut hasher);
    }
    let items = hint.messages.or(hint.input).or(hint.contents)?;
    hash_leading_items(items, &mut hasher).then(|| hasher.finish())
}

/// Bounded, TTL'd map from `(pool, conversation)` to the key that last served
/// it successfully.
pub struct AffinityCache {
    seed: RandomState,
    bindings: Mutex<HashMap<(String, u64), Binding>>,
    ttl: Duration,
    capacity: usize,
}

struct Binding {
    key_id: String,
    refreshed: Instant,
}

impl Default for AffinityCache {
    fn default() -> Self {
        Self::new(AFFINITY_TTL, AFFINITY_CAPACITY)
    }
}

impl AffinityCache {
    pub fn new(ttl: Duration, capacity: usize) -> Self {
        Self {
            seed: RandomState::new(),
            bindings: Mutex::new(HashMap::new()),
            ttl,
            capacity: capacity.max(1),
        }
    }

    pub(crate) fn fingerprint(&self, format: ApiFormat, body: &[u8]) -> Option<u64> {
        conversation_fingerprint(format, body, &self.seed)
    }

    /// The key bound to this conversation, if the binding is still fresh.
    pub(crate) fn preferred_key(&self, provider: &KeyProvider, fingerprint: u64) -> Option<String> {
        let mut guard = self.bindings.lock().unwrap_or_else(|e| e.into_inner());
        let slot = (provider.as_wire_str().into_owned(), fingerprint);
        match guard.get(&slot) {
            Some(b) if b.refreshed.elapsed() <= self.ttl => Some(b.key_id.clone()),
            Some(_) => {
                guard.remove(&slot);
                None
            }
            None => None,
        }
    }

    /// Bind (or refresh) this conversation to `key_id` after a success.
    pub(crate) fn record(&self, provider: &KeyProvider, fingerprint: u64, key_id: &str) {
        let mut guard = self.bindings.lock().unwrap_or_else(|e| e.into_inner());
        let slot = (provider.as_wire_str().into_owned(), fingerprint);
        if !guard.contains_key(&slot) && guard.len() >= self.capacity {
            let ttl = self.ttl;
            guard.retain(|_, b| b.refreshed.elapsed() <= ttl);
            if guard.len() >= self.capacity {
                if let Some(oldest) = guard
                    .iter()
                    .min_by_key(|(_, b)| b.refreshed)
                    .map(|(k, _)| k.clone())
                {
                    guard.remove(&oldest);
                }
            }
        }
        guard.insert(
            slot,
            Binding {
                key_id: key_id.to_string(),
                refreshed: Instant::now(),
            },
        );
    }

    pub fn len(&self) -> usize {
        self.bindings.lock().map(|g| g.len()).unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fp(format: ApiFormat, body: &str) -> Option<u64> {
        // A fixed seed so separate calls are comparable.
        thread_local!(static SEED: RandomState = RandomState::new());
        SEED.with(|seed| conversation_fingerprint(format, body.as_bytes(), seed))
    }

    #[test]
    fn later_turns_of_a_chat_share_the_first_turns_fingerprint() {
        let turn1 = r#"{"model":"m","messages":[{"role":"system","content":"S"},{"role":"user","content":"hi"}]}"#;
        let turn2 = r#"{"model":"m","messages":[{"role":"system","content":"S"},{"role":"user","content":"hi"},{"role":"assistant","content":"yo"},{"role":"user","content":"more"}]}"#;
        let other = r#"{"model":"m","messages":[{"role":"system","content":"S"},{"role":"user","content":"different"}]}"#;
        let a = fp(ApiFormat::ChatCompletions, turn1).unwrap();
        assert_eq!(fp(ApiFormat::ChatCompletions, turn2), Some(a));
        // Same system prompt, different conversation: not merged.
        assert_ne!(fp(ApiFormat::ChatCompletions, other), Some(a));
    }

    #[test]
    fn anthropic_session_metadata_and_prompt_cache_key_win() {
        let a = r#"{"metadata":{"user_id":"user_x_session_1"},"system":"S","messages":[{"role":"user","content":"a"}]}"#;
        let b = r#"{"metadata":{"user_id":"user_x_session_1"},"system":"S","messages":[{"role":"user","content":"b"}]}"#;
        assert_eq!(fp(ApiFormat::Messages, a), fp(ApiFormat::Messages, b));

        let c = r#"{"prompt_cache_key":"conv-9","input":"one"}"#;
        let d = r#"{"prompt_cache_key":"conv-9","input":"two"}"#;
        assert_eq!(fp(ApiFormat::Responses, c), fp(ApiFormat::Responses, d));
    }

    #[test]
    fn gemini_and_responses_bodies_fingerprint() {
        let g1 = r#"{"systemInstruction":{"parts":[{"text":"S"}]},"contents":[{"role":"user","parts":[{"text":"q"}]}]}"#;
        let g2 = r#"{"systemInstruction":{"parts":[{"text":"S"}]},"contents":[{"role":"user","parts":[{"text":"q"}]},{"role":"model","parts":[{"text":"a"}]}]}"#;
        assert_eq!(
            fp(ApiFormat::GeminiNative, g1),
            fp(ApiFormat::GeminiNative, g2)
        );
        assert!(fp(ApiFormat::GeminiNative, g1).is_some());

        assert!(fp(ApiFormat::Responses, r#"{"input":"just text"}"#).is_some());
    }

    #[test]
    fn bodies_without_a_conversation_have_no_fingerprint() {
        assert_eq!(fp(ApiFormat::Models, "{}"), None);
        assert_eq!(fp(ApiFormat::ChatCompletions, "{}"), None);
        assert_eq!(fp(ApiFormat::ChatCompletions, "not json"), None);
        assert_eq!(fp(ApiFormat::ChatCompletions, ""), None);
    }

    #[test]
    fn bindings_expire_are_scoped_per_pool_and_stay_bounded() {
        let cache = AffinityCache::new(Duration::from_millis(30), 2);
        let pool_a = KeyProvider::Custom("a".into());
        let pool_b = KeyProvider::Custom("b".into());
        cache.record(&pool_a, 1, "k1");
        assert_eq!(cache.preferred_key(&pool_a, 1).as_deref(), Some("k1"));
        assert_eq!(cache.preferred_key(&pool_b, 1), None);

        cache.record(&pool_a, 2, "k2");
        cache.record(&pool_a, 3, "k3");
        assert!(cache.len() <= 2);
        assert_eq!(cache.preferred_key(&pool_a, 3).as_deref(), Some("k3"));

        std::thread::sleep(Duration::from_millis(40));
        assert_eq!(cache.preferred_key(&pool_a, 3), None);
    }
}
