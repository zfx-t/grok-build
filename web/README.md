# Grok Build Web (`xai-grok-web`)

Browser SPA for the local Grok Build host agent. Talks **ACP over WebSocket**
to `GET /ws` with identity:

| Field | Value |
|-------|--------|
| `clientInfo.name` | `grok-build-web` |
| `params._meta.clientIdentifier` | **`grok-build-web`** (**not** `grok-web`) |
| Folder trust capability | `clientCapabilities._meta["x.ai/folderTrust"].interactive = true` |

Hand-written TypeScript ACP types live under `src/acp/` (no codegen). They are
locked against host `agent-client-protocol` **0.10.x**.

This package builds into **`web/dist`**, which PR4 serves via:

1. `ServerConfig.static_dir`
2. env **`GROK_WEB_DIST`** (e.g. `web/dist`)
3. cargo feature **`web-ui`** embed of `web/dist/index.html`
4. built-in placeholder

## Dev

```bash
cd web
npm install
npm test          # identity / folder-trust initialize shape
npm run dev
```

### Auth (PR9 / KD21)

1. **Pair** — paste master secret once → `POST /api/pair` → short-lived ticket
   (memory) + `Set-Cookie: grok_web_session` (HttpOnly; Secure on HTTPS).
2. **Connect** — SPA uses `?ticket=` on WebSocket (browsers cannot set WS
   `Authorization`). Automation / remote TUI may still use `?server-key=` /
   Bearer **master secret** (additive; pair does not revoke it).
3. Master secret is **never** written to `localStorage`. Non-secret prefs
   (cwd, optional WS URL) may be saved.

Vite defaults to `http://127.0.0.1:5173` and proxies `/api` + `/ws` to
`http://127.0.0.1:2419` (override with `GROK_WEB_DEV_PROXY`).

On the host (separate terminal):

```bash
# from repo root — enable UI and set a known secret for local dogfood
export GROK_AGENT_SECRET='local-dev-secret-ok'   # ≥12 chars on loopback
export GROK_WEB_DIST="$PWD/web/dist"             # optional if using Vite proxy only
# cargo run -p xai-grok-pager-bin -- web --bind 127.0.0.1:2419
# or: grok web
```

Open the UI, **Pair** with the serve secret, set an **absolute** host `cwd`,
**Connect**, and chat.

### Warning: `--always-approve` / yolo

Do **not** rely on host `--always-approve` as the only dogfood path. Prefer
interactive permission prompts in the UI. Local yolo (`session/new` `_meta.yoloMode`
or `x.ai/yolo_mode_changed`) is a development shortcut only.

## Build

```bash
cd web
npm install
npm run build
# → web/dist/index.html + hashed assets
```

Serve the built assets from the agent process:

```bash
export GROK_WEB_DIST="$PWD/web/dist"
# cargo run -p xai-grok-pager-bin -- web --bind 127.0.0.1:2419
```

CI embed path (feature `web-ui`): build this package first so
`web/dist/index.html` exists, then `cargo build … --features web-ui`.

## Layout

```text
web/
  MAPPING.md                   # SessionUpdate → UI + session list field map
  src/
    acp/
      identity.ts              # grok-build-web constants
      initialize.ts            # pure buildInitializeParams() (tested)
      initialize.test.ts
      permissionOptions.ts     # dynamic option label/kind helpers (tested)
      permissionOptions.test.ts
      sessionUpdate.ts         # pure SessionUpdate apply + 64KB truncate (tested)
      sessionUpdate.test.ts
      sessionList.ts            # Summary field map, REST+ACP normalize (PR8)
      sessionList.test.ts      # REST ↔ ACP parity + info.id resume contract
      types.ts                 # locked hand-written ACP types (+ session/load)
      client.ts                # WebSocket JSON-RPC client (+ listSessions)
    components/
      Transcript.tsx           # windowed list, tool/thought/unsupported cards
      shell/
        Composer.tsx           # sticky composer + SlashPalette integration
        SlashPalette.tsx       # / command listbox (insert-only)
        slashCommands.ts       # stub catalog + pure filter helpers
        StatusBar.tsx
        …
    App.tsx                    # connect, session list, resume, chat, sheets
    main.tsx
  dist/                        # vite build output (served by host)
  package.json
  vite.config.ts
```

## Auth to `/ws`

- Browser: `ws(s)://host/ws?server-key=<secret>` (headers cannot be set).
- Non-browser clients may use `Authorization: Bearer <secret>` instead.

## Interactive UX (PR6b)

| Surface | Behavior |
|---------|----------|
| Permission | Bottom sheet (mobile) / modal (desktop). Renders **server-provided** `options[]` only (`optionId` + `name`/`label` + `kind`). Responds with selected `optionId`. |
| Folder trust | Sheet shows `cwd`, `workspace`, `configKinds`. Trust / Don't trust → `{ outcome: "trust" \| "reject" }`. |
| Stop | Composer **Stop** → `session/cancel` notification (enabled only while streaming). |
| Reconnect | Unexpected WS drop → **ReconnectBanner** + `reconnectDelayMs` (no system countdown spam) → re-`initialize` → `session/load` active session. |
| StatusBar | Full `ConnectionState` fold (`connecting` / `handshaking` / `ready` / `reconnecting` / `error`); global **ErrorBanner** for connection/auth errors. |
| Empty Main | CTAs when unpaired / disconnected / no session. |
| SlashPalette | Type `/` in composer → filter stub skills/commands · ↑↓ · Enter/Tab inserts `/name ` · Esc closes. Insert only (no browser skill execution). |

## Session list + resume (PR8)

| Surface | Behavior |
|---------|----------|
| List (preferred) | ACP `_x.ai/session_summaries/session_list` (cwd) or `workspace_list_recent` |
| List (boot) | REST `GET /api/sessions` (+ optional `?cwd=`) with serve secret |
| Row fields | Host **`Summary`**: `info.id`, `info.cwd`, `session_summary`, `num_messages`, … |
| Resume | Select row → `session/load` `{ sessionId: info.id, cwd: info.cwd }` → transcript replay |
| TUI interop | Same on-disk Summary / `list_summaries` filter as TUI `/resume` |
| New session | `session/new` (Connect + New, or New while connected) |

Parity tests: `src/acp/sessionList.test.ts` (REST envelope vs ACP envelope key fields).

## Transcript + tool cards (PR7)

| Surface | Behavior |
|---------|----------|
| Mapping table | Documented in **`MAPPING.md`**; pure apply in `sessionUpdate.ts`. |
| Agent / user text | Streaming chunks coalesce into bubbles. |
| Thinking | Collapsible thought cards (`agent_thought_chunk`). |
| Tool call | Card keyed by `toolCallId` (title, name, kind, status, input). |
| Tool update | Merges status / output; **output truncated at 64 KiB** UTF-8. |
| Plan / mode / commands | Inline cards / system lines. |
| Unknown variants | Generic collapsible “unsupported update” + raw JSON — **no crash**. |
| Long transcripts | Simple tail window (`TRANSCRIPT_WINDOW_SIZE = 120`) with “Show earlier”. |

Identity, permission options, SessionUpdate mapping, and session-list parity
are covered by `npm test` (`initialize`, `permissionOptions`, `sessionUpdate`,
`sessionList`).

## MVP scope

Scaffold + ACP client + identity + connect + session/new + session/load
(reconnect + resume picker) + ACP/REST session list + prompt + SessionUpdate
transcript mapping + tool cards + dynamic permission / folder-trust sheets.

Out of scope (later PRs): pair tickets, CSP / mobile pair auth, full markdown
parity, true virtual DOM list.
