# Keypool

一个跑在 macOS 上的 **OpenRouter + DeepSeek 双 Key 池路由器**。把
`sk-or-v1-...` 或 DeepSeek `sk-...` Key 导入各自的池，本地起一个
`127.0.0.1:3100`，轮询用 Key、失败自动跳过、限流自动冷却、到期自动探活恢复。
两个池按明确的 URL 前缀隔离，不会根据模型名猜供应商，也不会跨池借 Key。

Keypool 会定时刷新余额。OpenRouter 保存 USD 的总额、已用和余额；DeepSeek 官方接口
只提供当前可用余额，因此界面如实保留总额/已用为空，并显示接口返回的币种。
DeepSeek 批量导入后会立即校验余额；本批中明确返回 HTTP 401 的无效 Key 会自动剔除，
Toast 显示剔除数量。限流、网络错误和其他刷新失败仍保留，供稍后重试。
密钥页会汇总整个 Provider 池的非负余额：OpenRouter 保持 USD；DeepSeek 按固定
`1 USD = 7.20 CNY` 把 USD 换算后与 CNY 相加，并使用人民币符号显示。
勾选多个 Key 后可以批量复制，按当前表格顺序每行写入一个完整 Key；明文由
Rust 后端直接写入系统剪贴板，不返回前端。
OpenRouter Key 还会独立显示所选 Claude 模型是否可用；DeepSeek 直连 Key 不执行这项
付费探测。Claude 请求只进入检测通过且余额大于 $5 的 OpenRouter Key，并优先调度
余额最高者；余额相同才按 LRU 轮转。

同时服务 OpenAI 与 Anthropic 两种客户端，**不做协议转换**：

| Key 池 | 客户端 | 代理路径 |
|---|---|---|
| OpenRouter | OpenAI 格式工具 | `POST /v1/chat/completions` |
| OpenRouter | OpenAI Responses / OpenResponses 格式工具 | `POST /v1/responses` |
| OpenRouter | Claude Code | `POST /v1/messages` |
| OpenRouter | 模型列表 | `GET /v1/models` |
| DeepSeek | OpenAI 格式工具 | `POST /deepseek/v1/chat/completions` |
| DeepSeek | OpenAI Responses 格式工具 | `POST /deepseek/v1/responses` |
| DeepSeek | Claude Code / Anthropic 格式 | `POST /deepseek/v1/messages` |
| DeepSeek | 模型列表 | `GET /deepseek/v1/models` |

技术栈：**Tauri 2 + React + TypeScript + Rust (axum)**，模型品牌图标使用
**LobeHub Icons**。

---

## 状态

Phase 0–8 完成，并已加入 Provider 隔离的 DeepSeek Key 池。

已验证（对着真实 OpenRouter，不是 mock）：原有 OpenRouter Chat Completions、Messages、
Models 三条路由、SSE 真流式、鉴权头剥离与注入、LRU 轮询、状态码判定、冷却与探活恢复、
SQLite 持久化、路由未命中落日志、桌面壳自动拉起代理。

`/v1/responses` 已按 OpenRouter 官方 Beta 文档实现，并通过本地模拟上游验证非流式转发、
SSE 真流式、鉴权注入和日志；本次未使用真实 Key 发起可能计费的线上调用。

DeepSeek 四条路由、池隔离、Bearer / `x-api-key` 注入、探活及余额解析已用本地模拟上游
做集成测试。其中 `/deepseek/v1/responses` 会透明映射到官方 `/responses`，当前仅支持
`deepseek-v4-flash`；仓库不含真实 DeepSeek 凭据，因此未声称做过真实账号调用。

未做，按既有裁决推迟：

- **`streamTruncated` 检测**（Phase 10）——需要把日志时机从「响应头」挪到「流结束」，
  这和 token 统计是同一次重构，做两遍是最差的选项
- **token / 成本统计**（Phase 10）——`prompt_tokens` / `completion_tokens` 列存在但为
  NULL，所以 Usage 界面的请求数和错误率是真的，token 数诚实地为 0
- 自动更新、公证签名

安全与健壮性收尾（已完成）：

- 浏览器来源门（非白名单 `Origin` → 403）与生产构建严格 CSP
- `orp.sqlite` / 数据目录权限加固（0600 / 0700）
- 请求日志保留策略（30 天 / 20 万行，启动与每日清理）
- `logs_list` / `usage_summary` 走独立只读连接，不再阻塞代理写路径
- 优雅停机 30 秒超时兜底；`launchAtLogin` 已接入 macOS LaunchAgent；GitHub Actions CI

完整阶段表和前后端接口契约见 `CONTRACT.md`。**改接口先改那份文件。**

---

## 跑起来

### 桌面 app

```bash
pnpm install
pnpm app          # tauri dev：热重载前端 + Rust
pnpm app:build    # 产出 .app / .dmg（根目录会多一份 Keypool_*.dmg）
```

当前未做 Apple 公证。通过 QQ / 微信 / 浏览器下载的 dmg 在打开时可能被
Gatekeeper 报「已损坏」。`pnpm app:build` 会在 dmg 里附带
`安装说明.txt`（源文件在 `packaging/安装说明.txt`），核心是：

```bash
xattr -cr /Applications/Keypool.app
```

首次启动会在 `~/Library/Application Support/com.kyx.keypool/` 建
`orp.sqlite`（key 池 + 请求日志）和 `settings.json`。

