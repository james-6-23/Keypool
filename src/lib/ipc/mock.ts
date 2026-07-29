/**
 * In-memory fake backend. Everything the UI does before Phase 8 runs through
 * this. It implements `IpcApi` exactly, so swapping in `real.ts` is a runtime
 * branch in `index.ts` and nothing else.
 *
 * Deliberately imperfect on purpose: it adds latency, it emits events on a
 * timer, and probes fail some of the time. UI built against a fake that always
 * succeeds instantly is UI that falls over on contact with a real network.
 */

import { maskKey, parseKeys } from '@/lib/keyParser';
import type {
  ApiKey,
  Endpoint,
  IpcApi,
  IpcEventMap,
  IpcEventName,
  KeysAddBulkArgs,
  KeysAddBulkResult,
  KeysDeleteArgs,
  KeysProbeArgs,
  KeysSetEnabledArgs,
  KeyStatus,
  LogsListArgs,
  LogsListResult,
  RequestLog,
  ServerStatus,
  Settings,
  UnlistenFn,
  UsageByKey,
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
  // Callers only ever pass non-empty literal arrays.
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

const ENDPOINTS: readonly Endpoint[] = [
  '/v1/chat/completions',
  '/v1/messages',
  '/v1/models',
];

const RATE_LIMIT_ERROR =
  'Rate limit exceeded: free-models-per-day. Try again later.';
const CREDIT_ERROR =
  'Insufficient credits. Add more credits at openrouter.ai/credits.';
const REVOKED_ERROR = 'No auth credentials found — key revoked or invalid.';
const UPSTREAM_ERROR = 'Upstream returned 502 Bad Gateway.';
const TIMEOUT_ERROR = 'Connection to upstream timed out after 30s.';
const NO_KEYS_ERROR =
  'No usable key in the pool (all cooling, dead, or none configured).';

/**
 * 12 keys spanning all four KeyStatus values.
 *
 * NOTE ON `label`: CONTRACT.md §3.1 has the field but §3.2 has no command that
 * can ever set it — no `keys_set_label`, and `keys_add_bulk` takes only a raw
 * string. Against the real backend every label is permanently "". These are
 * seeded non-empty so the column is visibly exercised during development. See
 * the final report; this needs a contract amendment to be real.
 */
interface SeedSpec {
  label: string;
  status: KeyStatus;
  failures: number;
  error: string | null;
  requests: number;
  tokens: number;
  lastUsedMinsAgo: number | null;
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
    error: TIMEOUT_ERROR,
    requests: 47,
    tokens: 9821,
    lastUsedMinsAgo: 2880,
  },
];

function buildSeedKeys(rng: () => number, now: number): ApiKey[] {
  return SEED_SPECS.map((spec, index) => {
    const plaintext = `sk-or-v1-${randomHex(rng, 64)}`;
    return {
      id: uuid(rng),
      label: spec.label,
      keyMasked: maskKey(plaintext),
      status: spec.status,
      cooldownUntil:
        spec.status === 'cooling' && spec.cooldownSecs !== undefined
          ? new Date(now + spec.cooldownSecs * 1000).toISOString()
          : null,
      consecutiveFailures: spec.failures,
      lastError: spec.error,
      lastUsedAt:
        spec.lastUsedMinsAgo === null
          ? null
          : new Date(now - spec.lastUsedMinsAgo * 60_000).toISOString(),
      totalRequests: spec.requests,
      totalTokens: spec.tokens,
      createdAt: new Date(now - (30 - index) * 86_400_000).toISOString(),
    } satisfies ApiKey;
  });
}

