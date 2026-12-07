# Keypool — 前后端契约 (v2)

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
| **上游 (upstream)** | OpenRouter、DeepSeek 或用户创建的自定义池（Custom Pool）。每个池有各自的 base URL 和完全隔离的 key 池，见 §1 |
| **Provider** | `openRouter`、`deepSeek` 或 `custom:<slug>`（`slug` 匹配 `^[a-z0-9][a-z0-9-]{0,31}$`）；写入 key 时确定，之后不得靠 key 前缀或模型名猜测 |
| **key 池** | 同一 Provider 下用户导入的一组 key；轮换、冷却、探活都只能在本 Provider 内进行 |
| **冷却 (cooling)** | key 因上游报错被临时停用，到期自动探活回池 |
| **拉黑 (dead)** | key 被判定永久不可用（余额耗尽/被撤销），不再自动恢复 |

---

## 1. HTTP 代理接口（后端对外，客户端使用）

监听 `127.0.0.1:{port}`，默认端口 **3100**。支持可选的单密钥客户端鉴权；
`Settings.proxyApiKey` 为空时保持仅本机免鉴权。

| 方法 | 路径 | 转发到 | 客户端 |
|---|---|---|---|
| POST | `/v1/chat/completions` | `https://openrouter.ai/api/v1/chat/completions` | OpenAI 格式工具 |
| POST | `/v1/responses` | `https://openrouter.ai/api/v1/responses` | OpenAI Responses / OpenResponses 格式工具 |
| POST | `/v1/messages` | `https://openrouter.ai/api/v1/messages` | **Claude Code** |
| GET  | `/v1/models` | `https://openrouter.ai/api/v1/models` | 通用 |
| POST | `/deepseek/v1/chat/completions` | `https://api.deepseek.com/chat/completions` | DeepSeek OpenAI 格式 |
| POST | `/deepseek/v1/responses` | `https://api.deepseek.com/responses` | DeepSeek Responses 格式 |
| POST | `/deepseek/v1/messages` | `https://api.deepseek.com/anthropic/v1/messages` | DeepSeek Anthropic 格式 / Claude Code |
| GET  | `/deepseek/v1/models` | `https://api.deepseek.com/models` | DeepSeek 模型目录 |
| POST | `/p/<slug>/v1/chat/completions` | `{pool.baseUrl}{openaiPrefix}/chat/completions`（仅 `openAiCompatible` / `dualRelay` / `geminiNative`） | 自定义池 OpenAI 格式 |
| POST | `/p/<slug>/v1/responses` | `{pool.baseUrl}{openaiPrefix}/responses`（仅 `openAiCompatible` / `dualRelay`） | 自定义池 OpenAI Responses 格式 |
| POST | `/p/<slug>/v1/messages` | `{pool.baseUrl}{anthropicMessagesPath}`（仅 `anthropicCompatible` / `dualRelay`） | 自定义池 Anthropic / Claude Code |
| GET  | `/p/<slug>/v1/models` | `{pool.baseUrl}{openaiPrefix}/models`（所有预设均启用） | 自定义池模型目录 |
| GET / POST | `/p/<slug>/v1beta/models[/...]` | `{pool.baseUrl}/v1beta/models[/...]`（仅 `geminiNative`） | 自定义池 Gemini 原生（`generateContent` / `streamGenerateContent` / `countTokens` / `embedContent` / 模型目录） |
| GET  | `/health` | — | 自检（含 `customPools` 摘要） |

`/v1/*` 永远选择 `openRouter` 池，`/deepseek/v1/*` 永远选择 `deepSeek` 池，
`/p/<slug>/v1/*` 永远选择 `custom:<slug>` 池。任何自定义池之间、以及自定义池与内置池之间
严格隔离，绝不互相借用 Key。不得根据请求体里的模型名自动改 Provider：同名模型可以同时存在于
多个上游，猜错一次就会把凭据发给错误的上游。

**自定义池路由与协议预设规则**：
- 路由 `/p/{slug}/v1/{chat/completions,responses,messages,models}` 在 Axum 启动时一次性静态注册，
  请求到达时从 `ArcSwap<CustomPoolRegistry>` O(1) 热查，不重启服务器即可生效，且不影响在途流。
- 若 `slug` 不存在，或目标池的 `protocolPreset` 未启用当前端点（例如 `openAiCompatible` 池收到
  `/messages`，或 `anthropicCompatible` 池收到 `/chat/completions` / `/responses`），
  立即返回 `404` 并记录 `errorKind: 'notRouted'`（按请求端点方言返回 OpenAI 或 Anthropic 错误体）。
- 默认路径映射（均可通过可选高级字段覆写）：
  - `openaiPathPrefix` 为 `null` 时：若 `baseUrl`（去尾 `/`）已以 `/v1` 结尾则不重复拼接 `/v1`，否则拼 `/v1`；
  - `anthropicMessagesPath` 为 `null` 时：若 `baseUrl`（去尾 `/`）已以 `/v1` 结尾则拼 `/messages`，否则拼 `/v1/messages`。
- 默认认证头映射：`openAiCompatible` 全路由默认 `Bearer`；`anthropicCompatible` 全路由默认 `x-api-key`；
  `dualRelay` 的 OpenAI 路由（`chat/completions` / `responses` / `models`）默认 `Bearer`，`/messages` 默认 `x-api-key`。
  均可通过 `openaiAuthScheme` / `anthropicAuthScheme` 覆写。
- `geminiNative` 预设：
  - 原生路由 `/p/<slug>/v1beta/models[/...]` 固定注入 `x-goog-api-key`，错误体使用 Google 方言
    （`{"error":{"code","message","status"}}`）；仅放行 `models` 集合，拒绝 `.` / `..` / 空段 / `%` / `\`，
    防止客户端把池中凭据引到上游其他路径。`baseUrl` 已以 `/v1beta` 结尾时不重复拼接。
  - 同池同时提供 `/v1/chat/completions` 与 `/v1/models`：`openaiPathPrefix` 为 `null` 时默认
    `/v1beta/openai`（Gemini 官方 OpenAI 兼容层），默认 `Bearer`；不提供 `/responses` 与 `/messages`。
  - 模型名取自路径 `models/{model}:{action}`；用量取自 `usageMetadata`
    （`promptTokenCount` → prompt，`candidatesTokenCount + thoughtsTokenCount` → completion）；
    `:streamGenerateContent` 即使上游不是 `text/event-stream`（未带 `alt=sse` 时为分块 JSON 数组）也逐块透传。
- 自定义池同样强制遵守代理密钥鉴权、浏览器 `Origin` / `Host` 门、禁止 3xx 重定向、零请求体改写，
  且绝不注入 OpenRouter 排行榜头（`HTTP-Referer` / `X-Title`），绝不触发 OpenRouter 专属 Claude `$5` 余额门槛。

**`GET /health` 响应扩展**：
除既有字段（`ok`、`version`、`uptimeSecs`、`upstreamBase`、`deepseekUpstreamBase`、`hasKey`、
`hasOpenRouterKey`、`hasDeepSeekKey`）外，新增 `customPools: CustomPoolHealth[]`（按 `slug` 排序），
且 `hasKey` 为内置池与所有自定义池可用状态的逻辑或。

OpenRouter 官方目前把 Responses API 标记为 Beta，并说明它不保存服务端会话状态。
Keypool 对 `/v1/responses` 只做透明转发：请求体和 SSE 事件都不解析、不改写，也不在
本地保存或补建对话状态。

DeepSeek Responses API 同样无状态，当前官方只允许 `deepseek-v4-flash`，暂不支持
`deepseek-v4-pro`。Keypool 不在本地复制这份易变化的模型白名单，而是把
`/deepseek/v1/responses` 原样映射到 DeepSeek `/responses`，由上游校验参数。其语义化
SSE 以 `response.completed` / `response.incomplete` / `response.failed` 事件结束，
没有 `data: [DONE]`；代理不得自行添加、删除或改写终止事件。

### 转发规则（所有模型路径共用一套逻辑）

1. 若 `Settings.proxyApiKey` 非空，客户端必须通过以下任一形式携带完全相同的值：
   `Authorization: Bearer ...`、`x-api-key: ...`、`api-key: ...`、`x-goog-api-key: ...`
   （Gemini 原生路由另接受查询参数 `?key=...`）。缺失或不匹配返回
   `401`，且不得读取请求体、选择池中 key 或请求上游。`/health` 始终免鉴权
2. **浏览器来源门**：带 `Origin` 头的请求必须是 Keypool 自己的 WebView
   （`tauri://localhost` / `http(s)://tauri.localhost`）或 Vite 开发服务器
   （`http://localhost:1420` / `http://127.0.0.1:1420`），否则返回 `403`，
   `errorKind: 'originBlocked'`，且不得读取请求体、选择池中 key 或请求上游。
   原生客户端（curl、Claude Code、各 SDK）不发 `Origin`，不受影响。这是防
   「任意网页 fetch 本机代理盗刷 Key 池」的兜底：回环地址挡不住浏览器。
   `Origin: null`（沙箱 iframe 等）同样拦截。Vite 开发源仅在 debug 构建放行（1420 是 Tauri 默认开发端口，
   release 构建放行它等于放行本机任何其他开发中的应用）。另外 `Host` 头必须是回环名
   （`127.0.0.1` / `localhost` / `[::1]` / `*.localhost`，端口不限），否则同样
   `403 originBlocked`：这是 DNS rebinding 的兜底——攻击页把自己的域名解析到
   127.0.0.1 后请求是同源的、不带 `Origin`，但 `Host` 仍是攻击者域名。
3. 验证后**剥离**客户端传来的所有鉴权头：`authorization`、`x-api-key`、`api-key`、`x-goog-api-key`；
   Gemini 原生路由还会从查询串中剥离 `key=` 参数
4. OpenRouter 路径和 DeepSeek OpenAI 路径注入
   `Authorization: Bearer {池中选出的 key}`；DeepSeek Anthropic 路径注入
   `x-api-key: {池中选出的 key}`
