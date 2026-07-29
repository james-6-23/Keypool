# or-proxy

一个跑在 macOS 上的 **OpenRouter key 池路由器**。把一堆 `sk-or-v1-...` 丢进去，
本地起一个 `127.0.0.1:3100`，轮询用 key、失败自动跳过、限流自动冷却、到期自动恢复。

同时服务两种客户端，**不做协议转换**（OpenRouter 自带 Anthropic 兼容端点）：

| 客户端 | 代理路径 |
|---|---|
| OpenAI 格式工具 | `POST /v1/chat/completions` |
| Claude Code | `POST /v1/messages` |

技术栈：**Tauri 2 + React + TypeScript + Rust (axum)**。

---

## 状态

Phase 0 ✅ — workspace 骨架，`/health` 可用。

完整阶段表见 `CONTRACT.md`；前后端接口契约也在那里，**改接口先改那份文件**。

---

## 开发

### 后端（不需要启动 GUI）

```bash
cargo run -p orp-cli            # 起在 :3100
curl -s localhost:3100/health | jq
```

环境变量：`ORP_PORT`、`ORP_UPSTREAM_BASE`、`ORP_LOG`（如 `ORP_LOG=debug`）。

```bash
cargo test                      # 单测
cargo clippy --all-targets      # lint
cargo fmt                       # 格式化
```

### 前端（Phase 8 前跑在浏览器里，对着 mock IPC）

```bash
pnpm install
pnpm dev                        # http://localhost:5173
pnpm typecheck
pnpm test
```

`src/lib/ipc/` 下有 `real.ts`（Tauri `invoke`）和 `mock.ts`（内存假数据），
`index.ts` 按 `window.__TAURI_INTERNALS__` 是否存在自动选择。所以浏览器里直接开发，
Phase 8 装进 Tauri 后自动切到真实后端，前端代码不用改。

### 桌面壳

Phase 8 才引入 `src-tauri/`。在那之前根 `Cargo.toml` 的 workspace members 不含它，
避免每次编译都拖上整套 Tauri 依赖。

---

## 并行开发（worktree）

```bash
git worktree list
#  /Users/kyx/Tool/or-proxy            main
#  /Users/kyx/Tool/or-proxy-backend    feat/backend    crates/**
#  /Users/kyx/Tool/or-proxy-frontend   feat/frontend   src/**
```

两个 worktree 的文件集零重叠（见 `CONTRACT.md` §4），合并不应有冲突。

---

## 安全

- 只监听 `127.0.0.1`，**无鉴权**——地址本身就是安全边界。改成 `0.0.0.0` 之前必须先加 token。
- key 明文只存在于 SQLite 和内存中，**永不跨 IPC 边界**，前端只拿得到 `keyMasked`。
- `.gitignore` 已屏蔽 `.env` / `*.key` / `keys.txt` / `*.sqlite`。别把 key 提交上去。
