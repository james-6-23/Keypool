# or-proxy — 前后端契约 (v1)

> **这份文件是主干上的冻结契约。** 前端 worktree 和后端 worktree 都对着它开发，
> 谁都不许单方面改。要改先回主干改这里，两边同步。
>
> 前端在 Phase 8 之前**看不到真的 Tauri**，一律对着 `src/lib/ipc/mock.ts` 开发。
> 后端在 Phase 8 之前**只暴露 HTTP**，用 `curl` 验证。
> Phase 8 把两者接起来时，如果双方都遵守了这份契约，接线量应该只有几十行。

---

## 0. 术语

| 词 | 含义 |
|---|---|
| **上游 (upstream)** | OpenRouter，**单一 base**：`https://openrouter.ai/api`。OpenAI 格式和 Anthropic 格式都挂在这个 base 的 `/v1/*` 下，见 §1 |
| **key 池** | 用户导入的一堆 `sk-or-v1-...`，轮询使用 |
| **冷却 (cooling)** | key 因上游报错被临时停用，到期自动探活回池 |
| **拉黑 (dead)** | key 被判定永久不可用（余额耗尽/被撤销），不再自动恢复 |

---

## 1. HTTP 代理接口（后端对外，客户端使用）

监听 `127.0.0.1:{port}`，默认端口 **3100**。无鉴权（仅本机）。

| 方法 | 路径 | 转发到 | 客户端 |
|---|---|---|---|
| POST | `/v1/chat/completions` | `https://openrouter.ai/api/v1/chat/completions` | OpenAI 格式工具 |
| POST | `/v1/messages` | `https://openrouter.ai/api/v1/messages` | **Claude Code** |
| GET  | `/v1/models` | `https://openrouter.ai/api/v1/models` | 通用 |
| GET  | `/health` | — | 自检 |

### 转发规则（两条路径共用一套逻辑）

1. **剥离**客户端传来的所有鉴权头：`authorization`、`x-api-key`、`api-key`
2. **注入** `Authorization: Bearer {池中选出的 key}`
3. **透传**其余请求头，但剔除逐跳头：`host`、`connection`、`content-length`、
   `transfer-encoding`、`upgrade`、`keep-alive`、`proxy-*`、`te`、`trailer`
4. **请求体原样透传**，不解析、不改写
5. 可选注入 OpenRouter 排行榜头：`HTTP-Referer: http://localhost`、`X-Title: or-proxy`

### 客户端配置示例

```bash
# Claude Code —— 注意 base url 不带 /v1，Claude Code 自己会补 /v1/messages
export ANTHROPIC_BASE_URL="http://127.0.0.1:3100"
export ANTHROPIC_AUTH_TOKEN="dummy"   # 会被代理剥掉，写什么都行
export ANTHROPIC_API_KEY=""           # 必须显式设空，否则 Claude Code 会去连官方

# OpenAI 格式工具
export OPENAI_BASE_URL="http://127.0.0.1:3100/v1"
export OPENAI_API_KEY="dummy"
```

### 代理自身产生的错误（不是上游返回的）

下表是**返回给客户端**的状态码，记在 `RequestLog.clientStatus`。
这几种情况下上游要么没响应、要么根本没被请求，所以 `RequestLog.statusCode`
（上游的状态码）**必为 `null`**，且 `origin === 'proxy'`。两者不要混为一谈。

| 情形 | 返回客户端 | `errorKind` |
|---|---|---|
| 上游连不上 / 连接超时 | `502` | `connectFailed` |
| 池里没有可用 key（全部冷却/拉黑/未配置） | `503` | `noKeys` |
| 重试次数耗尽 | `502` | `retriesExhausted` |

反之，上游明确返回了 `502`/`503` 时：`origin === 'upstream'`、
`errorKind === 'upstreamStatus'`、`statusCode === clientStatus === 502`，错误体原样透传。
**UI 区分「你的 key 用光了」和「OpenRouter 挂了」靠 `origin`/`errorKind`，不靠状态码。**

**错误体必须按路由族塑形**，否则客户端解析不了：

```jsonc
// /v1/chat/completions、/v1/models —— OpenAI 形状
{ "error": { "message": "...", "type": "upstream_error", "code": null } }

// /v1/messages —— Anthropic 形状（Claude Code 按这个解析）
{ "type": "error", "error": { "type": "api_error", "message": "..." } }
```

上游自己返回的错误体**原样透传，不重新塑形**。

---

## 2. 重试与冷却语义 —— **本项目最容易写错的地方**

### 2.1 铁律：重试只能发生在「上游第一个字节到达之前」