关窗口不退出，只是隐藏——这是个代理，不该因为有人整理桌面就掐断正在传输的请求。
退出在托盘菜单里，而且会先优雅停机，让在途请求跑完（那些 token 你已经付过钱了）。

### 无头模式（不需要 GUI）

**这条路径是这个项目能被造出来的原因**，不是附属品：`orp-core` 零 Tauri 依赖，
所以整个代理可以用 `cargo run` + `curl` 在几秒内验证一次改动。

```bash
cargo run -p orp-cli -- --db ~/orp.sqlite --import-keys ~/openrouter-keys.txt
cargo run -p orp-cli -- --db ~/orp.sqlite --provider deepseek \
  --import-keys ~/deepseek-keys.txt
cargo run -p orp-cli -- --db ~/orp.sqlite                           # 起服务
curl -s localhost:3100/health | jq
```

环境变量：`ORP_PORT`、`ORP_UPSTREAM_BASE`、`ORP_DEEPSEEK_UPSTREAM_BASE`、`ORP_DB`、
`ORP_LOG`（如 `ORP_LOG=debug`）。

### 接客户端

```bash
export KEYPOOL_PROXY_API_KEY="设置页中保存的代理访问密钥"

# OpenRouter · Claude Code
export ANTHROPIC_BASE_URL="http://127.0.0.1:3100"
export ANTHROPIC_AUTH_TOKEN="$KEYPOOL_PROXY_API_KEY"
export ANTHROPIC_API_KEY=""           # 必须显式设空，否则会去连 Anthropic 官方

# OpenRouter · OpenAI 格式工具
export OPENAI_BASE_URL="http://127.0.0.1:3100/v1"
export OPENAI_API_KEY="$KEYPOOL_PROXY_API_KEY"

# DeepSeek · Claude Code
export ANTHROPIC_BASE_URL="http://127.0.0.1:3100/deepseek"
export ANTHROPIC_AUTH_TOKEN="$KEYPOOL_PROXY_API_KEY"
export ANTHROPIC_API_KEY=""

# DeepSeek · OpenAI 格式工具
export OPENAI_BASE_URL="http://127.0.0.1:3100/deepseek/v1"
export OPENAI_API_KEY="$KEYPOOL_PROXY_API_KEY"
```

代理访问密钥在「设置」中配置，“安全生成”会创建 `sk-kp-...` 格式的密钥。留空时
保持免鉴权；客户端若强制要求填写，可使用 `dummy`。配置密钥后，模型接口支持
`Authorization: Bearer`、`x-api-key` 和 `api-key` 三种常见传法，错误密钥会收到
`401`。

> 配错 base URL 是这个代理最常见的用户错误（`/api` 和 `/api/v1` 容易混）。
> 配错的结果是一串 404/405，而**这些请求会照常落进日志**——所以界面显示的是
> 「有流量，全被打回」，不是「没有流量」。这两个结论把人引向相反的排查方向。

---

## 开发

```bash
cargo test --workspace
cargo clippy --all-targets -- -D warnings
cargo fmt --check
pnpm test
pnpm typecheck && pnpm build
```

前端在浏览器里也能完整开发，不需要 Tauri：`src/lib/ipc/` 下 `index.ts` 按
`window.__TAURI_INTERNALS__` 是否存在，自动在 `real.ts` 和 `mock.ts` 之间选。

```bash
pnpm dev
open "http://localhost:1420/?keys=500&logs=2000"   # 500 key 的虚拟化压力
open "http://localhost:1420/?streamMs=6000"        # 预览 Phase 10 的进行中状态
open "http://localhost:1420/?misrouted=1"          # base URL 配错的场景
```

---

## 安全

- 只监听 `127.0.0.1`，并支持设置可选的代理访问密钥。密钥为空时地址本身仍是安全边界；
  即使配置了密钥，也不要在没有额外网络边界控制的情况下改成 `0.0.0.0`。
- **浏览器来源门**：回环地址挡不住浏览器——任意网页都能 `fetch` 本机地址而不触发
  CORS 预检。因此带 `Origin` 头的请求只放行 Keypool 自己的 WebView 和 Vite 开发
  服务器，其余一律 `403`（`errorKind: 'originBlocked'`），在动用任何 key 之前拒绝。
  原生客户端（curl、Claude Code、各 SDK）不发 `Origin`，不受影响。
- 生产构建带严格 CSP（`script-src 'self'` 等，见 `src-tauri/tauri.production.conf.json`），
  由 `pnpm app:build` 通过 `tauri build --config` 合并。
- `settings.json` 含代理访问密钥时在 macOS/Unix 上以 `0600` 权限保存；
  `orp.sqlite`（含明文 key）同样 `0600`，数据目录 `0700`。
- 请求日志有保留策略：超过 30 天或超过 20 万行的记录会在启动时与每日后台任务中清理。
- 不跟随重定向：跟随会把注入的 `Authorization` 发到一个我们没选择的主机。
- key 明文只存在于 SQLite 和内存中，**永不跨 IPC 边界**，前端只拿得到 `keyMasked`。
  批量导入的失败行只回传**行号和原因，绝不回传行内容**——一个「差一点就对」的行
  往往是被截断的真 key。
- `.gitignore` 已屏蔽 `.env` / `*.key` / `keys.txt` / `*.sqlite`。