5. **透传**其余请求头，但剔除逐跳头：`host`、`connection`、`content-length`、
   `transfer-encoding`、`upgrade`、`keep-alive`、`proxy-*`、`te`、`trailer`
   。唯一的改写是 `Accept-Encoding` 固定为 `identity`：SDK 默认发送 `gzip`，上游一旦
   压缩响应，用量旁路就无法解析，Token 统计会静默变成 `null`；回环链路压缩毫无收益
6. **请求体原样透传**，不解析、不改写
7. 仅 OpenRouter 路径可选注入排行榜头：
   `HTTP-Referer: http://localhost`、`X-Title: Keypool`；DeepSeek 路径不得注入

### 客户端配置示例

```bash
export KEYPOOL_PROXY_API_KEY="设置页中保存的代理访问密钥"

# Claude Code —— 注意 base url 不带 /v1，Claude Code 自己会补 /v1/messages
export ANTHROPIC_BASE_URL="http://127.0.0.1:3100"
export ANTHROPIC_AUTH_TOKEN="$KEYPOOL_PROXY_API_KEY"
export ANTHROPIC_API_KEY=""           # 必须显式设空，否则 Claude Code 会去连官方

# OpenAI 格式工具
export OPENAI_BASE_URL="http://127.0.0.1:3100/v1"
export OPENAI_API_KEY="$KEYPOOL_PROXY_API_KEY"

# DeepSeek OpenAI 格式
export OPENAI_BASE_URL="http://127.0.0.1:3100/deepseek/v1"
export OPENAI_API_KEY="$KEYPOOL_PROXY_API_KEY"

# DeepSeek Anthropic 格式 / Claude Code
export ANTHROPIC_BASE_URL="http://127.0.0.1:3100/deepseek"
export ANTHROPIC_AUTH_TOKEN="$KEYPOOL_PROXY_API_KEY"
export ANTHROPIC_API_KEY=""

# 自定义池 OpenAI 格式（以 slug = "my-relay" 为例）
export OPENAI_BASE_URL="http://127.0.0.1:3100/p/my-relay/v1"
export OPENAI_API_KEY="$KEYPOOL_PROXY_API_KEY"

# 自定义池 Anthropic 格式 / Claude Code —— 不带 /v1，Claude Code 自动补 /v1/messages
export ANTHROPIC_BASE_URL="http://127.0.0.1:3100/p/my-relay"
export ANTHROPIC_AUTH_TOKEN="$KEYPOOL_PROXY_API_KEY"
export ANTHROPIC_API_KEY=""
```

> 设置页的“安全生成”会创建 `sk-kp-...` 格式的代理访问密钥。密钥为空时不校验客户端
> 鉴权；若客户端强制要求非空 API Key，可继续填 `dummy`。无论是否启用鉴权，客户端
> 凭据验证后都会被剥离，绝不会把客户端凭据转发到 OpenRouter 或 DeepSeek。

### 代理自身产生的错误（不是上游返回的）

下表是**返回给客户端**的状态码，记在 `RequestLog.clientStatus`。
这几种情况下上游要么没响应、要么根本没被请求，所以 `RequestLog.statusCode`
（上游的状态码）**必为 `null`**，且 `origin === 'proxy'`。两者不要混为一谈。

| 情形 | 返回客户端 | `errorKind` |
|---|---|---|
| 上游连不上 / 连接超时 | `502` | `connectFailed` |
| **一个 key 都没拿到**（池空/全部冷却/未配置） | `503` | `noKeys` |
| 试了多次，但**没有任何一次拿到响应头** | `502` | `retriesExhausted` |
| 请求本身被代理拒绝（体积超限等） | `413` 等 | `badRequest` |
| 客户端代理访问密钥缺失或错误 | `401` | `unauthorized` |
| **浏览器来源被拦截**（带非白名单 `Origin` 头的请求） | `403` | `originBlocked` |
| **路径不是我们服务的路由** | `404` | `notRouted` |
| **路径对但方法不对**（如 `POST /v1/models`） | `405` | `notRouted` |

> **404 和 405 共用一个 `errorKind`，靠 `clientStatus` 区分——这是刻意的。**
> 两者是不同的用户错误：404 是「路径写错了」，**405 是「路径看起来完全正确、
> 但方法不对」，后者更让人困惑，因为 URL 怎么看都没问题**。
> UI 必须把这两种分开展示，而不是都显示成「未路由」。
> 配合 `method` 和 `endpoint` 两个字段，界面能直接说出
> 「`POST /v1/models` —— 这个路径只接受 GET」，用户立刻知道要改什么。

> **`502` 和 `503` 的分界线是「有没有真的发出过一次请求」**，不是「重试了几次」。
> 池子比 `retryMax` 小的时候两条规则都能套上，所以按事实判定：
> 一个 key 都没拿到 → `503`；拿到过 key 并且请求过上游 → `502`。

> ### 重试耗尽时，**只要手上有真实响应就原样转发它**
>
> 这条覆盖 `retriesExhausted` 的直觉写法，是刻意的。
>
> 假设池里 3 个 key 全被限流，三次尝试都返回 `429`。合成一个 `502 retriesExhausted`
> 会造成两处失真：
>
> 1. **对客户端**：`429` 是「请退避重试」，客户端普遍有对应的处理逻辑；
>    `502` 是「网关坏了」，客户端只会当作故障。合成会把可行动的信息换成不可行动的。
> 2. **对日志**：我们明明拿到了响应，`statusCode: null` 就是撒谎。
>
> 所以规则是：**只要有任何一次尝试拿到了响应头，就转发最后那个真实响应**——
> `origin: 'upstream'`、`errorKind: 'upstreamStatus'`、`statusCode === clientStatus`。
> 「烧了几个 key」的信息不会丢，它记在 `retryCount` 和 `attemptedKeyIds` 里，
> UI 因此能显示「试了 3 个 key，全部被限流」，**比「502」信息量更大**。
>
> `retriesExhausted` 因此收窄为：**试了不止一次，且没有任何一次拿到响应头**
> （全是连接失败，或墙上时钟预算耗尽）。此时 `statusCode: null` 是诚实的。
> 只尝试了一次就连接失败 → `connectFailed`。

**`retryMax` 是总尝试次数，不是"重试次数"。** `retryMax = 3` 表示最多向上游发 **3 次**
请求（1 次首发 + 2 次重试），不是 4 次。这一条含糊会直接变成真金白银的偏差。

**重试还受墙上时钟约束**：`retryBudgetSecs`（默认 20s）一到就停止重试并返回
`retriesExhausted`，不管还剩几次配额。否则 3 次 × 10s 连接超时 = 30s 以上客户端
什么都听不到，而 Claude Code 自己的超时早就先触发了。

反之，上游明确返回了 `502`/`503` 时：`origin === 'upstream'`、
`errorKind === 'upstreamStatus'`、`statusCode === clientStatus === 502`，错误体原样透传。
**UI 区分「你的 key 用光了」和「所选上游挂了」靠 `origin`/`errorKind`，不靠状态码。**

**错误体必须按路由族塑形**，否则客户端解析不了：

