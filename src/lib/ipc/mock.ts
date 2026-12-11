/**
 * In-memory fake backend, implementing CONTRACT.md v2. Everything the UI does
 * before Phase 8 runs through this. It implements `IpcApi` exactly, so
 * swapping in `real.ts` is a runtime branch in `index.ts` and nothing else.
 *
 * Deliberately imperfect on purpose: it adds latency, it emits events on a
 * timer, and probes fail some of the time. UI built against a fake that always
 * succeeds instantly is UI that falls over on contact with a real network.
 */

import { maskKey, parseKeys } from '@/lib/keyParser';
import {
  CLAUDE_MODEL_ID_RE,
  DEFAULT_CLAUDE_PROBE_MODEL,
  OPENROUTER_MODEL_ID_RE,
} from '@/lib/openRouterModels';
import { PROXY_API_KEY_RE } from '@/lib/proxyApiKey';
import {
  extractHost,
  isLocalEndpointUrl,
  maskApiKey,
  parseEndpointInput,
} from '@/lib/tester/parser';
import { API_KEY_PLACEHOLDER } from '@/lib/tester/report';
import {
  ALLOWED_METHOD,
  CUSTOM_POOL_SLUG_RE,
  MAX_SCHEDULED_PROBE_INTERVAL_SECS,
  MIN_SCHEDULED_PROBE_INTERVAL_SECS,
  USAGE_DEFAULT_BUCKETS,
  USAGE_MAX_BUCKETS,
  customPoolSlug,
  customProviderId,
  isCustomProvider,
  isEndpointForProvider,
} from './types';
import type {
  ActiveProbeOutcome,
  ApiKey,
  BalanceSnapshot,
  BulkImportResult,
  CapabilityKey,
  CatalogModel,
  CreateCustomPoolInput,
  CustomPool,
  DeleteCustomPoolResult,
  DetectedEndpoint,
  DiscoveredModel,
  EndpointPresetSummary,
  ErrorKind,
  IpcApi,
  IpcEventMap,
  IpcEventName,
  KeysAddBulkArgs,
  KeysDeleteArgs,
  KeysProbeArgs,
  KeysRefreshCreditsArgs,
  ModelsCatalogMeta,
  ModelsCatalogRecommendations,
  KeysSetEnabledArgs,
  KeysSetLabelArgs,
  KeyStatus,
  KnownEndpoint,
  LogsListArgs,
  LogsListResult,
  OpenRouterModel,
  ParsedEndpointInput,
  PoolListModelsInput,
  PoolModelOption,
  ProbeModelResult,
  ProbeHistoryPage,
  ProbeRunDetail,
  ProbeRunSummary,
  PromotePresetToPoolInput,
  PromotePresetToPoolResult,
  ProtocolDetection,
  ProtocolKind,
  RequestLog,
  RequestOrigin,
  ServerStatus,
  Settings,
  TesterClipboardPeek,
  UnlistenFn,
  UpdateCustomPoolInput,
  UsageByKey,
  UsageBucket,
  UsageByModel,
  UsageSummary,
  UsageSummaryArgs,
} from './types';

// ---------------------------------------------------------------------------
// Deterministic PRNG, so seeded data is identical across reloads and in tests.
// ---------------------------------------------------------------------------

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  // Callers only ever pass non-empty arrays.
  return items[Math.floor(rng() * items.length)] as T;
}

function randomInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function randomHex(rng: () => number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += Math.floor(rng() * 16).toString(16);
  }
  return out;
}

function uuid(rng: () => number): string {
  const h = (n: number) => randomHex(rng, n);
  return `${h(8)}-${h(4)}-4${h(3)}-a${h(3)}-${h(12)}`;
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Seed data
// ---------------------------------------------------------------------------

const MODELS = [
  'anthropic/claude-sonnet-4',
  'anthropic/claude-opus-4',
  'openai/gpt-4o',
  'openai/gpt-4o-mini',
  'google/gemini-2.0-flash',
  'meta-llama/llama-3.3-70b-instruct',
  'deepseek/deepseek-chat',
] as const;

const OPENROUTER_MODELS: readonly OpenRouterModel[] = [
  {
    id: 'anthropic/claude-haiku-4.5',
    name: 'Anthropic: Claude Haiku 4.5',
  },
  {
    id: 'anthropic/claude-sonnet-4',
    name: 'Anthropic: Claude Sonnet 4',
  },
  {
    id: 'anthropic/claude-opus-4',
    name: 'Anthropic: Claude Opus 4',
  },
  {
    id: 'anthropic/claude-sonnet-4:batch',
    name: 'Anthropic: Claude Sonnet 4 (Batch)',
  },
  { id: 'openai/gpt-4o', name: 'OpenAI: GPT-4o' },
  { id: 'openai/gpt-4o-mini', name: 'OpenAI: GPT-4o mini' },
  { id: 'google/gemini-2.5-flash', name: 'Google: Gemini 2.5 Flash' },
  { id: 'deepseek/deepseek-chat', name: 'DeepSeek: DeepSeek Chat' },
  {
    id: 'meta-llama/llama-3.3-70b-instruct:free',
    name: 'Meta: Llama 3.3 70B Instruct (free)',
  },
];

const ENDPOINTS: readonly KnownEndpoint[] = [
  '/v1/chat/completions',
  '/v1/responses',
  '/v1/messages',
  '/v1/models',
];

/**
 * Keep the original three-route draw schedule for deterministic seed data.
 * Responses periodically replaces another POST route below, so adding it does
 * not shift every later RNG branch (and accidentally erase rare 404/405 rows).
 */
const SEEDED_ENDPOINTS: readonly KnownEndpoint[] = [
  '/v1/chat/completions',
  '/v1/messages',
  '/v1/models',
];

/**
 * The method each canonical route accepts (§1). Aliased to the shared table
 * rather than redeclared: the UI reads the same one to tell a user which verb
 * they should have sent, and two copies would eventually disagree.
 */
const METHOD_FOR = ALLOWED_METHOD;

/**
 * Paths a misconfigured client genuinely produces — the base-URL confusions
 * the contract calls out, not invented ones: a doubled `/v1`, a base that
 * still carries `/api`, a missing prefix, the legacy completions route, and a
 * right-path-wrong-method 405.
 */
const MISROUTED: ReadonlyArray<{ path: string; method: string }> = [
  { path: '/v1/v1/messages', method: 'POST' },
  { path: '/api/v1/chat/completions', method: 'POST' },
  { path: '/v1/completions', method: 'POST' },
  { path: '/chat/completions', method: 'POST' },
  { path: '/v1/models', method: 'POST' },
  { path: '/v1/embeddings', method: 'POST' },
];

const NOT_ROUTED_ERROR = 'No route matches this path and method on the proxy.';

// ---------------------------------------------------------------------------
// Opaque logs cursor (§3.2)
// ---------------------------------------------------------------------------

/**
 * The real backend's cursor is opaque and encodes more than a timestamp. The
 * mock encodes `ts` and `id` the same way, so the frontend is developed
 * against something it genuinely cannot parse — if anyone tries to build a
 * cursor out of a bare `ts`, `decodeCursor` rejects it instead of silently
 * skipping rows.
 */
function encodeCursor(ts: string, id: string): string {
  return `c1.${btoa(`${ts}|${id}`)}`;
}

function decodeCursor(cursor: string): { ts: string; id: string } | null {
  if (!cursor.startsWith('c1.')) return null;
  try {
    const [ts, id] = atob(cursor.slice(3)).split('|');
    if (ts === undefined || id === undefined) return null;
    return { ts, id };
  } catch {
    return null;
  }
}

const RATE_LIMIT_ERROR =
  'Rate limit exceeded: free-models-per-day. Try again later.';
const CREDIT_ERROR =
  'Insufficient credits. Add more credits at openrouter.ai/credits.';
const REVOKED_ERROR = 'No auth credentials found — key revoked or invalid.';
const MODERATION_ERROR =
  'Request blocked by content policy. This is about the prompt, not the key.';
const UPSTREAM_ERROR = 'Upstream returned 502 Bad Gateway.';
const CONNECT_ERROR = 'Could not reach openrouter.ai: connection timed out.';
function claudeError(model: string): string {
  return `HTTP 403: ${model} is not available for this key.`;
}
const RETRIES_ERROR = 'Tried 3 keys, all failed. Giving up on this request.';
const NO_KEYS_ERROR =
  'No usable key in the pool (all cooling, dead, or none configured).';
const BAD_REQUEST_ERROR =
  'Request rejected by the proxy: body exceeds the size limit.';
const ORIGIN_BLOCKED_ERROR =
  'Blocked: this browser origin is not allowed to call the proxy.';
const TRUNCATED_ERROR =
  'Upstream closed the connection mid-stream. A partial response was already sent to the client.';

interface SeedSpec {
  label: string;
  status: KeyStatus;
  failures: number;
  error: string | null;
  requests: number;
  tokens: number;
  lastUsedMinsAgo: number;
  cooldownSecs?: number;
}

const SEED_SPECS: readonly SeedSpec[] = [
  {
    label: 'main-01',
    status: 'active',
    failures: 0,
    error: null,
    requests: 4821,
    tokens: 1_842_331,
    lastUsedMinsAgo: 0,
  },
  {
    label: 'main-02',
    status: 'active',
    failures: 0,
    error: null,
    requests: 4390,
    tokens: 1_663_002,
    lastUsedMinsAgo: 1,
  },
  {
    label: 'main-03',
    status: 'active',
    failures: 1,
    error: RATE_LIMIT_ERROR,
    requests: 3987,
    tokens: 1_402_887,
    lastUsedMinsAgo: 2,
  },
  {
    label: 'burner-a',
    status: 'active',
    failures: 0,
    error: null,
    requests: 1120,
    tokens: 402_119,
    lastUsedMinsAgo: 6,
  },
  {
    label: 'burner-b',
    status: 'active',
    failures: 0,
    error: null,
    requests: 998,
    tokens: 371_540,
    lastUsedMinsAgo: 11,
  },
  {
    label: 'trial-07',
    status: 'cooling',
    failures: 2,
    error: RATE_LIMIT_ERROR,
    requests: 640,
    tokens: 210_775,
    lastUsedMinsAgo: 1,
    cooldownSecs: 47,
  },
  {
    label: 'trial-08',
    status: 'cooling',
    failures: 3,
    error: RATE_LIMIT_ERROR,
    requests: 512,
    tokens: 188_402,
    lastUsedMinsAgo: 3,
    cooldownSecs: 121,
  },
  {
    label: 'trial-09',
    status: 'cooling',
    failures: 1,
    error: UPSTREAM_ERROR,
    requests: 233,
    tokens: 74_010,
    lastUsedMinsAgo: 4,
    cooldownSecs: 12,
  },
  {
    label: 'expired-x',
    status: 'dead',
    failures: 8,
    error: CREDIT_ERROR,
    requests: 15_004,
    tokens: 6_220_910,
    lastUsedMinsAgo: 1440,
  },
  {
    label: 'revoked-y',
    status: 'dead',
    failures: 5,
    error: REVOKED_ERROR,
    requests: 82,
    tokens: 21_004,
    lastUsedMinsAgo: 4320,
  },
  {
    label: 'paused-manual',
    status: 'disabled',
    failures: 0,
    error: null,
    requests: 2211,
    tokens: 890_233,
    lastUsedMinsAgo: 180,
  },
  {
    label: '',
    status: 'disabled',
    failures: 0,
    error: CONNECT_ERROR,
    requests: 47,
    tokens: 9821,
    lastUsedMinsAgo: 2880,
  },
];

const STATUS_CYCLE: readonly KeyStatus[] = [
  'active',
  'active',
  'active',
  'cooling',
  'dead',
  'disabled',
];

/**
 * Builds the key pool. The first 12 are the hand-written specs above, which
 * cover every KeyStatus with realistic errors. Beyond that (used to stress the
 * virtualized table at 500 rows) keys are generated procedurally.
 */
function buildSeedKeys(
  rng: () => number,
  now: number,
  count: number,
): { keys: ApiKey[]; secrets: Map<string, string> } {
  const keys: ApiKey[] = [];
  const secrets = new Map<string, string>();
  for (let index = 0; index < count; index += 1) {
    const spec = SEED_SPECS[index];
    const plaintext = `sk-or-v1-${randomHex(rng, 64)}`;
    const id = uuid(rng);
    secrets.set(id, plaintext);
    if (spec !== undefined) {
      keys.push({
        id,
        provider: 'openRouter',
        label: spec.label,
        keyMasked: maskKey(plaintext),
        status: spec.status,
        cooldownUntil:
          spec.status === 'cooling' && spec.cooldownSecs !== undefined
            ? new Date(now + spec.cooldownSecs * 1000).toISOString()
            : null,
        consecutiveFailures: spec.failures,
        lastError: spec.error,
        lastUsedAt: new Date(now - spec.lastUsedMinsAgo * 60_000).toISOString(),
        totalRequests: spec.requests,
        totalTokens: spec.tokens,
        ...seedCredits(rng, now, spec.status),
        ...seedClaudeStatus(index, now, spec.status),
        createdAt: new Date(now - (30 - index) * 86_400_000).toISOString(),
      });
      continue;
    }
    const status = pick(rng, STATUS_CYCLE);
    keys.push({
      id,
      provider: 'openRouter',
      label: rng() > 0.6 ? `pool-${String(index).padStart(3, '0')}` : '',
      keyMasked: maskKey(plaintext),
      status,
      cooldownUntil:
        status === 'cooling'
          ? new Date(now + randomInt(rng, 5, 900) * 1000).toISOString()
          : null,
      consecutiveFailures: status === 'active' ? 0 : randomInt(rng, 1, 6),
      lastError:
        status === 'active'
          ? null
          : pick(rng, [
              RATE_LIMIT_ERROR,
              CREDIT_ERROR,
              REVOKED_ERROR,
              UPSTREAM_ERROR,
            ]),
      lastUsedAt: new Date(
        now - randomInt(rng, 1, 20_000) * 60_000,
      ).toISOString(),
      totalRequests: randomInt(rng, 0, 9000),
      totalTokens: randomInt(rng, 0, 3_000_000),
      ...seedCredits(rng, now, status),
      ...seedClaudeStatus(index, now, status),
      createdAt: new Date(
        now - randomInt(rng, 1, 60) * 86_400_000,
      ).toISOString(),
    });
  }
  return { keys, secrets };
}

/** USD snapshot matching GET /v1/credits math: remaining = total - used. */
function seedCredits(
  rng: () => number,
  now: number,
  status: KeyStatus,
): Pick<
  ApiKey,
  | 'creditsTotal'
  | 'creditsUsed'
  | 'creditsRemaining'
  | 'creditsCurrency'
  | 'creditsByCurrency'
  | 'creditsCheckedAt'
  | 'creditsError'
  | 'creditsAttemptedAt'
> {
  // A few rows stay null so the UI's "not yet probed" state is visible.
  if (rng() < 0.12) {
    return {
      creditsTotal: null,
      creditsUsed: null,
      creditsRemaining: null,
      creditsCurrency: null,
      creditsByCurrency: {},
      creditsCheckedAt: null,
      creditsError: null,
      creditsAttemptedAt: null,
    };
  }
  const total = randomInt(rng, 10, 200);
  let used: number;
  if (status === 'dead') {
    used = total;
  } else if (status === 'cooling') {
    used = randomInt(rng, Math.floor(total * 0.6), total);
  } else {
    used = randomInt(rng, 0, Math.floor(total * 0.85));
  }
  const remaining = Math.round((total - used) * 100) / 100;
  const checkedAt = new Date(
    now - randomInt(rng, 1, 48) * 3_600_000,
  ).toISOString();
  return {
    creditsTotal: total,
    creditsUsed: used,
    creditsRemaining: remaining,
    creditsCurrency: 'USD',
    creditsByCurrency: { USD: remaining },
    creditsCheckedAt: checkedAt,
    creditsError: null,
    creditsAttemptedAt: checkedAt,
  };
}

function mockDeepSeekBalance(
  rng: () => number,
  exhausted = false,
): Pick<ApiKey, 'creditsRemaining' | 'creditsCurrency' | 'creditsByCurrency'> {
  const cny = exhausted ? 0 : randomInt(rng, 1, 500) / 10;
  const usd = Math.round((cny / 7.2) * 100) / 100;
  return {
    creditsRemaining: usd,
    creditsCurrency: 'USD',
    creditsByCurrency: { CNY: cny, USD: usd },
  };
}

/** Tri-state Claude probe result; includes all states in the first 12 rows. */
function seedClaudeStatus(
  index: number,
  now: number,
  status: KeyStatus,
): Pick<
  ApiKey,
  | 'claudeUsable'
  | 'claudeError'
  | 'claudeCheckedAt'
  | 'claudeModel'
  | 'modelProbes'
> {
  if (index % 7 === 0) {
    return {
      claudeUsable: null,
      claudeError: null,
      claudeCheckedAt: null,
      claudeModel: null,
      modelProbes: [],
    };
  }
  const usable = status !== 'dead' && index % 5 !== 0;
  const checkedAt = new Date(
    now - ((index % 36) + 1) * 3_600_000,
  ).toISOString();
  const error = usable ? null : claudeError(DEFAULT_CLAUDE_PROBE_MODEL);
  return {
    claudeUsable: usable,
    claudeError: error,
    claudeCheckedAt: checkedAt,
    claudeModel: DEFAULT_CLAUDE_PROBE_MODEL,
    modelProbes: [
      {
        model: DEFAULT_CLAUDE_PROBE_MODEL,
        usable,
        error,
        latencyMs: 320 + (index % 5) * 45,
        checkedAt,
      },
    ],
  };
}

function upsertModelProbe(
  existing: ApiKey['modelProbes'],
  next: {
    model: string;
    usable: boolean;
    error: string | null;
    latencyMs: number | null;
    checkedAt: string;
  },
) {
  const rest = (existing ?? []).filter((p) => p.model !== next.model);
  return [next, ...rest];
}

/**
 * Builds the chain of keys a request burned, ending with `finalId`.
 *
 * The retried keys must be *distinct* from each other and from the final one:
 * the proxy rotates to a different key on each retry, so a chain that repeats
 * an id is not a state the real backend can produce, and it makes the "keys
 * tried" list in the UI look broken.
 */
function buildAttemptChain(
  rng: () => number,
  pool: readonly ApiKey[],
  finalId: string,
  retryCount: number,
): string[] {
  const used = new Set<string>([finalId]);
  const chain: string[] = [];
  const candidates = pool.filter((k) => k.id !== finalId);

  for (let i = 0; i < retryCount && chain.length < candidates.length; i += 1) {
    // Rejection-sample a key not already in the chain.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const candidate = pick(rng, candidates);
      if (!used.has(candidate.id)) {
        used.add(candidate.id);
        chain.push(candidate.id);
        break;
      }
    }
  }

  return [...chain, finalId];
}

