/**
 * Hand-written TS mirror of CONTRACT.md §3.1.
 *
 * Rust side is `crates/orp-core/src/types.rs` with
 * `#[serde(rename_all = "camelCase")]`. Field names here must match that
 * file exactly. Do not add fields. Do not rename. If the UI needs something
 * that is not here, the contract changes first, on `main`.
 */

export type KeyStatus = 'active' | 'cooling' | 'dead' | 'disabled';

export interface ApiKey {
  id: string;
  label: string;
  keyMasked: string;
  status: KeyStatus;
  cooldownUntil: string | null;
  consecutiveFailures: number;
  lastError: string | null;
  lastUsedAt: string | null;
  totalRequests: number;
  totalTokens: number;
  createdAt: string;
}

export interface ServerStatus {
  running: boolean;
  port: number;
  uptimeSecs: number;
  totalKeys: number;
  activeKeys: number;
  lastError: string | null;
}

export type RotationStrategy = 'roundRobin';

export interface Settings {
  port: number;
  upstreamBase: string;
  rotation: RotationStrategy;
  retryMax: number;
  cooldownRateLimitSecs: number;
  cooldownServerErrorSecs: number;
  probeIntervalSecs: number;
  autostartServer: boolean;
  launchAtLogin: boolean;
}

/** The three routes the proxy exposes. CONTRACT.md §1. */
export type Endpoint = '/v1/chat/completions' | '/v1/messages' | '/v1/models';

export interface RequestLog {
  id: string;
  ts: string;
  endpoint: Endpoint;
  model: string | null;
  keyId: string | null;
  keyMasked: string | null;
  /** null = no upstream response was ever received (network-layer failure). */
  statusCode: number | null;
  latencyMs: number;
  streamed: boolean;
  promptTokens: number | null;
  completionTokens: number | null;
  retryCount: number;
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

export interface UsageSummary {
  rangeFrom: string;
  rangeTo: string;
  totalRequests: number;
  totalTokens: number;
  errorRate: number;
  byKey: UsageByKey[];
  byModel: UsageByModel[];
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
};

export interface KeysAddBulkResult {
  added: number;
  duplicates: number;
  invalid: number;
}

export type KeysDeleteArgs = {
  ids: string[];
};

export type KeysSetEnabledArgs = {
  id: string;
  enabled: boolean;
};

/** `ids` omitted means "probe every key in the pool". */
export type KeysProbeArgs = {
  ids?: string[];
};

export type LogsListArgs = {
  limit: number;
  offset: number;
  /**
   * Contract types this as a bare `string`. Narrowed to the route union here:
   * strictly narrower, wire-compatible, no contract change needed.
   */
  endpoint?: Endpoint;
  onlyErrors?: boolean;
};

export interface LogsListResult {
  items: RequestLog[];
  total: number;
}

export type UsageSummaryArgs = {
  rangeFrom: string;
  rangeTo: string;
};

// ---------------------------------------------------------------------------
// Events — CONTRACT.md §3.3
// ---------------------------------------------------------------------------

export interface IpcEventMap {
  'server:status': ServerStatus;
  'key:updated': ApiKey;
  'request:done': RequestLog;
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
  keysAddBulk(args: KeysAddBulkArgs): Promise<KeysAddBulkResult>;
  keysDelete(args: KeysDeleteArgs): Promise<void>;
  keysSetEnabled(args: KeysSetEnabledArgs): Promise<ApiKey>;
  keysProbe(args: KeysProbeArgs): Promise<ApiKey[]>;

  settingsGet(): Promise<Settings>;
  settingsUpdate(patch: Partial<Settings>): Promise<Settings>;

  logsList(args: LogsListArgs): Promise<LogsListResult>;
  usageSummary(args: UsageSummaryArgs): Promise<UsageSummary>;

  listen<E extends IpcEventName>(
    event: E,
    handler: (payload: IpcEventMap[E]) => void,
  ): Promise<UnlistenFn>;
}