function buildSeedLogs(
  rng: () => number,
  keys: ApiKey[],
  now: number,
  count: number,
): RequestLog[] {
  const logs: RequestLog[] = [];
  for (let i = 0; i < count; i += 1) {
    const key = pick(rng, keys);
    const endpoint = pick(rng, ENDPOINTS);
    const roll = rng();

    // ~14% errors overall, split across the failure modes in CONTRACT.md §2.2.
    let statusCode: number | null;
    let error: string | null;
    if (roll < 0.86) {
      statusCode = 200;
      error = null;
    } else if (roll < 0.92) {
      statusCode = 429;
      error = RATE_LIMIT_ERROR;
    } else if (roll < 0.95) {
      statusCode = 402;
      error = CREDIT_ERROR;
    } else if (roll < 0.97) {
      statusCode = 401;
      error = REVOKED_ERROR;
    } else if (roll < 0.99) {
      statusCode = 502;
      error = UPSTREAM_ERROR;
    } else {
      // null statusCode = never got an upstream response (§3.1)
      statusCode = null;
      error = TIMEOUT_ERROR;
    }

    const ok = statusCode === 200;
    const isModels = endpoint === '/v1/models';
    const streamed = ok && !isModels && rng() > 0.35;

    logs.push({
      id: uuid(rng),
      ts: new Date(now - i * randomInt(rng, 3_000, 30_000)).toISOString(),
      endpoint,
      model: isModels ? null : pick(rng, MODELS),
      keyId: key.id,
      keyMasked: key.keyMasked,
      statusCode,
      latencyMs: ok ? randomInt(rng, 180, 4200) : randomInt(rng, 40, 900),
      streamed,
      promptTokens: ok && !isModels ? randomInt(rng, 40, 8000) : null,
      completionTokens: ok && !isModels ? randomInt(rng, 10, 2400) : null,
      retryCount: ok ? (rng() > 0.9 ? 1 : 0) : randomInt(rng, 0, 3),
      error,
    });
  }
  // Newest first — matches what logs_list is expected to return.
  return logs.sort((a, b) => b.ts.localeCompare(a.ts));
}

const DEFAULT_SETTINGS: Settings = {
  port: 3100,
  upstreamBase: 'https://openrouter.ai/api',
  rotation: 'roundRobin',
  retryMax: 3,
  cooldownRateLimitSecs: 60,
  cooldownServerErrorSecs: 15,
  probeIntervalSecs: 60,
  autostartServer: true,
  launchAtLogin: false,
};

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
}

