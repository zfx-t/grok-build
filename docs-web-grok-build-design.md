# Grok Build Web UI 设计文档

| 字段 | 值 |
|------|-----|
| **标题** | Grok Build Web（浏览器端 Agent 客户端） |
| **作者 / DRI** | Grok Build Web UI DRI（实现前在评审闸门指定个人） |
| **日期** | 2026-08-02 |
| **状态** | Draft |
| **版本** | 0.4 |
| **相关代码根** | `/home/zeroth/ForMe/grok-build` |

---

## Overview

用户已能在本机通过 `grok` 全屏 TUI 完成绝大多数编码代理工作，但在**远程场景**——尤其是只有手机/平板、没有完整电脑终端时——缺少可用入口。

**产品定位（0.2+ 明确）**：MVP 是 **「已预置好的 host agent 的远程 UI」**，不是「仅凭手机从零完成安装/登录/隧道」。Day-0 仍须有人在 host 上完成安装、`grok login`（或 API key）、`grok web`、以及 Tailscale/隧道与密钥交接；之后用户可在手机上持续对话、批准工具、恢复会话。冷启动「口袋 alone 全流程」不是 MVP 目标（见 Goals G1 措辞与 Day-0 checklist）。

现有能力（`grok agent serve` WebSocket + ACP、`leader` Unix socket、会话持久化、权限模型）已覆盖长生命周期 agent + 可重连客户端，但**没有面向浏览器的 UI**。本设计在**不重写 agent runtime** 的前提下，交付 **本地 Web 前端 + 进程内 HTTP/WS 桥接层**：复用 `xai-grok-shell` 的 `MvpAgent`、`run_agent_server`、会话 JSONL 与权限/工具栈；浏览器通过 WebSocket 作为完整 ACP **交互客户端**（含 `session/request_permission` 与 folder trust），并通过可选 REST 完成 boot/health。远程访问默认 **loopback + 安全隧道**，禁止弱 secret 的公网裸奔。

---

## Background & Motivation

### 当前状态（与代码一致的事实基础）

| 入口 | 路径 / 实现 | 适合场景 | 远程无电脑缺口 |
|------|-------------|----------|----------------|
| 交互 TUI | `xai-grok-pager` + leader IPC | 本机终端 | 需要 SSH 终端或完整键盘 |
| Headless | `grok -p` / streaming-json | 脚本 / CI | 非对话式 |
| ACP stdio | `grok agent stdio` | IDE 扩展 | 无 UI |
| **Agent WebSocket serve** | `grok agent serve` → `run_agent_server` | 远程 TUI / ACP 客户端 | **无浏览器 UI** |
| Leader | `~/.grok/leader.sock`（或 `GROK_LEADER_SOCKET`） | 本机多客户端共享 agent | 仅本机 UDS |
| Cloud relay | `agent/relay.rs` → grok.com WS | 云侧 remote headless | 非完整本地编码 UI |
| Sandbox API | `remote/agent.rs` `SandboxClient` | 云 sandbox REST | 后续 Phase，不阻塞 MVP |

**已验证的 serve 行为**（保留为设计前提）：

1. **`xai_grok_shell::agent::server`**（`crates/codegen/xai-grok-shell/src/agent/server.rs`）  
   - axum `GET /ws`，Bearer 或 `?server-key=` 鉴权  
   - 单例 `MvpAgent` 跨 WS 重连存活；`relay_dest` **只指向当前连接**（后连覆盖前连）  
   - 帧：一行一条 ACP JSON-RPC 文本；15s WebSocket Ping；忽略文本 `"ping"`  

2. **CLI**（`xai-grok-pager/src/app/cli.rs` `ServeArgs`）  
   - 默认 `127.0.0.1:2419`；`GROK_AGENT_SECRET`；`get_secret()` 默认生成 **12** 字符（loopback 可接受；隧道/非 loopback 不足，见 Security）  

3. **会话**（user-guide `17-sessions.md`）  
   - `~/.grok/sessions/<encoded-cwd>/<session-id>/`  
   - `summary.json` + `updates.jsonl`；长 cwd → slug+hash + `.cwd`  

4. **权限**（`xai-grok-workspace/src/permission/prompter.rs`）  
   - 选项集随 `ClientType` 与 access kind 变化；**不得**硬编码三按钮  
   - 特殊 id `enable-always-approve`：shell 映射为 AllowOnce；**客户端**须额外 `set_yolo_mode` / `x.ai/yolo_mode_changed`  
   - 该选项仅 prepend 给 `GrokTUI | GrokPager | Desktop`，**不**给 `Generic` / `GrokWeb`  

5. **Headless reducer**（`xai-grok-pager/src/headless/reducer`，**`pub(crate)`**）  
   - 语义参考有价值，但 SPA **不能** import；见 Key Decision 14（映射表 / 后续 schema）  

6. **会话列表 ACP**（`agent/handlers/session.rs`）  
   - `x.ai/session_summaries/session_list`、`workspace_list`、`workspace_list_recent`  
   - `x.ai/session/list` → `build_unified_list` / `list_summaries`  
   - 字段以 `Summary` 为准（`session_summary`、`num_messages`、`current_model_id`、`info.cwd` 等）  

7. **Folder trust**（`agent/folder_trust.rs`、`x.ai/folder_trust/request`）  
   - 交互客户端须应答，否则 project-scope MCP/权限策略可能被 gate  

8. **本仓库无现成 SPA**（仅 pager 下 npm 打包脚本）——前端为 greenfield。

### 痛点

- 手机浏览器无法运行 ratatui，也缺少可交互的 ACP 客户端。  
- `agent serve` 只有原始 ACP；缺 SPA、权限/folder-trust UI、移动布局、安全的密钥交接。  
- 用户场景是 **「agent 跑在有代码与凭证的机器上，UI 在口袋设备上」**。

---

## Goals & Non-Goals

### Goals

1. **G0 — 本机 Web 会话**：host 上 `grok web`（或 `serve --ui`），浏览器打开 UI 即可新建/恢复会话、流式看回复与工具调用。  
2. **G1 — 移动可用（host 已预置后）**：响应式布局；触摸友好权限/folder-trust；核心路径不依赖键盘快捷键。**明确：可用性以 Day-0 host 配置完成为前提**，不是手机冷启动 bootstrap。  
3. **G2 — 远程可达（安全）**：一等支持 Tailscale / CF Tunnel / SSH；默认不在 `0.0.0.0` 无强鉴权监听；**安全控件先于远程 dogfood**（见 PR 计划）。  
4. **G3 — 复用 agent 栈**：工具、沙箱、MCP、compaction、resume、auth 刷新走现有 `MvpAgent` / workspace / tools。  
5. **G4 — 会话连续性**：重连后 `session/load`；列表与 TUI `/resume` **同源字段/过滤**（ACP list 为主，REST 为 boot 薄视图）。  
6. **G5 — 交互闭环**：ask 模式下完成 **server-provided** 权限选项 + **folder trust**；支持重连后不丢 pending 决策（见 Key Decision 11）。  
7. **G6 — 可增量落地**：每 PR 可独立 review；MVP 不依赖新云服务。