/** Derives the v2 failure fields from an upstream status code. */
function upstreamFailure(code: number): {
  origin: RequestOrigin;
  errorKind: ErrorKind;
  error: string;
} {
  const error =
    code === 429
      ? RATE_LIMIT_ERROR
      : code === 402
        ? CREDIT_ERROR
        : code === 401
          ? REVOKED_ERROR
          : code === 403
            ? MODERATION_ERROR
            : UPSTREAM_ERROR;
  return { origin: 'upstream', errorKind: 'upstreamStatus', error };
}

/**
 * Maps an upstream status to what it does to the key, per CONTRACT.md §2.2.
 *
 * `403` deliberately does NOT kill the key. OpenRouter returns 403 for content
 * moderation, which is a property of the *request*, not the key — treating it
 * as a revocation lets one bad prompt burn `retryMax` keys, and dead keys never
 * auto-recover. Genuine revocation arrives as 401. Anything not listed leaves
 * the key untouched.
 */
export function keyVerdict(
  code: number,
): 'dead' | 'coolRateLimit' | 'coolServer' | 'none' {
  switch (code) {
    case 401:
    case 402:
      return 'dead';
    case 429:
      return 'coolRateLimit';
    case 408:
    case 500:
    case 502:
    case 503:
    case 504:
      return 'coolServer';
    default:
      // 400, 403, 404, 413, 422, 3xx, 501, 505, 507 ... — the request's fault.
      return 'none';
  }
}

function buildSeedLogs(
  rng: () => number,
  keys: ApiKey[],
  now: number,
  count: number,
  /** When true every seeded request is a router rejection — the history a
   *  misconfigured client actually leaves behind. */
  misrouted = false,
): RequestLog[] {
  const logs: RequestLog[] = [];
  let lastTs = new Date(now).toISOString();
  for (let i = 0; i < count; i += 1) {
    const key = pick(rng, keys);
    const seededEndpoint = pick(rng, SEEDED_ENDPOINTS);
    const canonical =
      i % 11 === 0 && seededEndpoint !== '/v1/models'
        ? '/v1/responses'
        : seededEndpoint;
    const isModels = canonical === '/v1/models';
    const roll = rng();
    // Occasionally reuse the previous timestamp. Two requests landing in the
    // same millisecond is ordinary under load, and it is exactly the case that
    // broke `ts <` pagination — so the seed has to actually produce it.
    const reuseTs = i > 0 && rng() < 0.06;
    if (!reuseTs) {
      lastTs = new Date(now - i * randomInt(rng, 3_000, 30_000)).toISOString();
    }
    const ts = lastTs;

    // Router rejections are produced before the forwarding core runs, so they
    // carry an arbitrary path and no key at all.
    if (misrouted || roll >= 0.995) {
      const bad = pick(rng, MISROUTED);
      // One draw, used for both: §3.1 pins totalMs === latencyMs until Phase 10.
      const routerLatency = randomInt(rng, 0, 3);
      logs.push({
        id: uuid(rng),
        ts,
        endpoint: bad.path,
        method: bad.method,
        model: null,
        keyId: null,
        keyMasked: null,
        attemptedKeyIds: [],
        origin: 'proxy',
        errorKind: 'notRouted',
        statusCode: null,
        clientStatus: bad.path === '/v1/models' ? 405 : 404,
        latencyMs: routerLatency,
        totalMs: routerLatency,
        streamed: false,
        promptTokens: null,
        completionTokens: null,
        retryCount: 0,
        error: NOT_ROUTED_ERROR,
      });
      continue;
    }

    const endpoint: string = canonical;

    let statusCode: number | null;
    let clientStatus: number;
    let origin: RequestOrigin;
    let errorKind: ErrorKind;
    let error: string | null;
    let retryCount = 0;

    if (roll < 0.84) {
      statusCode = 200;
      clientStatus = 200;
      origin = 'upstream';
      errorKind = null;
      error = null;
      retryCount = rng() > 0.9 ? 1 : 0;
    } else if (roll < 0.93) {
      // Upstream said no: statusCode === clientStatus, body passed through.
      const code = pick(rng, [429, 402, 401, 403, 502, 503]);
      const f = upstreamFailure(code);
      statusCode = code;
      clientStatus = code;
      origin = f.origin;
      errorKind = f.errorKind;
      error = f.error;
      retryCount = randomInt(rng, 0, 2);
    } else if (roll < 0.945) {
      // §1 retry-exhaustion relay: every key was rate-limited, but we DID get
      // real responses, so the last one is forwarded verbatim rather than
      // replaced by a synthetic 502. The burn survives in retryCount /
      // attemptedKeyIds, which says more than a 502 ever could.
      statusCode = 429;
      clientStatus = 429;
      origin = 'upstream';
      errorKind = 'upstreamStatus';
      error = RATE_LIMIT_ERROR;
      retryCount = 3;
    } else if (roll < 0.96) {
      // A single attempt that never reached a head — connectFailed, not
      // retriesExhausted, which requires more than one try (§1).
      statusCode = null;
      clientStatus = 502;
      origin = 'proxy';
      errorKind = 'connectFailed';
      error = CONNECT_ERROR;
      retryCount = 1;
    } else if (roll < 0.965) {
      // Several attempts, none of which reached a response head. Only here is
      // `statusCode: null` honest.
      statusCode = null;
      clientStatus = 502;
      origin = 'proxy';
      errorKind = 'retriesExhausted';
      error = RETRIES_ERROR;
      retryCount = 3;
    } else if (roll < 0.972) {
      // A website tried to call the loopback proxy; refused before any key.
      statusCode = null;
      clientStatus = 403;
      origin = 'proxy';
      errorKind = 'originBlocked';
      error = ORIGIN_BLOCKED_ERROR;
      retryCount = 0;
    } else if (roll < 0.978) {
      // Proxy rejected the request itself; never reached upstream.
      statusCode = null;
      clientStatus = 413;
      origin = 'proxy';
      errorKind = 'badRequest';
      error = BAD_REQUEST_ERROR;
      retryCount = 0;
    } else if (roll < 0.99) {
      // Head was 200 and the body then died. Everything looks like a success
      // except errorKind — which is exactly why the field exists.
      statusCode = 200;
      clientStatus = 200;
      origin = 'upstream';
      errorKind = 'streamTruncated';
      error = TRUNCATED_ERROR;
      retryCount = 0;
    } else {
      statusCode = null;
      clientStatus = 503;
      origin = 'proxy';
      errorKind = 'noKeys';
      error = NO_KEYS_ERROR;
      retryCount = 0;
    }

    const ok = errorKind === null;
    const truncated = errorKind === 'streamTruncated';
    // These never reach a key at all: the pool was empty, or the proxy
    // rejected the request before selecting one (bad body, blocked origin).
    const keyless =
      errorKind === 'noKeys' ||
      errorKind === 'badRequest' ||
      errorKind === 'originBlocked';
    const attempted = keyless
      ? []
      : buildAttemptChain(rng, keys, key.id, retryCount);
    const latencyMs =
      ok || truncated ? randomInt(rng, 180, 4200) : randomInt(rng, 40, 900);

    logs.push({
      id: uuid(rng),
      ts,
      endpoint,
      method: METHOD_FOR[canonical],
      model: isModels ? null : pick(rng, MODELS),
      keyId: keyless ? null : key.id,
      keyMasked: keyless ? null : key.keyMasked,
      attemptedKeyIds: attempted,
      origin,
      errorKind,
      statusCode,
      clientStatus,
      latencyMs,
      // Identically equal to latencyMs before Phase 10 (§3.1).
      totalMs: latencyMs,
      streamed: (ok || truncated) && !isModels && rng() > 0.35,
      promptTokens: ok && !isModels ? randomInt(rng, 40, 8000) : null,
      completionTokens: ok && !isModels ? randomInt(rng, 10, 2400) : null,
      retryCount,
      error,
    });
  }
  // Newest first.
  return logs.sort((a, b) => b.ts.localeCompare(a.ts));
}

const DEFAULT_SETTINGS: Settings = {
  port: 3100,
  upstreamBase: 'https://openrouter.ai/api',
  deepseekUpstreamBase: 'https://api.deepseek.com',
  proxyApiKey: '',
  rotation: 'roundRobin',
  retryMax: 3,
  retryBudgetSecs: 20,
  cooldownRateLimitSecs: 60,
  cooldownServerErrorSecs: 15,
  probeIntervalSecs: 60,
  creditsConcurrency: 10,
  sessionAffinity: true,
  authFailureThreshold: 2,
  claudeProbeModel: DEFAULT_CLAUDE_PROBE_MODEL,
  openrouterProbeModel: '',
  autostartServer: false,
  hideDockIcon: false,
  launchAtLogin: false,
  language: 'zh-CN',
};

/**
 * A log is an error iff the contract's discriminator says so. Never infer this
 * from `error` free text or from a status code (§3.1).
 */
export function isErrorLog(log: RequestLog): boolean {
  return log.errorKind !== null;
}

// ---------------------------------------------------------------------------
// Mock state + event bus
// ---------------------------------------------------------------------------

type Handler = (payload: never) => void;

export interface MockOptions {
  /** Set false in tests so the emitter does not fire during assertions. */
  liveEvents?: boolean;
  /** Set 0 in tests to remove artificial latency. */
  latency?: number;
  seed?: number;
  logCount?: number;
  /** Number of keys to seed. Bump to stress the virtualized table. */
  keyCount?: number;
  /**
   * Milliseconds to hold a streamed request open between `request:started` and
   * `request:done`.
   *
   * 0 (the default) reproduces the pre-Phase-10 transitional behaviour that
   * §3.3 describes: both events fire back-to-back at the response head. Set it
   * positive to preview the Phase 10 shape, where `done` lands at end-of-stream
   * — which is the only way to actually see the in-flight UI before Phase 10
   * exists. The contract says to build for the final shape now, so this makes
   * that shape observable rather than merely unit-tested.
   */
  streamDelayMs?: number;
  /**
   * Simulate a client pointed at the wrong base URL: every request lands on a
   * path the proxy does not serve, producing a stream of `notRouted` logs.
   * This is the scenario §3.1 says the field exists for — without it the
   * Dashboard reads as "no traffic" when traffic is in fact 100% rejected.
   */
  misrouted?: boolean;
  /**
   * Optional simulated clipboard payload for Endpoint Lab peek/consume.
   * Defaults to a realistic New API snippet when `liveEvents` is true, and
   * `null` in deterministic test mode (`liveEvents: false`).
   */
  mockClipboardText?: string | null;
}

const DEFAULT_MOCK_CLIPBOARD =
  '供应商: New API\nAPI: https://jojocode.com/v1\nkey: sk-z8kGcmFwTESTmockKEY0000000000000000000000hmlc';

const MOCK_LAB_MODELS: readonly DiscoveredModel[] = [
  {
    id: 'gpt-6-astra',
    ownedBy: 'openai',
    supportedProtocols: ['openaiChat', 'openaiResponses'],
    capabilities: [
      { capability: 'vision', source: 'metadata' },
      { capability: 'tools', source: 'metadata' },
      { capability: 'reasoning', source: 'metadata' },
      { capability: 'structuredOutput', source: 'metadata' },
      { capability: 'files', source: 'inferred' },
    ],
    skipBatchByDefault: false,
  },
  {
    id: 'gpt-5.6-sol',
    ownedBy: 'openai',
    supportedProtocols: ['openaiChat', 'openaiResponses'],
    capabilities: [
      { capability: 'vision', source: 'metadata' },
      { capability: 'tools', source: 'metadata' },
      { capability: 'reasoning', source: 'inferred' },
      { capability: 'structuredOutput', source: 'inferred' },
    ],
    skipBatchByDefault: false,
  },
  {
    id: 'claude-sonnet-4-5',
    ownedBy: 'anthropic',
    supportedProtocols: ['openaiChat', 'anthropicMessages'],
    capabilities: [
      { capability: 'vision', source: 'metadata' },
      { capability: 'tools', source: 'metadata' },
      { capability: 'reasoning', source: 'metadata' },
      { capability: 'files', source: 'inferred' },
    ],
    skipBatchByDefault: false,
  },
  {
    id: 'gemini-2.5-pro',
    ownedBy: 'google',
    supportedProtocols: ['openaiChat', 'geminiNative'],
    capabilities: [
      { capability: 'vision', source: 'metadata' },
      { capability: 'tools', source: 'metadata' },
      { capability: 'reasoning', source: 'metadata' },
      { capability: 'files', source: 'metadata' },
      { capability: 'webSearch', source: 'inferred' },
    ],
    skipBatchByDefault: false,
  },
  {
    id: 'codex-auto-review',
    ownedBy: 'custom',
    supportedProtocols: ['openaiResponses'],
    capabilities: [],
    skipBatchByDefault: false,
  },
  {
    id: 'gpt-image-1',
    ownedBy: 'openai',
    supportedProtocols: ['openaiChat'],
    capabilities: [{ capability: 'imageGen', source: 'inferred' }],
    skipBatchByDefault: true,
  },
];