```jsonc
// 两个 Provider 的 Chat Completions、Responses、Models —— OpenAI 形状
{ "error": { "message": "...", "type": "upstream_error", "code": null } }

// 两个 Provider 的 Messages —— Anthropic 形状（Claude Code 按这个解析）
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

**Claude 模型请求有额外的硬性调度门槛。** 当请求 JSON 的 `model` 匹配
`^anthropic/claude-`（大小写不敏感）时，只能选择同时满足以下条件的 key：

1. 全局池状态可调度（active，或冷却期已到）；
2. `claudeUsable === true`；
3. `creditsRemaining > 5`。

`creditsRemaining === null`、恰好等于 5、Claude 未检测或检测不可用的 key 都不得作为
回退。符合条件的 key 按 `creditsRemaining` **从高到低**调度；额度相同才按原来的 LRU
顺序打破并列。某次尝试失败并进入重试时，排除已尝试 key 后继续选择下一高额度；全部
耗尽就按既有 `noKeys`/真实上游响应规则结束。非 Claude 模型不受这个优先级影响，继续
使用全局池的 LRU 轮转。

### 2.2 状态码 → 动作

每次失败先判定**责任范围**（scope），再决定 key 动作与是否重试：

| scope | 含义 | 对 key 的影响 | 重试 |
|---|---|---|---|
| `key` | key 本身的问题：无效、额度耗尽、被限流 | 按下表冷却/判死 | ✅ 换下一个 key |
| `model` | 这个 key 暂时服务不了**这个模型**，其他 key 可能可以 | 仅对 (key, model) 冷却 10min（内存，不改 `status`） | ✅ 换下一个 key |
| `upstream` | 上游整体故障，换哪个 key 都一样 | **不影响 key** | ✅ 但整个请求最多 2 次尝试 |
| `request` | 请求本身有问题 | **不影响 key** | ❌ 原样返回客户端 |

| 上游状态码 | scope | 动作 | 冷却时长 | 可重试 |
|---|---|---|---|---|
| `401` | key | 认证失败 → **strike**（见下） | 未达阈值：60s；达到阈值：**dead** 永久 | ✅ |
| `402` | key | 余额不足（可能只是本次 `max_tokens` 超出余额）→ **cooling** | 30min | ✅ |
| `429` | key | 限流 → **cooling** | 上游给出的重置时间（见下，钳制 1s..1h）；缺省 `cooldownRateLimitSecs`（默认 60s） | ✅ |
| `408` `500` `502` `503` `504` `529` | upstream | 上游抖动，**不影响 key** | — | ✅ 最多 2 次 |
| `400` `403` `404` `413` `422` | request | 请求本身有问题，**不影响 key** | — | ❌ 原样返回 |
| `2xx` | — | 成功 → 清空该 key 连续失败与认证失败计数 | — | — |
| 网络层超时/连接失败 | upstream | **不影响 key** | — | ✅ 最多 2 次 |
| **其余一切未列出的状态码（3xx、501、505、507…）** | request | **不影响 key** | — | ❌ 原样返回 |

**错误体分类。** 4xx/5xx 响应在决定动作前会先窥探错误体（≤32KB、≤3s，读到的字节原样
透传给客户端，不丢失），按关键字修正上表：

- 无效 key（Gemini `400 API key not valid`、`API_KEY_INVALID`、`invalid_api_key`、
  中转的「无效的令牌」、`403 … has been suspended` 等）→ 按 `401` 处理（strike）；
- 额度耗尽（`insufficient_quota`、「额度不足」等，优先于通用限流文案）→ 按 `402` 处理；
- 限流文案（`RESOURCE_EXHAUSTED`、`rate limit` 等）→ 按 `429` 处理；
- 模型不可用：4xx → `model` scope；5xx（如 New API「无可用渠道」）→ `upstream` scope。

**限流重置时间**按以下顺序取第一个可用值：`Retry-After`（秒数或 HTTP-date）→
`anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-reset`（RFC 3339）→
`x-ratelimit-reset[-requests|-tokens]`（秒数 / Go duration 如 `6m0s` / 时间戳）→ Gemini 错误体的
`retryDelay`。同一族有多个维度时，优先 `remaining == 0` 的那个维度。

**认证失败阈值（`authFailureThreshold`，默认 2，范围 1..10）。** `401`（或错误体判定为无效
key）是一次 strike：若这是该 key **连续第 N 次认证失败**（N = 阈值）则判 **dead**，否则只冷却
60s，到期由 §2.3 探活复检。认证失败计数独立于 `consecutiveFailures`（429/5xx 不计入），任何一次
成功清零。阈值设为 1 即恢复「首次 401 直接判死」。

**模型级冷却。** `model` scope 的失败只让 (key, model) 组合在内存中冷却 10min，选 key 时跳过；
若某模型下所有 key 都在模型冷却中，则退回正常选择（不让请求因此直接失败）。重启即清空。

**会话亲和（`sessionAffinity`，默认开启）。** 上游提示缓存按 key 背后的账号隔离，纯 LRU 轮转
会让同一会话每轮都换 key、几乎命不中缓存。代理按以下优先级识别会话：`prompt_cache_key` →
`metadata.user_id`（Claude Code 每个会话唯一）→ 系统提示 + 第一条非 system 消息的哈希。
同一 (池, 会话) 首次尝试优先使用上次成功的 key；该 key 冷却/失效/被排除/模型冷却中时退回
正常轮转，成功后绑定迁移到新 key。绑定只在内存中保留 10min（无成功请求刷新即过期），最多 4096
条，只存 64 位带种子哈希，不存 prompt 内容。Responses `previous_response_id` 暂不参与识别。

> **`403` 曾经被归在 `401` 那一行，那是个会烧掉整个 key 池的 bug。**
> OpenRouter 的 `403` 是**内容审核/策略拒绝**，属于**请求**的性质，不是 key 的性质。
> 按旧规则走一遍：某个 prompt 触发审核 → `403` → 标记 key 为 dead → 换下一个 →
> 同样的 prompt 同样的 `403` → dead → …… 一次请求打死 `retryMax` 个 key，
> 而 §2.3 规定 dead 的 key **永不自动恢复**。一个 prompt，永久的手工恢复工作。
> 真正被吊销的 key 走的是 `401`，那一行仍然判 dead。
>
> **`402` 同理不再判 dead。** OpenRouter 的 `402` 也用于「本次请求的 `max_tokens`
> 超出该 key 余额可负担的范围」——这是请求与余额的组合属性。Claude Code 默认发送很大的
> `max_tokens`，按旧规则一次请求就会把低余额 key 逐个永久打死，充值后也无法自动恢复。
> 现改为 30 分钟冷却，到期由 §2.3 探活决定是否回池。

**不跟随重定向。** reqwest 必须关闭 redirect following：跟随会把我们注入的
`Authorization` 头发到一个我们没有选择的主机上。`3xx` 按上表原样透传给客户端。

**重试期间禁止 `tokio::spawn`。** 客户端断开能自动拆掉上游连接，靠的是一条
「客户端 TCP → hyper response body → `Body::from_stream` → reqwest 流」的
所有权链（实测约 22ms）。任何把 `reqwest::Response` 或其 stream 移进游离任务的写法
都会切断这条链，结果是客户端早就走了、OpenRouter 那边还在生成并且**还在计费**。
**Phase 10 的用量统计是最可能踩这个坑的地方**：用 stream 适配器（`.inspect()` / `.map()`）
链不会断，用「spawn 一个任务去消费 channel」链就断了，而且不会有任何报错。

### 2.3 探活

`cooling` 的 key 到期后由后台任务（`tokio::time::interval`，默认 60s 一轮）发一个
最小请求探活：OpenRouter 请求 `{upstreamBase}/v1/credits`（`/v1/models` 是公开目录，
不校验 key，用它探活会把已吊销的 key 放回池），DeepSeek 请求
`{deepseekUpstreamBase}/models`。成功 → `active`；失败按结果分三类：

- **认证失败**（`401`，或错误体判定为无效 key）→ 计一次 strike（§2.2 `authFailureThreshold`），
  达到阈值判 **dead**，否则同「被拒绝」；
- **无结论**（网络不可达、超时、`408`/`429`/`5xx`、池配置缺失）→ 说明不了 key 的好坏：重新
  `cooling`，按**当前**退避档位，不增加 `consecutiveFailures`、不翻倍——上游宕机不能把整池
  key 的退避一路推高；
- **被拒绝**（其他非 2xx）→ 重新进入 `cooling` 且时长翻倍（起点 `cooldownServerErrorSecs`，
  上限 30min）。
`dead` 的 key **不自动探活**，只能用户手动点「重新检测」。

余额刷新同样按 Provider 隔离。后台每轮只刷新**可能变化**的 active key：从未尝试过、
上次尝试后被使用过（`lastUsedAt > creditsAttemptedAt`），或距上次尝试已满 15 分钟
（覆盖闲置 key 的充值）。手动刷新不受此限制：

- OpenRouter：`GET {upstreamBase}/v1/credits`，保存 USD 的 total / used / remaining
- DeepSeek：`GET {deepseekUpstreamBase}/user/balance`，把响应中的每种币种都保存到
  `creditsByCurrency`，默认快照优先用 USD，若无 USD 则用第一种有效币种。官方只给
  “当前可用余额”，所以 `creditsTotal` / `creditsUsed` 必须保持 `null`，不得伪造成
  remaining / 0
- 自定义池（`custom:<slug>`）：按池配置的 `balanceMode` 与 `livenessMode` 分级执行：
  - **余额查询**：
    - `balanceMode === 'none'`：跳过余额 HTTP 请求，不写入错误、不修改既有余额字段；
    - `balanceMode === 'newApi'`：请求 `{baseUrl}{balancePath ?? '/v1/dashboard/billing/subscription'}`（以及 `/v1/dashboard/billing/usage` 或 `/api/user/self` 兼容结构），解析 USD 额度并保存。
  - **探活与冷却恢复**：
    - `livenessMode === 'trafficOnly'`（默认）：后台冷却到期扫描直接允许到期 `cooling` key 回到 `active` 由真实流量验活；手动点「探活」时回退发 0-token `GET /models`（带池认证头）；
    - `livenessMode === 'modelsEndpoint'`：后台冷却到期与手动探活均发 0-token `GET /models`（带池认证头），2xx 视为存活；
    - `livenessMode === 'oneTokenModel'`：后台冷却到期与手动探活向配置的 `livenessModel` 发最小 1-token 请求（OpenAI `/chat/completions` 或 Anthropic `/messages`），防止公开 `/models` 误复活失效 Key。
  - 自定义池绝不执行 OpenRouter Claude 检测，也绝不在导入时自动删除 401 key。

密钥页的 Provider 总额度统计使用整个 Provider 池，不受搜索、状态、币种等表格筛选影响：

- OpenRouter：只累加非负 USD 可用余额，保持美元显示，不换算人民币
- DeepSeek：非负 CNY 直接累加，非负 USD 按固定展示汇率 `1 USD = 7.20 CNY`
  换算后累加，并使用人民币符号显示
- 负数、非有限数、未知币种和未获取余额均不计入；没有任何可识别余额时显示 `—`

Claude 可用性只属于 **OpenRouter key**，并且是一个**独立状态**，不得复用或改写上述
全局 `status`。DeepSeek key 的 Claude 字段始终为 `null`。检测时使用 OpenRouter key
向 `{upstreamBase}/v1/messages` 发送：

```json
{
  "model": "<Settings.claudeProbeModel>",
  "max_tokens": 1,
  "messages": [{ "role": "user", "content": "hi" }]
}
```

2xx 记为 Claude 可用；HTTP 或网络失败记为不可用，并保存原因与检测时间。检测发生在
新 key 导入后、用户手动探活时，以及冷却 key 成功恢复时。它是实际模型请求、可能计费，
所以**不得**跟随每分钟的 active-key 额度刷新反复执行。一个 Claude/provider 拒绝不等于
OpenRouter key 全局失效，不能因此把 key 改成 `cooling` 或 `dead`。

设置页通过后端直接拉取 `{upstreamBase}/v1/models`，前端用
`^anthropic/claude-[a-z0-9][a-z0-9._-]*$`（大小写不敏感）筛出可交互测试的 Claude
模型；带 `:batch` 等后缀的变体不得进入下拉框。目录请求不携带池中 key，且只把
`id` / `name` 元数据传给前端。每次结果必须同时保存**实际使用的模型 ID**，否则用户
切换设置后，旧的「可用」会被错误地解释成新模型的结果。

---

## 3. Tauri IPC 契约（Phase 8 接线，前端现在对着 mock 写）

### 3.1 共享类型

Rust 侧在 `crates/orp-core/src/types.rs`，`#[derive(Serialize, Deserialize)]` +
`#[serde(rename_all = "camelCase")]`。
TS 侧在 `src/lib/ipc/types.ts`，**手写镜像**，字段名和下面完全一致。

