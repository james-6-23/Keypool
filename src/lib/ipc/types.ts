/**
 * Hand-written TS mirror of CONTRACT.md §3.1.
 *
 * Rust side is `crates/orp-core/src/types.rs` with
 * `#[serde(rename_all = "camelCase")]`. Field names here must match that
 * file exactly. Do not add fields. Do not rename. If the UI needs something
 * that is not here, the contract changes first, on `main`.
 */

export type KeyStatus = 'active' | 'cooling' | 'dead' | 'disabled';
export type KeyProvider = 'openRouter' | 'deepSeek' | `custom:${string}`;

export const CUSTOM_POOL_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function isCustomProvider(
  provider: string,
): provider is `custom:${string}` {
  return provider.startsWith('custom:') && provider.length > 'custom:'.length;
}

export function customPoolSlug(provider: KeyProvider): string | null {
  return isCustomProvider(provider) ? provider.slice('custom:'.length) : null;
}

export function customProviderId(slug: string): `custom:${string}` {
  return `custom:${slug}`;
}

export function providerRoutePrefix(provider: KeyProvider): string {
  if (provider === 'openRouter') return '';
  if (provider === 'deepSeek') return '/deepseek';
  return `/p/${provider.slice('custom:'.length)}`;
}

export function isEndpointForProvider(
  endpoint: string,
  provider: KeyProvider,
): boolean {
  if (provider === 'openRouter') return endpoint.startsWith('/v1/');
  if (provider === 'deepSeek') return endpoint.startsWith('/deepseek/');
  const slug = customPoolSlug(provider);
  return (
    slug !== null &&
    (endpoint.startsWith(`/p/${slug}/v1/`) ||
      endpoint.startsWith(`/p/${slug}/v1beta/`))
  );
}

export type CustomPoolProtocolPreset =
  'openAiCompatible' | 'anthropicCompatible' | 'dualRelay' | 'geminiNative';

export type CustomPoolAuthScheme = 'bearer' | 'xApiKey';

export type CustomPoolBalanceMode = 'none' | 'newApi';

export type CustomPoolLivenessMode =
  'trafficOnly' | 'modelsEndpoint' | 'oneTokenModel';

export const MIN_SCHEDULED_PROBE_INTERVAL_SECS = 60;
export const MAX_SCHEDULED_PROBE_INTERVAL_SECS = 7 * 24 * 60 * 60;

