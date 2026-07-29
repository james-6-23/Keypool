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

| 情形 | 状态码 |
|---|---|
| 上游连不上 / 连接超时 | `502` |
| 池里没有可用 key（全部冷却/拉黑/未配置） | `503` |
| 重试次数耗尽 | `502` |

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

export interface RequestLog {
  id: string;
  ts: string;                    // ISO8601
  endpoint: '/v1/chat/completions' | '/v1/messages' | '/v1/models';
  model: string | null;
  keyId: string | null;
  keyMasked: string | null;
  statusCode: number | null;     // null = 未拿到上游响应（网络失败）
  latencyMs: number;
  streamed: boolean;
  promptTokens: number | null;
  completionTokens: number | null;
  retryCount: number;
  error: string | null;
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
| `keys_add_bulk` | `{ raw: string }` 换行/逗号分隔，自动去重去空白 | `{ added: number; duplicates: number; invalid: number }` |
| `keys_delete` | `{ ids: string[] }` | `void` |
| `keys_set_enabled` | `{ id: string; enabled: boolean }` | `ApiKey` |
| `keys_probe` | `{ ids?: string[] }` 省略=全部 | `ApiKey[]` |
| `settings_get` | — | `Settings` |
| `settings_update` | `Partial<Settings>` | `Settings` |
| `logs_list` | `{ limit: number; offset: number; endpoint?: string; onlyErrors?: boolean }` | `{ items: RequestLog[]; total: number }` |
| `usage_summary` | `{ rangeFrom: string; rangeTo: string }` | `UsageSummary` |

**错误约定**：所有 command 失败时 `Err(String)`，前端 `invoke` 会 reject，
错误文案是可直接展示给用户的中文/英文句子，不是 Rust 的 Debug 输出。

### 3.3 Events（后端 → 前端，`emit`）

| Event | Payload | 触发时机 |
|---|---|---|
| `server:status` | `ServerStatus` | 启停、端口变更、key 数量变化 |
| `key:updated` | `ApiKey` | 单个 key 状态变化（冷却/恢复/拉黑） |
| `request:done` | `RequestLog` | 每笔请求结束（含失败） |

---

## 4. Worktree 分工与边界

| Worktree | 分支 | 拥有 | 禁止碰 |
|---|---|---|---|
| `../or-proxy-backend` | `feat/backend` | `crates/**`、`.env.example` | `src/**`、`package.json`、根 `Cargo.toml` |
| `../or-proxy-frontend` | `feat/frontend` | `src/**`、`index.html`、`vite.config.ts`、`tailwind.config.*`、`package.json`、`components.json` | `crates/**`、`Cargo.toml` |
| 主干 `main` | — | `CONTRACT.md`、`README.md`、`Cargo.toml`、`.gitignore` | — |

两边文件集**零重叠**，合并时不应产生冲突。若发现需要跨界修改，先回主干改契约。