```ts
export type KeyStatus = 'active' | 'cooling' | 'dead' | 'disabled';
/**
 * 内置池固定为 'openRouter' | 'deepSeek'；
 * 动态自定义池线格式为 `custom:<slug>`，其中 slug 满足 `^[a-z0-9][a-z0-9-]{0,31}$`。
 */
export type KeyProvider = 'openRouter' | 'deepSeek' | `custom:${string}`;

export type CustomPoolProtocolPreset =
  | 'openAiCompatible'
  | 'anthropicCompatible'
  | 'dualRelay'
  | 'geminiNative';

export type CustomPoolAuthScheme = 'bearer' | 'xApiKey';

export type CustomPoolBalanceMode = 'none' | 'newApi';

export type CustomPoolLivenessMode =
  | 'trafficOnly'
  | 'modelsEndpoint'
  | 'oneTokenModel';

export interface CustomPool {
  slug: string;                              // ^[a-z0-9][a-z0-9-]{0,31}$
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
  createdAt: string;                         // ISO8601
  updatedAt: string;                         // ISO8601
}

export interface CreateCustomPoolInput {
  slug: string;
  displayName: string;
  baseUrl: string;
  protocolPreset: CustomPoolProtocolPreset;
  openaiAuthScheme?: CustomPoolAuthScheme | null;
  anthropicAuthScheme?: CustomPoolAuthScheme | null;
  openaiPathPrefix?: string | null;
  anthropicMessagesPath?: string | null;
  balanceMode?: CustomPoolBalanceMode;       // 省略默认 'none'
  balancePath?: string | null;
  livenessMode?: CustomPoolLivenessMode;     // 省略默认 'trafficOnly'
  livenessModel?: string | null;
  keyPrefixHint?: string | null;
}

export interface UpdateCustomPoolInput {
  slug: string;                              // 目标池主键，不可修改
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
}

export interface DeleteCustomPoolResult {
  slug: string;
  deletedKeys: number;
}

export interface PromotePresetToPoolInput {
  pool: CreateCustomPoolInput;
  /**
   * 复用 §3.4.1 EndpointAuth：
   * - `{ kind: 'preset', presetId }`：纯 Rust 侧按 host 绑定校验并读取预设密文入池，明文永不跨 IPC
   * - `{ kind: 'ephemeral', apiKey }`：将当前工作台临时 Key 直接入池
   * - `{ kind: 'none' }`：仅建池不导入初始 Key
   */
  auth: EndpointAuth;
  /** 可选附加临时 Key（如粘贴多把 Key 时一并导入），默认空数组。 */
  extraApiKeys?: string[];
  /** 可选初始 Key 备注。 */
  keyLabel?: string | null;
}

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

export interface ApiKey {
  id: string;                    // uuid v4
  provider: KeyProvider;         // 两个池的硬隔离边界
  label: string;                 // 用户备注，默认 ""
  keyMasked: string;             // 脱敏显示，永不回传明文
  status: KeyStatus;
  cooldownUntil: string | null;  // ISO8601，status==='cooling' 时有值
  consecutiveFailures: number;
  lastError: string | null;
  lastUsedAt: string | null;     // ISO8601
  totalRequests: number;
  totalTokens: number;
  /** OpenRouter: total/used/remaining；DeepSeek: 只有 remaining 有定义。 */
  creditsTotal: number | null;
  creditsUsed: number | null;
  creditsRemaining: number | null;
  /** 默认余额币种；OpenRouter 固定 USD，DeepSeek 优先 USD。 */
  creditsCurrency: string | null;
  /** Provider 返回的全部可用币种余额；OpenRouter 只有 USD，未刷新时为空对象。 */
  creditsByCurrency: Record<string, number>;
  creditsCheckedAt: string | null; // ISO8601，最近一次成功拉到额度的时间
  creditsError: string | null;     // 最近一次额度刷新失败原因；成功后清空
  creditsAttemptedAt: string | null; // ISO8601，最近一次额度刷新尝试时间
  /** 配置模型最小请求的独立结果。null = 未检测；true = 可用；false = 不可用。 */
  claudeUsable: boolean | null;
  claudeError: string | null;       // 最近一次 Claude 检测失败原因
  claudeCheckedAt: string | null;   // ISO8601，最近一次 Claude 检测时间
  claudeModel: string | null;       // 产生这条结果时实际使用的模型 ID
  createdAt: string;             // ISO8601
}

export interface ServerStatus {
  running: boolean;
  port: number;
  uptimeSecs: number;
  /** 下一次后台额度刷新；代理停止时为 null。 */
  nextRefreshAt: string | null;
  totalKeys: number;
  activeKeys: number;
  lastError: string | null;
}

export type RotationStrategy = 'roundRobin';   // v1 只有这一种，留 enum 位

/**
 * 界面语言。**不跟随系统**，因为系统语言和「我想用什么语言看这个工具」
 * 不是一回事——开发者常把 macOS 设成英文却更想看中文技术界面。
 * 默认由前端首次启动时读 `navigator.language` 猜一次，之后完全由用户说了算。
 */
export type Language = 'zh-CN' | 'en';

export interface Settings {
  port: number;                  // 默认 3100
  upstreamBase: string;          // 默认 "https://openrouter.ai/api"
  deepseekUpstreamBase: string;  // 默认 "https://api.deepseek.com"
  /** 留空关闭客户端鉴权；非空时模型接口必须携带此值。 */
  proxyApiKey: string;
  rotation: RotationStrategy;
  retryMax: number;              // 默认 3 —— 总尝试次数，不是额外重试次数
  retryBudgetSecs: number;       // 默认 20 —— 重试的墙上时钟上限
  cooldownRateLimitSecs: number; // 默认 60
  cooldownServerErrorSecs: number; // 默认 15 —— §2.3 探活失败退避起点（5xx 不再冷却 key）
  probeIntervalSecs: number;     // 默认 60；冷却探活 + active key 额度定时刷新
  /**
   * 外部检查的并发数：Provider 余额探测及 OpenRouter Claude 可用性检测。
   * 默认 10；与存活探活无关——存活探活仍串行。
   */
  creditsConcurrency: number;
  /** §2.2 会话亲和：同一会话优先复用上次成功的 key。默认 true。 */
  sessionAffinity: boolean;
  /** §2.2 连续认证失败多少次判 dead，1..10，默认 2。 */
  authFailureThreshold: number;
  /** Claude 最小请求使用的模型 ID，默认 `anthropic/claude-haiku-4.5`。 */
  claudeProbeModel: string;
  autostartServer: boolean;      // app 启动时自动起代理，默认 false
  /** macOS：窗口隐藏时隐藏 Dock 图标，仅保留顶部菜单栏入口。默认 false。 */
  hideDockIcon: boolean;
  launchAtLogin: boolean;        // 开机自启，默认 false；写入即同步 macOS 登录项（LaunchAgent）
  language: Language;            // 默认 'zh-CN'
}

export interface OpenRouterModel {
  id: string;
  name: string;
}

/** 这笔失败该怪谁。UI 必须基于这个字段分支，不得基于 `error` 自由文本。 */
export type RequestOrigin = 'upstream' | 'proxy';

export type ErrorKind =
  | 'noKeys'           // 一个 key 都没拿到，请求从未发出 → 客户端收 503
  | 'retriesExhausted' // 试过至少一次，次数或时间预算耗尽 → 客户端收 502
  | 'connectFailed'    // 连不上上游（DNS/TLS/超时）      → 客户端收 502
  | 'upstreamStatus'   // 上游明确返回错误码，已原样透传
  | 'badRequest'       // 请求本身被代理拒绝（体积超限等），未到上游
  | 'unauthorized'     // 客户端代理访问密钥缺失/错误 → 401，未动用池中 key
  | 'originBlocked'    // 浏览器来源被拦截 → 403，未动用池中 key（见 §1 规则 2）
  | 'streamTruncated'  // 响应头是 200，但流中途断了 —— 见下
  | 'notRouted'        // 路径/方法压根不是我们服务的路由 —— 见下
  | null;              // 成功

/**
 * `notRouted` 存在的理由：客户端 base URL 配错是**最常见的用户错误**，
 * OpenRouter 官方文档自己都专门警告过 `/api` 和 `/api/v1` 容易搞混。
 * 配错的结果是一路 404/405，而这些请求由 router 直接拒绝、根本走不到转发逻辑。
 * 如果不记录，用户在界面上看到的是「**完全没有流量**」——
 * 而真相是「流量一直在来，只是全被打回去了」。这两者需要完全相反的排查方向。
 * **router 层的拒绝必须落日志**，用一个兜底 layer，不要改转发核心。
 */

/**
 * `streamTruncated` 存在的理由：§2.1 规定流一旦开始就永不重试，中途失败只记录。
 * 但这种请求的 statusCode 和 clientStatus 都是 200、origin 是 upstream，
 * 如果没有这个标记，它和一次完全成功的请求在日志里长得一模一样。
 * v2 修好了「响应头到达之前」的歧义，这一条修的是「响应体中途」的歧义。
 */

export interface RequestLog {
  id: string;
  ts: string;                    // ISO8601
  /**
   * 客户端**实际请求的路径**。正常情况下是八个规范模型路由之一，
   * 但 `errorKind === 'notRouted'` 时会是任意路径（比如 `/v1/completions`）。
   * 所以这里是 string 而不是固定联合——UI 按已知值做筛选，其余归入「其他」。
   */
  endpoint: string;
  method: string;                // GET / POST 等，405 的排查需要它
  /** 请求 JSON 顶层的 model；缺失或非 JSON 请求时为 null。 */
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
  /**
   * 从收到客户端请求到**上游响应头到达**的毫秒数。
   * 流式和非流式含义相同，所以两者可以直接横向比较。**这个定义永不改变**，
   * 即使 Phase 10 引入了流结束才发 `request:done` 的机制。
   */
  latencyMs: number;
  /**
   * 从收到客户端请求到**响应体传完**的毫秒数。非流式请求下等于 `latencyMs`。
   * Phase 10 之前恒等于 `latencyMs`（那时还没有观测流结束的能力）。
   */
  totalMs: number;
  streamed: boolean;
  promptTokens: number | null;
  completionTokens: number | null;
  retryCount: number;
  error: string | null;          // 自由文本，仅供展示，措辞随时可能变
}

export interface UsageByKey  { keyId: string; keyMasked: string; requests: number; tokens: number }
export interface UsageByModel{ model: string; requests: number; tokens: number }
// 等宽时间片；start 含，结束于下一片的 start（最后一片结束于 rangeTo，含端点）
export interface UsageBucket { start: string; requests: number; errors: number; tokens: number }
export interface UsageSummary {
  rangeFrom: string; rangeTo: string;
  totalRequests: number; totalTokens: number; errorRate: number;
  byKey: UsageByKey[]; byModel: UsageByModel[];
  timeline: UsageBucket[];       // 从旧到新，恒为 buckets 个，空片补 0
}
```