export function createMockIpc(options: MockOptions = {}): IpcApi {
  const {
    liveEvents = true,
    latency = 1,
    seed = 20260728,
    logCount = 200,
  } = options;

  const rng = makeRng(seed);
  const now = Date.now();

  let keys = buildSeedKeys(rng, now);
  let logs = buildSeedLogs(rng, keys, now, logCount);
  let settings: Settings = { ...DEFAULT_SETTINGS };
  let running = true;
  let startedAt = now - 4 * 3600 * 1000;
  let serverLastError: string | null = null;

  const listeners = new Map<IpcEventName, Set<Handler>>();

  function emit<E extends IpcEventName>(event: E, payload: IpcEventMap[E]) {
    const set = listeners.get(event);
    if (!set) return;
    for (const handler of set) {
      (handler as (p: IpcEventMap[E]) => void)(payload);
    }
  }

  /** Random jitter around the configured latency; 0 stays exactly 0. */
  function lag(): Promise<void> {
    if (latency <= 0) return Promise.resolve();
    return delay(latency * randomInt(rng, 80, 320));
  }

  function countActive(): number {
    return keys.filter((k) => k.status === 'active').length;
  }

  function status(): ServerStatus {
    return {
      running,
      port: settings.port,
      uptimeSecs: running ? Math.floor((Date.now() - startedAt) / 1000) : 0,
      totalKeys: keys.length,
      activeKeys: countActive(),
      lastError: serverLastError,
    };
  }

  function replaceKey(next: ApiKey) {
    keys = keys.map((k) => (k.id === next.id ? next : k));
    emit('key:updated', next);
  }

  // --- background simulation ------------------------------------------------
  // Emits `request:done` and `key:updated` so live-updating UI is testable.

  function tick() {
    if (!running) return;

    const usable = keys.filter((k) => k.status === 'active');
    if (usable.length === 0) {
      serverLastError = NO_KEYS_ERROR;
      emit('server:status', status());
      return;
    }

    const key = pick(rng, usable);
    const endpoint = pick(rng, ENDPOINTS);
    const isModels = endpoint === '/v1/models';
    const roll = rng();
    const ok = roll < 0.85;

    const log: RequestLog = {
      id: uuid(rng),
      ts: new Date().toISOString(),
      endpoint,
      model: isModels ? null : pick(rng, MODELS),
      keyId: key.id,
      keyMasked: key.keyMasked,
      statusCode: ok ? 200 : pick(rng, [429, 402, 401, 502, 503]),
      latencyMs: ok ? randomInt(rng, 180, 3800) : randomInt(rng, 40, 800),
      streamed: ok && !isModels && rng() > 0.4,
      promptTokens: ok && !isModels ? randomInt(rng, 40, 6000) : null,
      completionTokens: ok && !isModels ? randomInt(rng, 10, 1800) : null,
      retryCount: ok ? 0 : randomInt(rng, 0, 2),
      error: null,
    };

    const tokens = (log.promptTokens ?? 0) + (log.completionTokens ?? 0);

    if (ok) {
      log.error = null;
      // 2xx clears the consecutive-failure counter (CONTRACT.md §2.2)
      replaceKey({
        ...key,
        consecutiveFailures: 0,
        lastUsedAt: log.ts,
        totalRequests: key.totalRequests + 1,
        totalTokens: key.totalTokens + tokens,
      });
    } else {
      // Map the status code to a status transition exactly as §2.2 specifies.
      let nextStatus: KeyStatus = 'active';
      let cooldownUntil: string | null = null;
      let message: string;

      switch (log.statusCode) {
        case 401:
          nextStatus = 'dead';
          message = REVOKED_ERROR;
          break;
        case 402:
          nextStatus = 'dead';
          message = CREDIT_ERROR;
          break;
        case 429:
          nextStatus = 'cooling';
          message = RATE_LIMIT_ERROR;
          cooldownUntil = new Date(
            Date.now() + settings.cooldownRateLimitSecs * 1000,
          ).toISOString();
          break;
        default:
          nextStatus = 'cooling';
          message = UPSTREAM_ERROR;
          cooldownUntil = new Date(
            Date.now() + settings.cooldownServerErrorSecs * 1000,
          ).toISOString();
          break;
      }

      log.error = message;
      replaceKey({
        ...key,
        status: nextStatus,
        cooldownUntil,
        consecutiveFailures: key.consecutiveFailures + 1,
        lastError: message,
        lastUsedAt: log.ts,
        totalRequests: key.totalRequests + 1,
      });
      emit('server:status', status());
    }

    logs = [log, ...logs];
    if (logs.length > 2000) logs = logs.slice(0, 2000);
    emit('request:done', log);
  }

  /** Expire cooldowns whose deadline has passed, as the probe loop would. */
  function expireCooldowns() {
    const nowMs = Date.now();
    for (const key of keys) {
      if (key.status !== 'cooling' || key.cooldownUntil === null) continue;
      if (new Date(key.cooldownUntil).getTime() > nowMs) continue;
      // Probe succeeds most of the time; on failure cooldown doubles (§2.3).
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
      return keys.map((k) => ({ ...k }));
    },

    async keysAddBulk(args: KeysAddBulkArgs): Promise<KeysAddBulkResult> {
      await lag();
      const parsed = parseKeys(args.raw);

      // The real backend dedupes against plaintext it holds. The mock has no
      // plaintext for seeded keys, so it dedupes on the derived mask instead —
      // same observable behaviour for the UI.
      const existingMasks = new Set(keys.map((k) => k.keyMasked));
      let added = 0;
      let duplicates = parsed.duplicates;

      for (const plaintext of parsed.valid) {
        const masked = maskKey(plaintext);
        if (existingMasks.has(masked)) {
          duplicates += 1;
          continue;
        }
        existingMasks.add(masked);
        const key: ApiKey = {
          id: uuid(rng),
          label: '',
          keyMasked: masked,
          status: 'active',
          cooldownUntil: null,
          consecutiveFailures: 0,
          lastError: null,
          lastUsedAt: null,
          totalRequests: 0,
          totalTokens: 0,
          createdAt: new Date().toISOString(),
        };
        keys = [...keys, key];
        added += 1;
        emit('key:updated', key);
      }

      emit('server:status', status());
      return { added, duplicates, invalid: parsed.invalid.length };
    },

    async keysDelete(args: KeysDeleteArgs) {
      await lag();
      const doomed = new Set(args.ids);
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
        lastError: args.enabled ? target.lastError : target.lastError,
      };
      replaceKey(next);
      emit('server:status', status());
      return next;
    },

    async keysProbe(args: KeysProbeArgs) {
      const targets =
        args.ids === undefined
          ? keys.map((k) => k.id)
          : args.ids.filter((id) => keys.some((k) => k.id === id));

      const results: ApiKey[] = [];
      // Resolve one at a time and emit per key, so the UI can animate rows as
      // they land instead of freezing until the whole batch finishes.
      for (const id of targets) {
        await lag();
        const target = keys.find((k) => k.id === id);
        if (!target) continue;
        const roll = rng();
        let next: ApiKey;
        if (roll > 0.22) {
          next = {
            ...target,
            status: 'active',
            cooldownUntil: null,
            consecutiveFailures: 0,
            lastError: null,
          };
        } else if (roll > 0.08) {
          next = {
            ...target,
            status: 'cooling',
            cooldownUntil: new Date(
              Date.now() + settings.cooldownRateLimitSecs * 1000,
            ).toISOString(),
            consecutiveFailures: target.consecutiveFailures + 1,
            lastError: RATE_LIMIT_ERROR,
          };
        } else {
          next = {
            ...target,
            status: 'dead',
            cooldownUntil: null,
            consecutiveFailures: target.consecutiveFailures + 1,
            lastError: CREDIT_ERROR,
          };
        }
        replaceKey(next);
        results.push(next);
      }

      emit('server:status', status());
      return results;
    },

    async settingsGet() {
      await lag();
      return { ...settings };
    },

    async settingsUpdate(patch: Partial<Settings>) {
      await lag();
      if (
        patch.port !== undefined &&
        (patch.port < 1024 || patch.port > 65535)
      ) {
        throw new Error('Port must be between 1024 and 65535.');
      }
      settings = { ...settings, ...patch };
      emit('server:status', status());
      return { ...settings };
    },

    async logsList(args: LogsListArgs): Promise<LogsListResult> {
      await lag();
      let filtered = logs;
      if (args.endpoint !== undefined) {
        filtered = filtered.filter((l) => l.endpoint === args.endpoint);
      }
      if (args.onlyErrors === true) {
        filtered = filtered.filter(
          (l) =>
            l.error !== null ||
            l.statusCode === null ||
            (l.statusCode ?? 0) >= 400,
        );
      }
      return {
        items: filtered.slice(args.offset, args.offset + args.limit),
        total: filtered.length,
      };
    },

    async usageSummary(args: UsageSummaryArgs): Promise<UsageSummary> {
      await lag();
      const from = new Date(args.rangeFrom).getTime();
      const to = new Date(args.rangeTo).getTime();
      const inRange = logs.filter((l) => {
        const t = new Date(l.ts).getTime();
        return t >= from && t <= to;
      });

      const byKeyMap = new Map<string, UsageByKey>();
      const byModelMap = new Map<string, UsageByModel>();
      let totalTokens = 0;
      let errors = 0;

      for (const log of inRange) {
        const tokens = (log.promptTokens ?? 0) + (log.completionTokens ?? 0);
        totalTokens += tokens;
        if (log.error !== null || (log.statusCode ?? 500) >= 400) errors += 1;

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

      return {
        rangeFrom: args.rangeFrom,
        rangeTo: args.rangeTo,
        totalRequests: inRange.length,
        totalTokens,
        errorRate: inRange.length === 0 ? 0 : errors / inRange.length,
        byKey: [...byKeyMap.values()].sort((a, b) => b.requests - a.requests),
        byModel: [...byModelMap.values()].sort(
          (a, b) => b.requests - a.requests,
        ),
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