```
收到客户端请求
  └─ 完整缓冲请求体 (Bytes)          ← 必须，否则重试时 body 已被消费
  └─ loop (最多 retry_max 次):
       ├─ 从池里选一个 key
       ├─ 发给上游，等 response HEAD
       ├─ HEAD 状态码 ∈ 可重试集合  → 记账 + 冷却该 key + continue
       ├─ HEAD 状态码 == 2xx        → break，进入透传
       └─ HEAD 状态码 其他 4xx      → 直接把错误返回客户端，不重试（是客户端的锅）
  └─ 一旦开始向客户端写 body，**永不重试**。流中途的上游错误只记录，不补救。
```

### 2.2 状态码 → 动作

| 上游状态码 | 动作 | 冷却时长 | 可重试 |
|---|---|---|---|
| `401` `403` | key 无效/被撤销 → **dead** | 永久 | ✅ 换下一个 |
| `402` | 余额耗尽 → **dead** | 永久 | ✅ 换下一个 |
| `429` | 限流 → **cooling** | 60s（可配） | ✅ 换下一个 |
| `408` `500` `502` `503` `504` | 上游抖动 → **cooling** | 15s（可配） | ✅ 换下一个 |
| `400` `404` `413` `422` | 请求本身有问题 | 不影响 key | ❌ 原样返回客户端 |
| `2xx` | 成功 → 清空该 key 连续失败计数 | — | — |
| 网络层超时/连接失败 | **cooling** | 15s | ✅ 换下一个 |

### 2.3 探活

`cooling` 的 key 到期后由后台任务（`tokio::time::interval`，默认 60s 一轮）发一个
最小请求探活；成功 → `active`，失败 → 重新进入 `cooling` 且时长翻倍（上限 30min）。
`dead` 的 key **不自动探活**，只能用户手动点「重新检测」。

---

## 3. Tauri IPC 契约（Phase 8 接线，前端现在对着 mock 写）

### 3.1 共享类型

Rust 侧在 `crates/orp-core/src/types.rs`，`#[derive(Serialize, Deserialize)]` +
`#[serde(rename_all = "camelCase")]`。
TS 侧在 `src/lib/ipc/types.ts`，**手写镜像**，字段名和下面完全一致。

```ts
export type KeyStatus = 'active' | 'cooling' | 'dead' | 'disabled';

export interface ApiKey {
  id: string;                    // uuid v4
  label: string;                 // 用户备注，默认 ""
  keyMasked: string;             // "sk-or-v1-abc...xyz"，永不回传明文
  status: KeyStatus;
  cooldownUntil: string | null;  // ISO8601，status==='cooling' 时有值
  consecutiveFailures: number;
  lastError: string | null;
  lastUsedAt: string | null;     // ISO8601
  totalRequests: number;
  totalTokens: number;
  createdAt: string;             // ISO8601
}

export interface ServerStatus {
  running: boolean;
  port: number;
  uptimeSecs: number;
  totalKeys: number;
  activeKeys: number;
  lastError: string | null;
}

export type RotationStrategy = 'roundRobin';   // v1 只有这一种，留 enum 位

export interface Settings {
  port: number;                  // 默认 3100
  upstreamBase: string;          // 默认 "https://openrouter.ai/api"
  rotation: RotationStrategy;
  retryMax: number;              // 默认 3
  cooldownRateLimitSecs: number; // 默认 60
  cooldownServerErrorSecs: number; // 默认 15
  probeIntervalSecs: number;     // 默认 60
  autostartServer: boolean;      // app 启动时自动起代理，默认 true
  launchAtLogin: boolean;        // 开机自启，默认 false
}

/** 这笔失败该怪谁。UI 必须基于这个字段分支，不得基于 `error` 自由文本。 */
export type RequestOrigin = 'upstream' | 'proxy';

export type ErrorKind =
  | 'noKeys'           // 池里无可用 key，请求从未发出 → 客户端收 503
  | 'retriesExhausted' // 连换 retryMax 个 key 仍失败   → 客户端收 502
  | 'connectFailed'    // 连不上上游（DNS/TLS/超时）    → 客户端收 502
  | 'upstreamStatus'   // 上游明确返回错误码，已原样透传
  | null;              // 成功

export interface RequestLog {
  id: string;
  ts: string;                    // ISO8601
  endpoint: '/v1/chat/completions' | '/v1/messages' | '/v1/models';
  model: string | null;
  keyId: string | null;          // 最终（或最后一次尝试）使用的 key
  keyMasked: string | null;
  attemptedKeyIds: string[];     // 本次依次尝试过的全部 key，含最终那个
  origin: RequestOrigin;
  errorKind: ErrorKind;
  /** **上游**返回的状态码。null 表示上游从未响应（origin==='proxy' 时必为 null）。 */
  statusCode: number | null;
  /** 代理实际返回给**客户端**的状态码。永不为 null。 */
  clientStatus: number;
  latencyMs: number;
  streamed: boolean;
  promptTokens: number | null;
  completionTokens: number | null;
  retryCount: number;
  error: string | null;          // 自由文本，仅供展示，措辞随时可能变
}

export interface UsageByKey  { keyId: string; keyMasked: string; requests: number; tokens: number }
export interface UsageByModel{ model: string; requests: number; tokens: number }
export interface UsageSummary {
  rangeFrom: string; rangeTo: string;
  totalRequests: number; totalTokens: number; errorRate: number;
  byKey: UsageByKey[]; byModel: UsageByModel[];
}
```