### 3.2 Commands

| Command | 入参 | 返回 |
|---|---|---|
| `server_status` | — | `ServerStatus` |
| `server_start` | — | `ServerStatus` |
| `server_stop` | — | `ServerStatus` |
| `keys_list` | — | `ApiKey[]` |
| `keys_add_bulk` | `{ raw: string; provider?: KeyProvider }`；省略 provider 兼容旧客户端并按 `openRouter` 处理 | `BulkImportResult`（见下） |
| `keys_delete` | `{ ids: string[] }` | `void` |
| `keys_set_enabled` | `{ id: string; enabled: boolean }` | `ApiKey` |
| `keys_set_label` | `{ id: string; label: string }` | `ApiKey` |
| `keys_copy` | `{ id: string }` | `void`；明文只写入系统剪贴板，不返回前端 |
| `keys_reveal` | `{ id: string }` | `string`；**唯一的明文出口**，仅供密钥页「小眼睛」由用户逐个点击查看。前端只能放在组件局部状态（不得进 react-query 缓存），10 秒后自动重新脱敏，行卸载即丢弃 |
| `keys_copy_bulk` | `{ ids: string[] }` | `void`；按 ids 顺序把完整 Key 以 `\n` 分隔后一次写入系统剪贴板，不返回前端；`[]` 为空操作 |
| `keys_refresh_credits` | `{ ids?: string[] }`；**省略**=全部，**`[]`**=空操作；按 Provider 请求 OpenRouter `/v1/credits` 或 DeepSeek `/user/balance`，不改变存活或 Claude 状态 | `ApiKey[]` |
| `keys_probe` | `{ ids?: string[] }` **省略**=全部；**`[]`**=一个都不探（空操作）；执行存活与余额检测，只有 OpenRouter key 额外执行 Claude 检测 | `ApiKey[]` |
| `settings_get` | — | `Settings` |
| `models_list` | —；后端请求 `{upstreamBase}/v1/models`，不携带池中 key | `OpenRouterModel[]` |
| `settings_update` | `{ patch: Partial<Settings> }` — 见下 | `Settings` |
| `logs_list` | `{ limit: number; before?: string; provider?: KeyProvider; endpoint?: string; errorKind?: ErrorKindFilter; onlyErrors?: boolean; keyId?: string; model?: string; search?: string }` | `{ items: RequestLog[]; total: number; nextBefore: string \| null }` |
| `usage_summary` | `{ rangeFrom: string; rangeTo: string; buckets?: number; provider?: KeyProvider }`；`buckets` 省略=24，后端钳到 `1..=96` | `UsageSummary` |
| `pools_list` | — | `CustomPool[]`（按 `createdAt ASC, slug ASC` 排序） |
| `pools_create` | `{ input: CreateCustomPoolInput }` | `CustomPool`（写库 → `ArcSwap` 热生效 → 发 `pools:changed`） |
| `pools_update` | `{ input: UpdateCustomPoolInput }` | `CustomPool`（写库 → `ArcSwap` 热生效，不中断在途流 → 发 `pools:changed`） |
| `pools_delete` | `{ slug: string }` | `DeleteCustomPoolResult`（事务内级联删 `custom:<slug>` 下的 `keys`，完整保留 `requests` 日志 → `ArcSwap` 热移除 + `pool.remove_provider` → 发 `pools:changed` 与 `server:status`） |
| `pools_promote_from_preset` | `{ input: PromotePresetToPoolInput }` | `PromotePresetToPoolResult`（建池并在 Rust 侧直接导入初始 Key；若 `auth.kind === 'preset'`，强制校验目标 `baseUrl` 与预设同 host 且明文永不跨 IPC → 发 `pools:changed` 与 `server:status`） |
| `window_open_main` | `{ screen?: 'dashboard' \| 'keys' \| 'lab' \| 'logs' \| 'usage' \| 'settings'; provider?: KeyProvider; action?: 'consumeClipboard' \| null }`；桌面壳命令：隐藏 Popover、恢复并聚焦主窗口，可选派发 `ui:navigate`（**不得**经由 `ui:navigate` 传递明文 Key） | `void` |
| `window_hide_popover` | —；桌面壳命令：隐藏 Menu Bar Popover，不改变 Dock 可见性 | `void` |
| `app_quit` | —；桌面壳命令：隐藏 Popover 并走标准 `app.exit(0)`（触发 `ExitRequested` 优雅停机） | `void` |

> **`settings_update` 的副作用**：`launchAtLogin` 变化时后端会同步 macOS 登录项
> （LaunchAgent，`tauri-plugin-autostart`），失败只记日志、不回滚已保存的设置；
> 运行时配置（`proxyApiKey` / 上游地址 / 重试 / 冷却 / 探活并发 / Claude 探测模型）通过
> `ArcSwap<Config>` **热生效**，不中断在途流；仅 `port` 变化会平滑重启运行中的代理。

> **`settings_update` 的入参必须包一层 `patch`，不能直接传 partial 本身。**
> 这是又一处「TS 形状跨不过序列化边界」（§3.2.2）：Tauri 的调用约定把 invoke
> payload 的**键映射到命令的参数名**，所以一个裸 partial 会要求 Rust 侧
> 每个设置项各有一个参数——而 partial 的键在编译期是未知的，做不到。
> 其余 16 个 command 的入参都是扁平的，和表里写的一致；只有这一个需要包装。

`keys_copy_bulk` 必须先在 Rust 后端按调用方给出的 id 顺序取齐全部明文，再用单次剪贴板
写入拼成“一行一个 Key”的文本，行间只放一个 `\n`，末尾不追加换行。任何 id 不存在时
整次调用失败；明文数组和拼接结果都不得序列化回 webview、写入事件或日志。

**`logs_list` 用游标不用 offset。** offset 分页在 `request:done` 持续插入新行时
会让页码在用户脚下漂移。

**`requests` 表有保留策略**：超过 30 天或超过 20 万行的记录在 `Store::open` 时和
代理的每日后台任务中删除。UI 无需感知——游标分页只反映现存行。

```ts
/**
 * 筛选用的类型，**不是** `ErrorKind` 本身。
 *
 * 直接用 `errorKind?: ErrorKind` 是个陷阱：`ErrorKind` 自己包含 `null`，
 * 于是「不筛选」（`undefined`）和「只看成功的」（`null`）在 JSON 里
 * **都序列化成 `null`**，跨 IPC 边界后无法区分。
 * 用一个显式的 `'success'` 取代 `null`，这个歧义就不存在了。
 */
export type ErrorKindFilter = Exclude<ErrorKind, null> | 'success';
// 省略      → 不筛选
// 'success' → 只看 errorKind === null 的（成功的请求）
// 其余取值  → 只看该种失败
```

> **`errorKind` 是筛选的正确维度，不要用 `endpoint` 去模拟。**
> `endpoint` 是精确匹配，所以「路径**不属于**这八条模型路由」根本无法表达——
> 而这恰恰是 `notRouted` 唯一的目标用户（满屏 404、想把它们单独拎出来）需要的筛选。
> 在前端对已取回的那一页做客户端过滤是**错的**：总数和分页都会算错，
> 比不提供这个筛选更糟。用 `errorKind: 'notRouted'` 直接查。
> 这个参数对其他每一种错误类型同样有用。

> **`before` 是不透明游标。** 前端**原样回传**上一页返回的 `nextBefore`，
> 首页省略。**不要自己用 `ts` 拼一个出来**，也不要解析它的内容。
> 后端可以随时改变它的内部结构（目前它需要同时编码 `ts` 和 `id`：
> 只按 `ts` 严格小于来翻页，两条纳秒级同时间戳的记录会跨页，第二条会被静默跳过）。
> 把它当成一个不透明字符串，这类边界 bug 就永远不会成为前端的问题。

```ts
export interface BulkImportResult {
  added: string[];              // 新增 key 的 id，供 UI 高亮/滚动定位
  unauthorizedRemoved: number; // 本批 DeepSeek key 因余额接口明确返回 HTTP 401 而删除的数量
  duplicatesInPaste: number;    // 粘贴内容里自身重复（多半是手滑）
  duplicatesExisting: number;   // 池里已经有了（重复导入 key 文件，很正常）
  invalid: Array<{
    line: number;               // 见下方定义，供 UI 在原文本框里标红那一行
    reason: 'badPrefix' | 'tooShort';
  }>;
}
```

DeepSeek 导入会在插入后立即请求 `/user/balance` 校验本批 key。只有该请求明确返回
**HTTP 401** 时，后端才会删除对应的本批新增记录，从 `added` 中移除其 id，并累加
`unauthorizedRemoved`。删除范围必须与本次 `added` 的 id 取交集，绝不能借此删除池中已有
key；OpenRouter 导入也不执行这项剔除。HTTP 429、5xx、网络错误、响应解析错误等都保留
记录和 `creditsError`，供用户稍后重试，不能被当成无效凭据自动删除。

> **安全约束：`invalid` 里绝不回传原始行内容。** 一个「差一点就对」的行往往是被截断或
> 打错的真 key，把它回显进 UI 和日志等于泄漏 key 形态的材料。只回 index 和原因。

**错误约定**：所有 command 失败时 `Err(String)`，前端 `invoke` 会 reject，
错误文案是可直接展示给用户的中文/英文句子，不是 Rust 的 Debug 输出。

> **`keys_probe` 的 `[]` 绝不能被当成「全部」。**
> 用户勾选了零行、点了「探活选中项」，结果探活了全部 500 个 key——这是个
> 真实且难堪的故障。`None` 和 `Some(vec![])` 在 serde 里本来就可区分，
> 所以这不是序列化问题，是**语义**问题：后端不得把空数组「宽容地」理解成全部。
> 需要一个断言「空数组 = 零次探活」的测试。

