# Keypool

<p align="center">
  <strong>面向 macOS 的 AI 接口验真、密钥池与本地代理工作台</strong><br/>
  多协议接口验真与实时试聊 · OpenRouter &amp; DeepSeek 双池隔离轮询 · 故障转移与探活恢复 · 零改写流式透传
</p>

<p align="center">
  <img alt="Platform" src="https://img.shields.io/badge/macOS-13.0%2B%20(Universal)-000000?logo=apple&logoColor=white" />
  <img alt="Tauri" src="https://img.shields.io/badge/Tauri-2.x-24C8D8?logo=tauri&logoColor=white" />
  <img alt="Rust" src="https://img.shields.io/badge/Rust-1.88%2B-DEA584?logo=rust&logoColor=white" />
  <img alt="React" src="https://img.shields.io/badge/React-18%20%2B%20TypeScript-61DAFB?logo=react&logoColor=black" />
  <img alt="License" src="https://img.shields.io/badge/License-MIT-green" />
</p>

---

## 简介

**Keypool** 是一个同时提供 **macOS 原生桌面工作台** 与 **无头 CLI 工具（`orp-cli`）** 的本地 **AI 接口验真、密钥池与本地代理工作台**。

它一方面内置 **Endpoint Lab（接口验真工作台）** 与 `orp test` 命令行测活工具，支持零摩擦粘贴任意第三方中转站（如 New API）、官方接口或本机模型服务（Ollama / LM Studio / vLLM），自动识别协议与可用模型、并发测活并流式试聊；另一方面在本机回环地址（默认 `127.0.0.1:3100`）提供统一的 OpenAI 与 Anthropic 代理入口，将你导入的多组 **OpenRouter（`sk-or-v1-...`）** 与 **DeepSeek（`sk-...`）** Key 纳入独立管理的资源池，自动完成请求调度、异常重试、限流冷却、后台探活恢复、额度刷新以及流式 Token 统计——同时坚持**零协议转换、零请求体改写、明文 Key 永不出后端**的工程原则。

---

## 核心特性

### 1. Endpoint Lab（AI 接口验真工作台）
- **零摩擦智能粘贴与剪贴板嗅探**：直接粘贴群聊消息、`.env`、`curl` 或断裂换行的 URL/Key，自动解析 Base URL、多组 Key、供应商与候选模型；菜单栏 Popover 与 Lab 页仅在 Rust 侧脱敏嗅探剪贴板摘要（`host` / Key 数量），绝不提前暴露明文。
- **四协议零 Token 发现**：原生覆盖 **OpenAI Chat**、**OpenAI Responses**、**Anthropic Messages** 与 **Google Gemini Native**，一键完成协议探测、`/models` 目录拉取、Tier-1 能力推断与只读余额查询，不触发计费生成请求。
- **可控并发测活、能力探针与流式试聊**：支持有界并发（`1..=8`，遇 `429` 自动降并发并遵守 `Retry-After`）、随时中止（`watch` 通道秒断）、TTFT / TPS / 假模型与复读检测、Tier-2 主动能力验证（Vision / Tools / Reasoning / Structured Output）以及基于 Tauri Channel 的多轮流式试聊。
- **预设、历史与安全报告导出**：SQLite 本地持久化端点预设与测活历史（历史表绝不存明文 Key）；支持一键复制 Telegram / Markdown 测活报告，如需包含完整 Key 由 Rust 侧直接替换写入系统剪贴板。
- **验真历史（侧边栏独立页面）**：每次测活完整记录测试参数（探针模式、协议、并发、能力实测项、自定义提示词、测试时余额）与每个模型的回复全文、实际返回模型、假模型/复读标记、能力微探针结果与脱敏响应头；支持按地址/Key/模型 ID 搜索、时间/结果/协议/星标筛选、汇总通过率与假模型告警，一键在工作台按原参数复测，或复制 Telegram / Markdown 报告与完整 JSON。星标记录永久保留，其余自动保留最近 1000 条。

### 2. 严格隔离的双 Provider 池与透明转发
- **路径显式隔离**：`/v1/*` 严格路由至 OpenRouter 池，`/deepseek/v1/*` 严格路由至 DeepSeek 池；绝不根据模型名猜测上游，绝不跨池借用 Key。
- **双协议零改写透传**：同时服务 OpenAI（Chat Completions / Responses）与 Anthropic（Messages / Claude Code）客户端，原样转发请求体与 SSE 流式事件，不修改任何语义字段。