### Non-Goals

| 非目标 | 说明 |
|--------|------|
| 手机冷启动全流程 | 安装 CLI、首次 OAuth、配置隧道不在手机内完成 |
| 完整 TUI 对等 | 不做 vim、完整 multi-agent dashboard、PTY 真终端（Phase 2+） |
| 浏览器内执行工具 | 工具永远在 host |
| 重写 ACP | UI 友好事件是映射，不是第二控制面 |
| 多用户 SaaS | 单用户本机/自托管 |
| 替换 leader/TUI | Web 是额外客户端 |
| 云 DevBox 为主路径 | Sandbox 可后续接同一 SPA |
| 像素级 markdown 与 TUI 一致 | 标准 MD + 代码高亮即可 |

### Day-0 remote setup checklist（产品文档必录）

1. Host：安装 `grok`，`grok login` 或配置 `XAI_API_KEY`  
2. Host：在目标仓库目录 `grok web --cwd .`（或 `agent serve --ui`）  
3. Host：配置 Tailscale Serve / CF Tunnel 等到 `127.0.0.1:<port>`（TLS 终止）  
4. 密钥交接：终端 **pairing URL / QR**（一次性 ticket，非长期 `server-key` 明文进短信）  
5. Phone：打开 UI → 会话列表 → 对话 / 批准  

---

## Proposed Design

### 架构总览

```mermaid
flowchart TB
  subgraph Phone["Phone / Tablet Browser"]
    SPA["Grok Build Local Web SPA\nclientIdentifier=grok-build-web"]
  end

  subgraph Host["Provisioned host (code + secrets)"]
    subgraph Process["grok web process"]
      HTTP["axum HTTP\nstatic + optional REST"]
      WSBridge["/ws ACP bridge\n+ pending client-RPC queue"]
      WebAPI["/api/* boot helpers"]
      Agent["MvpAgent + session actors"]
      Tools["tools + workspace FS/shell"]
      Auth["AuthManager ~/.grok/auth.json"]
      Store["~/.grok/sessions"]
      Trust["folder trust store"]
    end
    FS["Project workspace"]
  end

  SPA -->|"HTTPS tunnel"| HTTP
  SPA -->|"WSS + ticket/Bearer"| WSBridge
  HTTP --> WebAPI
  WSBridge --> Agent
  WebAPI --> Store
  Agent --> Tools
  Agent --> Auth
  Agent --> Store
  Agent --> Trust
  Tools --> FS
```

### 部署拓扑

```mermaid
sequenceDiagram
  participant User as User (phone)
  participant Tunnel as TLS tunnel / Tailscale
  participant Grok as grok web (host)
  participant Disk as Workspace + ~/.grok

  Note over Grok: Day-0 already done on host
  User->>Tunnel: open https://host/...
  Tunnel->>Grok: reverse proxy 127.0.0.1:port
  User->>Grok: POST /api/pair or paste ticket
  User->>Grok: WS /ws with short-lived ticket
  Grok->>Disk: tools + session JSONL
  Grok-->>User: session/update stream
  Grok-->>User: request_permission / folder_trust
  User->>Grok: optionId decision
```

推荐远程路径：

1. **Tailscale Serve / MagicDNS（仅 tailnet）** — 首选  
2. **Cloudflare Tunnel + Access**  
3. **SSH reverse** — 对手机仍弱，文档降级说明  
4. **`--bind 0.0.0.0`** — 硬性规则见 Security（非 loopback 拒绝弱 secret；要求 TLS 终止）

### 组件拆分

| 组件 | 路径建议 | 职责 |
|------|----------|------|
| Web server | `xai-grok-shell` `agent/server.rs` + `agent/web/` | `/ws`、pending RPC 队列、`/api/*`、静态 |
| CLI | pager `cli.rs` + pager-bin | `grok web`、`serve --ui`、secret/bind 策略 |
| Session list | ACP handlers（主）+ 可选 REST 薄封装 | 与 `list_summaries` / `Summary` 对齐 |
| Frontend | 新 `crates/codegen/xai-grok-web/` 或 repo `web/` | SPA |
| ACP client TS | SPA `src/acp/` | initialize、session、permission、folder_trust、list |
| Event mapping | SPA 内 **规范映射表**（0.2 Decision）；可选后续共享 schema crate | `SessionUpdate` → UI |

### 协议分层

#### L0 — ACP over WebSocket（保留 + 增强队列）

兼容今日 serve：行分隔 JSON-RPC、Bearer / ticket 鉴权。

**鉴权不变式（Key Decision 21）**：`/ws` 在引入 pair/ticket 之后仍必须接受 **master secret（`GROK_AGENT_SECRET` / `?server-key=` / Bearer）OR 未过期 ticket**（constant-time 比较）。Pair **只追加**凭证种类，不得使既有远程 TUI / 脚本失效。SPA 默认用 ticket；自动化/旧客户端继续用 master secret。

##### Queue design（MVP — Key Decision 11；相对今日 drop-on-disconnect 的净新增）

今日 `run_persistent_agent` 在 `relay_dest == None` 时 **丢弃**整条 `AcpClientMessage`（含 oneshot `response_tx`）。手机 ask 模式不可接受。PR6 必须按下列规范改 persistent relay，而不是无界缓存所有出站消息。

**1. 选择性 allow-list（仅这些进入队列）**

| `AcpClientMessage` 变体 | MVP 队列？ | 理由 |
|-------------------------|-----------|------|
| `RequestPermission` | **是** | 工具 ask 闭环 |
| `ExtMethod` 且 method == `"x.ai/folder_trust/request"` | **是** | 工作区信任闭环 |
| `SessionNotification`（流式 update） | **否** | 高吞吐；断线期间由 `session/load` / 持久化重放 transcript，不缓冲 |
| `ReadTextFile` / `WriteTextFile` / terminal 族 | **否** | MVP Web 客户端不实现；丢弃/失败按既有 client 能力协商 |
| `ExtNotification` 及其他 | **否** | |

非 allow-list 消息在无连接时：**保持今日行为（drop）**，避免 DoS。

**2. 放置位置（必须保留 oneshot）**

```text
session actors / MvpAgent
        │  AcpClientMessage (+ response oneshot)
        ▼
 persistent gateway channel (gw_tx / gw_rx)   ← 已有
        │
        ▼
 ★ pending-queue relay task (new)  ← 在 per-connection GatewayReceiver 之前
        │  allow-listed + no owner  → enqueue (keep oneshot)
        │  allow-listed + owner    → forward to current conn_gw_tx
        │  not allow-listed + no owner → drop (today)
        │  not allow-listed + owner    → forward
        ▼
 per-connection conn_gw_tx → GatewayReceiver → ACP wire
```