export interface CustomPool {
  slug: string;
  displayName: string;
  baseUrl: string;
  protocolPreset: CustomPoolProtocolPreset;
  openaiAuthScheme: CustomPoolAuthScheme | null;
  anthropicAuthScheme: CustomPoolAuthScheme | null;
  openaiPathPrefix: string | null;
  anthropicMessagesPath: string | null;
  balanceMode: CustomPoolBalanceMode;
  balancePath: string | null;
  livenessMode: CustomPoolLivenessMode;
  livenessModel: string | null;
  keyPrefixHint: string | null;
  scheduledProbeIntervalSecs: number | null;
  lastScheduledProbeAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type CreateCustomPoolInput = {
  slug: string;
  displayName: string;
  baseUrl: string;
  protocolPreset: CustomPoolProtocolPreset;
  openaiAuthScheme?: CustomPoolAuthScheme | null;
  anthropicAuthScheme?: CustomPoolAuthScheme | null;
  openaiPathPrefix?: string | null;
  anthropicMessagesPath?: string | null;
  balanceMode?: CustomPoolBalanceMode;
  balancePath?: string | null;
  livenessMode?: CustomPoolLivenessMode;
  livenessModel?: string | null;
  keyPrefixHint?: string | null;
  scheduledProbeIntervalSecs?: number | null;
};

export type UpdateCustomPoolInput = {
  slug: string;
  displayName: string;
  baseUrl: string;
  protocolPreset: CustomPoolProtocolPreset;
  openaiAuthScheme?: CustomPoolAuthScheme | null;
  anthropicAuthScheme?: CustomPoolAuthScheme | null;
  openaiPathPrefix?: string | null;
  anthropicMessagesPath?: string | null;
  balanceMode: CustomPoolBalanceMode;
  balancePath?: string | null;
  livenessMode: CustomPoolLivenessMode;
  livenessModel?: string | null;
  keyPrefixHint?: string | null;
  scheduledProbeIntervalSecs?: number | null;
};

export type PoolListModelsInput = {
  slug?: string | null;
  baseUrl: string;
  protocolPreset: CustomPoolProtocolPreset;
  openaiAuthScheme?: CustomPoolAuthScheme | null;
  anthropicAuthScheme?: CustomPoolAuthScheme | null;
  openaiPathPrefix?: string | null;
  auth?: EndpointAuth | null;
};

export interface PoolModelOption {
  id: string;
  ownedBy: string | null;
  skipByDefault: boolean;
}

export interface DeleteCustomPoolResult {
  slug: string;
  deletedKeys: number;
}

export type PromotePresetToPoolInput = {
  pool: CreateCustomPoolInput;
  auth: EndpointAuth;
  extraApiKeys?: string[];
  keyLabel?: string | null;
};

export interface PromotePresetToPoolResult {
  pool: CustomPool;
  importedKeys: number;
}

export interface CustomPoolHealth {
  slug: string;
  displayName: string;
  baseUrl: string;
  protocolPreset: CustomPoolProtocolPreset;
  hasKey: boolean;
}

export interface KeyModelProbe {
  model: string;
  usable: boolean;
  error: string | null;
  latencyMs: number | null;
  checkedAt: string;
}

export interface ApiKey {
  id: string;
  provider: KeyProvider;
  label: string;
  keyMasked: string;
  status: KeyStatus;
  cooldownUntil: string | null;
  consecutiveFailures: number;
  lastError: string | null;
  lastUsedAt: string | null;
  totalRequests: number;
  totalTokens: number;
  /** Provider balance snapshot. Total/used are unavailable for DeepSeek. */
  creditsTotal: number | null;
  creditsUsed: number | null;
  creditsRemaining: number | null;
  /** Default balance currency. OpenRouter is USD; DeepSeek prefers USD. */
  creditsCurrency: string | null;
  /** Available balance indexed by every currency returned by the provider. */
  creditsByCurrency: Record<string, number>;
  /** Last successful credits refresh. */
  creditsCheckedAt: string | null;
  /** Most recent refresh failure; cleared by the next success. */
  creditsError: string | null;
  /** Last refresh attempt, whether it succeeded or failed. */
  creditsAttemptedAt: string | null;
  /** Result of the latest standard Claude request. */
  claudeUsable: boolean | null;
  claudeError: string | null;
  claudeCheckedAt: string | null;
  /** Exact model used to produce the persisted Claude verdict. */
  claudeModel: string | null;
  /** Per-model probe verdicts (most recently checked first). */
  modelProbes?: KeyModelProbe[];
  createdAt: string;
}

export interface ServerStatus {
  running: boolean;
  port: number;
  uptimeSecs: number;
  /** Next scheduled background credit refresh; null while the proxy is stopped. */
  nextRefreshAt: string | null;
  totalKeys: number;
  activeKeys: number;
  lastError: string | null;
}

export type RotationStrategy = 'roundRobin';

/**
 * UI language. CONTRACT.md §3.1.
 *
 * Deliberately not derived from the OS locale at runtime — system language and
 * "what language do I want to read this tool in" are different questions. The
 * frontend guesses once on first launch; after that this setting is the only
 * authority, and the backend's error sentences follow it too (§3.2.0).
 */
export type Language = 'zh-CN' | 'en';

export interface Settings {
  port: number;
  upstreamBase: string;
  /** DeepSeek root URL; the proxy appends provider-specific paths. */
  deepseekUpstreamBase: string;
  /** Optional credential local clients must send. Empty disables client auth. */
  proxyApiKey: string;
  rotation: RotationStrategy;
  /** Total attempts, NOT extra retries beyond the first. */
  retryMax: number;
  /** Wall-clock ceiling on retrying, independent of retryMax. */
  retryBudgetSecs: number;
  cooldownRateLimitSecs: number;
  cooldownServerErrorSecs: number;
  probeIntervalSecs: number;
  /** Parallel credits and Claude availability checks. Default 10. */
  creditsConcurrency: number;
  /** Keep one conversation on one key so upstream prompt caches keep hitting. */
  sessionAffinity: boolean;
  /** Consecutive auth failures (401 / invalid-key body) before a key is dead. */
  authFailureThreshold: number;
  /** Model used for the paid, one-token Claude availability check. */
  claudeProbeModel: string;
  /** Optional general OpenRouter model probed alongside Claude (empty = disabled). */
  openrouterProbeModel: string;
  autostartServer: boolean;
  /** macOS: hide the Dock icon and keep the menu-bar entry available. */
  hideDockIcon: boolean;
  launchAtLogin: boolean;
  language: Language;
}

export interface OpenRouterModel {
  id: string;
  name: string;
}

/**
 * The provider routes the proxy actually serves (CONTRACT.md §1).
 *
 * NOTE: this is NOT the type of `RequestLog.endpoint`, which is a bare string.
 * A `notRouted` log carries whatever path the client actually asked for. Use
 * this union only for filtering and grouping known routes.
 */
export type KnownEndpoint =
  | '/v1/chat/completions'
  | '/v1/responses'
  | '/v1/messages'
  | '/v1/models'
  | '/deepseek/v1/chat/completions'
  | '/deepseek/v1/responses'
  | '/deepseek/v1/messages'
  | '/deepseek/v1/models';

export const KNOWN_ENDPOINTS: readonly KnownEndpoint[] = [
  '/v1/chat/completions',
  '/v1/responses',
  '/v1/messages',
  '/v1/models',
  '/deepseek/v1/chat/completions',
  '/deepseek/v1/responses',
  '/deepseek/v1/messages',
  '/deepseek/v1/models',
];

export function isKnownEndpoint(value: string): value is KnownEndpoint {
  return (KNOWN_ENDPOINTS as readonly string[]).includes(value);
}

/**
 * The single method each route accepts (§1). Used to tell a user which verb
 * they should have sent — naming the accepted method is far more actionable
 * than only saying the one they used is wrong.
 */
export const ALLOWED_METHOD: Record<KnownEndpoint, string> = {
  '/v1/chat/completions': 'POST',
  '/v1/responses': 'POST',
  '/v1/messages': 'POST',
  '/v1/models': 'GET',
  '/deepseek/v1/chat/completions': 'POST',
  '/deepseek/v1/responses': 'POST',
  '/deepseek/v1/messages': 'POST',
  '/deepseek/v1/models': 'GET',
};

/** The accepted verb for a path, or null if we do not serve that path. */
export function allowedMethodFor(endpoint: string): string | null {
  if (isKnownEndpoint(endpoint)) return ALLOWED_METHOD[endpoint];
  const customMatch = /^\/p\/([a-z0-9][a-z0-9-]{0,31})\/v1\/(.+)$/.exec(
    endpoint,
  );
  if (customMatch?.[2]) {
    const suffix = `/v1/${customMatch[2]}`;
    if (isKnownEndpoint(suffix)) return ALLOWED_METHOD[suffix];
  }
  return null;
}

/** Who to blame for a failure. UI must branch on this, never on `error`. */
export type RequestOrigin = 'upstream' | 'proxy';

export type ErrorKind =
  /** No key at all was obtained; the request never went out. Client gets 503. */
  | 'noKeys'
  /**
   * Tried more than once and NO attempt ever reached a response head — every
   * one was a connection failure, or the wall-clock budget ran out. Client
   * gets 502 and `statusCode: null` is honest.
   *
   * Narrower than it sounds (§1): if any attempt DID reach a head, the proxy
   * relays that real response instead, so the row is `upstreamStatus`. A
   * single failed attempt is `connectFailed`, not this.
   */
  | 'retriesExhausted'
  /** Could not reach upstream (DNS/TLS/timeout) on a single attempt. */
  | 'connectFailed'
  /**
   * Upstream returned an error code and it was passed through untouched.
   *
   * Also covers retry exhaustion where at least one attempt got a response:
   * relaying the real 429 beats synthesising a 502, because a client knows
   * how to back off on a 429 and can only treat a 502 as a broken gateway.
   * The burn is not lost — it is in `retryCount` / `attemptedKeyIds`, so the
   * UI can say "tried 3 keys, all rate-limited".
   */
  | 'upstreamStatus'
  /** The proxy rejected the request itself (oversized body etc). */
  | 'badRequest'
  /** Missing or wrong configured local proxy credential. Client gets 401. */
  | 'unauthorized'
  /**
   * A browser sent an Origin header that is not the Keypool app itself.
   * Client gets 403, before any pool key is touched. Native clients never
   * send Origin, so its presence is the browser signal — and a website
   * fetching the loopback proxy must not be able to spend pool keys.
   */
  | 'originBlocked'
  /**
   * Response head was 200 but the body died mid-stream. §2.1 forbids retrying
   * once a stream has started, so this is recorded and never repaired. Without
   * this marker such a request is indistinguishable from a success in the log:
   * statusCode 200, clientStatus 200, origin 'upstream'.
   */
  | 'streamTruncated'
  /**
   * The path or method is not a route this proxy serves — a 404 or 405 from
   * the router, before the forwarding core runs.
   *
   * Base-URL misconfiguration is the most common user error with this proxy:
   * `/api` vs `/api/v1` is easy to confuse, Claude Code appends
   * `/v1/messages` itself, and OpenAI clients append `/chat/completions` to a
   * base already ending in `/v1`. Without this, a misconfigured client renders
   * as "no traffic at all" when the truth is "traffic is arriving and all of
   * it is being turned away" — opposite diagnoses, opposite fixes.
   */
  | 'notRouted'
  /** Success. `null` is unambiguous — nothing else means success. */
  | null;

/**
 * The type for *filtering*, deliberately NOT `ErrorKind` itself.
 *
 * `errorKind?: ErrorKind` looks correct and is a trap. `ErrorKind` already
 * contains `null`, so "no filter" (`undefined`) and "successes only" (`null`)
 * both cross the wire as absent-or-null, and Rust's `Option<ErrorKind>`
 * deserialises both to `None`. The two queries arrive identical; telling them
 * apart would need `Option<Option<T>>` plus a custom deserializer.
 *
 * An explicit `'success'` removes the ambiguity, so the distinction survives
 * serialisation instead of only working in-process. Note that a `key in args`
 * check *does* distinguish them in JS — which is precisely what makes that
 * approach dangerous: it works against the mock and would have failed silently
 * against the real backend, with no test going red.
 *
 *   omitted    -> no filter
 *   'success'  -> only rows where errorKind === null
 *   any kind   -> only that failure kind
 */
export type ErrorKindFilter = Exclude<ErrorKind, null> | 'success';

export interface RequestLog {
  id: string;
  ts: string;
  /**
   * The path the client actually asked for. Usually one of the known provider
   * routes, but for `errorKind === 'notRouted'` it is whatever was requested
   * (e.g. `/v1/completions`). A bare string, not a union — filter on known
   * values and bucket the rest as "other".
   */
  endpoint: string;
  /** GET / POST / etc. Needed to diagnose a 405 on an otherwise valid path. */
  method: string;
  model: string | null;
  /** The key finally used, or the last one attempted. */
  keyId: string | null;
  keyMasked: string | null;
  /** Every key tried for this request, in order, including the final one. */
  attemptedKeyIds: string[];
  origin: RequestOrigin;
  errorKind: ErrorKind;
  /** The **upstream's** status. null when upstream never responded, which is
   *  always the case when `origin === 'proxy'`. */
  statusCode: number | null;
  /** What the proxy actually returned to the **client**. Never null. */
  clientStatus: number;
  /**
   * Client request received -> **upstream response head arrived**, in ms.
   * Same meaning for streaming and non-streaming, so the two are directly
   * comparable. This definition never changes, even after Phase 10.
   */
  latencyMs: number;
  /**
   * Client request received -> **response body finished**, in ms. Equal to
   * `latencyMs` for non-streaming, and identically equal to it before Phase 10.
   */
  totalMs: number;
  streamed: boolean;
  promptTokens: number | null;
  completionTokens: number | null;
  retryCount: number;
  /** Free text, display only. Wording may change at any time — do not branch. */
  error: string | null;
}

export interface UsageByKey {
  keyId: string;
  keyMasked: string;
  requests: number;
  tokens: number;
}

export interface UsageByModel {
  model: string;
  requests: number;
  tokens: number;
}

/** Mirrors `orp_core::store::USAGE_{DEFAULT,MAX}_BUCKETS`. */
export const USAGE_DEFAULT_BUCKETS = 24;
export const USAGE_MAX_BUCKETS = 96;

/** One equal-width slice of the range; `start` is inclusive. */
export interface UsageBucket {
  start: string;
  requests: number;
  /** Requests in the slice with a non-null `errorKind`. */
  errors: number;
  tokens: number;
}

export interface UsageSummary {
  rangeFrom: string;
  rangeTo: string;
  totalRequests: number;
  totalTokens: number;
  errorRate: number;
  byKey: UsageByKey[];
  byModel: UsageByModel[];
  /** Oldest first; always `buckets` entries, zero-filled. */
  timeline: UsageBucket[];
}

// ---------------------------------------------------------------------------
// Command argument / result shapes — CONTRACT.md §3.2
// ---------------------------------------------------------------------------

/**
 * Argument shapes are `type` aliases rather than `interface`s on purpose:
 * Tauri's `invoke` requires `Record<string, unknown>`, and only type aliases
 * get an implicit index signature. Using interfaces here forces a cast at
 * every call site in `real.ts`.
 */

export type KeysAddBulkArgs = {
  raw: string;
  /** Missing preserves the pre-provider OpenRouter default. */
  provider?: KeyProvider;
};

/** Why a pasted fragment was rejected. See CONTRACT.md §3.2.1 rule 4. */
export type InvalidKeyReason = 'badPrefix' | 'tooShort';

export interface InvalidKeyEntry {
  /**
   * 0-based **physical line number**, counting blank lines. Not a segment
   * ordinal: the two diverge as soon as one line holds comma-separated keys,
   * and this field exists solely to highlight the offending line in the
   * textarea the user is looking at. One line with several bad segments may
   * appear here more than once; the UI just highlights the whole line.
   *
   * Never carries the raw line content — a near-miss line is often a truncated
   * real key (§3.2 security note).
   */
  line: number;
  reason: InvalidKeyReason;
}

export interface BulkImportResult {
  /** Ids of newly added keys, so the UI can highlight and scroll to them. */
  added: string[];
  /** Newly inserted DeepSeek keys removed after balance returned HTTP 401. */
  unauthorizedRemoved: number;
  duplicatesInPaste: number;
  duplicatesExisting: number;
  invalid: InvalidKeyEntry[];
}

export type KeysDeleteArgs = {
  ids: string[];
};

export type KeysCopyBulkArgs = {
  /** Clipboard line order; an empty array is an intentional no-op. */
  ids: string[];
};

export type KeysSetEnabledArgs = {
  id: string;
  enabled: boolean;
};

export type KeysSetLabelArgs = {
  id: string;
  label: string;
};

export type KeysRefreshCreditsArgs = {
  /** Omitted means every key; an empty array is an intentional no-op. */
  ids?: string[];
};

/** `ids` omitted means "probe every key in the pool". Optional `model` overrides the configured OpenRouter probe model for this run. */
export type KeysProbeArgs = {
  ids?: string[];
  model?: string;
};

/**
 * Cursor-based, not offset-based (§3.2): offset pagination drifted under the
 * user as `request:done` inserted new rows at the head. See `before` below for
 * how the cursor must be handled — it is opaque.
 */
export type LogsListArgs = {
  limit: number;
  before?: string;
  provider?: KeyProvider;
  endpoint?: string;
  errorKind?: ErrorKindFilter;
  onlyErrors?: boolean;
  keyId?: string;
  model?: string;
  search?: string;
};

export interface LogsListResult {
  items: RequestLog[];
  total: number;
  /**
   * Opaque cursor for the next page, or null on the last page. Echo it back
   * as `before` unmodified.
   */
  nextBefore: string | null;
}

export type UsageSummaryArgs = {
  rangeFrom: string;
  rangeTo: string;
  /** Timeline resolution; omitted = 24, clamped to 1..=96 by the backend. */
  buckets?: number;
  provider?: KeyProvider;
};

// ---------------------------------------------------------------------------
// Events — CONTRACT.md §3.3
// ---------------------------------------------------------------------------

/**
 * Emitted the moment the upstream response head arrives. Pairs with the later
 * `request:done` by `id`.
 *
 * It cannot be emitted any earlier: `keyId`, `keyMasked` and `streamed` are
 * unknowable before a response head exists, and emitting placeholder values
 * would be worse than emitting nothing.
 */
export interface RequestStarted {
  /** Matches the `id` of the RequestLog in the paired `request:done`. */
  id: string;
  ts: string;
  method?: string;
  endpoint: string;
  model: string | null;
  keyId: string | null;
  keyMasked: string | null;
  streamed: boolean;
}

export type KeyImportProgressPhase = 'credits' | 'claude' | 'complete';

export interface KeyImportProgress {
  runId: string;
  provider: KeyProvider;
  phase: KeyImportProgressPhase;
  completed: number;
  total: number;
  phaseCompleted: number;
  phaseTotal: number;
}

export type KeyTaskKind = 'import' | 'probe' | 'credits';
export type KeyTaskPhase = 'liveness' | 'credits' | 'claude';

export interface KeyTaskProgress {
  runId: string;
  kind: KeyTaskKind;
  provider?: KeyProvider;
  phase: KeyTaskPhase;
  completed: number;
  total: number;
  phaseCompleted: number;
  phaseTotal: number;
  done: boolean;
}

export interface KeysDeletedPayload {
  ids: string[];
}

export type AppScreenId =
  'dashboard' | 'keys' | 'lab' | 'logs' | 'usage' | 'settings';

export type UiNavigateAction = 'consumeClipboard';

export interface UiNavigatePayload {
  screen?: AppScreenId;
  provider?: KeyProvider;
  action?: UiNavigateAction | null;
}

export interface WindowOpenMainArgs {
  screen?: AppScreenId;
  provider?: KeyProvider;
  action?: UiNavigateAction | null;
}

// ---------------------------------------------------------------------------
// Endpoint Lab — CONTRACT.md §3.4
// ---------------------------------------------------------------------------

export type ProtocolKind =
  'openaiChat' | 'openaiResponses' | 'anthropicMessages' | 'geminiNative';

export type EndpointAuth =
  | { kind: 'ephemeral'; apiKey: string }
  | { kind: 'preset'; presetId: string }
  | { kind: 'historyRun'; runId: string }
  | { kind: 'none' };

export type ProbeProfile = 'identity' | 'ping' | 'deep' | 'custom';

export type CapabilitySource = 'metadata' | 'inferred' | 'verified' | 'failed';

export type CapabilityKey =
  | 'vision'
  | 'tools'
  | 'reasoning'
  | 'structuredOutput'
  | 'files'
  | 'webSearch'
  | 'embedding'
  | 'rerank'
  | 'imageGen';

export interface CapabilityBadge {
  capability: CapabilityKey;
  source: CapabilitySource;
  detail?: string | null;
}

export type ProbeErrorCategory =
  | 'authInvalid'
  | 'wafBlocked'
  | 'permissionOrQuota'
  | 'modelNotFound'
  | 'wrongPathOrProtocol'
  | 'paramOrProtocolMismatch'
  | 'rateLimited'
  | 'upstreamError'
  | 'nonJsonHtml'
  | 'redirectBlocked'
  | 'networkOrTls'
  | 'cancelled';

export interface ParsedEndpointInput {
  baseUrl: string | null;
  rawUrlMode: boolean;
  apiKeys: string[];
  vendorHint: string | null;
  protocolHint: ProtocolKind | null;
  candidateModels: string[];
}

export type ProtocolDetectionStatus =
  'verified' | 'partial' | 'unsupported' | 'untested';

export interface ProtocolDetection {
  protocol: ProtocolKind;
  status: ProtocolDetectionStatus;
  endpointUrl: string;
  detail: string | null;
}

export interface DiscoveredModel {
  id: string;
  ownedBy: string | null;
  supportedProtocols: ProtocolKind[];
  capabilities: CapabilityBadge[];
  skipBatchByDefault: boolean;
}

export interface BalanceSnapshot {
  source: string;
  totalUsd: number | null;
  usedUsd: number | null;
  remainingUsd: number | null;
  currency: string;
  rawText: string | null;
}

export interface DetectedEndpoint {
  normalizedBaseUrl: string;
  rawUrlMode: boolean;
  vendorHint: string | null;
  preferredProtocol: ProtocolKind;
  protocols: ProtocolDetection[];
  models: DiscoveredModel[];
  balance: BalanceSnapshot | null;
  warnings: string[];
}

export interface ActiveProbeOutcome {
  capability: CapabilityKey;
  passed: boolean;
  latencyMs: number;
  detail: string | null;
}

export interface ProbeModelResult {
  modelId: string;
  protocol: ProtocolKind;
  status: 'passed' | 'failed';
  ttftMs: number | null;
  totalMs: number;
  outputTokens: number | null;
  inputTokens: number | null;
  tokensPerSec: number | null;
  replyPreview: string | null;
  fullReply: string | null;
  returnedModel: string | null;
  modelMismatch: boolean;
  repetitionWarning: boolean;
  httpStatus: number | null;
  errorCategory: ProbeErrorCategory | null;
  errorDetail: string | null;
  suggestedProtocol: ProtocolKind | null;
  activeProbes: ActiveProbeOutcome[];
  responseHeaders: Record<string, string>;
  /** Sanitized real HTTP request/response exchange (bounded to 64 KiB, secrets redacted). */
  requestUrl?: string | null;
  requestHeaders?: Record<string, string>;
  requestBody?: string | null;
  responseBody?: string | null;
}

/** Never includes plaintext apiKey; only exposes masked keyMasked (§3.1). */
export interface EndpointPresetSummary {
  id: string;
  label: string;
  baseUrl: string;
  rawUrlMode: boolean;
  protocolHint: ProtocolKind | null;
  vendorHint: string | null;
  keyMasked: string | null;
  hasKey: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Persisted probe history summary; never returns plaintext apiKey over IPC. */
export interface ProbeRunSummary {
  id: string;
  presetId: string | null;
  host: string;
  baseUrl: string;
  protocol: ProtocolKind;
  vendorHint: string | null;
  keyMasked: string | null;
  /** Whether a stored API key exists in Rust SQLite for `EndpointAuth::historyRun`. */
  hasKey: boolean;
  modelsTotal: number;
  modelsPassed: number;
  modelsFailed: number;
  summaryJson: string;
  /** When the run finished and was recorded. */
  createdAt: string;
  // Detailed-history fields (migration v11). Runs recorded before v11 report
  // null / false / [] here and `hasDetails: false`.
  profile: ProbeProfile | null;
  customPrompt: string | null;
  language: string | null;
  concurrency: number | null;
  activeCapabilities: CapabilityKey[];
  rawUrlMode: boolean;
  startedAt: string | null;
  durationMs: number | null;
  /** The user stopped the run before every model finished. */
  cancelled: boolean;
  /** Models whose upstream answered as a different model. */
  modelsMismatch: number;
  /** Pinned runs are exempt from automatic retention pruning. */
  pinned: boolean;
  /** Full per-model results are stored. */
  hasDetails: boolean;
}

/** One recorded run with every per-model result as the probe returned it. */
export interface ProbeRunDetail {
  run: ProbeRunSummary;
  results: ProbeModelResult[];
  /** Balance the Lab showed when the run started. */
  balance: BalanceSnapshot | null;
}

export type ProbeHistoryOutcome =
  'all' | 'allPassed' | 'hasFailed' | 'hasMismatch';

export interface ProbeHistoryQuery {
  /** Host, base URL, vendor, masked key or any tested model ID. */
  search?: string | null;
  outcome?: ProbeHistoryOutcome;
  protocol?: ProtocolKind | null;
  /** RFC 3339; only runs recorded at or after this instant. */
  since?: string | null;
  pinnedOnly?: boolean;
  limit?: number | null;
  offset?: number | null;
}

export interface ProbeHistoryStats {
  runs: number;
  modelsTotal: number;
  modelsPassed: number;
  modelsFailed: number;
  modelsMismatch: number;
}

export interface ProbeHistoryPage {
  items: ProbeRunSummary[];
  /** Runs matching the filter (all pages). */
  total: number;
  stats: ProbeHistoryStats;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type ChatStreamEvent =
  | {
      kind: 'delta';
      text: string;
      reasoning: string | null;
      ttftMs: number | null;
    }
  | {
      kind: 'done';
      totalMs: number;
      inputTokens: number | null;
      outputTokens: number | null;
      tokensPerSec: number | null;
      returnedModel: string | null;
    }
  | {
      kind: 'error';
      errorCategory: ProbeErrorCategory;
      message: string;
      httpStatus: number | null;
    };

export interface TesterClipboardPeek {
  detected: boolean;
  host: string | null;
  keyCount: number;
  vendorHint: string | null;
  protocolHint: ProtocolKind | null;
}

export interface TesterProbeModelsResult {
  runId: string;
  results: ProbeModelResult[];
  historyId: string | null;
}

export interface TesterProbeProgress {
  runId: string;
  modelId: string;
  phase: 'running' | 'done';
  completed: number;
  total: number;
  result: ProbeModelResult | null;
}

// Endpoint Lab command input shapes — CONTRACT.md §3.4.2

export type TesterParseInputArgs = {
  text: string;
};

export type TesterDetectEndpointArgs = {
  baseUrl: string;
  rawUrlMode: boolean;
  auth: EndpointAuth;
  protocolHint: ProtocolKind | null;
  vendorHint: string | null;
  candidateModels: string[];
};

export type TesterProbeModelsArgs = {
  baseUrl: string;
  rawUrlMode: boolean;
  auth: EndpointAuth;
  protocol: ProtocolKind;
  models: string[];
  profile: ProbeProfile;
  customPrompt: string | null;
  concurrency: number;
  language: Language;
  activeCapabilities: CapabilityKey[];
  presetId: string | null;
  vendorHint: string | null;
  saveHistory: boolean;
  /** Balance shown when the run started; recorded with the history. */
  balance?: BalanceSnapshot | null;
  /**
   * Client-generated run id (`crypto.randomUUID()`), so the UI can filter
   * `tester:probe-progress` by run from the very first event and cancel
   * before the command returns. Must be 1–64 chars of `[A-Za-z0-9-]`;
   * otherwise (or when omitted) the backend mints its own id.
   */
  runId?: string;
};

export type TesterCancelProbeArgs = {
  runId: string;
};

export type ReasoningEffort =
  'off' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export type TesterChatStreamArgs = {
  baseUrl: string;
  rawUrlMode: boolean;
  auth: EndpointAuth;
  protocol: ProtocolKind;
  model: string;
  messages: ChatMessage[];
  temperature: number | null;
  maxTokens: number | null;
  enableReasoning: boolean;
  reasoningEffort?: ReasoningEffort | null;
};

export type TesterCopyReportArgs = {
  reportMasked: string;
  reportTemplateWithKeyPlaceholder: string | null;
  includeFullKey: boolean;
  auth: EndpointAuth;
};

export type TesterPresetSaveArgs = {
  id: string | null;
  label: string;
  baseUrl: string;
  rawUrlMode: boolean;
  protocolHint: ProtocolKind | null;
  vendorHint: string | null;
  auth: EndpointAuth;
};

export type TesterPresetDeleteArgs = {
  id: string;
};

export type TesterHistoryListArgs = {
  limit: number | null;
};

export type TesterHistoryDeleteArgs = {
  id: string;
};

export type TesterHistoryGetArgs = {
  id: string;
};

export type TesterHistorySetPinnedArgs = {
  id: string;
  pinned: boolean;
};

export type TesterHistoryClearArgs = {
  /** Also delete pinned runs. Default false. */
  includePinned: boolean;
};

// models.dev Catalog types & command inputs

export type CatalogSource = 'bundled' | 'cache' | 'remote';

export interface CatalogModel {
  id: string;
  name: string;
  providerId: string;
  providerName: string;
  family?: string | null;
  releaseDate?: string | null;
  knowledge?: string | null;
  status?: string | null;
  reasoning: boolean;
  toolCall: boolean;
  structuredOutput: boolean;
  attachment: boolean;
  vision: boolean;
  pdf: boolean;
  textOutput: boolean;
  nonTextOutput: boolean;
  contextLimit?: number | null;
  outputLimit?: number | null;
  inputCostPerM?: number | null;
  outputCostPerM?: number | null;
  cacheReadCostPerM?: number | null;
}

export interface ModelsCatalogMeta {
  source: CatalogSource;
  fetchedAt: string | null;
  etag: string | null;
  providerCount: number;
  modelCount: number;
  stale: boolean;
}

export interface ModelsCatalogRecommendations {
  matchedProviderId: string | null;
  matchedProviderName: string | null;
  models: CatalogModel[];
  meta: ModelsCatalogMeta;
}

export type TesterModelsCatalogRecommendArgs = {
  baseUrl?: string | null;
  vendorHint?: string | null;
  protocol: ProtocolKind;
  limit?: number;
};

export type TesterModelsCatalogSearchArgs = {
  query: string;
  baseUrl?: string | null;
  vendorHint?: string | null;
  protocol?: ProtocolKind | null;
  limit?: number;
};

export type TesterModelsCatalogLookupArgs = {
  modelId: string;
  baseUrl?: string | null;
  vendorHint?: string | null;
};

export type TesterModelsCatalogRefreshArgs = {
  force?: boolean;
};

export interface IpcEventMap {
  'server:status': ServerStatus;
  'key:updated': ApiKey;
  'keys:deleted': KeysDeletedPayload;
  'keys:import-progress': KeyImportProgress;
  'keys:task-progress': KeyTaskProgress;
  'request:started': RequestStarted;
  'request:done': RequestLog;
  'settings:updated': Settings;
  'pools:changed': CustomPool[];
  'ui:navigate': UiNavigatePayload;
  'ui:check-updates': null;
  'tester:probe-progress': TesterProbeProgress;
}

export type IpcEventName = keyof IpcEventMap;

export type UnlistenFn = () => void;

/**
 * The single surface every component talks to. `mock.ts` and `real.ts` both
 * implement this; `index.ts` picks one at runtime. Components import from
 * `@/lib/ipc` and never from either implementation directly, so wiring up the
 * real Tauri backend in Phase 8 requires zero component changes.
 */
export interface IpcApi {
  serverStatus(): Promise<ServerStatus>;
  serverStart(): Promise<ServerStatus>;
  serverStop(): Promise<ServerStatus>;