### 3.2 Commands

| Command | 入参 | 返回 |
|---|---|---|
| `server_status` | — | `ServerStatus` |
| `server_start` | — | `ServerStatus` |
| `server_stop` | — | `ServerStatus` |
| `keys_list` | — | `ApiKey[]` |
| `keys_add_bulk` | `{ raw: string }` | `BulkImportResult`（见下） |
| `keys_delete` | `{ ids: string[] }` | `void` |
| `keys_set_enabled` | `{ id: string; enabled: boolean }` | `ApiKey` |
| `keys_set_label` | `{ id: string; label: string }` | `ApiKey` |
| `keys_probe` | `{ ids?: string[] }` 省略=全部 | `ApiKey[]` |
| `settings_get` | — | `Settings` |
| `settings_update` | `Partial<Settings>` | `Settings` |
| `logs_list` | `{ limit: number; before?: string; endpoint?: RequestLog['endpoint']; onlyErrors?: boolean }` | `{ items: RequestLog[]; total: number; nextBefore: string \| null }` |
| `usage_summary` | `{ rangeFrom: string; rangeTo: string }` | `UsageSummary` |

**`logs_list` 用游标不用 offset。** `before` 传上一页最后一行的 `ts`（首页省略）。
offset 分页在 `request:done` 持续插入新行时会让页码在用户脚下漂移。

```ts
export interface BulkImportResult {
  added: string[];              // 新增 key 的 id，供 UI 高亮/滚动定位
  duplicatesInPaste: number;    // 粘贴内容里自身重复（多半是手滑）
  duplicatesExisting: number;   // 池里已经有了（重复导入 key 文件，很正常）
  invalid: Array<{
    index: number;              // 第几行（0-based），供 UI 在原文本框里标红
    reason: 'badPrefix' | 'tooShort';
  }>;
}
```

> **安全约束：`invalid` 里绝不回传原始行内容。** 一个「差一点就对」的行往往是被截断或
> 打错的真 key，把它回显进 UI 和日志等于泄漏 key 形态的材料。只回 index 和原因。

**错误约定**：所有 command 失败时 `Err(String)`，前端 `invoke` 会 reject，
错误文案是可直接展示给用户的中文/英文句子，不是 Rust 的 Debug 输出。

### 3.2.1 key 解析规则（前后端必须逐条一致）

`keys_add_bulk` 的 `raw` 与前端预览用的 `src/lib/keyParser.ts` **必须实现同一套规则**，
否则「提交前预览」和「提交后结果」会互相打脸：

1. 按 `\n` 和 `,` 切分
2. 每段 `trim()`
3. 丢弃空串（不计入任何计数）
4. 有效 ⟺ 以 `sk-or-v1-` 开头，且其后剩余长度 ≥ 8 → 否则 `badPrefix` / `tooShort`
5. 去重**区分大小写**，逐字节比较
6. 顺序：先判有效性，再判粘贴内重复，最后判池内已存在

前端拿不到明文，**无法在提交前判断「池内已存在」**，只能判 1–4 和粘贴内重复。
这是设计使然，不是缺陷；导入对话框必须如实说明，不得假装能查重。

### 3.3 Events（后端 → 前端，`emit`）

| Event | Payload | 触发时机 |
|---|---|---|
| `server:status` | `ServerStatus` | 启停、端口变更、key 数量变化 |
| `key:updated` | `ApiKey` | 单个 key 状态变化（冷却/恢复/拉黑） |
| `request:done` | `RequestLog` | 每笔请求结束（含失败） |
| `settings:updated` | `Settings` | 配置在后端侧发生变化（非前端发起的那次） |

> **`keys_probe` 期间必须逐个 emit `key:updated`，这是硬性保证不是暗示。**
> 该 command 只在整批探活完成后才 resolve；300 个 key 可能要跑好几分钟。
> 没有逐个 emit，前端就只能挂一个几分钟的不透明转圈，这是不可接受的体验。

---

## 4. Worktree 分工与边界

| Worktree | 分支 | 拥有 | 禁止碰 |
|---|---|---|---|
| `../or-proxy-backend` | `feat/backend` | `crates/**`、`.env.example` | `src/**`、`package.json`、根 `Cargo.toml` |
| `../or-proxy-frontend` | `feat/frontend` | `src/**`、`index.html`、`vite.config.ts`、`tailwind.config.*`、`package.json`、`components.json` | `crates/**`、`Cargo.toml` |
| 主干 `main` | — | `CONTRACT.md`、`README.md`、`Cargo.toml`、`.gitignore` | — |

两边文件集**零重叠**，合并时不应产生冲突。若发现需要跨界修改，先回主干改契约。