队列项 = 完整 `AcpClientMessage`（含原 `response_tx`），**禁止**先 serialize 再丢 oneshot。

**3. 边界**

| 参数 | MVP 默认 | 说明 |
|------|----------|------|
| `PENDING_QUEUE_MAX_DEPTH` | **16** | 超出 → 对最旧项执行 fail-closed（见下），再入队新项；metric `pending_rpc_queue_overflow` |
| `PENDING_QUEUE_MAX_BYTES` | **4 MiB** 粗估（payload JSON 大小） | 超限同 overflow 策略 |
| 每 session  inflight permission | 由 agent 既有逻辑约束 | 队列不合并同 session 多条 permission（按到达序投递） |

**4. 双计时器对齐**

| 路径 | 超时 | 源码 |
|------|------|------|
| Folder trust reverse RPC | **`TRUST_PROMPT_TIMEOUT` = 30 min** | `folder_trust_prompt.rs` |
| 队列项墙钟 TTL（permission） | **`PENDING_CLIENT_RPC_TTL` = 30 min** | **与 trust 对齐**（0.3：不再用 10 min，避免 trust 仍在等而队列先杀） |
| Hub HITL permission | 独立 backstop | **不适用**本地 ACP serve；勿混用指标 |

规则：

- 入队时记录 `enqueued_at`；relay 周期扫或在 deliver 前检查 TTL。  
- **Permission TTL 到期**：应答 fail-closed（工具 **deny** / 既有 “client gone” 错误路径），UI 若重连看到无 pending 则提示「权限请求已过期，请重试」。  
- **Folder trust TTL 到期**：与 `TRUST_PROMPT_TIMEOUT` 一致——**fail-closed reject**、释放 workspace dedup key（允许日后重提示），project-scope 保持 gated。队列 TTL 不得短于 trust 任务超时，否则会出现「agent 仍在 `timeout(30m)` 等待而 relay 已 drop oneshot」的双失败。  
- 实现可对 trust 消息 **不另设更短队列 TTL**，仅依赖 agent 侧 `TRUST_PROMPT_TIMEOUT`；permission 统一 30m。

**5. Drain 顺序（supersede + initialize）**

1. 新 WS 连接 → supersede 旧 owner（close `superseded`）  
2. `setup_acp_connection`：安装新 `relay_dest` / `conn_gw_tx`  
3. 客户端完成 **`initialize`**，且 `parse_interactive_trust_capability` / 权限交互能力满足（owner 标记 `interactive_ready`）  
4. **仅此时** drain 队列 → 当前 `conn_gw_tx`（FIFO）  
5. SPA 在 drain 前/后执行 `session/load` 活动会话以恢复 transcript（与 pending modal 并行可接受）  

若 initialize 未声明 interactive trust，folder_trust 项仍按 fail-closed 处理（或保留至 TTL）；permission 只要 client 实现 `request_permission` 即可投递。

**6. 失败语义（映射既有路径，不发明新协议错误）**

| 事件 | Permission | Folder trust |
|------|------------|--------------|
| TTL / overflow drop | oneshot → deny / channel error（工具不执行） | reject + release dedup（`interactive_trust_prompted`） |
| 重连后用户响应 | 正常 `RequestPermissionResponse` | `{ "outcome": "trust" \| "reject" }` |

**7. 测试门禁（PR6a）**

- disconnect mid-`RequestPermission` → reconnect + initialize → 收到同一 permission → 选 option → 工具继续  
- disconnect mid-`folder_trust/request` → reconnect → trust → project MCP 可加载  
- 无连接时 1000 条 `SessionNotification` **不**导致队列增长  
- master-secret 与 ticket 均可建立 owner  

可选拆分：**PR6a server queue** + **PR6b SPA permission/trust UI**。

**第二连接策略（Key Decision 12）**：

- **同一 secret 下仅一个 interactive owner**  
- 后连：成为新 owner，前连收到 close reason `superseded` + SPA toast「已在其他标签页接管」  
- **不**做多 interactive 并行；只读 observer 延后 Phase 2  

#### L1 — REST（可选 boot 辅助，非控制面）

| Method | Path | 说明 |
|--------|------|------|
| `GET` | `/api/health` | 见 schema；**只读** |
| `GET` | `/api/sessions` | **薄视图** of `list_summaries`；字段对齐 `Summary` |
| `GET` | `/api/sessions/{id}` | 单条 `Summary`（可选预览截断） |
| `POST` | `/api/pair` | 校验 master secret → 签发 short-lived ticket + Set-Cookie |
| `POST` | `/api/logout` | 吊销 cookie / ticket |

**控制面禁止 REST prompt**（Key Decision 9 维持）：`session/prompt` / cancel / permission 仅走 WS/ACP。

**双路径不变式**：

- REST list 与 ACP `x.ai/session_summaries/session_list` / `x.ai/session/list` **同源**（同一 `list_summaries` / `build_unified_list` 过滤：hidden/subagent 策略与 TUI picker 一致）  
- 联调测试：同一 fixture 下 REST JSON 与 ACP 列表关键字段一致  
- SPA 偏好：WS 连通后优先 ACP list；REST 仅用于 boot 骨架/断线时占位  

#### L2 — UI 状态机

```mermaid
stateDiagram-v2
  [*] --> Boot
  Boot --> NeedPair: no ticket/cookie
  Boot --> Connecting: has ticket
  NeedPair --> Connecting: pair ok
  Connecting --> Ready: initialize + caps ok
  Connecting --> AuthError: 401
  Ready --> InSession: session/new or session/load
  Ready --> TrustPrompt: folder_trust/request
  TrustPrompt --> Ready: grant/reject
  InSession --> Streaming: session/prompt
  Streaming --> AwaitingPermission: request_permission
  AwaitingPermission --> Streaming: option selected
  AwaitingPermission --> Expired: TTL
  Streaming --> InSession: turn end
  InSession --> Reconnecting: WS drop
  Reconnecting --> InSession: load + drain pending RPC
```

### Client identity（关键 — 禁止 `grok-web`）

| 字段 | MVP 值 | 说明 |
|------|--------|------|
| `clientInfo.name` | **`grok-build-web`** | 产品显示名 |
| `params._meta.clientIdentifier` | **`grok-build-web`** | **禁止** `"grok-web"`（映射 `ClientType::GrokWeb` 云产品） |
| 服务端 `ClientType` | **`ClientType::GrokBuildWeb`（已定，尽早引入）** | 独立枚举，便于专用 metrics 与后续 enable-always-approve；**MVP 权限选项集仍按 Generic 系行为**（不在 `client_supports_enable_always_approve` 内） |
| Telemetry label | `build-web` / `local-web` | 与 feedback `"web"` 分离；**不得**走 `GrokWeb` 的 `"web"` 标签 |
| Folder-trust 能力（**唯一有效路径**） | `params.clientCapabilities.meta["x.ai/folderTrust"].interactive = true` | 由 `MvpAgent::parse_interactive_trust_capability` 解析；**顶层 `_meta.interactiveTrust` 会被忽略** |