### 3. 智能调度、容灾重试与自动探活
- **高并发内存调度**：采用写穿透内存 Key 池（`InMemoryKeyPool`）与 LRU 轮询，结合独立只读连接服务日志查询，避免统计读取阻塞代理写路径。
- **状态机自愈**：自动识别上游错误并按策略处理——临时故障/限流自动跳过重试并进入指数退避冷却，到期自动探活回池；余额耗尽或吊销（401 / 402）精准标记为不可用。
- **Claude 专属优选策略**：支持对 OpenRouter Key 独立探测指定 Claude 模型可用性（DeepSeek 直连池跳过该付费探测）；Claude 请求仅分发给探测通过且余额大于 $5 的 OpenRouter Key，按余额降序优先调度，余额相同时再按 LRU 轮转。

### 4. 全链路流式观测与 Token 统计
- **零额外任务流式旁路**：通过 `UsageTeeStream` 在透传上游原始字节的同时增量解析未压缩 SSE 帧，实时提取 OpenAI Chat、OpenAI/DeepSeek Responses 与 Anthropic Messages 的 `prompt_tokens` / `completion_tokens`。
- **完整生命周期日志**：区分首字/响应头延迟（`latencyMs`）与端到端总耗时（`totalMs`），精准捕获上游断流（`streamTruncated`）与客户端取消状态，连同路由配置错误（`404`/`405` `notRouted`）一并记录便于排障。

### 5. 额度聚合与批量 Key 治理
- **如实呈现多币种余额**：定时刷新各池余额——OpenRouter 保留 USD 总额/已用/剩余；DeepSeek 保留接口返回的可用余额与币种，并在密钥页按固定汇率 `1 USD = 7.20 CNY` 汇总池内非负总余额。
- **导入即校验与自动清洗**：批量导入后实时推送任务进度，自动剔除明确返回 `HTTP 401` 的无效 Key（保留限流/网络波动导致的失败以待重试）。
- **安全批量复制**：支持按表格当前顺序勾选复制多个 Key，明文由 Rust 后端直接写入系统剪贴板，全程不经过前端 IPC。

### 6. 原生 macOS 桌面工作台
- **现代化交互界面**：毛玻璃视觉风格、全局命令面板（Command Palette）、LobeHub 模型品牌图标、中/英双语与深浅色主题无缝切换。
- **面向后台服务的生命周期**：关闭窗口默认隐藏至菜单栏托盘而不中断在途请求；从托盘退出时执行最长 30 秒的优雅停机，确保已计费请求完整收尾；支持 macOS 开机自启（LaunchAgent）。

---

## 代理路由一览

默认监听 `http://127.0.0.1:3100`，所有模型路径共用统一的鉴权、来源校验与头信息清洗管道：

| Provider 池 | 适用客户端 / 协议 | 本地路径 | 转发目标 |
| :--- | :--- | :--- | :--- |
| **OpenRouter** | OpenAI Chat Completions | `POST /v1/chat/completions` | `https://openrouter.ai/api/v1/chat/completions` |
| **OpenRouter** | OpenAI Responses（Beta 无状态透传） | `POST /v1/responses` | `https://openrouter.ai/api/v1/responses` |
| **OpenRouter** | Claude Code / Anthropic Messages | `POST /v1/messages` | `https://openrouter.ai/api/v1/messages` |
| **OpenRouter** | 模型目录 | `GET /v1/models` | `https://openrouter.ai/api/v1/models` |
| **DeepSeek** | OpenAI Chat Completions | `POST /deepseek/v1/chat/completions` | `https://api.deepseek.com/chat/completions` |
| **DeepSeek** | DeepSeek Responses（无状态透传） | `POST /deepseek/v1/responses` | `https://api.deepseek.com/responses` |
| **DeepSeek** | Claude Code / Anthropic Messages | `POST /deepseek/v1/messages` | `https://api.deepseek.com/anthropic/v1/messages` |
| **DeepSeek** | 模型目录 | `GET /deepseek/v1/models` | `https://api.deepseek.com/models` |
| **系统自检** | 健康检查（始终免鉴权） | `GET /health` | 本地响应（各池可用状态与版本号） |