### 3.2.2 跨序列化边界的表达力陷阱

前端 worktree 在 v3.6 之后主动提出的一类风险，记录在此以免重演：

**TypeScript 类型可能比它序列化后的形式更有表达力。** 一个只存在于进程内的区分，
跨过 IPC 就消失了，而且**不会有任何测试变红**——因为前端能跑的一切都跑在 mock 里，
mock 是 JS，区分在那里是真实存在的。

已知会塌陷的形式：

| 写法 | 塌陷成什么 |
|---|---|
| `undefined` vs `null`（`Option<T>`） | serde 两者都反序列化为 `None` |
| 「字段缺失」vs「字段为 null」 | 同上；`'k' in args` 在 JS 里能区分，过了 JSON 就不能 |

**规则：任何需要「缺失」和「空值」表达不同含义的地方，都必须用一个显式的字面量
取代空值**（如 `ErrorKindFilter` 用 `'success'` 取代 `null`），
让坏状态在类型层面**无法表达**，而不是靠两边约定回避。

### 3.2.0 文案与语言

界面语言由 `Settings.language` 决定，**前后端都要遵守**。

**后端返回的错误文案也要按语言渲染。** §3.2 规定 command 失败返回的是
「可直接展示给用户的句子」——如果那些句子固定是英文，界面就会在**最需要看懂的地方**
中英混杂。翻译发生在 `src-tauri` 的 IPC 边界，不在 `orp-core`：后者是库，
`orp-cli` 的无头模式下英文才是对的。

**什么该翻、什么绝对不能翻：**

| 翻 | 不翻 |
|---|---|
| 界面标签、按钮、提示、错误句子 | `errorKind` / `origin` / `status` 等**判别值** |
| 状态的**显示名**（如 `cooling` → 「冷却中」） | 模型名、endpoint 路径、key 掩码、游标 |

判别值是**数据**不是文案。翻了它，UI 就得靠翻译后的字符串分支——
正是 §3.1 明令禁止的「基于自由文本分支」。

**日期与数字必须跟着语言走**（`toLocaleString(lang)`），
否则中文界面里会出现 `Jul 29, 2026`。

### 3.2.1 key 解析规则（前后端必须逐条一致）

`keys_add_bulk` 的 `raw` 与前端预览用的 `src/lib/keyParser.ts` **必须实现同一套规则**，
否则「提交前预览」和「提交后结果」会互相打脸：

1. 先按 `\n` 切成**物理行**，行号 0-based。**空行也占行号**，不跳过
2. 每行再按 `,` 切成若干段；一行可以有多个 key
3. 每段 `trim()`；丢弃空串（不计入任何计数，也不影响行号）
4. 按 `provider` 验证：
   - `openRouter`：以 `sk-or-v1-` 开头，且其后剩余 **≥ 8 字节**
   - `deepSeek`：以 `sk-` 开头、不得以 `sk-or-v1-` 开头，且 `sk-` 后剩余 **≥ 8 字节**
   - `custom:<slug>`：任意非空且不含控制字符（`U+0000..=U+001F`、`U+007F..=U+009F`）的字符串均有效（兼容本地 Ollama 占位串如 `ollama` 与各中转站自定义 Token 格式）；含控制字符则报 `badPrefix`。不强制要求 `sk-` 前缀或最低 8 字节长度，池内按 `(provider, secret)` 唯一去重（不同自定义池允许保存相同占位 Key）。
   字节数按 UTF-8 计算，非字符数；否则 `badPrefix` / `tooShort`
5. 去重**区分大小写**，逐字节比较
6. 顺序：先判有效性，再判粘贴内重复，最后判池内已存在

> **`line` 是物理行号，不是段序号。** 这两个数在「一行里逗号分隔了多个 key」时就会分岔，
> 而 `line` 的唯一用途是让 UI 在用户正看着的文本框里标红对应的行，所以必须是行号。
> 空行照常占行号——否则丢弃空行后编号会整体前移，标红标到别的行上去，
> 恰好把这个字段存在的意义抵消掉。
> 同一行里有多个无效段时，`invalid` 里允许出现重复的 `line`，UI 把整行标红即可。

前端拿不到明文，**无法在提交前判断「池内已存在」**，只能判 1–4 和粘贴内重复。
这是设计使然，不是缺陷；导入对话框必须如实说明，不得假装能查重。

### 3.3 Events（后端 → 前端，`emit`）

| Event | Payload | 触发时机 |
|---|---|---|
| `server:status` | `ServerStatus` | 启停、端口变更、key 数量变化 |
| `key:updated` | `ApiKey` | 单个 key 状态变化（含流量触发的冷却/拉黑、探活恢复、余额/备注更新） |
| `keys:deleted` | `{ ids: string[] }` | 批量或单个 key 被删除时发出 |
| `keys:import-progress` | `{ runId, provider, phase, completed, total, phaseCompleted, phaseTotal }` | 导入后的余额刷新，以及 OpenRouter 的 Claude 检测逐 key 进度；只含计数，不含 key |
| `keys:task-progress` | `{ runId, kind: 'import' \| 'probe' \| 'credits', provider?: KeyProvider, phase, completed, total, phaseCompleted, phaseTotal, done?: boolean }` | 统一后台任务进度事件（覆盖导入校验、探活与余额刷新）；只含计数，不含 key |
| `request:started` | `RequestStarted` | 上游响应头到达时立刻发 |
| `request:done` | `RequestLog` | 响应体传完（或失败/流中断）时发（Phase 10 正式生效） |
| `settings:updated` | `Settings` | 配置在后端侧发生变化（非前端发起的那次） |
| `pools:changed` | `CustomPool[]` | 自定义池创建、更新、删除或从预设提升后发出，供主窗口与托盘 Popover 同步刷新 |
| `ui:navigate` | `{ screen?: 'dashboard' \| 'keys' \| 'lab' \| 'logs' \| 'usage' \| 'settings'; provider?: KeyProvider; action?: 'consumeClipboard' \| null }` | 由 Menu Bar Popover 触发 `window_open_main` 时定向发往 `main` 窗口，用于跳转、预选 Provider 或通知 Lab 消费剪贴板（不含明文 Key） |

```ts
export interface RequestStarted {
  id: string;        // 与后续 request:done 的 RequestLog.id 相同
  ts: string;
  method: string;
  endpoint: string;
  model: string | null;
  keyId: string | null;
  keyMasked: string | null;
  streamed: boolean;
}
```

> **Phase 10 正式行为**：
> - `request:started` 在上游响应头到达时发出（`latencyMs` 固定为首字/响应头耗时）。
> - 非流式请求在完整读取上游响应体后提取 `usage` 并落库 `RequestLog`、发 `request:done`；读体失败记 `clientStatus = 502, errorKind = 'streamTruncated'`。
> - 流式请求通过零 `tokio::spawn` 的 `UsageTeeStream` 原样透传上游字节，并增量提取未压缩 UTF-8 SSE 帧中的 `promptTokens` / `completionTokens`（OpenAI Chat、OpenAI/DeepSeek Responses、Anthropic Messages）；上游中途报错记 `errorKind = 'streamTruncated'`，流自然结束或客户端中途断开均补发配对 `request:done` 与真实 `totalMs`。

> ### ⚠️ `request:done` 可能没有配对的 `request:started`
>
> `request:started` 只在**上游响应头到达时**才发——因为 `keyId`、`keyMasked`、`streamed`
> 在那之前根本不可知，提前发就只能填假值。
>
> 所以 proxy-origin 失败（如 `noKeys`、`connectFailed`、`badRequest`、`unauthorized`）**只会发
> `request:done`，没有前导的 `started`**。
>
> **前端必须实现「收到 done 但没有对应的进行中行」这条路径**，直接插入一行已完成记录。
> 如果只写了「started 插入 → done 补全」，这些失败会被静默丢弃——而它们恰恰是
> 「你的 key 全废了」「连不上所选上游」这类用户最需要看见的失败。

> **`keys_probe` 期间必须逐个 emit `key:updated`，这是硬性保证不是暗示。**
> 该 command 只在整批探活完成后才 resolve；300 个 key 可能要跑好几分钟。
> 存活、额度（成功时）和 Claude 结果分别到达时都可以 emit；没有逐个进度，前端就只能
> 挂一个几分钟的不透明转圈，这是不可接受的体验。

---

### 3.4 Endpoint Lab（接口验真工作台）IPC 契约（Phase 1 + Phase 2）

Endpoint Lab 用于零摩擦粘贴并检测任意临时 AI 接口（OpenAI Chat / OpenAI Responses /
Anthropic Messages / Google Gemini Native 及 New API 等中转站）。全部外网请求与剪贴板读写
在 Rust 侧执行，遵守 §3.1 凭证隔离与 §3.2.2 显式判别规则。

#### 3.4.1 共享类型

Rust 侧在 `crates/orp-core/src/tester/mod.rs`，所有类型均使用
`#[derive(Serialize, Deserialize)]` + `#[serde(rename_all = "camelCase")]`。
TS 侧在 `src/lib/ipc/types.ts` 手写镜像，字段名和字面量值必须与下方逐字一致。

> **Rust `serde` 命名陷阱提醒**：
> 1. `ProtocolKind` 的 JSON 线格式为 `'openaiChat'` / `'openaiResponses'`（不是 `'openAiChat'`）。
>    Rust 枚举变体请命名为 `OpenaiChat` / `OpenaiResponses` 或显式标注 `#[serde(rename = "openaiChat")]`。
> 2. 内部标记联合 `EndpointAuth` 和 `ChatStreamEvent` 使用 `#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]`，
>    确保变体内字段（`apiKey`、`presetId`、`ttftMs`、`totalMs`、`inputTokens`、`outputTokens`、`tokensPerSec`、`returnedModel`、`errorCategory`、`httpStatus`）
>    一律序列化为 `camelCase`。