**权限选项丰富度决策（Key Decision 13 + 22）**：

- **枚举尽早落地**：`ClientType::GrokBuildWeb` + `from_client_identifier("grok-build-web") => GrokBuildWeb`（**永不**映射 `GrokWeb`）。见 **PR5b**。  
- **MVP wire 行为**：`GrokBuildWeb` 在 prompter 分支上与 **Generic 系 option set** 相同（完整命令文本的 bash/edit/MCP/web_fetch fallback，**无** `enable-always-approve` 前置项），避免未实现的 yolo option-id 副作用。  
- **全局 always-approve**：SPA 用显式设置开关 → 下次 `session/new` `_meta.yoloMode: true`，或发送 **ExtNotification** `x.ai/yolo_mode_changed`（payload 见 Wire 示例）。Web MVP **可不写** `config.toml`（localStorage + notification 即可）。  
- **Phase 2**：扩展 `client_supports_enable_always_approve` 包含 `GrokBuildWeb`，并实现 option-id 副作用（AllowOnce + client `set_yolo_mode`）。

### 权限 UX（规范）

1. **UI 只渲染 RPC 下发的 `options[]`**（`optionId` + `name`/`label` + `kind`），禁止写死 Allow/Always/Reject 三按钮。  
2. 用户选择 → 响应 `session/request_permission` result 中的 **所选 `optionId`**（按 ACP schema）。  
3. 若未来收到 `enable-always-approve`：  
   - 对 agent：按 shell 语义（AllowOnce）  
   - 对客户端：执行 yolo 副作用（本地状态、drain 队列、`x.ai/yolo_mode_changed`、可选持久化）  
4. 验收：bash / edit / MCP / web_fetch 各至少一条 e2e（选项集与 `prompter` 对应该 ClientType 一致）。

### Folder trust 与其他 client reverse-RPC（MVP 必做）

| Method | MVP | UI |
|--------|-----|-----|
| `session/request_permission` | **必须** | 选项列表 modal / bottom sheet |
| `x.ai/folder_trust/request`（ExtMethod） | **必须** | 展示 `cwd` / `workspace` / `configKinds`；Trust / Don’t trust |
| cancel 相关 | **必须** | Stop 按钮 → `session/cancel` |
| MCP 相关 client hooks | Phase 2 | — |

**Initialize 必须**（否则 agent **永不**发 trust prompt）：

```json
"clientCapabilities": {
  "meta": {
    "x.ai/folderTrust": { "interactive": true }
  }
}
```

源码：`parse_interactive_trust_capability` 只读 `init.client_capabilities.meta["x.ai/folderTrust"]["interactive"]`（`folder_trust_prompt.rs`）。请求体类型 `FolderTrustRequest`：`sessionId`, `cwd`, `workspace`, `configKinds`。响应：`{ "outcome": "trust" | "reject" }`（未知值 fail-closed → reject）。Agent 侧等待 **`TRUST_PROMPT_TIMEOUT` = 30 minutes**。

**Host 预信任可选加速**：`grant_folder_trust(cwd)` 在 `grok web --cwd` 启动时若 flag `--pre-trust-cwd` 则写入 trust store——**补充**而非替代 SPA 实现。

### 会话列表与 `Summary` 对齐

REST/ACP 响应体 **= `list_summaries` / ACP handler 序列化的 `Summary`（或 `Vec<Summary>`）**，禁止自造顶层 `sessionId` / `title` / `messageCount`。会话 id 在 **`info.id`**（`xai-grok-shared::session::Info { id, cwd }`）。

规范：**`serde_json::to_value` of `Summary`**，与 handler 一致。示意（字段名随 serde 实际输出；实现以类型为准，下例仅防「另起 schema」）：

```json
{
  "sessions": [
    {
      "info": { "id": "0193...", "cwd": "/home/u/proj" },
      "session_summary": "Fix login bug",
      "created_at": "2026-08-02T12:00:00Z",
      "updated_at": "2026-08-02T12:30:00Z",
      "num_messages": 42,
      "num_chat_messages": 40,
      "current_model_id": "grok-build",
      "parent_session_id": null,
      "session_kind": null
    }
  ]
}
```

SPA 读 `session.info.id` / `session.info.cwd`，**不要**发明 `session.sessionId`。

### SessionUpdate → UI 映射（规范表 — 替代「复用 StreamEvent」夸张说法）

| ACP `SessionUpdate`（及 XAI 扩展） | UI |
|----------------------------------|-----|
| agent message / message chunk | transcript agent bubble（流式追加） |
| agent thought / thought chunk | 可折叠 thinking |
| tool_call | tool 卡片（title、status、name、raw input 摘要） |
| tool_call_update | 更新 status / content / output（>64KB 截断） |
| plan | plan pane 或 inline |
| available_commands_update | slash 建议源（Phase 2 可用） |
| 其他未知 variant | debug 折叠「unsupported update」+ 原始 JSON 调试 |

**实现路径（Key Decision 14 + 24）**：MVP 采用 **SPA 本地 TypeScript 映射表 + 手写/锁定类型**（对照 `agent_client_protocol` 与 pager headless reducer **语义**，非 import）。PR5 钉住 ACP crate 版本。**共享 TS/ACP codegen 不阻塞 MVP**；首个 GA 后再评估抽取 schema/crate。

### CLI

```text
# clap 树（概念）
grok [GLOBAL]
  web [WEB_OPTS]              # thin wrapper → agent serve --ui
  agent [AgentArgs] <mode>
    serve [ServeArgs]
    stdio | headless | leader

# AgentArgs（已有，在 mode 之前）
  --always-approve / --yolo
  --model
  --leader / --no-leader
  ...

# ServeArgs 扩展
  --bind <ADDR>                 default 127.0.0.1:2419
  --secret <TOKEN>              env GROK_AGENT_SECRET
  --ui / --no-ui
  --cwd <PATH>                  web 默认 workspace
  --pre-trust-cwd               optional
  --allow-non-loopback          显式允许非 loopback（仍强制强 secret）
  --min-secret-len <N>          default 32 when non-loopback else 12

# grok web 等价
grok web --cwd ~/proj
  ≡ grok agent serve --ui --cwd ~/proj
# 顶层 cwd（非 global，放在子命令前）：
grok --cwd ~/proj web
# --always-approve 必须落在 AgentArgs 位置：
grok agent --always-approve serve --ui ...
# 或 grok web 转发 agent-level flags（AgentCommonArgs flatten）
```

启动文案（**脱敏**）：

```text
Grok Build Web
  UI:   http://127.0.0.1:2419/
  Pair: run with --show-secret once, or scan QR (ticket TTL 5m)
  WS:   (ticket obtained after pair — do not log full server-key URL by default)
```

默认 **不** 打印完整 `?server-key=` URL；`--show-secret` 才打印一次 master secret（仍建议配对票）。