---

## 架构概览

```mermaid
flowchart LR
    Client["客户端<br/>Claude Code / OpenAI SDK / curl"] -->|HTTP / SSE| Proxy

    subgraph Core["orp-core (Rust / axum, 零 Tauri 依赖)"]
        Proxy["入口网关<br/>代理鉴权 + Origin 门 + 头清洗"] --> Router["显式前缀路由<br/>/v1/* vs /deepseek/v1/*"]
        Router --> Pool["InMemoryKeyPool<br/>LRU / 余额优选 / 冷却状态机"]
        Pool --> Relay["上游转发与重试<br/>UsageTeeStream 增量统计"]
        Prober["后台 Prober & Housekeeping<br/>探活 / 余额刷新 / 日志清理"] --> Store["SQLite (0600)<br/>Key 池 & 请求日志"]
        Relay --> Store
    end

    Relay -->|Bearer / x-api-key| Upstream["OpenRouter / DeepSeek API"]
    Core <-->|Tauri IPC & Events<br/>无明文 Key| UI["src-tauri + React 桌面工作台"]
    Core <--> CLI["orp-cli 无头服务端"]
```

### 目录结构

| 路径 | 职责说明 |
| :--- | :--- |
| `crates/orp-core` | 核心代理与接口验真引擎（`proxy/`、`keypool/`、`tester/`、`stats/`、`store/`、`provider.rs`），**零 Tauri 依赖**，可独立编译测试 |
| `crates/orp-cli` | 无头命令行入口，支持 `orp test` 接口测活、批量导入 Key 与纯 CLI 启动代理服务 |
| `src-tauri` | Tauri 2 macOS 桌面壳，负责系统托盘、IPC 命令封装、事件桥接、本地设置与多语言错误文案 |
| `src` | React 18 + TypeScript + Tailwind 前端工作台（内置 Mock IPC，可在纯浏览器中完整开发与压测） |
| `scripts` | DMG 打包辅助脚本（内嵌安装说明、产物复制与 SemVer 自动版本计算） |
| `CONTRACT.md` | 前后端 HTTP / IPC / 事件冻结契约文档（**修改接口前必须先更新此文档**） |

---

## 快速开始

### 方式一：安装 macOS 桌面端（推荐）

1. 前往 GitHub **Releases** 页面下载最新版本的 `Keypool-<version>-universal.dmg`（Universal 通用包，同时支持 Apple Silicon 与 Intel Mac，要求 macOS 13.0+）。
2. 双击挂载后，将 `Keypool.app` 拖入 `Applications`（应用程序）文件夹。
3. **首次打开说明**：安装包已完成完整的 Bundle 级 Ad-hoc 签名并通过 `codesign --verify --deep --strict` 校验。由于尚未做 Apple 公证，如在开启默认 Gatekeeper 的 macOS 上首次打开出现拦截提示，可在「系统设置 → 隐私与安全性」点击「仍要打开」，或在终端执行：

```bash
xattr -cr /Applications/Keypool.app
```

> 应用数据默认保存在 `~/Library/Application Support/com.kyx.keypool/`（含 `orp.sqlite` 与 `settings.json`）。关闭主窗口仅隐藏至托盘，如需彻底退出请点击菜单栏图标选择退出。

### 方式二：无头模式运行（`orp-cli`）

无需 GUI 即可在终端或本地后台直接运行完整代理服务：

```bash
# 导入 OpenRouter Key（默认导入后自动校验余额与可用性，可加 --skip-verify 跳过）
cargo run -p orp-cli -- --db ~/orp.sqlite --import-keys ~/openrouter-keys.txt

# 导入 DeepSeek Key
cargo run -p orp-cli -- --db ~/orp.sqlite --provider deepseek --import-keys ~/deepseek-keys.txt

# 启动本地代理服务
cargo run -p orp-cli -- --db ~/orp.sqlite

# 健康检查
curl -s http://127.0.0.1:3100/health | jq

# 命令行接口验真（支持 Telegram / Markdown / JSON 报告，默认脱敏 Key）
cargo run -p orp-cli -- test https://api.example.com/v1 sk-your-api-key --models gpt-4o-mini,claude-3-5-sonnet --format markdown
```