export function createMockIpc(options: MockOptions = {}): IpcApi {
  const {
    liveEvents = true,
    latency = 1,
    seed = 20260728,
    logCount = 200,
    keyCount = 12,
    streamDelayMs = 0,
    misrouted = false,
    mockClipboardText = liveEvents ? DEFAULT_MOCK_CLIPBOARD : null,
  } = options;

  const rng = makeRng(seed);
  const now = Date.now();

  const seeded = buildSeedKeys(rng, now, keyCount);
  let keys = seeded.keys;
  /** Plaintext kept only for mock `keysCopy` — never exposed on ApiKey. */
  const secrets = seeded.secrets;
  let customPools: CustomPool[] = [];
  let logs = buildSeedLogs(rng, keys, now, logCount, misrouted);
  let settings: Settings = { ...DEFAULT_SETTINGS };
  let running = true;
  let startedAt = now - 4 * 3600 * 1000;
  let serverLastError: string | null = null;
  let nextImportRunId = 0;

  // Endpoint Lab in-memory state (secrets stay isolated from summaries)
  let testerClipboard: string | null = mockClipboardText;
  let nextTesterRunSeq = 1;
  const activeTesterRuns = new Map<string, { cancelled: boolean }>();
  const testerPresetSecrets = new Map<string, string>();
  const testerHistorySecrets = new Map<string, string>();
  let testerPresets: EndpointPresetSummary[] = [
    {
      id: 'preset-newapi-demo',
      label: 'New API · Jojocode',
      baseUrl: 'https://jojocode.com/v1',
      rawUrlMode: false,
      protocolHint: 'openaiChat',
      vendorHint: 'New API',
      keyMasked: 'sk-z8kGc…hmlc',
      hasKey: true,
      createdAt: new Date(now - 2 * 86_400_000).toISOString(),
      updatedAt: new Date(now - 3_600_000).toISOString(),
    },
  ];
  testerPresetSecrets.set(
    'preset-newapi-demo',
    'sk-z8kGcmFwTESTmockKEY0000000000000000000000hmlc',
  );
  testerHistorySecrets.set(
    'run-seed-2',
    'sk-z8kGcmFwTESTmockKEY0000000000000000000000hmlc',
  );
  testerHistorySecrets.set(
    'run-seed-3',
    'sk-ant-api03-TESTmockKEY000000000000000000009012',
  );
  const seedRunBase = {
    hasKey: false,
    profile: null,
    customPrompt: null,
    language: null,
    concurrency: null,
    activeCapabilities: [],
    rawUrlMode: false,
    startedAt: null,
    durationMs: null,
    cancelled: false,
    modelsMismatch: 0,
    pinned: false,
    hasDetails: false,
  } satisfies Partial<ProbeRunSummary>;
  const seedResult = (
    modelId: string,
    overrides: Partial<ProbeModelResult> = {},
  ): ProbeModelResult => {
    const protocol = overrides.protocol ?? 'openaiChat';
    const returned = overrides.returnedModel ?? modelId;
    const reply =
      overrides.fullReply ?? `I am ${modelId}, a large language model.`;
    const isAnthropic = protocol === 'anthropicMessages';
    const defaultReqUrl = isAnthropic
      ? 'POST https://api.anthropic.com/v1/messages'
      : 'POST https://jojocode.com/v1/chat/completions';
    const defaultReqHeaders: Record<string, string> = isAnthropic
      ? {
          'content-type': 'application/json',
          accept: 'text/event-stream, application/json',
          'anthropic-version': '2023-06-01',
          'x-api-key': 'sk-ant-...9012',
        }
      : {
          'content-type': 'application/json',
          accept: 'text/event-stream, application/json',
          authorization: 'Bearer sk-z8kGc...hmlc',
        };
    const defaultReqBody = JSON.stringify(
      isAnthropic
        ? {
            model: modelId,
            max_tokens: 256,
            stream: true,
            messages: [
              { role: 'user', content: 'Briefly state which model you are.' },
            ],
          }
        : {
            model: modelId,
            messages: [
              { role: 'user', content: 'Briefly state which model you are.' },
            ],
            stream: true,
            max_tokens: 256,
            stream_options: { include_usage: true },
          },
      null,
      2,
    );
    const defaultRespBody = isAnthropic
      ? [
          `event: message_start`,
          `data: ${JSON.stringify({
            type: 'message_start',
            message: {
              id: 'msg_011ChmJKzy1Dq7PTSANc7eSz',
              type: 'message',
              role: 'assistant',
              model: returned,
              content: [],
              stop_reason: null,
              usage: { input_tokens: 21, output_tokens: 0 },
            },
          })}`,
          '',
          `event: content_block_start`,
          `data: ${JSON.stringify({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'thinking', thinking: '', signature: '' },
          })}`,
          '',
          `event: content_block_delta`,
          `data: ${JSON.stringify({
            type: 'content_block_delta',
            index: 0,
            delta: {
              type: 'signature_delta',
              signature:
                'CAQSggcKEAgUGAI4AUIIdGhpbmtpbmcSDOrf+4lZ+jPLpLrKKxoMb7eF1Qv6H+mFoNAMIjAbqjNrh9Ui0zaG5jc9YUYnyPbiLc8Vi0Sy9vKW',
            },
          })}`,
          '',
          `event: content_block_start`,
          `data: ${JSON.stringify({
            type: 'content_block_start',
            index: 1,
            content_block: { type: 'text', text: '' },
          })}`,
          '',
          `event: content_block_delta`,
          `data: ${JSON.stringify({
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'text_delta', text: reply },
          })}`,
          '',
          `event: message_delta`,
          `data: ${JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 28 },
          })}`,
          '',
          `event: message_stop`,
          `data: {"type":"message_stop"}`,
        ].join('\n')
      : [
          `data: ${JSON.stringify({
            id: 'chatcmpl-mock-01',
            object: 'chat.completion.chunk',
            model: returned,
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', content: reply },
                finish_reason: null,
              },
            ],
          })}`,
          `data: ${JSON.stringify({
            id: 'chatcmpl-mock-01',
            object: 'chat.completion.chunk',
            model: returned,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: 21,
              completion_tokens: 28,
              total_tokens: 49,
            },
          })}`,
          'data: [DONE]',
        ].join('\n\n');

    return {
      modelId,
      protocol,
      status: 'passed',
      ttftMs: 420,
      totalMs: 1_380,
      outputTokens: 28,
      inputTokens: 21,
      tokensPerSec: 29.8,
      replyPreview: `I am ${modelId}.`,
      fullReply: reply,
      returnedModel: returned,
      modelMismatch: false,
      repetitionWarning: false,
      httpStatus: 200,
      errorCategory: null,
      errorDetail: null,
      suggestedProtocol: null,
      activeProbes: [],
      responseHeaders: { 'content-type': 'text/event-stream' },
      requestUrl: defaultReqUrl,
      requestHeaders: defaultReqHeaders,
      requestBody: defaultReqBody,
      responseBody: defaultRespBody,
      ...overrides,
    };
  };
  const testerHistoryDetails = new Map<
    string,
    { results: ProbeModelResult[]; balance: BalanceSnapshot | null }
  >();
  testerHistoryDetails.set('run-seed-2', {
    balance: {
      source: 'newApi',
      totalUsd: 50,
      usedUsd: 12.4,
      remainingUsd: 37.6,
      currency: 'USD',
      rawText: null,
    },
    results: [
      seedResult('gpt-6-astra', {
        returnedModel: 'gpt-6-astra-mini',
        modelMismatch: true,
        activeProbes: [
          { capability: 'tools', passed: true, latencyMs: 820, detail: null },
          {
            capability: 'vision',
            passed: false,
            latencyMs: 640,
            detail: 'I cannot see images.',
          },
        ],
      }),
      seedResult('gpt-5.6-sol'),
      seedResult('codex-auto-review', {
        status: 'failed',
        ttftMs: null,
        totalMs: 210,
        outputTokens: null,
        inputTokens: null,
        tokensPerSec: null,
        replyPreview: null,
        fullReply: null,
        returnedModel: null,
        httpStatus: 403,
        errorCategory: 'permissionOrQuota',
        errorDetail: 'model codex-auto-review is not available for this group',
        responseHeaders: { 'content-type': 'application/json' },
        responseBody: JSON.stringify(
          {
            error: {
              message:
                'model codex-auto-review is not available for this group',
              type: 'permission_error',
              code: 'model_not_allowed',
            },
          },
          null,
          2,
        ),
      }),
    ],
  });
  testerHistoryDetails.set('run-seed-3', {
    balance: null,
    results: [
      seedResult('claude-sonnet-4-5', {
        protocol: 'anthropicMessages',
        ttftMs: 910,
        totalMs: 2_240,
      }),
    ],
  });
  let testerHistory: ProbeRunSummary[] = [
    {
      ...seedRunBase,
      id: 'run-seed-2',
      presetId: 'preset-newapi-demo',
      host: 'jojocode.com',
      baseUrl: 'https://jojocode.com/v1',
      protocol: 'openaiChat',
      vendorHint: 'New API',
      keyMasked: 'sk-z8kGc…hmlc',
      hasKey: true,
      modelsTotal: 3,
      modelsPassed: 2,
      modelsFailed: 1,
      summaryJson: JSON.stringify({
        models: ['gpt-6-astra', 'gpt-5.6-sol', 'codex-auto-review'],
      }),
      createdAt: new Date(now - 1_800_000).toISOString(),
      profile: 'deep',
      language: 'zh-CN',
      concurrency: 3,
      activeCapabilities: ['vision', 'tools'],
      startedAt: new Date(now - 1_806_500).toISOString(),
      durationMs: 6_500,
      modelsMismatch: 1,
      pinned: true,
      hasDetails: true,
    },
    {
      ...seedRunBase,
      id: 'run-seed-3',
      presetId: null,
      host: 'api.anthropic.com',
      baseUrl: 'https://api.anthropic.com',
      protocol: 'anthropicMessages',
      vendorHint: 'Anthropic',
      keyMasked: 'sk-ant-…9012',
      hasKey: true,
      modelsTotal: 1,
      modelsPassed: 1,
      modelsFailed: 0,
      summaryJson: JSON.stringify({ models: ['claude-sonnet-4-5'] }),
      createdAt: new Date(now - 26 * 3_600_000).toISOString(),
      profile: 'identity',
      language: 'zh-CN',
      concurrency: 3,
      startedAt: new Date(now - 26 * 3_600_000 - 2_300).toISOString(),
      durationMs: 2_300,
      hasDetails: true,
    },
    {
      ...seedRunBase,
      id: 'run-seed-1',
      presetId: 'preset-newapi-demo',
      host: 'jojocode.com',
      baseUrl: 'https://jojocode.com/v1',
      protocol: 'openaiChat',
      vendorHint: 'New API',
      keyMasked: 'sk-z8kGc…hmlc',
      modelsTotal: 1,
      modelsPassed: 0,
      modelsFailed: 1,
      summaryJson: JSON.stringify({
        models: ['gpt-6-astra'],
        results: [
          {
            modelId: 'gpt-6-astra',
            protocol: 'openaiChat',
            status: 'failed',
            ttftMs: null,
            totalMs: 80,
            tokensPerSec: null,
            httpStatus: 429,
            errorCategory: 'rateLimited',
          },
        ],
      }),
      createdAt: new Date(now - 4 * 86_400_000).toISOString(),
    },
  ];

  const listeners = new Map<IpcEventName, Set<Handler>>();

  function emit<E extends IpcEventName>(event: E, payload: IpcEventMap[E]) {
    const set = listeners.get(event);
    if (!set) return;
    for (const handler of set) {
      (handler as (p: IpcEventMap[E]) => void)(payload);
    }
  }

  function lag(): Promise<void> {
    if (latency <= 0) return Promise.resolve();
    return delay(latency * randomInt(rng, 80, 320));
  }

  function countActive(): number {
    return keys.filter((k) => k.status === 'active').length;
  }

  function status(): ServerStatus {
    const uptimeSecs = running
      ? Math.floor((Date.now() - startedAt) / 1000)
      : 0;
    const refreshIntervalSecs = Math.max(1, settings.probeIntervalSecs);
    const secondsUntilRefresh =
      refreshIntervalSecs - (uptimeSecs % refreshIntervalSecs);
    return {
      running,
      port: settings.port,
      uptimeSecs,
      nextRefreshAt: running
        ? new Date(Date.now() + secondsUntilRefresh * 1000).toISOString()
        : null,
      totalKeys: keys.length,
      activeKeys: countActive(),
      lastError: serverLastError,
    };
  }

  function replaceKey(next: ApiKey) {
    keys = keys.map((k) => (k.id === next.id ? next : k));
    emit('key:updated', next);
  }

  function sortedPools(): CustomPool[] {
    return [...customPools]
      .sort(
        (a, b) =>
          a.createdAt.localeCompare(b.createdAt) ||
          a.slug.localeCompare(b.slug),
      )
      .map((p) => ({ ...p }));
  }

  function normalizeOptionalString(
    value: string | null | undefined,
  ): string | null {
    if (value === undefined || value === null) return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  function validateCustomPoolFields(input: {
    slug: string;
    displayName: string;
    baseUrl: string;
    livenessMode?: CustomPool['livenessMode'];
    livenessModel?: string | null;
    scheduledProbeIntervalSecs?: number | null;
  }): {
    slug: string;
    displayName: string;
    baseUrl: string;
    livenessModel: string | null;
    scheduledProbeIntervalSecs: number | null;
  } {
    const slug = input.slug.trim();
    if (!CUSTOM_POOL_SLUG_RE.test(slug)) {
      throw new Error(
        'Invalid pool slug. Use 1–32 lowercase letters, digits, or hyphens, starting with a letter or digit.',
      );
    }
    const displayName = input.displayName.trim();
    if (displayName.length === 0) {
      throw new Error('Pool display name cannot be empty.');
    }
    const baseUrl = input.baseUrl.trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^/\s]+/i.test(baseUrl)) {
      throw new Error('Pool base URL must start with http:// or https://.');
    }
    const livenessModel = normalizeOptionalString(input.livenessModel);
    if (input.livenessMode === 'oneTokenModel' && livenessModel === null) {
      throw new Error(
        'A liveness model is required when using 1-token model probing.',
      );
    }
    let scheduledProbeIntervalSecs: number | null = null;
    if (
      input.scheduledProbeIntervalSecs !== undefined &&
      input.scheduledProbeIntervalSecs !== null &&
      input.scheduledProbeIntervalSecs !== 0
    ) {
      const secs = Math.floor(input.scheduledProbeIntervalSecs);
      if (
        !Number.isFinite(secs) ||
        secs < MIN_SCHEDULED_PROBE_INTERVAL_SECS ||
        secs > MAX_SCHEDULED_PROBE_INTERVAL_SECS
      ) {
        throw new Error(
          `Scheduled test interval must be between ${MIN_SCHEDULED_PROBE_INTERVAL_SECS} and ${MAX_SCHEDULED_PROBE_INTERVAL_SECS} seconds.`,
        );
      }
      scheduledProbeIntervalSecs = secs;
    }
    return {
      slug,
      displayName,
      baseUrl,
      livenessModel,
      scheduledProbeIntervalSecs,
    };
  }

  function findPoolByProvider(
    provider: ApiKey['provider'],
  ): CustomPool | undefined {
    const slug = customPoolSlug(provider);
    return slug === null ? undefined : customPools.find((p) => p.slug === slug);
  }

  // --- background simulation ------------------------------------------------

  function tick() {
    if (!running) return;

    const usable = keys.filter((k) => k.status === 'active');
    const ts = new Date().toISOString();
    const canonical = pick(rng, ENDPOINTS);
    const endpoint: string = canonical;
    const isModels = canonical === '/v1/models';

    // A misconfigured client sends *everything* to the wrong path, so this is
    // a mode rather than an occasional event — that is what makes the
    // dashboard look dead while traffic is in fact pouring in.
    const misroutedClient = misrouted ? pick(rng, MISROUTED) : null;

    /**
     * A failure that never reached an upstream response head. Per §3.3 these
     * emit `request:done` with NO preceding `request:started`, because keyId /
     * keyMasked / streamed are unknowable without a head.
     */
    const emitKeylessFailure = (
      errorKind: Extract<ErrorKind, 'noKeys' | 'badRequest'>,
      clientStatus: number,
      message: string,
    ) => {
      const latencyMs = randomInt(rng, 1, 8);
      const log: RequestLog = {
        id: uuid(rng),
        ts,
        endpoint,
        method: METHOD_FOR[canonical],
        model: isModels ? null : pick(rng, MODELS),
        keyId: null,
        keyMasked: null,
        attemptedKeyIds: [],
        origin: 'proxy',
        errorKind,
        statusCode: null,
        clientStatus,
        latencyMs,
        totalMs: latencyMs,
        streamed: false,
        promptTokens: null,
        completionTokens: null,
        retryCount: 0,
        error: message,
      };
      logs = [log, ...logs];
      // NOTE: no `request:started` here, deliberately.
      emit('request:done', log);
      emit('server:status', status());
    };

    /**
     * A router rejection: the path or method is not one we serve, so axum
     * turns it away before the forwarding core runs. Like the keyless
     * failures it emits `done` with no `started`, but it also carries an
     * arbitrary path rather than a canonical route.
     */
    if (misroutedClient !== null) {
      const latencyMs = randomInt(rng, 0, 3);
      const log: RequestLog = {
        id: uuid(rng),
        ts,
        endpoint: misroutedClient.path,
        method: misroutedClient.method,
        model: null,
        keyId: null,
        keyMasked: null,
        attemptedKeyIds: [],
        origin: 'proxy',
        errorKind: 'notRouted',
        statusCode: null,
        clientStatus: misroutedClient.path === '/v1/models' ? 405 : 404,
        latencyMs,
        totalMs: latencyMs,
        streamed: false,
        promptTokens: null,
        completionTokens: null,
        retryCount: 0,
        error: NOT_ROUTED_ERROR,
      };
      logs = [log, ...logs];
      emit('request:done', log);
      return;
    }

    // Pool exhausted: the request never leaves the proxy (§1).
    if (usable.length === 0) {
      serverLastError = NO_KEYS_ERROR;
      emitKeylessFailure('noKeys', 503, NO_KEYS_ERROR);
      return;
    }

    // The proxy rejects some requests on their own merits, before picking a
    // key. Also emits `done` with no `started`.
    if (rng() < 0.03) {
      emitKeylessFailure('badRequest', 413, BAD_REQUEST_ERROR);
      return;
    }

    const key = pick(rng, usable);
    const roll = rng();

    let statusCode: number | null;
    let clientStatus: number;
    let origin: RequestOrigin;
    let errorKind: ErrorKind;
    let error: string | null;
    /** Set when the request chewed through several keys before finishing. */
    let burnedAllKeys = false;

    if (roll < 0.8) {
      statusCode = 200;
      clientStatus = 200;
      origin = 'upstream';
      errorKind = null;
      error = null;
    } else if (roll < 0.83) {
      // Head arrived 200, body died. Identical to a success on every other
      // field — errorKind is the only thing that distinguishes it.
      statusCode = 200;
      clientStatus = 200;
      origin = 'upstream';
      errorKind = 'streamTruncated';
      error = TRUNCATED_ERROR;
    } else if (roll < 0.92) {
      const code = pick(rng, [429, 402, 401, 403, 502, 503]);
      const f = upstreamFailure(code);
      statusCode = code;
      clientStatus = code;
      origin = f.origin;
      errorKind = f.errorKind;
      error = f.error;
    } else if (roll < 0.95) {
      // §1: every key rate-limited, but real responses came back, so relay the
      // last one rather than synthesising a 502.
      statusCode = 429;
      clientStatus = 429;
      origin = 'upstream';
      errorKind = 'upstreamStatus';
      error = RATE_LIMIT_ERROR;
      burnedAllKeys = true;
    } else {
      statusCode = null;
      clientStatus = 502;
      origin = 'proxy';
      // retriesExhausted needs MORE than one attempt with no head at all;
      // a single failed attempt is connectFailed (§1).
      const many = rng() > 0.5;
      errorKind = many ? 'retriesExhausted' : 'connectFailed';
      error = many ? RETRIES_ERROR : CONNECT_ERROR;
      burnedAllKeys = many;
    }

    const ok = errorKind === null;
    const truncated = errorKind === 'streamTruncated';
    /** A head arrived iff upstream actually answered. Gates request:started. */
    const gotHead = statusCode !== null;
    const retryCount = burnedAllKeys
      ? Math.min(3, Math.max(2, usable.length))
      : ok
        ? 0
        : randomInt(rng, 0, 1);
    const latencyMs =
      ok || truncated ? randomInt(rng, 180, 3800) : randomInt(rng, 40, 800);
    const streamed = (ok || truncated) && !isModels && rng() > 0.4;

    const log: RequestLog = {
      id: uuid(rng),
      ts,
      endpoint,
      method: METHOD_FOR[canonical],
      model: isModels ? null : pick(rng, MODELS),
      keyId: key.id,
      keyMasked: key.keyMasked,
      attemptedKeyIds: buildAttemptChain(rng, usable, key.id, retryCount),
      origin,
      errorKind,
      statusCode,
      clientStatus,
      latencyMs,
      // Identically equal to latencyMs before Phase 10 (§3.1).
      totalMs: latencyMs,
      streamed,
      promptTokens: ok && !isModels ? randomInt(rng, 40, 6000) : null,
      completionTokens: ok && !isModels ? randomInt(rng, 10, 1800) : null,
      retryCount,
      error,
    };

    // §3.3: `request:started` fires only once an upstream response head
    // exists. connectFailed / retriesExhausted never got one, so they emit
    // `done` alone, exactly like the keyless failures above.
    if (gotHead) {
      emit('request:started', {
        id: log.id,
        ts: log.ts,
        endpoint: log.endpoint,
        model: log.model,
        keyId: log.keyId,
        keyMasked: log.keyMasked,
        streamed: log.streamed,
      });
    }

    const tokens = (log.promptTokens ?? 0) + (log.completionTokens ?? 0);

    if (ok || truncated) {
      // §2.2 keys off the *status code*, and a truncated stream still had a
      // 2xx head, so it clears the failure counter exactly like a success.
      // The request is still logged as a failure — the key just isn't blamed
      // for the connection dropping halfway through.
      replaceKey({
        ...key,
        consecutiveFailures: 0,
        lastUsedAt: ts,
        totalRequests: key.totalRequests + 1,
        totalTokens: key.totalTokens + tokens,
      });
    } else if (origin === 'upstream') {
      // Only an upstream verdict says anything about the key, and only for
      // some codes (§2.2). A proxy-origin failure (could not connect) is not
      // the key's fault — punishing it would blacklist the whole pool during a
      // network outage.
      const verdict = keyVerdict(statusCode ?? 0);
      if (verdict === 'none') {
        // The request's fault, not the key's. Count the use, nothing more.
        replaceKey({
          ...key,
          lastUsedAt: ts,
          totalRequests: key.totalRequests + 1,
        });
      } else {
        const nextStatus: KeyStatus = verdict === 'dead' ? 'dead' : 'cooling';
        const cooldownSecs =
          verdict === 'coolRateLimit'
            ? settings.cooldownRateLimitSecs
            : settings.cooldownServerErrorSecs;
        replaceKey({
          ...key,
          status: nextStatus,
          cooldownUntil:
            verdict === 'dead'
              ? null
              : new Date(Date.now() + cooldownSecs * 1000).toISOString(),
          consecutiveFailures: key.consecutiveFailures + 1,
          lastError: error,
          lastUsedAt: ts,
          totalRequests: key.totalRequests + 1,
        });
        emit('server:status', status());
      }
    } else {
      replaceKey({
        ...key,
        lastUsedAt: ts,
        totalRequests: key.totalRequests + 1,
      });
    }

    logs = [log, ...logs];
    if (logs.length > 2000) logs = logs.slice(0, 2000);

    // With streamDelayMs set, a streamed request stays open between the two
    // events, which is the Phase 10 shape. At 0 they fire back-to-back, which
    // is the documented pre-Phase-10 transitional behaviour.
    if (streamDelayMs > 0 && gotHead && log.streamed) {
      window.setTimeout(() => emit('request:done', log), streamDelayMs);
    } else {
      emit('request:done', log);
    }
  }

  /** Expire cooldowns whose deadline has passed, as the probe loop would. */
  function expireCooldowns() {
    const nowMs = Date.now();
    for (const key of keys) {
      if (key.status !== 'cooling' || key.cooldownUntil === null) continue;
      if (new Date(key.cooldownUntil).getTime() > nowMs) continue;
      if (rng() > 0.25) {
        replaceKey({
          ...key,
          status: 'active',
          cooldownUntil: null,
          consecutiveFailures: 0,
          lastError: null,
        });
      } else {
        const prev = Math.max(
          settings.cooldownServerErrorSecs,
          settings.cooldownRateLimitSecs,
        );
        const doubled = Math.min(prev * 2, 30 * 60);
        replaceKey({
          ...key,
          cooldownUntil: new Date(Date.now() + doubled * 1000).toISOString(),
          consecutiveFailures: key.consecutiveFailures + 1,
        });
      }
      emit('server:status', status());
    }
  }

  if (liveEvents && typeof window !== 'undefined') {
    window.setInterval(tick, 2600);
    window.setInterval(expireCooldowns, 3000);
  }

  // --- IpcApi implementation ------------------------------------------------

  return {
    async serverStatus() {
      await lag();
      return status();
    },

    async serverStart() {
      await lag();
      if (!running) {
        running = true;
        startedAt = Date.now();
        serverLastError = null;
      }
      const next = status();
      emit('server:status', next);
      return next;
    },

    async serverStop() {
      await lag();
      running = false;
      const next = status();
      emit('server:status', next);
      return next;
    },

    async keysList() {
      await lag();
      return keys.map((key) => ({
        ...key,
        creditsByCurrency: { ...key.creditsByCurrency },
      }));
    },

    async keysAddBulk(args: KeysAddBulkArgs): Promise<BulkImportResult> {
      await lag();
      const provider = args.provider ?? 'openRouter';
      const parsed = parseKeys(args.raw, provider);

      // Deduplicate per (provider, secret) — mirroring SQLite UNIQUE(provider, secret).
      const existingInProvider = new Set<string>();
      for (const k of keys) {
        if (k.provider !== provider) continue;
        const knownSecret = secrets.get(k.id);
        existingInProvider.add(knownSecret ?? k.keyMasked);
      }
      const added: string[] = [];
      let duplicatesExisting = 0;

      for (const plaintext of parsed.valid) {
        const masked = maskKey(plaintext);
        if (
          existingInProvider.has(plaintext) ||
          existingInProvider.has(masked)
        ) {
          duplicatesExisting += 1;
          continue;
        }
        existingInProvider.add(plaintext);
        const id = uuid(rng);
        secrets.set(id, plaintext);
        const key: ApiKey = {
          id,
          provider,
          label: '',
          keyMasked: masked,
          status: 'active',
          cooldownUntil: null,
          consecutiveFailures: 0,
          lastError: null,
          lastUsedAt: null,
          totalRequests: 0,
          totalTokens: 0,
          creditsTotal: null,
          creditsUsed: null,
          creditsRemaining: null,
          creditsCurrency: null,
          creditsByCurrency: {},
          creditsCheckedAt: null,
          creditsError: null,
          creditsAttemptedAt: null,
          claudeUsable: null,
          claudeError: null,
          claudeCheckedAt: null,
          claudeModel: null,
          modelProbes: [],
          createdAt: new Date().toISOString(),
        };
        keys = [...keys, key];
        added.push(key.id);
      }

      emit('server:status', status());
      const customPool = findPoolByProvider(provider);
      const shouldCheckCredits =
        !isCustomProvider(provider) || customPool?.balanceMode === 'newApi';
      if (added.length > 0 && shouldCheckCredits) {
        const runId = `mock-import-${++nextImportRunId}`;
        const phaseTotal = added.length;
        const includeClaude = provider === 'openRouter';
        const total = phaseTotal * (includeClaude ? 2 : 1);

        emit('keys:import-progress', {
          runId,
          provider,
          phase: 'credits',
          completed: 0,
          total,
          phaseCompleted: 0,
          phaseTotal,
        });
        for (const [index, id] of added.entries()) {
          await lag();
          const target = keys.find((key) => key.id === id);
          if (!target) continue;
          const attemptedAt = new Date().toISOString();
          if (provider === 'openRouter' || isCustomProvider(provider)) {
            const creditsTotal = randomInt(rng, 10, 150);
            const creditsUsed = randomInt(
              rng,
              0,
              Math.floor(creditsTotal * 0.7),
            );
            const creditsRemaining =
              Math.round((creditsTotal - creditsUsed) * 100) / 100;
            replaceKey({
              ...target,
              creditsTotal,
              creditsUsed,
              creditsRemaining,
              creditsCurrency: 'USD',
              creditsByCurrency: { USD: creditsRemaining },
              creditsCheckedAt: attemptedAt,
              creditsAttemptedAt: attemptedAt,
            });
          } else {
            replaceKey({
              ...target,
              creditsTotal: null,
              creditsUsed: null,
              ...mockDeepSeekBalance(rng),
              creditsCheckedAt: attemptedAt,
              creditsAttemptedAt: attemptedAt,
            });
          }
          emit('keys:import-progress', {
            runId,
            provider,
            phase: 'credits',
            completed: index + 1,
            total,
            phaseCompleted: index + 1,
            phaseTotal,
          });
        }

        if (includeClaude) {
          emit('keys:import-progress', {
            runId,
            provider,
            phase: 'claude',
            completed: phaseTotal,
            total,
            phaseCompleted: 0,
            phaseTotal,
          });
          for (const [index, id] of added.entries()) {
            await lag();
            const target = keys.find((key) => key.id === id);
            if (!target) continue;
            const modelsToProbe = [settings.claudeProbeModel];
            const generalModel = settings.openrouterProbeModel.trim();
            if (
              generalModel &&
              generalModel.toLowerCase() !==
                settings.claudeProbeModel.toLowerCase()
            ) {
              modelsToProbe.push(generalModel);
            }
            let current = target;
            for (const probeModel of modelsToProbe) {
              const usable = rng() > 0.15;
              const err = usable ? null : claudeError(probeModel);
              const checkedAt = new Date().toISOString();
              const isClaude = CLAUDE_MODEL_ID_RE.test(probeModel);
              current = {
                ...current,
                ...(isClaude
                  ? {
                      claudeUsable: usable,
                      claudeError: err,
                      claudeCheckedAt: checkedAt,
                      claudeModel: probeModel,
                    }
                  : {}),
                modelProbes: upsertModelProbe(current.modelProbes, {
                  model: probeModel,
                  usable,
                  error: err,
                  latencyMs: randomInt(rng, 180, 620),
                  checkedAt,
                }),
              };
            }
            replaceKey(current);
            emit('keys:import-progress', {
              runId,
              provider,
              phase: 'claude',
              completed: phaseTotal + index + 1,
              total,
              phaseCompleted: index + 1,
              phaseTotal,
            });
          }
        }
        emit('keys:import-progress', {
          runId,
          provider,
          phase: 'complete',
          completed: total,
          total,
          phaseCompleted: phaseTotal,
          phaseTotal,
        });
      }

      return {
        added,
        unauthorizedRemoved: 0,
        duplicatesInPaste: parsed.duplicatesInPaste,
        duplicatesExisting,
        invalid: parsed.invalid,
      };
    },

    async keysCopy(args: { id: string }) {
      await lag();
      const secret = secrets.get(args.id);
      if (secret === undefined) throw new Error('That key no longer exists.');
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(secret);
      }
    },

    async keysReveal(args: { id: string }) {
      await lag();
      const secret = secrets.get(args.id);
      if (secret === undefined) throw new Error('That key no longer exists.');
      return secret;
    },

    async keysCopyBulk(args: { ids: string[] }) {
      await lag();
      if (args.ids.length === 0) return;
      const selectedSecrets = args.ids.map((id) => {
        const secret = secrets.get(id);
        if (secret === undefined) throw new Error('That key no longer exists.');
        return secret;
      });
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(selectedSecrets.join('\n'));
      }
    },

    async keysDelete(args: KeysDeleteArgs) {
      await lag();
      const doomed = new Set(args.ids);
      for (const id of doomed) secrets.delete(id);
      keys = keys.filter((k) => !doomed.has(k.id));
      logs = logs.map((log) =>
        log.keyId !== null && doomed.has(log.keyId)
          ? { ...log, keyId: null }
          : log,
      );
      emit('server:status', status());
    },

    async keysSetEnabled(args: KeysSetEnabledArgs) {
      await lag();
      const target = keys.find((k) => k.id === args.id);
      if (!target) throw new Error('That key no longer exists.');
      const next: ApiKey = {
        ...target,
        status: args.enabled ? 'active' : 'disabled',
        cooldownUntil: args.enabled ? target.cooldownUntil : null,
      };
      replaceKey(next);
      emit('server:status', status());
      return next;
    },

    async keysSetLabel(args: KeysSetLabelArgs) {
      await lag();
      const target = keys.find((k) => k.id === args.id);
      if (!target) throw new Error('That key no longer exists.');
      const next: ApiKey = { ...target, label: args.label };
      replaceKey(next);
      return next;
    },

    async keysRefreshCredits(args: KeysRefreshCreditsArgs) {
      const targetIds =
        args.ids === undefined
          ? keys.map((key) => key.id)
          : [...new Set(args.ids)].filter((id) =>
              keys.some((key) => key.id === id),
            );
      const updated: ApiKey[] = [];

      for (const id of targetIds) {
        await lag();
        const target = keys.find((key) => key.id === id);
        if (!target) continue;

        const attemptedAt = new Date().toISOString();
        let next: ApiKey;
        if (target.provider === 'openRouter') {
          const total = target.creditsTotal ?? randomInt(rng, 10, 150);
          const used = randomInt(rng, 0, Math.floor(total * 0.9));
          const remaining = Math.round((total - used) * 100) / 100;
          next = {
            ...target,
            creditsTotal: total,
            creditsUsed: used,
            creditsRemaining: remaining,
            creditsCurrency: 'USD',
            creditsByCurrency: { USD: remaining },
            creditsCheckedAt: attemptedAt,
            creditsError: null,
            creditsAttemptedAt: attemptedAt,
          };
        } else if (isCustomProvider(target.provider)) {
          const pool = findPoolByProvider(target.provider);
          if (pool?.balanceMode === 'newApi') {
            const total = target.creditsTotal ?? randomInt(rng, 20, 200);
            const used = randomInt(rng, 0, Math.floor(total * 0.85));
            const remaining = Math.round((total - used) * 100) / 100;
            next = {
              ...target,
              creditsTotal: total,
              creditsUsed: used,
              creditsRemaining: remaining,
              creditsCurrency: 'USD',
              creditsByCurrency: { USD: remaining },
              creditsCheckedAt: attemptedAt,
              creditsError: null,
              creditsAttemptedAt: attemptedAt,
            };
          } else {
            next = {
              ...target,
              creditsError: null,
              creditsAttemptedAt: attemptedAt,
            };
          }
        } else {
          next = {
            ...target,
            creditsTotal: null,
            creditsUsed: null,
            ...mockDeepSeekBalance(rng),
            creditsCheckedAt: attemptedAt,
            creditsError: null,
            creditsAttemptedAt: attemptedAt,
          };
        }
        replaceKey(next);
        updated.push(next);
      }

      return updated;
    },

    async keysProbe(args: KeysProbeArgs) {
      const targets =
        args.ids === undefined
          ? keys.map((k) => k.id)
          : args.ids.filter((id) => keys.some((k) => k.id === id));

      const results: ApiKey[] = [];
      // §3.3 makes a per-key `key:updated` during a probe a hard guarantee,
      // not just an emit at the end. replaceKey does that as each resolves.
      for (const id of targets) {
        await lag();
        const target = keys.find((k) => k.id === id);
        if (!target) continue;
        const roll = rng();
        let next: ApiKey;
        let status: KeyStatus;
        let lastError: string | null;
        let cooldownUntil: string | null;
        let consecutiveFailures: number;
        if (roll > 0.22) {
          status = 'active';
          lastError = null;
          cooldownUntil = null;
          consecutiveFailures = 0;
        } else if (roll > 0.08) {
          status = 'cooling';
          lastError = RATE_LIMIT_ERROR;
          cooldownUntil = new Date(
            Date.now() + settings.cooldownRateLimitSecs * 1000,
          ).toISOString();
          consecutiveFailures = target.consecutiveFailures + 1;
        } else {
          status = 'dead';
          lastError = CREDIT_ERROR;
          cooldownUntil = null;
          consecutiveFailures = target.consecutiveFailures + 1;
        }
        const checkedAt = new Date().toISOString();
        if (target.provider === 'openRouter') {
          const overrideModel = args.model?.trim();
          const modelsToProbe: string[] = [];
          if (overrideModel) {
            if (!OPENROUTER_MODEL_ID_RE.test(overrideModel)) {
              throw new Error(
                `Invalid OpenRouter probe model: ${overrideModel}`,
              );
            }
            modelsToProbe.push(overrideModel);
          } else {
            modelsToProbe.push(settings.claudeProbeModel);
            const generalModel = settings.openrouterProbeModel.trim();
            if (
              generalModel &&
              generalModel.toLowerCase() !==
                settings.claudeProbeModel.toLowerCase()
            ) {
              modelsToProbe.push(generalModel);
            }
          }
          const total = target.creditsTotal ?? randomInt(rng, 10, 150);
          const used =
            status === 'dead'
              ? total
              : status === 'cooling'
                ? randomInt(rng, Math.floor(total * 0.5), total)
                : randomInt(rng, 0, Math.floor(total * 0.8));
          const remaining = Math.round((total - used) * 100) / 100;
          let current: ApiKey = {
            ...target,
            status,
            cooldownUntil,
            consecutiveFailures,
            lastError,
            creditsTotal: total,
            creditsUsed: used,
            creditsRemaining: remaining,
            creditsCurrency: 'USD',
            creditsByCurrency: { USD: remaining },
            creditsCheckedAt: checkedAt,
            creditsError: null,
            creditsAttemptedAt: checkedAt,
          };
          for (const probeModel of modelsToProbe) {
            const usable = rng() > 0.18;
            const err = usable ? null : claudeError(probeModel);
            const isClaude = CLAUDE_MODEL_ID_RE.test(probeModel);
            current = {
              ...current,
              ...(isClaude
                ? {
                    claudeUsable: usable,
                    claudeError: err,
                    claudeCheckedAt: checkedAt,
                    claudeModel: probeModel,
                  }
                : {}),
              modelProbes: upsertModelProbe(current.modelProbes, {
                model: probeModel,
                usable,
                error: err,
                latencyMs: randomInt(rng, 160, 580),
                checkedAt,
              }),
            };
          }
          next = current;
        } else if (isCustomProvider(target.provider)) {
          const pool = findPoolByProvider(target.provider);
          if (pool?.balanceMode === 'newApi') {
            const total = target.creditsTotal ?? randomInt(rng, 20, 200);
            const used =
              status === 'dead'
                ? total
                : randomInt(rng, 0, Math.floor(total * 0.8));
            const remaining = Math.round((total - used) * 100) / 100;
            next = {
              ...target,
              status,
              cooldownUntil,
              consecutiveFailures,
              lastError,
              creditsTotal: total,
              creditsUsed: used,
              creditsRemaining: remaining,
              creditsCurrency: 'USD',
              creditsByCurrency: { USD: remaining },
              creditsCheckedAt: checkedAt,
              creditsError: null,
              creditsAttemptedAt: checkedAt,
            };
          } else {
            next = {
              ...target,
              status,
              cooldownUntil,
              consecutiveFailures,
              lastError,
              creditsAttemptedAt: checkedAt,
            };
          }
        } else {
          next = {
            ...target,
            status,
            cooldownUntil,
            consecutiveFailures,
            lastError,
            creditsTotal: null,
            creditsUsed: null,
            ...mockDeepSeekBalance(rng, status === 'dead'),
            creditsCheckedAt: checkedAt,
            creditsError: null,
            creditsAttemptedAt: checkedAt,
          };
        }
        replaceKey(next);
        results.push(next);
      }

      emit('server:status', status());
      return results;
    },

    async poolsList(): Promise<CustomPool[]> {
      await lag();
      return sortedPools();
    },

    async poolsCreate(input: CreateCustomPoolInput): Promise<CustomPool> {
      await lag();
      const validated = validateCustomPoolFields(input);
      if (customPools.some((p) => p.slug === validated.slug)) {
        throw new Error(`Custom pool "${validated.slug}" already exists.`);
      }
      const nowIso = new Date().toISOString();
      const created: CustomPool = {
        slug: validated.slug,
        displayName: validated.displayName,
        baseUrl: validated.baseUrl,
        protocolPreset: input.protocolPreset,
        openaiAuthScheme: input.openaiAuthScheme ?? null,
        anthropicAuthScheme: input.anthropicAuthScheme ?? null,
        openaiPathPrefix: normalizeOptionalString(input.openaiPathPrefix),
        anthropicMessagesPath: normalizeOptionalString(
          input.anthropicMessagesPath,
        ),
        balanceMode: input.balanceMode ?? 'none',
        balancePath: normalizeOptionalString(input.balancePath),
        livenessMode: input.livenessMode ?? 'trafficOnly',
        livenessModel: validated.livenessModel,
        keyPrefixHint: normalizeOptionalString(input.keyPrefixHint),
        scheduledProbeIntervalSecs: validated.scheduledProbeIntervalSecs,
        lastScheduledProbeAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      customPools = [...customPools, created];
      emit('pools:changed', sortedPools());
      return { ...created };
    },

    async poolsUpdate(input: UpdateCustomPoolInput): Promise<CustomPool> {
      await lag();
      const validated = validateCustomPoolFields(input);
      const existing = customPools.find((p) => p.slug === validated.slug);
      if (!existing) {
        throw new Error(`Custom pool "${validated.slug}" not found.`);
      }
      const updated: CustomPool = {
        ...existing,
        displayName: validated.displayName,
        baseUrl: validated.baseUrl,
        protocolPreset: input.protocolPreset,
        openaiAuthScheme: input.openaiAuthScheme ?? null,
        anthropicAuthScheme: input.anthropicAuthScheme ?? null,
        openaiPathPrefix: normalizeOptionalString(input.openaiPathPrefix),
        anthropicMessagesPath: normalizeOptionalString(
          input.anthropicMessagesPath,
        ),
        balanceMode: input.balanceMode,
        balancePath: normalizeOptionalString(input.balancePath),
        livenessMode: input.livenessMode,
        livenessModel: validated.livenessModel,
        keyPrefixHint: normalizeOptionalString(input.keyPrefixHint),
        scheduledProbeIntervalSecs: validated.scheduledProbeIntervalSecs,
        lastScheduledProbeAt:
          existing.scheduledProbeIntervalSecs === null &&
          validated.scheduledProbeIntervalSecs !== null
            ? null
            : existing.lastScheduledProbeAt,
        updatedAt: new Date().toISOString(),
      };
      customPools = customPools.map((p) =>
        p.slug === updated.slug ? updated : p,
      );
      emit('pools:changed', sortedPools());
      return { ...updated };
    },

    async poolsDelete(args: { slug: string }): Promise<DeleteCustomPoolResult> {
      await lag();
      const slug = args.slug.trim();
      const existing = customPools.find((p) => p.slug === slug);
      if (!existing) {
        throw new Error(`Custom pool "${slug}" not found.`);
      }
      const provider = customProviderId(slug);
      const doomedIds = new Set(
        keys.filter((k) => k.provider === provider).map((k) => k.id),
      );
      for (const id of doomedIds) secrets.delete(id);
      keys = keys.filter((k) => k.provider !== provider);
      // Preserve request logs; only clear deleted keyId references.
      logs = logs.map((log) =>
        log.keyId !== null && doomedIds.has(log.keyId)
          ? { ...log, keyId: null }
          : log,
      );
      customPools = customPools.filter((p) => p.slug !== slug);
      emit('pools:changed', sortedPools());
      emit('server:status', status());
      return { slug, deletedKeys: doomedIds.size };
    },

    async poolsPromoteFromPreset(
      input: PromotePresetToPoolInput,
    ): Promise<PromotePresetToPoolResult> {
      await lag();
      const validated = validateCustomPoolFields(input.pool);
      if (customPools.some((p) => p.slug === validated.slug)) {
        throw new Error(`Custom pool "${validated.slug}" already exists.`);
      }

      const keysToImport: string[] = [];
      const auth = input.auth;
      if (auth.kind === 'preset') {
        const presetId = auth.presetId;
        const preset = testerPresets.find((p) => p.id === presetId);
        if (!preset) {
          throw new Error('Saved preset no longer exists.');
        }
        const presetHost = extractHost(preset.baseUrl);
        const targetHost = extractHost(validated.baseUrl);
        if (presetHost && targetHost && presetHost !== targetHost) {
          throw new Error(
            'Preset credential host does not match the target custom pool base URL.',
          );
        }
        const secret = testerPresetSecrets.get(preset.id);
        if (secret) keysToImport.push(secret);
      } else if (auth.kind === 'historyRun') {
        const run = testerHistory.find((h) => h.id === auth.runId);
        if (!run) {
          throw new Error('History run no longer exists.');
        }
        const runHost = extractHost(run.baseUrl);
        const targetHost = extractHost(validated.baseUrl);
        if (runHost && targetHost && runHost !== targetHost) {
          throw new Error(
            'History run credential host does not match the target custom pool base URL.',
          );
        }
        const secret = testerHistorySecrets.get(run.id);
        if (secret) keysToImport.push(secret);
      } else if (input.auth.kind === 'ephemeral') {
        const trimmed = input.auth.apiKey.trim();
        if (trimmed) keysToImport.push(trimmed);
      }

      for (const extra of input.extraApiKeys ?? []) {
        const trimmed = extra.trim();
        if (trimmed) keysToImport.push(trimmed);
      }

      const nowIso = new Date().toISOString();
      const created: CustomPool = {
        slug: validated.slug,
        displayName: validated.displayName,
        baseUrl: validated.baseUrl,
        protocolPreset: input.pool.protocolPreset,
        openaiAuthScheme: input.pool.openaiAuthScheme ?? null,
        anthropicAuthScheme: input.pool.anthropicAuthScheme ?? null,
        openaiPathPrefix: normalizeOptionalString(input.pool.openaiPathPrefix),
        anthropicMessagesPath: normalizeOptionalString(
          input.pool.anthropicMessagesPath,
        ),
        balanceMode: input.pool.balanceMode ?? 'none',
        balancePath: normalizeOptionalString(input.pool.balancePath),
        livenessMode: input.pool.livenessMode ?? 'trafficOnly',
        livenessModel: validated.livenessModel,
        keyPrefixHint: normalizeOptionalString(input.pool.keyPrefixHint),
        scheduledProbeIntervalSecs: validated.scheduledProbeIntervalSecs,
        lastScheduledProbeAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      customPools = [...customPools, created];

      const provider = customProviderId(created.slug);
      const parsed = parseKeys(keysToImport.join('\n'), provider);
      const label = (input.keyLabel ?? '').trim();
      let importedKeys = 0;
      for (const plaintext of parsed.valid) {
        const id = uuid(rng);
        secrets.set(id, plaintext);
        const key: ApiKey = {
          id,
          provider,
          label,
          keyMasked: maskKey(plaintext),
          status: 'active',
          cooldownUntil: null,
          consecutiveFailures: 0,
          lastError: null,
          lastUsedAt: null,
          totalRequests: 0,
          totalTokens: 0,
          creditsTotal: null,
          creditsUsed: null,
          creditsRemaining: null,
          creditsCurrency: null,
          creditsByCurrency: {},
          creditsCheckedAt: null,
          creditsError: null,
          creditsAttemptedAt: null,
          claudeUsable: null,
          claudeError: null,
          claudeCheckedAt: null,
          claudeModel: null,
          modelProbes: [],
          createdAt: nowIso,
        };
        keys = [...keys, key];
        importedKeys += 1;
      }

      emit('pools:changed', sortedPools());
      emit('server:status', status());
      return { pool: { ...created }, importedKeys };
    },

    async poolsListModels(
      input: PoolListModelsInput,
    ): Promise<PoolModelOption[]> {
      await lag();
      const baseUrl = input.baseUrl.trim();
      if (!/^https?:\/\/[^/\s]+/i.test(baseUrl)) {
        throw new Error('Pool base URL must start with http:// or https://.');
      }
      const lower = baseUrl.toLowerCase();
      if (
        input.protocolPreset === 'anthropicCompatible' ||
        lower.includes('anthropic.com')
      ) {
        return [
          {
            id: 'claude-haiku-4-5-20251001',
            ownedBy: 'anthropic',
            skipByDefault: false,
          },
          {
            id: 'claude-sonnet-4-5-20250929',
            ownedBy: 'anthropic',
            skipByDefault: false,
          },
          {
            id: 'claude-opus-4-1-20250805',
            ownedBy: 'anthropic',
            skipByDefault: false,
          },
        ];
      }
      if (
        input.protocolPreset === 'geminiNative' ||
        lower.includes('googleapis.com')
      ) {
        return [
          {
            id: 'gemini-2.5-flash',
            ownedBy: 'google',
            skipByDefault: false,
          },
          {
            id: 'gemini-2.5-pro',
            ownedBy: 'google',
            skipByDefault: false,
          },
          {
            id: 'text-embedding-004',
            ownedBy: 'google',
            skipByDefault: true,
          },
        ];
      }
      return [
        { id: 'gpt-4o-mini', ownedBy: 'openai', skipByDefault: false },
        { id: 'gpt-4.1-mini', ownedBy: 'openai', skipByDefault: false },
        { id: 'gpt-5-mini', ownedBy: 'openai', skipByDefault: false },
        { id: 'gpt-5', ownedBy: 'openai', skipByDefault: false },
        { id: 'o4-mini', ownedBy: 'openai', skipByDefault: false },
        {
          id: 'text-embedding-3-small',
          ownedBy: 'openai',
          skipByDefault: true,
        },
      ];
    },

    async settingsGet() {
      await lag();
      return { ...settings };
    },

    async modelsList() {
      await lag();
      return OPENROUTER_MODELS.map((model) => ({ ...model }));
    },

    async settingsUpdate(patch: Partial<Settings>) {
      await lag();
      if (
        patch.port !== undefined &&
        (patch.port < 1024 || patch.port > 65535)
      ) {
        throw new Error('Port must be between 1024 and 65535.');
      }
      if (
        patch.claudeProbeModel !== undefined &&
        !CLAUDE_MODEL_ID_RE.test(patch.claudeProbeModel)
      ) {
        throw new Error(
          'Claude probe model must start with anthropic/claude-.',
        );
      }
      if (
        patch.openrouterProbeModel !== undefined &&
        patch.openrouterProbeModel !== '' &&
        !OPENROUTER_MODEL_ID_RE.test(patch.openrouterProbeModel)
      ) {
        throw new Error(
          'OpenRouter general probe model must be empty or a valid vendor/model ID.',
        );
      }
      if (
        patch.proxyApiKey !== undefined &&
        !PROXY_API_KEY_RE.test(patch.proxyApiKey)
      ) {
        throw new Error(
          'Proxy access key must be empty or contain 8–128 header-safe characters.',
        );
      }
      settings = { ...settings, ...patch };
      emit('server:status', status());
      return { ...settings };
    },

    async logsList(args: LogsListArgs): Promise<LogsListResult> {
      await lag();
      let filtered = logs;
      if (args.provider !== undefined) {
        const targetProvider = args.provider;
        filtered = filtered.filter((l) =>
          isEndpointForProvider(l.endpoint, targetProvider),
        );
      }
      if (args.endpoint !== undefined) {
        filtered = filtered.filter((l) => l.endpoint === args.endpoint);
      }
      if (args.errorKind !== undefined) {
        const wanted: ErrorKind =
          args.errorKind === 'success' ? null : args.errorKind;
        filtered = filtered.filter((l) => l.errorKind === wanted);
      }
      if (args.onlyErrors === true) {
        filtered = filtered.filter(isErrorLog);
      }
      if (args.keyId !== undefined) {
        filtered = filtered.filter((l) => l.keyId === args.keyId);
      }
      if (args.model !== undefined) {
        filtered = filtered.filter((l) => l.model === args.model);
      }
      if (args.search !== undefined && args.search.trim() !== '') {
        const q = args.search.trim().toLowerCase();
        filtered = filtered.filter(
          (l) =>
            (l.model ?? '').toLowerCase().includes(q) ||
            (l.error ?? '').toLowerCase().includes(q) ||
            (l.keyMasked ?? '').toLowerCase().includes(q) ||
            l.endpoint.toLowerCase().includes(q),
        );
      }

      // Cursor pagination (§3.2). The cursor is OPAQUE: it encodes ts AND id,
      // and resumes by locating that exact row. Paging on `ts <` alone drops
      // the second of any two rows sharing a timestamp, which is the bug the
      // contract cites. Encoding it means a frontend that tried to synthesise
      // a cursor from a bare `ts` would fail loudly here instead of silently
      // skipping rows.
      const cursor = args.before;
      let from = 0;
      if (cursor !== undefined) {
        const decoded = decodeCursor(cursor);
        if (decoded === null) {
          throw new Error(
            'Malformed logs cursor. Pass back the nextBefore you were given, unmodified.',
          );
        }
        const at = filtered.findIndex((l) => l.id === decoded.id);
        if (at !== -1) {
          from = at + 1;
        } else {
          // The cursor row was filtered out or deleted since. Fall back to the
          // timestamp, including ties, so nothing is skipped.
          const i = filtered.findIndex((l) => l.ts <= decoded.ts);
          from = i === -1 ? filtered.length : i;
        }
      }

      const items = filtered.slice(from, from + args.limit);
      const last = items.at(-1);
      const hasMore = from + items.length < filtered.length;

      return {
        items,
        total: filtered.length,
        nextBefore:
          hasMore && last !== undefined ? encodeCursor(last.ts, last.id) : null,
      };
    },

    async usageSummary(args: UsageSummaryArgs): Promise<UsageSummary> {
      await lag();
      const from = new Date(args.rangeFrom).getTime();
      const to = new Date(args.rangeTo).getTime();
      const inRange = logs.filter((l) => {
        const t = new Date(l.ts).getTime();
        if (t < from || t > to) return false;
        if (args.provider !== undefined) {
          return isEndpointForProvider(l.endpoint, args.provider);
        }
        return true;
      });

      const byKeyMap = new Map<string, UsageByKey>();
      const byModelMap = new Map<string, UsageByModel>();
      let totalTokens = 0;
      let errors = 0;

      for (const log of inRange) {
        const tokens = (log.promptTokens ?? 0) + (log.completionTokens ?? 0);
        totalTokens += tokens;
        if (isErrorLog(log)) errors += 1;

        if (log.keyId !== null) {
          const entry = byKeyMap.get(log.keyId) ?? {
            keyId: log.keyId,
            keyMasked: log.keyMasked ?? '(deleted)',
            requests: 0,
            tokens: 0,
          };
          entry.requests += 1;
          entry.tokens += tokens;
          byKeyMap.set(log.keyId, entry);
        }

        if (log.model !== null) {
          const entry = byModelMap.get(log.model) ?? {
            model: log.model,
            requests: 0,
            tokens: 0,
          };
          entry.requests += 1;
          entry.tokens += tokens;
          byModelMap.set(log.model, entry);
        }
      }

      const bucketCount = Math.min(
        USAGE_MAX_BUCKETS,
        Math.max(1, Math.floor(args.buckets ?? USAGE_DEFAULT_BUCKETS)),
      );
      const widthMs = Math.max(1, to - from) / bucketCount;
      const timeline: UsageBucket[] = Array.from(
        { length: bucketCount },
        (_, i) => ({
          start: new Date(from + Math.round(widthMs * i)).toISOString(),
          requests: 0,
          errors: 0,
          tokens: 0,
        }),
      );
      for (const log of inRange) {
        const index = Math.min(
          bucketCount - 1,
          Math.max(
            0,
            Math.floor((new Date(log.ts).getTime() - from) / widthMs),
          ),
        );
        const bucket = timeline[index];
        if (bucket === undefined) continue;
        bucket.requests += 1;
        if (isErrorLog(log)) bucket.errors += 1;
        bucket.tokens += (log.promptTokens ?? 0) + (log.completionTokens ?? 0);
      }

      return {
        rangeFrom: args.rangeFrom,
        rangeTo: args.rangeTo,
        timeline,
        totalRequests: inRange.length,
        totalTokens,
        errorRate: inRange.length === 0 ? 0 : errors / inRange.length,
        byKey: [...byKeyMap.values()].sort((a, b) => b.requests - a.requests),
        byModel: [...byModelMap.values()].sort(
          (a, b) => b.requests - a.requests,
        ),
      };
    },

    async windowOpenMain(args) {
      if (args?.screen || args?.provider || args?.action) {
        emit('ui:navigate', {
          ...(args.screen ? { screen: args.screen } : {}),
          ...(args.provider ? { provider: args.provider } : {}),
          ...(args.action !== undefined ? { action: args.action } : {}),
        });
      }
    },

    async windowHidePopover() {
      // No-op in browser preview mode.
    },

    async appQuit() {
      // No-op in browser preview mode.
    },

    async testerParseInput(input) {
      return parseEndpointInput(input.text);
    },

    async testerDetectEndpoint(input): Promise<DetectedEndpoint> {
      await lag();
      const base = input.baseUrl.trim().replace(/\/+$/, '');
      const lower = base.toLowerCase();
      const preferred: ProtocolKind =
        input.protocolHint ??
        (lower.includes('anthropic')
          ? 'anthropicMessages'
          : lower.includes('generativelanguage.googleapis.com')
            ? 'geminiNative'
            : 'openaiChat');

      const v1Base = input.rawUrlMode
        ? base
        : /\/v\d+(?:beta)?$/i.test(base)
          ? base
          : `${base}/v1`;
      const rootBase = base.replace(/\/v1$/i, '');

      const protocols: ProtocolDetection[] = [
        {
          protocol: 'openaiChat',
          status: preferred === 'geminiNative' ? 'unsupported' : 'verified',
          endpointUrl: `${v1Base}/chat/completions`,
          detail: preferred === 'geminiNative' ? 'HTTP 404' : 'GET /models 200',
        },
        {
          protocol: 'openaiResponses',
          status: preferred === 'geminiNative' ? 'unsupported' : 'verified',
          endpointUrl: `${v1Base}/responses`,
          detail:
            preferred === 'geminiNative'
              ? 'HTTP 404'
              : 'supported_endpoint_types',
        },
        {
          protocol: 'anthropicMessages',
          status:
            preferred === 'anthropicMessages'
              ? 'verified'
              : preferred === 'geminiNative'
                ? 'unsupported'
                : 'partial',
          endpointUrl: `${rootBase}/v1/messages`,
          detail:
            preferred === 'anthropicMessages'
              ? 'Anthropic API ready'
              : 'Relay may support Claude models',
        },
        {
          protocol: 'geminiNative',
          status: preferred === 'geminiNative' ? 'verified' : 'unsupported',
          endpointUrl: `${rootBase}/v1beta/models`,
          detail: preferred === 'geminiNative' ? 'Gemini v1beta ready' : null,
        },
      ];

      const models: DiscoveredModel[] = MOCK_LAB_MODELS.map((m) => ({
        ...m,
        supportedProtocols: [...m.supportedProtocols],
        capabilities: m.capabilities.map((c) => ({ ...c })),
      }));
      const seen = new Set(models.map((m) => m.id));
      for (const candidate of input.candidateModels) {
        if (!seen.has(candidate)) {
          seen.add(candidate);
          models.push({
            id: candidate,
            ownedBy: null,
            supportedProtocols: [preferred],
            capabilities: [],
            skipBatchByDefault: false,
          });
        }
      }

      const isLocal = isLocalEndpointUrl(base);
      const balance = isLocal
        ? null
        : {
            source: lower.includes('openrouter')
              ? 'openrouter'
              : lower.includes('deepseek')
                ? 'deepseek'
                : 'new-api',
            totalUsd: 50,
            usedUsd: 7.2,
            remainingUsd: 42.8,
            currency: 'USD',
            rawText: '$42.80 / $50.00',
          };

      return {
        normalizedBaseUrl: base,
        rawUrlMode: input.rawUrlMode,
        vendorHint:
          input.vendorHint ??
          (lower.includes('openrouter')
            ? 'OpenRouter'
            : lower.includes('deepseek')
              ? 'DeepSeek'
              : lower.includes('anthropic')
                ? 'Anthropic'
                : lower.includes('googleapis')
                  ? 'Google Gemini'
                  : isLocal
                    ? 'Ollama'
                    : 'New API'),
        preferredProtocol: preferred,
        protocols,
        models,
        balance,
        warnings: [],
      };
    },

    async testerProbeModels(input) {
      const requestedRunId = input.runId?.trim() ?? '';
      const runId =
        requestedRunId.length > 0 &&
        requestedRunId.length <= 64 &&
        /^[A-Za-z0-9-]+$/.test(requestedRunId)
          ? requestedRunId
          : `mock-probe-${nextTesterRunSeq++}`;
      const runState = { cancelled: false };
      activeTesterRuns.set(runId, runState);

      const results: ProbeModelResult[] = [];
      const total = input.models.length;
      const isZh = input.language === 'zh-CN';
      const runStartedAt = Date.now();

      try {
        for (let i = 0; i < total; i += 1) {
          const modelId = input.models[i]!;
          if (runState.cancelled) {
            const cancelledRes: ProbeModelResult = {
              modelId,
              protocol: input.protocol,
              status: 'failed',
              ttftMs: null,
              totalMs: 0,
              outputTokens: null,
              inputTokens: null,
              tokensPerSec: null,
              replyPreview: null,
              fullReply: null,
              returnedModel: null,
              modelMismatch: false,
              repetitionWarning: false,
              httpStatus: null,
              errorCategory: 'cancelled',
              errorDetail: isZh ? '已手动中止测试' : 'Probe cancelled by user',
              suggestedProtocol: null,
              activeProbes: [],
              responseHeaders: {},
            };
            results.push(cancelledRes);
            emit('tester:probe-progress', {
              runId,
              modelId,
              phase: 'done',
              completed: results.length,
              total,
              result: cancelledRes,
            });
            continue;
          }

          emit('tester:probe-progress', {
            runId,
            modelId,
            phase: 'running',
            completed: results.length,
            total,
            result: null,
          });

          if (latency > 0) {
            await delay(latency * randomInt(rng, 140, 320));
          }

          const shouldFailResponsesMismatch =
            modelId === 'codex-auto-review' && input.protocol === 'openaiChat';

          let result: ProbeModelResult;
          if (shouldFailResponsesMismatch) {
            result = {
              modelId,
              protocol: input.protocol,
              status: 'failed',
              ttftMs: null,
              totalMs: 268,
              outputTokens: null,
              inputTokens: null,
              tokensPerSec: null,
              replyPreview: null,
              fullReply: null,
              returnedModel: null,
              modelMismatch: false,
              repetitionWarning: false,
              httpStatus: 404,
              errorCategory: 'wrongPathOrProtocol',
              errorDetail:
                'This model is only supported in v1/responses and not in v1/chat/completions.',
              suggestedProtocol: 'openaiResponses',
              activeProbes: [],
              responseHeaders: { 'content-type': 'application/json' },
              requestUrl: `POST ${input.baseUrl.replace(/\/+$/, '')}/v1/chat/completions`,
              requestHeaders: {
                'content-type': 'application/json',
                accept: 'text/event-stream, application/json',
                authorization: 'Bearer sk-mock...1234',
              },
              requestBody: JSON.stringify(
                {
                  model: modelId,
                  messages: [{ role: 'user', content: 'Identify yourself.' }],
                  stream: true,
                  max_tokens: 128,
                },
                null,
                2,
              ),
              responseBody: JSON.stringify(
                {
                  error: {
                    message:
                      'This model is only supported in v1/responses and not in v1/chat/completions.',
                    type: 'invalid_request_error',
                    code: 'unsupported_endpoint',
                  },
                },
                null,
                2,
              ),
            };
          } else {
            const isSpoofed = modelId === 'gpt-6-astra';
            const returnedModel = isSpoofed ? 'codex-gpt-5' : modelId;
            const ttftMs =
              modelId === 'gpt-6-astra'
                ? 412
                : modelId === 'gpt-5.6-sol'
                  ? 365
                  : modelId === 'claude-sonnet-4-5'
                    ? 520
                    : 485;
            const totalMs = ttftMs + 760;
            const tps = Number((36 + (i % 4) * 5.2).toFixed(1));
            const replyText =
              input.profile === 'ping'
                ? 'pong'
                : isSpoofed
                  ? isZh
                    ? '我是 Codex（基于 GPT-5），一个面向软件开发的 AI 助手。'
                    : 'I am Codex (powered by GPT-5), an AI coding assistant.'
                  : modelId.includes('claude')
                    ? isZh
                      ? '我是 Claude Sonnet 4.5，由 Anthropic 开发的 AI 助手。'
                      : 'I am Claude Sonnet 4.5, an AI assistant built by Anthropic.'
                    : modelId.includes('gemini')
                      ? isZh
                        ? '我是 Gemini 2.5 Pro，由 Google 训练的多模态大语言模型。'
                        : 'I am Gemini 2.5 Pro, a multimodal model trained by Google.'
                      : isZh
                        ? `我是 ${modelId}，已通过 ${input.protocol} 接口正常响应。`
                        : `I am ${modelId}, responding normally over ${input.protocol}.`;

            const activeProbes: ActiveProbeOutcome[] =
              input.profile === 'deep'
                ? input.activeCapabilities.map((cap: CapabilityKey) => ({
                    capability: cap,
                    passed: !(isSpoofed && cap === 'tools'),
                    latencyMs: 320 + cap.length * 25,
                    detail:
                      isSpoofed && cap === 'tools'
                        ? 'Model replied in plain text instead of tool_calls'
                        : 'Verified',
                  }))
                : [];

            result = {
              modelId,
              protocol: input.protocol,
              status: 'passed',
              ttftMs,
              totalMs,
              inputTokens: 16,
              outputTokens: 34,
              tokensPerSec: tps,
              replyPreview: replyText,
              fullReply: replyText,
              returnedModel,
              modelMismatch: isSpoofed,
              repetitionWarning: false,
              httpStatus: 200,
              errorCategory: null,
              errorDetail: null,
              suggestedProtocol: null,
              activeProbes,
              responseHeaders: {
                'content-type': 'text/event-stream',
                'x-request-id': `req_${runId}_${i}`,
              },
              requestUrl:
                input.protocol === 'anthropicMessages'
                  ? `POST ${input.baseUrl.replace(/\/+$/, '')}/v1/messages`
                  : input.protocol === 'openaiResponses'
                    ? `POST ${input.baseUrl.replace(/\/+$/, '')}/v1/responses`
                    : `POST ${input.baseUrl.replace(/\/+$/, '')}/v1/chat/completions`,
              requestHeaders:
                input.protocol === 'anthropicMessages'
                  ? {
                      'content-type': 'application/json',
                      accept: 'text/event-stream, application/json',
                      'anthropic-version': '2023-06-01',
                      'x-api-key': 'sk-ant-...1234',
                    }
                  : {
                      'content-type': 'application/json',
                      accept: 'text/event-stream, application/json',
                      authorization: 'Bearer sk-mock...1234',
                    },
              requestBody: JSON.stringify(
                input.protocol === 'anthropicMessages'
                  ? {
                      model: modelId,
                      max_tokens: 128,
                      stream: true,
                      messages: [
                        {
                          role: 'user',
                          content: input.customPrompt || 'Identify yourself.',
                        },
                      ],
                    }
                  : {
                      model: modelId,
                      messages: [
                        {
                          role: 'user',
                          content: input.customPrompt || 'Identify yourself.',
                        },
                      ],
                      stream: true,
                      max_tokens: 128,
                    },
                null,
                2,
              ),
              responseBody:
                input.protocol === 'anthropicMessages'
                  ? JSON.stringify(
                      {
                        id: `msg_${runId}_${i}`,
                        type: 'message',
                        role: 'assistant',
                        model: returnedModel,
                        content: [{ type: 'text', text: replyText }],
                        stop_reason: 'end_turn',
                        usage: { input_tokens: 16, output_tokens: 34 },
                      },
                      null,
                      2,
                    )
                  : JSON.stringify(
                      {
                        id: `chatcmpl_${runId}_${i}`,
                        object: 'chat.completion',
                        model: returnedModel,
                        choices: [
                          {
                            index: 0,
                            message: { role: 'assistant', content: replyText },
                            finish_reason: 'stop',
                          },
                        ],
                        usage: {
                          prompt_tokens: 16,
                          completion_tokens: 34,
                          total_tokens: 50,
                        },
                      },
                      null,
                      2,
                    ),
            };
          }

          results.push(result);
          emit('tester:probe-progress', {
            runId,
            modelId,
            phase: 'done',
            completed: results.length,
            total,
            result,
          });
        }
      } finally {
        activeTesterRuns.delete(runId);
      }

      let historyId: string | null = null;
      if (input.saveHistory && results.length > 0) {
        historyId = `run-${Date.now()}-${nextTesterRunSeq}`;
        const authPresetId =
          input.auth.kind === 'preset' ? input.auth.presetId : null;
        const authHistoryRunId =
          input.auth.kind === 'historyRun' ? input.auth.runId : null;
        const resolvedSecret =
          input.auth.kind === 'ephemeral'
            ? input.auth.apiKey.trim() || null
            : authPresetId !== null
              ? (testerPresetSecrets.get(authPresetId) ?? null)
              : authHistoryRunId !== null
                ? (testerHistorySecrets.get(authHistoryRunId) ?? null)
                : null;
        if (resolvedSecret) {
          testerHistorySecrets.set(historyId, resolvedSecret);
        }
        const keyMasked =
          resolvedSecret !== null
            ? maskApiKey(resolvedSecret)
            : authPresetId !== null
              ? (testerPresets.find((p) => p.id === authPresetId)?.keyMasked ??
                null)
              : authHistoryRunId !== null
                ? (testerHistory.find((h) => h.id === authHistoryRunId)
                    ?.keyMasked ?? null)
                : null;
        const summary: ProbeRunSummary = {
          id: historyId,
          presetId: input.presetId,
          host: extractHost(input.baseUrl) ?? input.baseUrl,
          baseUrl: input.baseUrl,
          protocol: input.protocol,
          vendorHint: input.vendorHint,
          keyMasked,
          hasKey: resolvedSecret !== null,
          modelsTotal: results.length,
          modelsPassed: results.filter((r) => r.status === 'passed').length,
          modelsFailed: results.filter((r) => r.status === 'failed').length,
          summaryJson: JSON.stringify({
            models: results.map((r) => r.modelId),
          }),
          createdAt: new Date().toISOString(),
          profile: input.profile,
          customPrompt:
            input.profile === 'custom' ? (input.customPrompt ?? null) : null,
          language: input.language,
          concurrency: Math.min(8, Math.max(1, input.concurrency)),
          activeCapabilities: [...input.activeCapabilities],
          rawUrlMode: input.rawUrlMode,
          startedAt: new Date(runStartedAt).toISOString(),
          durationMs: Date.now() - runStartedAt,
          cancelled: results.some((r) => r.errorCategory === 'cancelled'),
          modelsMismatch: results.filter((r) => r.modelMismatch).length,
          pinned: false,
          hasDetails: true,
        };
        testerHistoryDetails.set(historyId, {
          results: results.map((r) => ({ ...r })),
          balance: input.balance ?? null,
        });
        testerHistory = [summary, ...testerHistory];
      }

      return { runId, results, historyId };
    },

    async testerCancelProbe(input) {
      const state = activeTesterRuns.get(input.runId);
      if (!state) return { cancelled: false };
      state.cancelled = true;
      return { cancelled: true };
    },

    async testerChatStream(input, onEvent) {
      const runId = `mock-chat-${nextTesterRunSeq++}`;
      const runState = { cancelled: false };
      activeTesterRuns.set(runId, runState);

      const lastUser =
        [...input.messages].reverse().find((m) => m.role === 'user')?.content ??
        '';
      const chunks = [
        `[${input.model}] `,
        'Connected via ',
        `${input.protocol}. `,
        lastUser
          ? `Echoing prompt: "${lastUser.slice(0, 60)}"`
          : 'Ready for testing.',
      ];

      void (async () => {
        const start = Date.now();
        try {
          const effort =
            input.reasoningEffort ?? (input.enableReasoning ? 'medium' : null);
          if (effort && effort !== 'off' && effort !== 'none') {
            if (latency > 0) await delay(latency * 60);
            if (runState.cancelled) return;
            onEvent({
              kind: 'delta',
              text: '',
              reasoning: `Analyzing request for ${input.model} over ${input.protocol} (effort: ${effort})…`,
              ttftMs: Math.max(120, Date.now() - start),
            });
          }
          for (let i = 0; i < chunks.length; i += 1) {
            if (latency > 0) await delay(latency * 60);
            if (runState.cancelled) return;
            onEvent({
              kind: 'delta',
              text: chunks[i]!,
              reasoning: null,
              ttftMs: i === 0 ? Math.max(180, Date.now() - start) : null,
            });
          }
          if (runState.cancelled) return;
          onEvent({
            kind: 'done',
            totalMs: Math.max(420, Date.now() - start),
            inputTokens: 24,
            outputTokens: 36,
            tokensPerSec: 46.5,
            returnedModel:
              input.model === 'gpt-6-astra' ? 'codex-gpt-5' : input.model,
          });
        } finally {
          activeTesterRuns.delete(runId);
        }
      })();

      return { runId };
    },

    async testerPeekClipboard(): Promise<TesterClipboardPeek> {
      if (!testerClipboard) {
        return {
          detected: false,
          host: null,
          keyCount: 0,
          vendorHint: null,
          protocolHint: null,
        };
      }
      const parsed = parseEndpointInput(testerClipboard);
      const detected =
        parsed.baseUrl !== null &&
        (parsed.apiKeys.length > 0 || isLocalEndpointUrl(parsed.baseUrl));
      return {
        detected,
        host: detected ? extractHost(parsed.baseUrl) : null,
        keyCount: parsed.apiKeys.length,
        vendorHint: detected ? parsed.vendorHint : null,
        protocolHint: detected ? parsed.protocolHint : null,
      };
    },

    async testerConsumeClipboard(): Promise<ParsedEndpointInput | null> {
      if (!testerClipboard) return null;
      const parsed = parseEndpointInput(testerClipboard);
      testerClipboard = null;
      if (!parsed.baseUrl) return null;
      return parsed;
    },

    async testerCopyReport(input): Promise<{ ok: true }> {
      let textToCopy = input.reportMasked;
      if (
        input.includeFullKey &&
        input.reportTemplateWithKeyPlaceholder !== null &&
        input.auth.kind !== 'none'
      ) {
        const secret =
          input.auth.kind === 'ephemeral'
            ? input.auth.apiKey
            : input.auth.kind === 'preset'
              ? (testerPresetSecrets.get(input.auth.presetId) ?? null)
              : (testerHistorySecrets.get(input.auth.runId) ?? null);
        if (secret) {
          textToCopy = input.reportTemplateWithKeyPlaceholder.replaceAll(
            API_KEY_PLACEHOLDER,
            secret,
          );
        }
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(textToCopy).catch(() => {});
      }
      return { ok: true };
    },

    async testerPresetsList(): Promise<EndpointPresetSummary[]> {
      return testerPresets.map((p) => ({ ...p }));
    },

    async testerPresetsSave(input): Promise<EndpointPresetSummary> {
      const nowIso = new Date().toISOString();
      const existing =
        input.id !== null
          ? testerPresets.find((p) => p.id === input.id)
          : undefined;
      const id = existing?.id ?? `preset-${Date.now()}-${nextTesterRunSeq++}`;

      let keyMasked: string | null = existing?.keyMasked ?? null;
      let hasKey = existing?.hasKey ?? false;

      if (input.auth.kind === 'ephemeral') {
        const trimmed = input.auth.apiKey.trim();
        if (trimmed) {
          testerPresetSecrets.set(id, trimmed);
          keyMasked = maskApiKey(trimmed);
          hasKey = true;
        } else {
          testerPresetSecrets.delete(id);
          keyMasked = null;
          hasKey = false;
        }
      } else if (input.auth.kind === 'none') {
        testerPresetSecrets.delete(id);
        keyMasked = null;
        hasKey = false;
      } else if (input.auth.kind === 'preset') {
        const srcPresetId = input.auth.presetId;
        const srcPreset =
          srcPresetId === existing?.id
            ? existing
            : testerPresets.find((p) => p.id === srcPresetId);
        const srcSecret = testerPresetSecrets.get(srcPresetId);
        if (srcSecret) {
          testerPresetSecrets.set(id, srcSecret);
          keyMasked = srcPreset?.keyMasked ?? maskApiKey(srcSecret);
          hasKey = true;
        } else if (existing && srcPresetId === existing.id) {
          // Keep existing stored secret untouched per CONTRACT.md §3.4.2 rule 3
          keyMasked = existing.keyMasked;
          hasKey = existing.hasKey;
        } else {
          testerPresetSecrets.delete(id);
          keyMasked = null;
          hasKey = false;
        }
      } else if (input.auth.kind === 'historyRun') {
        const srcRunId = input.auth.runId;
        const run = testerHistory.find((h) => h.id === srcRunId);
        if (!run) {
          throw new Error('History run no longer exists.');
        }
        const runHost = extractHost(run.baseUrl);
        const targetHost = extractHost(input.baseUrl);
        if (runHost && targetHost && runHost !== targetHost) {
          throw new Error(
            'History run credential host does not match the target preset base URL.',
          );
        }
        const secret = testerHistorySecrets.get(run.id);
        if (secret) {
          testerPresetSecrets.set(id, secret);
          keyMasked = run.keyMasked ?? maskApiKey(secret);
          hasKey = true;
        } else {
          testerPresetSecrets.delete(id);
          keyMasked = null;
          hasKey = false;
        }
      }

      const saved: EndpointPresetSummary = {
        id,
        label:
          input.label.trim() || extractHost(input.baseUrl) || input.baseUrl,
        baseUrl: input.baseUrl,
        rawUrlMode: input.rawUrlMode,
        protocolHint: input.protocolHint,
        vendorHint: input.vendorHint,
        keyMasked,
        hasKey,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };

      if (existing) {
        testerPresets = testerPresets.map((p) => (p.id === id ? saved : p));
      } else {
        testerPresets = [saved, ...testerPresets];
      }
      return { ...saved };
    },

    async testerPresetsDelete(input): Promise<{ ok: true }> {
      testerPresets = testerPresets.filter((p) => p.id !== input.id);
      testerPresetSecrets.delete(input.id);
      return { ok: true };
    },

    async testerHistoryList(input): Promise<ProbeRunSummary[]> {
      const limit = input.limit ?? 30;
      return testerHistory.slice(0, limit).map((h) => ({ ...h }));
    },

    async testerHistoryDelete(input): Promise<{ ok: true }> {
      testerHistory = testerHistory.filter((h) => h.id !== input.id);
      testerHistoryDetails.delete(input.id);
      testerHistorySecrets.delete(input.id);
      return { ok: true };
    },

    async testerHistoryQuery(input): Promise<ProbeHistoryPage> {
      await lag();
      const term = input.search?.trim().toLowerCase() ?? '';
      const since = input.since ? Date.parse(input.since) : null;
      const matches = testerHistory.filter((run) => {
        if (term) {
          const models = testerHistoryDetails
            .get(run.id)
            ?.results.map((r) => r.modelId) ?? [run.summaryJson];
          const haystack = [
            run.host,
            run.baseUrl,
            run.vendorHint ?? '',
            run.keyMasked ?? '',
            ...models,
          ];
          if (!haystack.some((v) => v.toLowerCase().includes(term))) {
            return false;
          }
        }
        switch (input.outcome ?? 'all') {
          case 'allPassed':
            if (run.modelsFailed > 0 || run.modelsPassed === 0) return false;
            break;
          case 'hasFailed':
            if (run.modelsFailed === 0) return false;
            break;
          case 'hasMismatch':
            if (run.modelsMismatch === 0) return false;
            break;
          default:
            break;
        }
        if (input.protocol && run.protocol !== input.protocol) return false;
        if (since !== null && Date.parse(run.createdAt) < since) return false;
        if (input.pinnedOnly && !run.pinned) return false;
        return true;
      });
      const offset = input.offset ?? 0;
      const limit = Math.min(500, Math.max(1, input.limit ?? 50));
      return {
        items: matches.slice(offset, offset + limit).map((h) => ({ ...h })),
        total: matches.length,
        stats: {
          runs: matches.length,
          modelsTotal: matches.reduce((n, r) => n + r.modelsTotal, 0),
          modelsPassed: matches.reduce((n, r) => n + r.modelsPassed, 0),
          modelsFailed: matches.reduce((n, r) => n + r.modelsFailed, 0),
          modelsMismatch: matches.reduce((n, r) => n + r.modelsMismatch, 0),
        },
      };
    },

    async testerHistoryGet(input): Promise<ProbeRunDetail | null> {
      await lag();
      const run = testerHistory.find((h) => h.id === input.id);
      if (!run) return null;
      const stored = testerHistoryDetails.get(run.id);
      if (stored) {
        return {
          run: { ...run },
          results: stored.results.map((r) => ({ ...r })),
          balance: stored.balance,
        };
      }
      // Pre-v11 rows: only the compact summary survives.
      let legacy: ProbeModelResult[] = [];
      try {
        const doc = JSON.parse(run.summaryJson) as {
          results?: Array<Partial<ProbeModelResult> & { modelId: string }>;
        };
        legacy = (doc.results ?? []).map((r) => ({
          ...seedResult(r.modelId),
          replyPreview: null,
          fullReply: null,
          returnedModel: null,
          outputTokens: null,
          inputTokens: null,
          responseHeaders: {},
          ...r,
        }));
      } catch {
        legacy = [];
      }
      return { run: { ...run }, results: legacy, balance: null };
    },

    async testerHistorySetPinned(input): Promise<{ ok: boolean }> {
      let found = false;
      testerHistory = testerHistory.map((h) => {
        if (h.id !== input.id) return h;
        found = true;
        return { ...h, pinned: input.pinned };
      });
      return { ok: found };
    },

    async testerHistoryClear(input): Promise<{ deleted: number }> {
      const before = testerHistory.length;
      testerHistory = testerHistory.filter(
        (h) => !input.includePinned && h.pinned,
      );
      for (const id of [...testerHistoryDetails.keys()]) {
        if (!testerHistory.some((h) => h.id === id)) {
          testerHistoryDetails.delete(id);
          testerHistorySecrets.delete(id);
        }
      }
      for (const id of [...testerHistorySecrets.keys()]) {
        if (!testerHistory.some((h) => h.id === id)) {
          testerHistorySecrets.delete(id);
        }
      }
      return { deleted: before - testerHistory.length };
    },

    async testerModelsCatalogRecommend(
      input,
    ): Promise<ModelsCatalogRecommendations> {
      const MOCK_CATALOG: CatalogModel[] = [
        {
          id: 'gpt-6.2-astra',
          name: 'GPT-6.2 Astra',
          providerId: 'openai',
          providerName: 'OpenAI',
          family: 'gpt-astra',
          releaseDate: '2026-11-17',
          knowledge: '2026-05-18',
          reasoning: true,
          toolCall: true,
          structuredOutput: true,
          attachment: true,
          vision: true,
          pdf: true,
          textOutput: true,
          nonTextOutput: false,
          contextLimit: 1_050_000,
          outputLimit: 128_000,
          inputCostPerM: 8,
          outputCostPerM: 40,
          cacheReadCostPerM: 0.4,
        },
        {
          id: 'gpt-6.2-sol',
          name: 'GPT-6.2 Sol',
          providerId: 'openai',
          providerName: 'OpenAI',
          family: 'gpt-sol',
          releaseDate: '2026-11-17',
          knowledge: '2026-05-18',
          reasoning: true,
          toolCall: true,
          structuredOutput: true,
          attachment: true,
          vision: true,
          pdf: true,
          textOutput: true,
          nonTextOutput: false,
          contextLimit: 1_050_000,
          outputLimit: 128_000,
          inputCostPerM: 2,
          outputCostPerM: 10,
          cacheReadCostPerM: 0.2,
        },
        {
          id: 'gpt-6.1-terra',
          name: 'GPT-6.1 Terra',
          providerId: 'openai',
          providerName: 'OpenAI',
          family: 'gpt-terra',
          releaseDate: '2026-10-26',
          reasoning: true,
          toolCall: true,
          structuredOutput: true,
          attachment: true,
          vision: true,
          pdf: true,
          textOutput: true,
          nonTextOutput: false,
          contextLimit: 1_050_000,
          outputLimit: 128_000,
          inputCostPerM: 1,
          outputCostPerM: 5,
        },
        {
          id: 'gpt-6-luna',
          name: 'GPT-6 Luna',
          providerId: 'openai',
          providerName: 'OpenAI',
          family: 'gpt-luna',
          releaseDate: '2026-09-22',
          reasoning: true,
          toolCall: true,
          structuredOutput: true,
          attachment: true,
          vision: true,
          pdf: true,
          textOutput: true,
          nonTextOutput: false,
          contextLimit: 1_050_000,
          outputLimit: 128_000,
          inputCostPerM: 0.1,
          outputCostPerM: 0.5,
        },
        {
          id: 'claude-fable-5-2',
          name: 'Claude Fable 5.2',
          providerId: 'anthropic',
          providerName: 'Anthropic',
          family: 'claude-fable',
          releaseDate: '2026-11-09',
          reasoning: true,
          toolCall: true,
          structuredOutput: true,
          attachment: true,
          vision: true,
          pdf: true,
          textOutput: true,
          nonTextOutput: false,
          contextLimit: 1_000_000,
          outputLimit: 128_000,
          inputCostPerM: 8,
          outputCostPerM: 40,
        },
        {
          id: 'claude-haiku-5-5',
          name: 'Claude Haiku 5.5',
          providerId: 'anthropic',
          providerName: 'Anthropic',
          family: 'claude-haiku',
          releaseDate: '2026-10-07',
          reasoning: true,
          toolCall: true,
          structuredOutput: true,
          attachment: true,
          vision: true,
          pdf: true,
          textOutput: true,
          nonTextOutput: false,
          contextLimit: 1_000_000,
          outputLimit: 64_000,
          inputCostPerM: 0.1,
          outputCostPerM: 0.5,
        },
        {
          id: 'claude-sonnet-5-5',
          name: 'Claude Sonnet 5.5',
          providerId: 'anthropic',
          providerName: 'Anthropic',
          family: 'claude-sonnet',
          releaseDate: '2026-09-28',
          reasoning: true,
          toolCall: true,
          structuredOutput: true,
          attachment: true,
          vision: true,
          pdf: true,
          textOutput: true,
          nonTextOutput: false,
          contextLimit: 1_000_000,
          outputLimit: 128_000,
          inputCostPerM: 2,
          outputCostPerM: 10,
        },
        {
          id: 'claude-opus-5-5',
          name: 'Claude Opus 5.5',
          providerId: 'anthropic',
          providerName: 'Anthropic',
          family: 'claude-opus',
          releaseDate: '2026-09-22',
          reasoning: true,
          toolCall: true,
          structuredOutput: true,
          attachment: true,
          vision: true,
          pdf: true,
          textOutput: true,
          nonTextOutput: false,
          contextLimit: 1_000_000,
          outputLimit: 128_000,
          inputCostPerM: 4,
          outputCostPerM: 20,
        },
        {
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          providerId: 'google',
          providerName: 'Google',
          family: 'gemini',
          releaseDate: '2026-11-18',
          reasoning: true,
          toolCall: true,
          structuredOutput: true,
          attachment: true,
          vision: true,
          pdf: true,
          textOutput: true,
          nonTextOutput: false,
          contextLimit: 1_048_576,
          outputLimit: 65_536,
          inputCostPerM: 3,
          outputCostPerM: 15,
        },
        {
          id: 'gemini-4-hydrogen',
          name: 'Gemini 4 Hydrogen',
          providerId: 'google',
          providerName: 'Google',
          family: 'gemini',
          releaseDate: '2026-11-12',
          reasoning: true,
          toolCall: true,
          structuredOutput: true,
          attachment: true,
          vision: true,
          pdf: true,
          textOutput: true,
          nonTextOutput: false,
          contextLimit: 1_048_576,
          outputLimit: 65_536,
          inputCostPerM: 1.5,
          outputCostPerM: 7.5,
        },
        {
          id: 'gemini-3.8-flash',
          name: 'Gemini 3.8 Flash',
          providerId: 'google',
          providerName: 'Google',
          family: 'gemini-flash',
          releaseDate: '2026-09-02',
          reasoning: true,
          toolCall: true,
          structuredOutput: true,
          attachment: true,
          vision: true,
          pdf: true,
          textOutput: true,
          nonTextOutput: false,
          contextLimit: 1_048_576,
          outputLimit: 65_536,
          inputCostPerM: 0.75,
          outputCostPerM: 3.75,
        },
        {
          id: 'deepseek-flash',
          name: 'DeepSeek V4.1 Flash',
          providerId: 'deepseek',
          providerName: 'DeepSeek',
          family: 'deepseek-flash',
          releaseDate: '2026-10-17',
          reasoning: true,
          toolCall: true,
          structuredOutput: true,
          attachment: false,
          vision: true,
          pdf: false,
          textOutput: true,
          nonTextOutput: false,
          contextLimit: 1_048_576,
          outputLimit: 65_536,
          inputCostPerM: 0.15,
          outputCostPerM: 0.6,
        },
        {
          id: 'deepseek-v4-pro',
          name: 'DeepSeek V4 Pro',
          providerId: 'deepseek',
          providerName: 'DeepSeek',
          family: 'deepseek-pro',
          releaseDate: '2026-08-13',
          reasoning: true,
          toolCall: true,
          structuredOutput: true,
          attachment: false,
          vision: false,
          pdf: false,
          textOutput: true,
          nonTextOutput: false,
          contextLimit: 1_048_576,
          outputLimit: 65_536,
          inputCostPerM: 0.66,
          outputCostPerM: 1.98,
        },
      ];
      const url = (input.baseUrl ?? '').toLowerCase();
      const hint = (input.vendorHint ?? '').toLowerCase();
      const matched =
        url.includes('api.openai.com') || hint === 'openai'
          ? { id: 'openai', name: 'OpenAI' }
          : url.includes('api.anthropic.com') || hint === 'anthropic'
            ? { id: 'anthropic', name: 'Anthropic' }
            : url.includes('generativelanguage.googleapis.com') ||
                hint.includes('gemini')
              ? { id: 'google', name: 'Google' }
              : url.includes('deepseek.com') || hint === 'deepseek'
                ? { id: 'deepseek', name: 'DeepSeek' }
                : null;
      const limit = input.limit ?? 5;
      let models: CatalogModel[];
      if (matched) {
        models = MOCK_CATALOG.filter((m) => m.providerId === matched.id).slice(
          0,
          limit,
        );
      } else if (input.protocol === 'anthropicMessages') {
        models = MOCK_CATALOG.filter((m) => m.providerId === 'anthropic').slice(
          0,
          limit,
        );
      } else if (input.protocol === 'geminiNative') {
        models = MOCK_CATALOG.filter((m) => m.providerId === 'google').slice(
          0,
          limit,
        );
      } else if (input.protocol === 'openaiResponses') {
        models = MOCK_CATALOG.filter((m) => m.providerId === 'openai').slice(
          0,
          limit,
        );
      } else {
        models = [
          ...MOCK_CATALOG.filter((m) => m.providerId === 'openai').slice(0, 2),
          ...MOCK_CATALOG.filter((m) => m.providerId === 'anthropic').slice(
            0,
            1,
          ),
          ...MOCK_CATALOG.filter((m) => m.providerId === 'google').slice(0, 1),
          ...MOCK_CATALOG.filter((m) => m.providerId === 'deepseek').slice(
            0,
            1,
          ),
        ].slice(0, limit);
      }
      return {
        matchedProviderId: matched?.id ?? null,
        matchedProviderName: matched?.name ?? null,
        models,
        meta: {
          source: 'bundled',
          fetchedAt: new Date().toISOString(),
          etag: null,
          providerCount: 24,
          modelCount: MOCK_CATALOG.length,
          stale: false,
        },
      };
    },

    async testerModelsCatalogSearch(input): Promise<CatalogModel[]> {
      const rec = await this.testerModelsCatalogRecommend({
        baseUrl: input.baseUrl,
        vendorHint: input.vendorHint,
        protocol: input.protocol ?? 'openaiChat',
        limit: 12,
      });
      const q = input.query.trim().toLowerCase();
      const all = [
        ...rec.models,
        ...(
          await this.testerModelsCatalogRecommend({
            protocol: 'anthropicMessages',
            limit: 6,
          })
        ).models,
        ...(
          await this.testerModelsCatalogRecommend({
            protocol: 'geminiNative',
            limit: 6,
          })
        ).models,
        ...(
          await this.testerModelsCatalogRecommend({
            protocol: 'openaiResponses',
            limit: 6,
          })
        ).models,
        ...(
          await this.testerModelsCatalogRecommend({
            baseUrl: 'https://api.deepseek.com/v1',
            protocol: 'openaiChat',
            limit: 4,
          })
        ).models,
      ];
      const dedup = new Map<string, CatalogModel>();
      for (const m of all) {
        if (!dedup.has(m.id)) dedup.set(m.id, m);
      }
      const list = [...dedup.values()];
      const filtered = q
        ? list.filter(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              m.name.toLowerCase().includes(q) ||
              m.providerName.toLowerCase().includes(q),
          )
        : list;
      return filtered.slice(0, input.limit ?? 10);
    },

    async testerModelsCatalogLookup(input): Promise<CatalogModel | null> {
      const needle = input.modelId
        .trim()
        .toLowerCase()
        .replace(/^[^/]+\//, '');
      const results = await this.testerModelsCatalogSearch({
        query: needle,
        baseUrl: input.baseUrl,
        vendorHint: input.vendorHint,
        limit: 5,
      });
      return results.find((m) => m.id.toLowerCase() === needle) ?? null;
    },

    async testerModelsCatalogRefresh(): Promise<ModelsCatalogMeta> {
      await lag();
      return {
        source: 'remote',
        fetchedAt: new Date().toISOString(),
        etag: '"mock-etag"',
        providerCount: 24,
        modelCount: 579,
        stale: false,
      };
    },

    async listen<E extends IpcEventName>(
      event: E,
      handler: (payload: IpcEventMap[E]) => void,
    ): Promise<UnlistenFn> {
      const set = listeners.get(event) ?? new Set<Handler>();
      set.add(handler as Handler);
      listeners.set(event, set);
      return () => {
        set.delete(handler as Handler);
      };
    },
  };
}