```ts
export type ProtocolKind =
  | 'openaiChat'
  | 'openaiResponses'
  | 'anthropicMessages'
  | 'geminiNative';

/**
 * 显式 Tagged Union（§3.2.2）：避免 `apiKey?: string | null` 跨越 IPC 后的语义塌陷，
 * 同时原生支持无鉴权的本机服务（Ollama / LM Studio / vLLM）。
 */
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
  | 'verified'
  | 'partial'
  | 'unsupported'
  | 'untested';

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
  /** 以下为脱敏后的真实 HTTP 请求与响应抓包（上限 64 KiB，严禁含明文 Key；旧历史记录为可选/空）。 */
  requestUrl?: string | null;
  requestHeaders?: Record<string, string>;
  requestBody?: string | null;
  responseBody?: string | null;
}

/** 严禁包含明文 apiKey，仅暴露脱敏值 keyMasked（§3.1）。 */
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

/** 历史测活记录，永不持久化或回传明文 apiKey（§3.1）。 */
export interface ProbeRunSummary {
  id: string;
  presetId: string | null;
  host: string;
  baseUrl: string;
  protocol: ProtocolKind;
  vendorHint: string | null;
  keyMasked: string | null;
  modelsTotal: number;
  modelsPassed: number;
  modelsFailed: number;
  summaryJson: string;
  /** 记录完成（入库）时间。 */
  createdAt: string;
  // —— Migration v11（详细验真历史）新增；v11 之前的旧记录为 null / false / [] 且 hasDetails = false ——
  profile: ProbeProfile | null;
  customPrompt: string | null; // 仅 profile === 'custom' 时记录
  language: string | null;
  concurrency: number | null; // 钳制后的实际并发
  activeCapabilities: CapabilityKey[];
  rawUrlMode: boolean;
  startedAt: string | null;
  durationMs: number | null;
  cancelled: boolean; // 任一模型结果为 errorCategory === 'cancelled'
  modelsMismatch: number; // modelMismatch === true 的模型数
  pinned: boolean; // 星标记录不参与自动清理
  hasDetails: boolean; // 是否保存了完整的逐模型结果
}

/** 单次验真的完整记录：逐模型 ProbeModelResult 原样保存（回复全文、实际返回模型、能力微探针、脱敏响应头）。 */
export interface ProbeRunDetail {
  run: ProbeRunSummary;
  results: ProbeModelResult[]; // 旧记录回退为 summaryJson 中的精简字段
  balance: BalanceSnapshot | null; // 测试开始时 Lab 显示的余额
}

export type ProbeHistoryOutcome = 'all' | 'allPassed' | 'hasFailed' | 'hasMismatch';

export interface ProbeHistoryQuery {
  search?: string | null; // 匹配 host / baseUrl / vendorHint / keyMasked / 任一模型 ID（LIKE 通配符按字面量处理）
  outcome?: ProbeHistoryOutcome;
  protocol?: ProtocolKind | null;
  since?: string | null; // RFC 3339，仅返回 createdAt >= since
  pinnedOnly?: boolean;
  limit?: number | null; // 默认 50，钳制 1..=500
  offset?: number | null;
}

export interface ProbeHistoryPage {
  items: ProbeRunSummary[]; // createdAt DESC
  total: number; // 符合筛选的总记录数
  stats: {
    runs: number;
    modelsTotal: number;
    modelsPassed: number;
    modelsFailed: number;
    modelsMismatch: number;
  }; // 针对整个筛选集合（而非当前页）
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** Tauri v2 `Channel<ChatStreamEvent>` 推送的流式试聊增量事件（按 `kind` 判别）。 */
export type ChatStreamEvent =
  | { kind: 'delta'; text: string; reasoning: string | null; ttftMs: number | null }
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
```

#### 3.4.2 Commands

所有带参数的 `tester_*` 命令统一使用顶层 `input` 参数包装（Tauri `invoke('tester_*', { input })`；
`tester_chat_stream` 为 `invoke('tester_chat_stream', { input, onEvent })`，对应 Rust 侧
`input: ...` 与 `on_event: Channel<ChatStreamEvent>`）。无参命令不传 payload。

| Command | 入参（Tauri invoke 参数） | 返回 |
|---|---|---|
| `tester_parse_input` | `input: { text: string }` | `ParsedEndpointInput` |
| `tester_detect_endpoint` | `input: { baseUrl: string; rawUrlMode: boolean; auth: EndpointAuth; protocolHint: ProtocolKind \| null; vendorHint: string \| null; candidateModels: string[] }` | `DetectedEndpoint` |
| `tester_probe_models` | `input: { baseUrl: string; rawUrlMode: boolean; auth: EndpointAuth; protocol: ProtocolKind; models: string[]; profile: ProbeProfile; customPrompt: string \| null; concurrency: number; language: 'zh-CN' \| 'en'; activeCapabilities: CapabilityKey[]; presetId: string \| null; vendorHint: string \| null; saveHistory: boolean; balance?: BalanceSnapshot \| null; runId?: string }` | `{ runId: string; results: ProbeModelResult[]; historyId: string \| null }` |
| `tester_cancel_probe` | `input: { runId: string }` | `{ cancelled: boolean }` |
| `tester_chat_stream` | `input: { baseUrl: string; rawUrlMode: boolean; auth: EndpointAuth; protocol: ProtocolKind; model: string; messages: ChatMessage[]; temperature: number \| null; maxTokens: number \| null; enableReasoning: boolean; reasoningEffort?: 'off' \| 'none' \| 'minimal' \| 'low' \| 'medium' \| 'high' \| 'xhigh' \| null }`, `onEvent: Channel<ChatStreamEvent>` | `{ runId: string }` |
| `tester_peek_clipboard` | —（Rust 本地 `arboard` 嗅探；**绝不**返回剪贴板原文或明文 Key） | `{ detected: boolean; host: string \| null; keyCount: number; vendorHint: string \| null; protocolHint: ProtocolKind \| null }` |
| `tester_consume_clipboard` | —（仅在用户主动点击横幅或快捷键后调用） | `ParsedEndpointInput \| null` |
| `tester_copy_report` | `input: { reportMasked: string; reportTemplateWithKeyPlaceholder: string \| null; includeFullKey: boolean; auth: EndpointAuth }` | `{ ok: true }` |
| `tester_presets_list` | — | `EndpointPresetSummary[]` |
| `tester_presets_save` | `input: { id: string \| null; label: string; baseUrl: string; rawUrlMode: boolean; protocolHint: ProtocolKind \| null; vendorHint: string \| null; auth: EndpointAuth }` | `EndpointPresetSummary` |
| `tester_presets_delete` | `input: { id: string }` | `{ ok: true }` |
| `tester_history_list` | `input: { limit: number \| null }` | `ProbeRunSummary[]` |
| `tester_history_delete` | `input: { id: string }` | `{ ok: true }` |
| `tester_history_query` | `input: ProbeHistoryQuery` | `ProbeHistoryPage` |
| `tester_history_get` | `input: { id: string }` | `ProbeRunDetail \| null` |
| `tester_history_set_pinned` | `input: { id: string; pinned: boolean }` | `{ ok: boolean }`（记录不存在时 `ok: false`） |
| `tester_history_clear` | `input: { includePinned: boolean }` | `{ deleted: number }` |

**关键命令语义约束**：

1. **`tester_peek_clipboard` 隐私边界**：通过 Rust `arboard` 在 `spawn_blocking` 中读取并解析剪贴板，
   仅返回脱敏摘要 `{ detected, host, keyCount, vendorHint, protocolHint }`，不发任何网络请求，
   不返回剪贴板原文或任何 Key 字符。当解析出有效 `baseUrl`（含步骤 4b 由高置信度专属前缀 Key 自动推断的官方端点）
   且（`apiKeys.length > 0` 或本机地址）时 `detected` 才为 `true`。通用模糊前缀 `sk-...` 且无 URL 时
   `baseUrl` 保持为 `null`，不盲猜目标服务器。
2. **`tester_copy_report` 凭证隔离**：当 `includeFullKey === false` 时直接将 `reportMasked` 写入系统剪贴板；
   当 `includeFullKey === true` 且 `reportTemplateWithKeyPlaceholder` 非空时，在 Rust 侧按 `auth` 解析密钥
   （若为 `{ kind: 'preset', presetId }` 则直接查 SQLite 取出密文，永不跨 IPC 回传前端），将模板中的
   `{{API_KEY}}` 替换后写入 `arboard`；若 `auth.kind === 'none'` 则回退写入 `reportMasked`。
3. **`tester_presets_save` 更新保留密钥**：当 `id !== null`（更新已有预设）且 `auth.kind === 'preset'` 时，
   保留数据库里已存储的原 API Key 不覆盖；传入 `{ kind: 'ephemeral', apiKey }` 替换为新 Key；
   传入 `{ kind: 'none' }` 清空已存 Key（`hasKey: false, keyMasked: null`）。
4. **`tester_probe_models` 并发与中止**：`concurrency` 由后端钳制到 `1..=8`（推荐默认 `3`）。
   运行期间遇到 `≥ 2` 次 HTTP `429` 自动降并发至 `1` 并尊重 `Retry-After`（上限 5s）。
   调用 `tester_cancel_probe` 后须立即触发 `watch` 通道中断在途请求并返回 `{ cancelled: true }`；
   已结束或不存在的 `runId` 返回 `{ cancelled: false }`。
   **客户端 `runId`（可选）**：前端可传入 `runId`（推荐 `crypto.randomUUID()`），后端在其非空、长度 `≤ 64`
   且仅含 `[A-Za-z0-9-]` 时直接采用，否则自行生成。这样 UI 从第一条 `tester:probe-progress` 起即可按
   `runId` 严格过滤事件，并可在命令返回前发起取消；返回值中的 `runId` 始终为实际使用的 id。
5. **`tester_detect_endpoint` 零 Token 消耗**：只执行协议发现、`/models` 拉取与可选只读余额探测，
   不得自动触发任何计费对话/补全请求。