  keysList(): Promise<ApiKey[]>;
  keysAddBulk(args: KeysAddBulkArgs): Promise<BulkImportResult>;
  keysDelete(args: KeysDeleteArgs): Promise<void>;
  keysSetEnabled(args: KeysSetEnabledArgs): Promise<ApiKey>;
  keysSetLabel(args: KeysSetLabelArgs): Promise<ApiKey>;
  /** Puts the plaintext secret on the system clipboard; never returns it. */
  keysCopy(args: { id: string }): Promise<void>;
  /**
   * Returns ONE plaintext key, only for the user-initiated eye toggle on the
   * Keys screen. Keep the result in component state (never the query cache)
   * and re-mask it promptly. CONTRACT.md §3.2.
   */
  keysReveal(args: { id: string }): Promise<string>;
  /** Puts full keys on the clipboard, one per line; never returns them. */
  keysCopyBulk(args: KeysCopyBulkArgs): Promise<void>;
  /** Refreshes provider balance snapshots without probing key health. */
  keysRefreshCredits(args: KeysRefreshCreditsArgs): Promise<ApiKey[]>;
  keysProbe(args: KeysProbeArgs): Promise<ApiKey[]>;

  poolsList(): Promise<CustomPool[]>;
  poolsCreate(input: CreateCustomPoolInput): Promise<CustomPool>;
  poolsUpdate(input: UpdateCustomPoolInput): Promise<CustomPool>;
  poolsDelete(args: { slug: string }): Promise<DeleteCustomPoolResult>;
  poolsPromoteFromPreset(
    input: PromotePresetToPoolInput,
  ): Promise<PromotePresetToPoolResult>;
  poolsListModels(input: PoolListModelsInput): Promise<PoolModelOption[]>;