支持通过 CLI 参数或环境变量配置：

| 环境变量 | CLI 参数 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `ORP_PORT` | `-p, --port` | `3100` | 本地监听端口（固定绑定 `127.0.0.1`） |
| `ORP_PROXY_API_KEY` | `--proxy-api-key` | 空（免鉴权） | 可选的本地代理访问密钥 |
| `ORP_DB` | `--db` | `data/orp.sqlite` | SQLite 数据库路径 |
| `ORP_UPSTREAM_BASE` | `--upstream-base` | `https://openrouter.ai/api` | OpenRouter 上游地址 |
| `ORP_DEEPSEEK_UPSTREAM_BASE` | `--deepseek-upstream-base` | `https://api.deepseek.com` | DeepSeek 上游地址 |
| `ORP_LOG` | — | `info` | 日志级别过滤（如 `ORP_LOG=debug`） |

---

## 客户端接入配置

在桌面端「设置」页可一键生成 `sk-kp-...` 格式的**代理访问密钥**（配置后热生效，无需重启）。若未配置密钥，本机默认免鉴权，客户端要求必填时可传入任意占位值（如 `dummy`）。启用鉴权后，模型接口兼容 `Authorization: Bearer`、`x-api-key` 和 `api-key` 三种请求头。

```bash
export KEYPOOL_PROXY_API_KEY="sk-kp-your-local-proxy-key"

# ── OpenRouter 池 ─────────────────────────────────────────────
# Claude Code（注意 base URL 不带 /v1，Claude Code 会自动拼接 /v1/messages）
export ANTHROPIC_BASE_URL="http://127.0.0.1:3100"
export ANTHROPIC_AUTH_TOKEN="$KEYPOOL_PROXY_API_KEY"
export ANTHROPIC_API_KEY=""          # 必须显式置空，避免直连 Anthropic 官方

# OpenAI 兼容工具 / SDK
export OPENAI_BASE_URL="http://127.0.0.1:3100/v1"
export OPENAI_API_KEY="$KEYPOOL_PROXY_API_KEY"

# ── DeepSeek 池 ───────────────────────────────────────────────
# Claude Code / Anthropic 兼容工具
export ANTHROPIC_BASE_URL="http://127.0.0.1:3100/deepseek"
export ANTHROPIC_AUTH_TOKEN="$KEYPOOL_PROXY_API_KEY"
export ANTHROPIC_API_KEY=""

# OpenAI 兼容工具 / SDK
export OPENAI_BASE_URL="http://127.0.0.1:3100/deepseek/v1"
export OPENAI_API_KEY="$KEYPOOL_PROXY_API_KEY"
```

> **排错提示**：配置错误 Base URL（例如多写或漏写 `/v1`）是最常见的接入问题。这类请求会返回 `404`/`405` 并如实写入 Keypool 请求日志（标记为 `notRouted`），帮助你一眼区分「请求根本未到达代理」与「路径拼接错误」。

---

## 安全设计

| 维度 | 实现机制 |
| :--- | :--- |
| **网络边界** | 强制监听 `127.0.0.1` 回环地址，并支持可选的本地代理访问密钥校验（支持热更新） |
| **浏览器来源门** | 携带 `Origin` 头的请求仅放行 Keypool WebView 与本地 Vite 开发源，拦截任意第三方网页跨站探测/盗刷（直接返回 `403 originBlocked`，不触发 Key 调度） |
| **前端最小暴露面** | 生产构建启用严格 CSP（`src-tauri/tauri.production.conf.json`）；**池内**明文 Key 仅存于 SQLite 与 Rust 内存，**永不跨 IPC 返回前端**（Endpoint Lab 为测试第三方接口，会把用户自己粘贴的临时 Key 保留在当前页面会话中；已保存的预设 Key 同样只在 Rust 侧解析），批量导入校验失败时仅返回行号与错误类型，不回显原始行内容 |
| **凭据与文件权限** | 客户端鉴权头在转发前全部剥离；不跟随上游 3xx 重定向防止凭据泄露；`orp.sqlite` 与 `settings.json` 使用 `0600` 权限，数据目录使用 `0700` 权限 |
| **日志留存控制** | 启动及每日后台任务自动执行日志保留策略（最多保留 30 天或 20 万行），防止本地磁盘无限增长 |