6. **验真历史（Migration v11 + v14）**：`saveHistory: true` 时，一次 `tester_probe_models` 在同一事务内写入一行
   `probe_runs`（运行参数、耗时、计数、余额快照 `balance_json` 及 v14 新增的本地 `api_key`）与每个模型一行
   `probe_run_models`（`result_json` 为完整 `ProbeModelResult`，`ON DELETE CASCADE`）。明文 Key 仅存于本地
   0600 SQLite，**绝不**跨 IPC 回传前端（摘要仅暴露 `keyMasked` 与 `hasKey`），由 Rust 侧按
   `EndpointAuth::HistoryRun` 并校验同 Host 后解析使用；`errorDetail` 与响应头沿用探针层已脱敏的内容。
   每次写入后保留最新 1000 条未星标记录，其余删除；星标记录只能由用户删除或
   `tester_history_clear({ includePinned: true })` 清除。
   从历史「在工作台复测」时，若记录已保存 Key（`hasKey === true`）则通过 `{ kind: 'historyRun', runId }` 直接复测；
   仅对无已存 Key 的旧版本记录回退提示用户重新粘贴 Key。

#### 3.4.3 Events 与 Streaming Channel

| 通道类型 | 名称 | Payload | 触发时机 |
|---|---|---|---|
| Event (`emit`) | `tester:probe-progress` | `{ runId: string; modelId: string; phase: 'running' \| 'done'; completed: number; total: number; result: ProbeModelResult \| null }` | `tester_probe_models` 每个模型开始探测（`phase: 'running', result: null`）与完成/失败/取消（`phase: 'done', result: ProbeModelResult`）时发出 |
| Event (`emit`) | `ui:navigate`（扩展） | `{ screen?: 'dashboard' \| 'keys' \| 'lab' \| 'logs' \| 'usage' \| 'settings'; provider?: KeyProvider; action?: 'consumeClipboard' \| null }` | 由 Menu Bar Popover 调用 `window_open_main` 定向发往 `main` 窗口；当 `screen === 'lab'` 且 `action === 'consumeClipboard'` 时，Lab 主动调用 `tester_consume_clipboard`（事件本身严禁携带明文 Key） |
| Tauri `Channel` | `tester_chat_stream` 的 `onEvent` | `ChatStreamEvent` | 流式试聊期间高频增量推送 `delta`、最终 `done` 或 `error`，避免向 Popover 窗口广播高频事件 |

#### 3.4.4 安全、网络与 Smart Input Parser 共享规则

- **独立 `tester_http` 客户端**：禁止复用代理 `proxy_http` 或 `probe_http`。
  `connect_timeout = 10s`，`read_timeout = 15s`（单探针总上限 `30s`），强制 `Accept-Encoding: identity`
  与 `Cache-Control: no-store`。重定向策略仅允许**同主机且不发生 `https → http` 降级**的最多 2 次跳转，
  跨主机重定向必须拦截并归类为 `redirectBlocked`（防止 API Key 随 302 泄露）。
  响应体上限：模型目录 `8 MiB`、错误正文 `64 KiB`、单次流缓冲 `1 MiB`。
- **内网地址放行与协议限制**：允许 `http://` / `https://` 访问 `127.0.0.1`、`localhost`、`[::1]` 及
  RFC1918 局域网地址（支持本机 Ollama / LM Studio / vLLM / Keypool 代理）；拒绝其他任意非 `http(s)` scheme。
- **日志脱敏**：内存中密钥统一用 `SecretString` 封装（`Debug` 恒输出 `[REDACTED]`）。
  Gemini 优先使用 `x-goog-api-key` 请求头；仅当老旧中转 401/403 回退 `?key=` 时，任何 URL 在写入
  `tracing` 日志、`errorDetail` 或 `endpointUrl` / `responseHeaders` 前必须剥离查询参数。
- **Smart Input Parser 共享规则（黄金测试集：`fixtures/tester_parser_fixtures.json`）**：
  Rust (`crates/orp-core/src/tester/parser.rs`) 与 TypeScript (`src/lib/tester/parser.ts`) 必须严格
  遵守以下顺序规则并通过 `fixtures/tester_parser_fixtures.json` 全部用例：
  1. **预处理**：移除不可见零宽字符（`\u200B`、`\u200C`、`\u200D`、`\uFEFF`、`\u2060`）；将 `\r\n`/`\r` 统一为 `\n`；
     丢弃以 ```` ``` ```` 开头的 Markdown 代码块围栏行；将全角冒号 `：` 转为 `:`。
  2. **换行断裂 Key 拼接**：若某行以 `sk-` / `sk-ant-` / `sk-proj-` / `sk-svcacct-` / `sk-or-v1-` / `AIza` / `gsk_` / `xai-` / `nvapi-` / `hf_`（及其后若干合法 Key 字符）
     结尾（可带 `key:` / `api_key:` / `密钥:` 等标签前缀），且下一非空行是单个连续 `[A-Za-z0-9._-]{8,}` token
     （不含 `:` 且不以 `http://`/`https://` 开头），则直接无分隔拼接还原完整 Key。
  3. **多 Key 提取与去重**：从 `Authorization: Bearer <k>`、`x-api-key: <k>`、`x-goog-api-key: <k>`、
     `.env` 的 `*_API_KEY=<k>` 以及独立边界上的 `sk-[A-Za-z0-9._-]{12,}` / `AIza[A-Za-z0-9_-]{20,}` /
     `gsk_[A-Za-z0-9]{16,}` / `xai-[A-Za-z0-9_-]{16,}` / `nvapi-[A-Za-z0-9_-]{16,}` / `hf_[A-Za-z0-9]{16,}` 提取，
     剥离外层引号与尾部标点，忽略空串与占位符，区分大小写按首次出现顺序去重。
  4. **URL 提取与标准化**：提取首个 `https?://` URL 并剔除尾部中英文标点。
     若以 `#` 结尾则设 `rawUrlMode = true` 并仅移除末尾 `#`（保留原路径与后缀）；
     否则 `rawUrlMode = false`，移除 `?query` / `#fragment`，按顺序剥离已知端点后缀并产出 `protocolHint`：
     - `/chat/completions` → 剥离该段（保留 `/v1`），`protocolHint = 'openaiChat'`
     - `/responses` → 剥离该段（保留 `/v1`），`protocolHint = 'openaiResponses'`
     - `/v1/messages` 或 `/messages` → 剥离该段，`protocolHint = 'anthropicMessages'`
     - `/v1beta/models/<id>(?::(?:generateContent|streamGenerateContent))?` 或 `/v1/models/<id>:(?:generateContent|streamGenerateContent)` → 剥离从 `/v1beta/models`（或 `/v1/models`）起的整段，`protocolHint = 'geminiNative'`，并把 `<id>` 加入 `candidateModels`
     - `/v1beta/models` → 剥离该段，`protocolHint = 'geminiNative'`
     - `/models` → 剥离该段（保留 `/v1`）
     最后移除末尾多余的 `/`。
     **4b. 高置信度专属前缀 Key 默认官方端点推断**（仅当未提取到任何 URL 且 `apiKeys` 非空时）：
     按首个 Key 的专属前缀自动补全官方 `baseUrl`、`vendorHint` 与 `protocolHint`：
     - `sk-ant-` → `https://api.anthropic.com` (`"Anthropic"`, `'anthropicMessages'`)
     - `AIza` → `https://generativelanguage.googleapis.com` (`"Google Gemini"`, `'geminiNative'`)
     - `sk-or-v1-` → `https://openrouter.ai/api/v1` (`"OpenRouter"`, `'openaiChat'`)
     - `sk-proj-` / `sk-svcacct-` → `https://api.openai.com/v1` (`"OpenAI"`, `'openaiChat'`)
     - `gsk_` → `https://api.groq.com/openai/v1` (`"Groq"`, `'openaiChat'`)
     - `xai-` → `https://api.x.ai/v1` (`"xAI (Grok)"`, `'openaiChat'`)
     - `nvapi-` → `https://integrate.api.nvidia.com/v1` (`"NVIDIA NIM"`, `'openaiChat'`)
     - `hf_` → `https://router.huggingface.co/v1` (`"Hugging Face"`, `'openaiChat'`)
     通用模糊前缀 `sk-...` 不做自动 URL 补全（`baseUrl = null`），由 UI 引导用户 1-Click 选定供应商。
  5. **协议提示回退**（仅当步骤 4 未确定 `protocolHint` 时）：
     `x-api-key` / `ANTHROPIC_*` / `sk-ant-` / `api.anthropic.com` → `'anthropicMessages'`；
     `x-goog-api-key` / `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `AIza` / `generativelanguage.googleapis.com` → `'geminiNative'`；
     `OPENAI_BASE_URL` / `OPENAI_API_KEY` → `'openaiChat'`；其余为 `null`。
  6. **供应商提示 (`vendorHint`)**：优先匹配显式标签行
     `^\s*(?:供应商|提供商|渠道|平台|vendor|provider)\s*:\s*(.+)$`（大小写不敏感）；
     否则按主机名推断常见官方/本机服务（OpenRouter、DeepSeek、OpenAI、Anthropic、Google Gemini、
     xAI (Grok)、Groq、NVIDIA NIM、SiliconFlow、Qwen (DashScope)、Mistral、Hugging Face、
     Moonshot (Kimi)、Zhipu (GLM)、Ollama、LM Studio）；否则为 `null`。
  7. **候选模型 (`candidateModels`)**：按出现顺序提取并去重：步骤 4 捕获的 Gemini `<id>`、
     JSON `"model": "..."`、`(OPENAI_|ANTHROPIC_|GEMINI_)?MODEL[:=]...`、
     以 `✅`/`❌`/`-`/`*`/`•` 开头的模型行（token 含 `-`/`/`/`.`/`:` 之一）、
     以及 `^\s*\d+[.)、]\s*<token>` 编号列表行；排除 URL 与 API Key token。

---

## 4. Worktree 分工与边界

| Worktree | 分支 | 拥有 | 禁止碰 |
|---|---|---|---|
| `../keypool-backend` | `feat/backend` | `crates/**`、`.env.example` | `src/**`、`package.json`、根 `Cargo.toml` |
| `../keypool-frontend` | `feat/frontend` | `src/**`、`index.html`、`vite.config.ts`、`tailwind.config.*`、`package.json`、`components.json` | `crates/**`、`Cargo.toml` |
| 主干 `main` | — | `CONTRACT.md`、`README.md`、`Cargo.toml`、`.gitignore` | — |

两边文件集**零重叠**，合并时不应产生冲突。若发现需要跨界修改，先回主干改契约。