  settingsGet(): Promise<Settings>;
  modelsList(): Promise<OpenRouterModel[]>;
  settingsUpdate(patch: Partial<Settings>): Promise<Settings>;

  logsList(args: LogsListArgs): Promise<LogsListResult>;
  usageSummary(args: UsageSummaryArgs): Promise<UsageSummary>;

  /** Desktop shell helpers for the Menu Bar Popover (no-op in browser mock). */
  windowOpenMain(args?: WindowOpenMainArgs): Promise<void>;
  windowHidePopover(): Promise<void>;
  appQuit(): Promise<void>;

  /** Endpoint Lab (CONTRACT.md §3.4.2). */
  testerParseInput(input: TesterParseInputArgs): Promise<ParsedEndpointInput>;
  testerDetectEndpoint(
    input: TesterDetectEndpointArgs,
  ): Promise<DetectedEndpoint>;
  testerProbeModels(
    input: TesterProbeModelsArgs,
  ): Promise<TesterProbeModelsResult>;
  testerCancelProbe(
    input: TesterCancelProbeArgs,
  ): Promise<{ cancelled: boolean }>;
  testerChatStream(
    input: TesterChatStreamArgs,
    onEvent: (event: ChatStreamEvent) => void,
  ): Promise<{ runId: string }>;
  testerPeekClipboard(): Promise<TesterClipboardPeek>;
  testerConsumeClipboard(): Promise<ParsedEndpointInput | null>;
  testerCopyReport(input: TesterCopyReportArgs): Promise<{ ok: true }>;
  testerPresetsList(): Promise<EndpointPresetSummary[]>;
  testerPresetsSave(
    input: TesterPresetSaveArgs,
  ): Promise<EndpointPresetSummary>;
  testerPresetsDelete(input: TesterPresetDeleteArgs): Promise<{ ok: true }>;
  testerHistoryList(input: TesterHistoryListArgs): Promise<ProbeRunSummary[]>;
  testerHistoryDelete(input: TesterHistoryDeleteArgs): Promise<{ ok: true }>;
  testerHistoryQuery(input: ProbeHistoryQuery): Promise<ProbeHistoryPage>;
  testerHistoryGet(input: TesterHistoryGetArgs): Promise<ProbeRunDetail | null>;
  testerHistorySetPinned(
    input: TesterHistorySetPinnedArgs,
  ): Promise<{ ok: boolean }>;
  testerHistoryClear(
    input: TesterHistoryClearArgs,
  ): Promise<{ deleted: number }>;
  testerModelsCatalogRecommend(
    input: TesterModelsCatalogRecommendArgs,
  ): Promise<ModelsCatalogRecommendations>;
  testerModelsCatalogSearch(
    input: TesterModelsCatalogSearchArgs,
  ): Promise<CatalogModel[]>;
  testerModelsCatalogLookup(
    input: TesterModelsCatalogLookupArgs,
  ): Promise<CatalogModel | null>;
  testerModelsCatalogRefresh(
    input?: TesterModelsCatalogRefreshArgs,
  ): Promise<ModelsCatalogMeta>;

  listen<E extends IpcEventName>(
    event: E,
    handler: (payload: IpcEventMap[E]) => void,
  ): Promise<UnlistenFn>;
}