### 前端信息架构

移动：Sessions 抽屉；权限/trust 全屏 bottom sheet；Composer 固定底部（`visualViewport`）。

**Phase 1（计划，未完成）**：

- [ ] 连接 / 401 / pair 流程  
- [ ] 新建会话 `session/new`  
- [ ] prompt / cancel  
- [ ] 流式文本 + thought  
- [ ] tool_call 卡片  
- [ ] **server-provided** permission UI  
- [ ] **folder trust** UI  
- [ ] 重连：`session/load` + 接收 queued reverse-RPC  
- [ ] 会话列表（ACP 优先，REST boot）  
- [ ] 移动基础布局  

**Phase 2**：dashboard 多 agent、文件树、plan/todo、图片、slash 子集、云 sandbox、`enable-always-approve` 完整客户端副作用、多 observer。

### 服务端配置扩展

```rust
pub struct ServerConfig {
    pub bind_addr: SocketAddr,
    pub secret: String,
    pub web_ui: Option<WebUiConfig>,
}

pub struct WebUiConfig {
    pub static_dir: Option<PathBuf>, // None → embed or GROK_WEB_DIST
    pub default_cwd: PathBuf,
    pub allow_non_loopback: bool,
    pub min_secret_len: usize,
    pub pending_rpc_ttl: Duration, // default 30min (align TRUST_PROMPT_TIMEOUT)
    pub ticket_ttl: Duration,      // default 5min
}

// 启动校验伪代码
fn validate_bind_and_secret(cfg: &ServerConfig) -> Result<()> {
    let non_loopback = !cfg.bind_addr.ip().is_loopback();
    if non_loopback && !cfg.web_ui.as_ref().map(|w| w.allow_non_loopback).unwrap_or(false) {
        bail!("refusing non-loopback bind without --allow-non-loopback");
    }
    let min = if non_loopback { 32 } else { 12 };
    if cfg.secret.len() < min {
        bail!("secret too short for this bind (need >= {min})");
    }
    // recommend constant-time compare on auth
    Ok(())
}
```

**中间件顺序**：

```text
TraceLayer
  → SecurityHeaders (CSP, etc.)
  → AuthLayer on /api/* and /ws (not necessarily on hashed static assets if gated by pair page)
  → Router:
       /ws
       /api/*
       fallback ServeDir (SPA: missing file → index.html; never shadow /api or /ws)
```

**优雅关闭**：捕获 SIGTERM → 停止 accept → 关闭 WS → 等 in-flight prompt 可选 drain（MVP：best-effort 2s）→ exit。

**CORS**：生产隧道同源（UI 与 API 同 host）→ **默认禁用反射 CORS**；仅 dev 允许 `vite` origin 白名单 env `GROK_WEB_DEV_ORIGIN`。

### 配对 / Ticket 鉴权（移动默认路径）

| 概念 | 说明 |
|------|------|
| Master secret | `GROK_AGENT_SECRET` / `--secret`；仅 host 配置与 pair 使用 |
| Ticket | `POST /api/pair` 成功后 HMAC/随机 id，TTL **5 分钟**，**单次 WS 升级可换成长会话 cookie** 或可刷新 ticket |
| Cookie | `grok_web_session` HttpOnly；`Secure` 在 HTTPS；`SameSite=Strict`（跨站隧道同站由 TLS 主机名决定——Tailscale 主机名下同站） |
| WS | 接受 **master secret OR ticket**（Key Decision 21）。SPA 优先 `Authorization: Bearer <ticket>`；浏览器限制时用 short-lived `?ticket=`。自动化/旧客户端继续 `?server-key=` / Bearer **master secret**（回归不变式） |
| 比较 | secret/ticket 校验使用 **constant-time** compare |
| 吊销 | logout 清 cookie；服务端 ticket store（内存）删除；**不**吊销 master secret |

### 重连流程（手机 MVP）

```mermaid
sequenceDiagram
  participant SPA
  participant WS as /ws + queue
  participant Agent

  SPA->>WS: disconnect (background)
  Note over Agent: permission RPC queued (TTL 30m)
  SPA->>WS: reconnect + ticket
  SPA->>Agent: initialize (caps)
  SPA->>Agent: session/load activeId
  WS->>SPA: deliver pending request_permission
  SPA->>Agent: optionId response
```

### Leader 关系

- **MVP**：`grok web` **直接** `MvpAgent`（与今日 `agent serve` 相同），**不**经 leader。  
- **可选后续触发条件**：用户 `use_leader=true` **且** 需要与本机 TUI 共享同一 live session registry 时，再评估 web 进程作为 leader client；**无自动切换**。

### 前端技术

Vite + React + TS（MVP）。构建：`pnpm build` → `dist/`。  
**嵌入策略（Key Decision 15）**：

- 发布二进制默认：`GROK_WEB_DIST` 若设置则用外部目录；否则 **feature `web-ui` 嵌入** hashed assets（CI 先 build SPA 再 `cargo build`）  
- 无 feature 的 crates.io/离线构建：serve 仅 API + 简易 placeholder HTML，文档说明  
- SPA `webBuildId` 与 health 对齐，不匹配硬刷新  

### 性能与产品规则

| 指标 | 目标 | 验证 |
|------|------|------|
| 首屏 | < 1.5s mid phone Wi-Fi LAN | Lighthouse / Web Vitals 抽样脚本 |
| Tool 输出 | 默认截断 **64KB**（SPA 必做；服务端可选 clip 保护） | 单元测试 + 手动大输出 |
| 会话列表 | 分页；不读全 JSONL | 基准：数百 summary |
| 连接 | **单 interactive owner**（后连 supersede） | e2e 双 tab |

---

## API / Interface Changes

### `GET /api/health`

```json
{
  "version": "0.x.y+git",
  "webBuildId": "abc123",
  "bind": "127.0.0.1:2419",
  "defaultCwd": "/home/u/proj",
  "hostAuthenticated": true,
  "hostAuthKind": "session" ,
  "serveSecretConfigured": true,
  "nonLoopback": false,
  "pendingClientRpcCount": 0
}
```

- `hostAuthenticated`：`AuthManager` 当前是否有可用 model 凭证（**不是** serve secret 是否正确——那是 401）  
- `hostAuthKind`：`session` | `api_key` | `none`  
- 错误体：`{ "error": { "code": "unauthorized", "message": "..." } }`

### Wire 示例（附录级）

#### initialize（SPA → agent）

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "initialize",
  "params": {
    "protocolVersion": 1,
    "clientInfo": { "name": "grok-build-web", "version": "0.1.0" },
    "clientCapabilities": {
      "meta": {
        "x.ai/folderTrust": { "interactive": true }
      }
    },
    "_meta": {
      "clientIdentifier": "grok-build-web"
    }
  }
}
```

（`protocolVersion` 与 `clientCapabilities` 其余字段以锁定的 `agent_client_protocol` 版本为准。**禁止**用 `_meta.interactiveTrust` 代替 `clientCapabilities.meta["x.ai/folderTrust"]`。）

#### session/new

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "session/new",
  "params": {
    "cwd": "/home/u/proj",
    "mcpServers": [],
    "_meta": { "yoloMode": false }
  }
}
```