---

## 本地开发与验证

### 环境要求

- **Node.js**：24+（满足 Vitest 5 与类型定义要求）
- **pnpm**：12+
- **Rust**：1.88+（仓库已通过 `rust-toolchain.toml` 固定 `stable` 与 `rustfmt` / `clippy`）
- **macOS**：13.0+（仅编译/打包桌面端 `src-tauri` 时需要）

### 常用命令

```bash
# 安装前端依赖
pnpm install

# 启动 Tauri 桌面开发模式（前端热重载 + Rust 自动重编）
pnpm app

# 构建生产版 macOS .app 与 .dmg（自动嵌入安装说明并复制到项目根目录）
pnpm app:build
```

前端也支持脱离 Tauri 在浏览器中独立开发与压测（`src/lib/ipc/index.ts` 会自动切换至 Mock IPC）：

```bash
pnpm dev
open "http://localhost:1420/?keys=500&logs=2000"   # 500 Key + 2000 日志虚拟列表压测
open "http://localhost:1420/?streamMs=6000"        # 预览流式进行中状态
open "http://localhost:1420/?misrouted=1"          # 预览 Base URL 配错排障场景
```

### 完整校验套件（与 CI 对齐）

```bash
# Rust
cargo fmt --all --check
cargo clippy -p orp-core -p orp-cli --all-targets -- -D warnings
cargo test -p orp-core -p orp-cli

# Web
pnpm typecheck
pnpm test
pnpm build
```

---

## CI 与自动发版

仓库通过 `.github/workflows/ci.yml` 实现持续集成与 macOS `.dmg` 自动发布：

1. **质量门禁**：每次 `push` 到 `main` 或发起 Pull Request，均会并行运行 Rust（`fmt` + `clippy` + `test`）与 Web（`typecheck` + `test` + `build`）。
2. **自动构建与发布**：当 `main` 分支全部检查通过后，自动在 `macos-latest` 上编译生产版 macOS Universal（`aarch64` + `x86_64`）通用 `.dmg`（`Keypool-<version>-universal.dmg`），内嵌 `packaging/安装说明.txt`，生成 `SHA256SUMS.txt` 并发布至 GitHub Releases。
3. **版本号自动迭代规则**（由 `scripts/next-version.mjs` 基于 Git Tag 与提交历史计算，不回写 `main` 避免分支分叉）：

| 触发条件 | 版本递进规则 | 示例 |
| :--- | :--- | :--- |
| 仓库尚无 `vX.Y.Z` Tag（首次发布） | 取当前配置初始版本 | `v0.1.0` |
| 距上次 Tag 包含 `BREAKING CHANGE:` 或 `type!:` | 主版本号 +1（Major） | `v0.2.3` → `v1.0.0` |
| 距上次 Tag 包含 `feat:` 或 `feat(...):` | 次版本号 +1（Minor） | `v0.1.2` → `v0.2.0` |
| 其余提交（`fix:` / `chore:` / `refactor:` / `docs:` 等） | 修订号 +1（Patch） | `v0.1.0` → `v0.1.1` |
| 提交信息包含 `[skip release]` | 仅执行 CI 检查，跳过本次发版 | — |
| Actions 页面手动 **Run workflow** | 可手动指定 `auto` / `patch` / `minor` / `major` 或自定义版本号 | 任意 `X.Y.Z` |

---

## 当前边界说明

- **签名与公证**：安装包已采用完整的 Bundle 级 Ad-hoc 签名（通过 `codesign --verify --deep --strict` 校验），尚未接入付费 Apple Developer 证书与公证；在严格 Gatekeeper 策略下首次打开可按上文在系统设置放行或执行 `xattr -cr`。
- **更新机制**：已内置基于 Tauri Updater（Ed25519 离线签名）的应用内检查更新、Changelog 预览与一键热替换重启（设置页、`⌘K` 或菜单栏徽章触发）。
- **构建架构**：CI 自动发版产出 macOS Universal（Apple Silicon + Intel 通用）安装包，暂未提供 Windows / Linux 安装包。

---

## License

[MIT](./package.json)