#### session/load

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "session/load",
  "params": { "sessionId": "0193..." }
}
```

#### request_permission（agent → SPA）概念

```json
{
  "jsonrpc": "2.0",
  "id": 40,
  "method": "session/request_permission",
  "params": {
    "sessionId": "0193...",
    "toolCall": { "toolCallId": "tc1", "title": "run tests", "...": "..." },
    "options": [
      { "optionId": "allow-once", "name": "Allow once", "kind": "allow_once" },
      { "optionId": "reject-once", "name": "Reject", "kind": "reject_once" },
      { "optionId": "always-allow", "name": "Always allow this command", "kind": "allow_always" }
    ]
  }
}
```

#### permission 响应

```json
{
  "jsonrpc": "2.0",
  "id": 40,
  "result": {
    "outcome": {
      "outcome": "selected",
      "optionId": "allow-once"
    }
  }
}
```

（具体 result shape 以实现所用 ACP 版本的 `RequestPermissionResponse` 为准；原则是 **回传 optionId**。）

#### folder_trust request（agent → SPA；`FolderTrustRequest` camelCase）

```json
{
  "jsonrpc": "2.0",
  "id": 41,
  "method": "x.ai/folder_trust/request",
  "params": {
    "sessionId": "0193...",
    "cwd": "/home/u/proj",
    "workspace": "/home/u/proj",
    "configKinds": ["mcp", "hooks", "lsp"]
  }
}
```

#### folder_trust response（SPA → agent）

```json
{
  "jsonrpc": "2.0",
  "id": 41,
  "result": { "outcome": "trust" }
}
```

（`outcome` 仅 `"trust"` 授予；其他任意值 / 缺省 → fail-closed **reject**。）

#### mid-session yolo（SPA → agent；**ExtNotification**，非 request）

与 pager `persist_permission_mode_and_notify` 一致：

```json
{
  "jsonrpc": "2.0",
  "method": "x.ai/yolo_mode_changed",
  "params": {
    "yolo_mode": true,
    "auto_mode": false,
    "permission_mode": "always-approve"
  }
}
```

Web MVP 可只发 notification + localStorage，**不强制**写 host `~/.grok/config.toml`。

### Rust 公共 API

```rust
pub use server::{ServerConfig, WebUiConfig, run_agent_server};
```

---

## Data Model Changes

- **无新权威存储**；会话/auth/config/trust 沿用 `~/.grok/*`  
- Ticket store：进程内存（重启失效 → 重新 pair）  
- 浏览器：可存 `lastCwd`、theme；**不存 master secret**  

---

## Alternatives Considered

### A1 — ttyd / wetty 嵌 TUI  
否决：手机不可用。

### A2 — 仅 headless streaming，不接 ACP  
否决：丢 permission/双向 RPC。

### A3 — 云 SaaS + sandbox 为主  
延后 Phase 3。

### A4 — 浏览器直连 grok.com relay 无本地 agent  
否决为主路径。

### A5 — **ACP-only SPA，最小 REST**（新增）

| 优点 | 缺点 |
|------|------|
| 单控制面；列表过滤与 TUI 零漂移 | 断线时无会话骨架；pair/health 仍需极少 HTTP |
| 更少 DTO | 首屏必须先 WS |

**折中采纳**：REST **仅** health/pair/可选 list boot；连通后 SPA **必须以 ACP list 为准**。完整「零 REST list」可作为实现子集（feature 关闭 REST list）。

### A6 — 复用 Desktop/Electron webview 栈  

本 snapshot **无**可验证的共享 UI 包；若 monorepo 外存在 Desktop 客户端，Phase 2 再评估共享组件。MVP greenfield SPA。

---

## Security & Privacy Considerations

### 威胁模型

| 威胁 | 严重度 | 缓解 |
|------|--------|------|
| 未授权访问 = RCE | Critical | 默认 loopback；非 loopback 需 `--allow-non-loopback` + secret≥32；TLS 隧道 |
| 弱 12 字 secret 被隧道暴露 | High | 非 loopback 强制加长；推荐 32+ 熵 |
| Query secret 进日志/历史 | High | 默认不打印；ticket 短 TTL；pair 流程 |
| 非 constant-time compare | Medium | 实现 constant-time |
| XSS | High | CSP；MD 消毒；secret 不进 localStorage |
| CSRF | Medium | SameSite=Strict；写操作 Origin 检查 |
| 混淆 serve secret 与 xAI 凭证 | Medium | UI 文案双密钥说明 |

### 双密钥文案（UI/文档必分）

| 名称 | 用途 |
|------|------|
| **Server access secret / ticket** | 谁能连你的 `grok web` |
| **Model / xAI credentials** | host `auth.json` 或 `XAI_API_KEY`；Web **不**收集 |

### Host auth 恢复（MVP）

- Token 过期：health `hostAuthenticated=false` → UI「请在 host 终端运行 `grok login`」  
- **不做** Web OAuth / Web 层独立 IdP；device-code 展示为可选增强（非阻塞）  
- **企业合规认证叙事（已定，KD23）**：**Host 认证足够**——model 凭证仅在 host（`~/.grok/auth.json` / `XAI_API_KEY` / host 侧 OIDC 与 TUI 相同）；Web 只做 serve secret/ticket 接入控制，**不**引入 Web 层独立 IdP/OIDC

### 日志脱敏

- tracing filter：`server-key`、`ticket`、`Authorization` redaction  
- 启动 banner 默认不打印 master secret  

---

## Observability

| 层级 | 内容 |
|------|------|
| tracing | `client_identifier=grok-build-web`、peer、session_id、pending_rpc_queue_depth |
| 指标 | pending RPC age histogram；WS supersede count；pair failures |
| 前端 | `?debug=1` 打开 console 相关 id；错误 toast 可复制 `requestId` |
| 超时 UX | pending RPC 接近 TTL 时 UI 倒计时；超时说明工具已失败需重试 |
| Runbook | 「WS 通但工具挂」→ 查 pending permission / folder trust / hostAuthenticated |

权限 / trust 等待：**本地路径** permission 队列 TTL 与 folder-trust **`TRUST_PROMPT_TIMEOUT` = 30m** 对齐（见 Queue design）；勿与 hub `permission_timeout_total` 混淆。

---

## Rollout Plan

1. Loopback dogfood（ask 模式，含 permission + trust）  
2. Tailscale dogfood（**仅当** secret/ticket/bind 策略已合入）  
3. 文档 GA：`25-web-ui.md`  
4. `grok web` 出现在 help；裸 `serve` 默认可不带 UI  

**Feature**：`web-ui` cargo feature；运行 `--ui` / `GROK_WEB_UI=1`。  

**回滚**：关 `--ui`；无 DB 迁移。  

**MVP cut line（可远程 dogfood）**：PR1b 安全 + PR5 类型 + **PR6a+PR6b 队列/权限/trust** 完成后，才允许 PR9 远程文档与移动 dogfood。  
**Loopback dogfood**：PR6a+PR6b 后即可。

---

## Key Decisions

1. **Web 作为 ACP Client，不新造 agent 协议**  
2. **扩展 `run_agent_server`，不旁路第二 agent**  
3. **默认 127.0.0.1 + secret；远程靠 TLS 隧道**  
4. **MVP 不强制 leader 共享 TUI**  
5. **会话权威存储仍为 `~/.grok/sessions` JSONL**  
6. **Web 默认 ask，非 yolo**  
7. **Host 负责 model 认证；Web 不完整 OAuth**  
8. **前端独立 SPA（Vite/React），产物由 serve 托管**  
9. **REST 仅 boot/health/pair/可选 list；prompt 永不走 REST**  
10. **云 Sandbox 为后续 Phase**  
11. **MVP 必须实现 selective pending client-RPC 队列**（仅 `RequestPermission` + `x.ai/folder_trust/request`；有界 depth/bytes；放置在 persistent gw 与 per-conn receiver 之间；drain 在 initialize 之后；TTL 与 trust 30m 对齐）+ 重连 `session/load`  
12. **单 interactive WS owner；后连 supersede 前连（toast），不做多写者**  
13. **`clientIdentifier` = `grok-build-web`；禁止 `grok-web`；MVP 权限选项集按 Generic 系（枚举见 KD22）；yolo 用显式设置 / `_meta.yoloMode` / ExtNotification `x.ai/yolo_mode_changed`**  
14. **SessionUpdate→UI：SPA 规范映射表 + 钉住 ACP 版本；不依赖 pager `pub(crate)` StreamEvent**  
15. **发布默认：CI 构建嵌入 dist（feature `web-ui`）；开发可用 `GROK_WEB_DIST`**  
16. **移动鉴权默认 pair + short-lived ticket/cookie；禁止长期 master secret 常驻 query 作为 SPA 常态**  
17. **cwd：MVP 仅 CLI `--cwd` / 固定 default；不做任意 path 浏览（防手机侧遍历）**  
18. **产品框架：远程 UI → 已预置 host，非 phone-only bootstrap**  
19. **Folder trust + permission 同为 MVP 交互闭环；能力位为 `clientCapabilities.meta["x.ai/folderTrust"].interactive`**  
20. **安全策略（bind/secret/ticket）合入先于远程 dogfood 文档**  
21. **`/ws` 鉴权：master secret OR unexpired ticket（pair 仅追加）；旧客户端回归门禁**  
22. **`ClientType::GrokBuildWeb` 尽早新增**（`from_client_identifier("grok-build-web")`）；MVP 权限选项集行为对齐 Generic 系；专用 metrics / enable-always-approve 后续扩展  
23. **企业合规：Host 认证足够**——Web 仅 serve secret/ticket；无 Web 层独立 IdP/OIDC；model 凭证只在 host  
24. **共享 TS/ACP 类型生成不阻塞 MVP**——PR5 钉住 ACP 版本 + 手写/锁定类型；codegen/共享 crate 延至 GA 后  
25. **平台/CI：Linux host 优先**（+ Tailscale 远程路径）；Windows + 反向代理 header/WS 升级为 **best-effort**，暂无一等 CI  

---

## Open Questions

（已决议项见 KD22–25；此处仅保留仍未知项）

1. **外部 Desktop / Electron 客户端**是否存在可共享 UI 组件 monorepo 路径？（本 snapshot 无；A6 仍为 Phase 2 调研）  

---

## References

- `crates/codegen/xai-grok-shell/src/agent/server.rs`  
- `crates/codegen/xai-grok-shell/src/agent/handlers/session.rs`  
- `crates/codegen/xai-grok-shell/src/agent/folder_trust.rs`  
- `crates/codegen/xai-grok-shell/src/session/persistence.rs` (`Summary`)  
- `crates/codegen/xai-grok-workspace/src/permission/prompter.rs`  
- `crates/codegen/xai-grok-workspace/src/permission/types.rs` (`ClientType`)  
- `crates/codegen/xai-grok-pager/src/app/cli.rs` (`ServeArgs`)  
- `crates/codegen/xai-grok-pager/src/headless/reducer/`（语义参考 only）  
- `crates/codegen/xai-acp-lib/`  
- User guide：`14`–`17`、`22`、`23`、`15-agent-mode.md`  
- ACP：https://agentclientprotocol.com  

---

## PR Plan

有序、可独立 merge。**安全与权限前移**；远程 dogfood 在 cut line 之后。

### PR1 — Serve 可组合 Router + WS 回归 + health

- **标题**：`agent serve: composable axum routes, /api/health, WS regression`
- **影响**：`server.rs`；`ServerConfig` 扩展点；**现有** `ws://…/ws?server-key=` 客户端 smoke 测试（远程 TUI / 原始 ACP）  
- **依赖**：无  
- **说明**：零回归是硬门禁。

### PR1b — Bind/secret 策略 + constant-time auth + 日志脱敏

- **标题**：`agent serve: non-loopback policy, min secret length, redact banners`
- **影响**：启动校验；auth compare；`print_serve_startup_info` 默认不打印 full secret URL  
- **依赖**：PR1  
- **说明**：**安全先于 UI**；G2 的硬前置。

### PR2 — Session list：同源 `list_summaries` 薄 REST（可选）

- **标题**：`web api: session list thin view of Summary / list_summaries`
- **影响**：`agent/web/`；字段 1:1 `Summary`；与 ACP list 一致性测试  
- **依赖**：PR1  
- **说明**：可关闭；SPA 仍须实现 ACP list。

### PR3 — CLI `grok web` / `--ui` + clap 转发 AgentArgs

- **标题**：`cli: grok web entrypoint, serve --ui, flag placement`
- **影响**：`cli.rs`、`pager-bin`、`server.rs`（`ServerConfig.enable_ui` + placeholder HTML）；文档化 `grok agent --always-approve serve --ui`  
- **依赖**：PR1, PR1b  
- **合并标准**：help 正确；非 loopback 无 flag 启动失败。  
- **实现要点**：
  - `ServeArgs`: `--ui` / `--no-ui` / `GROK_WEB_UI`；`ui_enabled()`（`--no-ui` 优先）；**serve-local** `--cwd`（`chdir`，非顶层 global）
  - `AgentCommonArgs` 共享 agent-level flags，flatten 进 `AgentArgs` 与 `WebArgs`（防漂移）
  - `Command::Web(WebArgs)`：`into_agent_args()` → `AgentCmd::Serve` 且默认 `ui=true`
  - clap 位置：`AgentArgs` flags 在 mode 前；serve flags 在 mode 后（`AgentArgs` / `WebArgs` `after_help`）
  - cwd：`grok web --cwd DIR` / `agent serve --cwd DIR`（ServeArgs）；或 `grok --cwd DIR web`（顶层、非 global，避免与 `workspace start --cwd` dual-bind）
  - UI 路由：`enable_ui` 时 `GET /` + `/index.html` 返回 placeholder（SPA 见 PR4）；不遮蔽 `/api`/`/ws`
  - 裸 `serve` 默认无 UI

### PR4 — 静态托管 + embed / `GROK_WEB_DIST` 策略 + CI 说明

- **标题**：`web: ServeDir, SPA fallback, feature web-ui embed policy`
- **影响**：fallback 不遮蔽 `/api`/`/ws`；CI 文档  
- **依赖**：PR1, PR3  

### PR5 — SPA 脚手架 + ACP 客户端 + **钉住类型** + client identity

- **标题**：`xai-grok-web: scaffold, ACP client, grok-build-web identity`
- **影响**：新前端包；`clientIdentifier=grok-build-web`；TS **手写/锁定**类型，钉住 ACP crate 版本（**无** codegen 门禁，KD24）  
- **依赖**：PR4  
- **说明**：**禁止** dogfood 默认 `--always-approve` 作为唯一路径；本地可用 yolo 仅作开发捷径并在 README 警告。

### PR5b — `ClientType::GrokBuildWeb` 枚举（尽早）

- **标题**：`workspace: add ClientType::GrokBuildWeb + from_client_identifier`
- **影响**：`xai-grok-workspace/src/permission/types.rs`（及 telemetry/user-agent 映射）；`from_client_identifier("grok-build-web")`；prompter 将 `GrokBuildWeb` 走 **Generic 系 option 分支**（**不**加入 `client_supports_enable_always_approve`）；单元测试：不落到 `GrokWeb`  
- **依赖**：可与 PR5 并行；建议在 PR6b 权限 e2e 前合并  
- **说明**：KD22；后续 Phase 再为该 variant 开 enable-always-approve。

### PR6a — Server：selective pending client-RPC queue

- **标题**：`agent serve: queue RequestPermission + folder_trust across reconnect`
- **影响**：`server.rs` / relay；allow-list、depth/bytes、TTL=30m、drain-after-initialize、fail-closed；单元测试 disconnect→reconnect  
- **依赖**：PR1, PR5 可并行 UI，但 queue 可先合  
- **说明**：见 Queue design；**不**缓冲 `SessionNotification`。

### PR6b — SPA：permission + folder trust UI + 重连 load

- **标题**：`web ui: dynamic permission options, folder trust modal, session/load on reconnect`
- **影响**：SPA；wire 与 `FolderTrustRequest`/`Response` 一致；`clientCapabilities.meta["x.ai/folderTrust"]`  
- **依赖**：PR5, PR6a  
- **说明**：与 PR6a 一起构成 **Loopback dogfood cut line**；bash/edit/MCP/web_fetch 选项渲染测试。

### PR7 — 流式 transcript + tool 卡片 + 64KB 截断 + 映射表

- **标题**：`web ui: SessionUpdate mapping table + tool cards`
- **影响**：SPA 映射表文档化在 `web/MAPPING.md`；虚拟列表  
- **依赖**：PR6b（可与 PR6 部分并行，但合并在权限之后以免半吊子远程试用）

### PR8 — Session resume 联调（ACP list + load）

- **标题**：`web ui: resume via session/load + list parity tests`
- **影响**：SPA；与 TUI 创建 session 互通  
- **依赖**：PR2, PR6a, PR6b, PR7  

### PR9 — Pair/ticket 移动鉴权 + CSP + 移动布局

- **标题**：`web: pair tickets, CSP, mobile layout`
- **影响**：`/api/pair`、cookie、ticket query；CSP headers  
- **依赖**：PR1b, PR8  
- **说明**：**远程/Tailscale dogfood cut line**。Ticket **追加**鉴权；PR1 WS master-secret 回归测试必须仍绿。

### PR10 — 用户文档 + Day-0 checklist + changelog

- **标题**：`docs: Web UI guide, remote access, dual-secret model`
- **影响**：`25-web-ui.md`；安全模型；明确非 phone bootstrap  
- **依赖**：PR9  

### 后续（GA 后 / Phase 2+）

- `GrokBuildWeb` 加入 `client_supports_enable_always_approve` + SPA option-id 副作用（枚举本身已在 **PR5b**）  
- 共享 TS/ACP codegen 或 schema crate（KD24）  
- slash / dashboard / 文件树 / device-code / leader 共享 / sandbox WS  
- Windows + 反向代理一等 CI（若产品需要；MVP 为 best-effort，KD25）  

---

## Appendix A — Middleware & error types（实现备忘）

```text
enum ServeError {
  Unauthorized,
  SecretTooWeak { min: usize },
  NonLoopbackDenied,
  TicketExpired,
  PairFailed,
  Internal(String),
}
→ HTTP status mapping 401/403/400/500
```

---

## Appendix B — 工程师实现检查清单

- [ ] `ClientType::GrokBuildWeb` 存在且 `from_client_identifier("grok-build-web")` 映射正确（**不**落到 `GrokWeb`）  
- [ ] MVP 下 `GrokBuildWeb` 权限选项集与 Generic 系一致（无 enable-always-approve）  
- [ ] Permission UI 动态 options  
- [ ] Initialize 设置 `clientCapabilities.meta["x.ai/folderTrust"].interactive = true`（集成测试：`parse_interactive_trust_capability` → true）  
- [ ] Folder trust 处理 `sessionId/cwd/workspace/configKinds`；响应 `{outcome: trust|reject}`  
- [ ] Pending queue：allow-list only、depth/bytes、30m TTL、drain after initialize  
- [ ] 断线中 permission/trust → 重连可应答  
- [ ] Supersede 第二连接  
- [ ] Summary 用 `info.id`（无自造 sessionId）  
- [ ] `/ws` master secret **与** ticket 均可用  
- [ ] constant-time secret compare  
- [ ] 非 loopback 硬失败  
- [ ] WS 回归测试旧客户端（`?server-key=`）  
- [ ] 映射表覆盖未知 variant  
- [ ] mid-session `x.ai/yolo_mode_changed` payload 与 pager 一致  

---

## Revision History

| 日期 | 版本 | 说明 |
|------|------|------|
| 2026-08-02 | 0.1 | 初稿 |
| 2026-08-02 | 0.2 | 评审修订：权限/身份/重连/安全/folder-trust/Summary/PR 重排/Key Decisions 扩展 |
| 2026-08-02 | 0.3 | 线协议对齐代码；Queue design 细化；Summary `info.id`；yolo notification；master-secret 鉴权不变式 |
| 2026-08-02 | 0.4 | 产品终裁：`GrokBuildWeb` 尽早引入；Host 认证足够；TS codegen 延后；Linux 优先；PR5b；Open Questions 收敛 |
