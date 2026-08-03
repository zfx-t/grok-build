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

## Product shape (OpenCode-style shell)

The UI is an **OpenCode-inspired coding-agent shell**, not a centered form page:

```text
┌ StatusBar (connection · cwd · Changes · Settings) ─────────────────────┐
│ ErrorBanner / ReconnectBanner (when needed)                            │
├ SessionRail ──┬── MainColumn (chat) ──────────┬── Changes (git-like) ──┤
│ sessions      │  empty CTAs / Transcript      │  +n −m · N files       │
│ pair / cwd    │  compact tools · thought fold │  file list (↑↓)        │
│               │  Composer + SlashPalette      │  unified diff          │
└───────────────┴───────────────────────────────┴────────────────────────┘
```

| Column | Role |
|--------|------|
| **SessionRail** | Session list, pair (when needed), cwd, connect / new / resume |
| **MainColumn** | OpenCode-simple chat: streaming bubbles, collapsed thinking, one-line tools, sticky Composer with `/` slash palette |
| **Changes** | Session-scoped **git-like** file list + diff (KD-UI-28). **Not** Inspector — no tool JSON / WS debug |

Desktop ≥1280px: three columns (Changes collapsible). Below that: rail and
Changes become drawers (StatusBar toggles); Esc closes one surface at a time
(permission sheet never Esc-dismisses).

## Serving `web/dist` (real SPA)

This package builds into **`web/dist`**. The host agent serves static assets via
PR4 priority:

1. `ServerConfig.static_dir`
2. env **`GROK_WEB_DIST`** (absolute path recommended, e.g. `$PWD/web/dist`)
3. cargo feature **`web-ui`** embed of `web/dist/index.html` (+ assets when built into the binary)
4. built-in placeholder HTML (not the full SPA)

**Dogfood the real SPA** (not the placeholder):

```bash
cd web && npm install && npm run build
export GROK_WEB_DIST="$PWD/dist"   # or "$REPO_ROOT/web/dist" from repo root
export GROK_AGENT_SECRET='local-dev-secret-ok'   # ≥12 chars on loopback
# cargo run -p xai-grok-pager-bin -- web --bind 127.0.0.1:2419
# or: grok web
```

If `GROK_WEB_DIST` is unset and the binary was not built with `web-ui` after a
SPA build, you get the **placeholder** page only. Vite dev (`npm run dev`)
proxies `/api` + `/ws` and does not need `GROK_WEB_DIST`.

CI embed path: build this package first so `web/dist/index.html` exists, then
`cargo build … --features web-ui`.

## Dev

```bash
cd web
npm install
npm test          # acp pure helpers + shell/a11y unit tests
npm run dev
```

### Auth (PR9 / KD21)

1. **Pair** — paste master secret once → `POST /api/pair` → short-lived ticket
   (memory) + `Set-Cookie: grok_web_session` (HttpOnly; Secure on HTTPS).
2. **Connect** — SPA uses `?ticket=` on WebSocket (browsers cannot set WS
   `Authorization`). Automation / remote TUI may still use `?server-key=` /
   Bearer **master secret** (additive; pair does not revoke it).
3. Master secret is **never** written to `localStorage`. Non-secret prefs
   (cwd, optional WS URL, Changes open) may be saved.

Vite defaults to `http://127.0.0.1:5173` and proxies `/api` + `/ws` to
`http://127.0.0.1:2419` (override with `GROK_WEB_DEV_PROXY`).

On the host (separate terminal):

```bash
# from repo root — enable UI and set a known secret for local dogfood
export GROK_AGENT_SECRET='local-dev-secret-ok'   # ≥12 chars on loopback
export GROK_WEB_DIST="$PWD/web/dist"             # serve built SPA from agent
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

## Layout (source)

```text
web/
  MAPPING.md                   # SessionUpdate → UI + session list + Changes + slash
  src/
    acp/
      identity.ts              # grok-build-web constants
      initialize.ts            # pure buildInitializeParams() (tested)
      permissionOptions.ts     # dynamic option label/kind helpers (tested)
      sessionUpdate.ts         # SessionUpdate apply, 64KB truncate, sessionChanges
      sessionList.ts           # Summary field map, REST+ACP normalize
      types.ts                 # locked hand-written ACP types (+ session/load)
      client.ts                # WebSocket JSON-RPC client
    components/
      ChangesPanel.tsx         # git-like file list + diff (not Inspector)
      changesListNav.ts        # path/status labels + list keyboard helpers
      Transcript.tsx           # windowed list, compact tools, thought fold
      shell/
        Composer.tsx           # sticky composer + SlashPalette integration
        SlashPalette.tsx       # / command listbox (insert-only)
        slashCommands.ts       # stub catalog + pure filter helpers
        StatusBar.tsx
        SessionRail.tsx
        SettingsDrawer.tsx
        …
      ui/
        useFocusTrap.ts
        escapeLayer.ts         # Esc priority matrix
    App.tsx                    # shell state, sessionChanges, banners, sheets
    uiPrefs.ts                 # changesOpen (+ migrate old inspectorOpen read)
    main.tsx
  dist/                        # vite build output (served by host via GROK_WEB_DIST)
  package.json
  vite.config.ts
```

## Auth to `/ws`

- Browser: prefer pair ticket (`?ticket=`); fallback `?server-key=<secret>`.
- Non-browser clients may use `Authorization: Bearer <secret>` instead.

## Interactive UX

| Surface | Behavior |
|---------|----------|
| Permission | Bottom sheet (mobile) / modal (desktop). Server-provided `options[]` only. Esc does **not** dismiss. |
| Folder trust | Sheet shows `cwd`, `workspace`, `configKinds`. Trust / Don't trust. |
| Stop | Composer **Stop** → `session/cancel` while streaming. |
| Reconnect | **ReconnectBanner** + `reconnectDelayMs` → re-`initialize` → `session/load`. |
| StatusBar | Full `ConnectionState` fold; **Changes** + **Settings** toggles. |
| Empty Main | CTAs: Pair → Connect → New session / Browse → soft “Message the agent…”. |
| SlashPalette | Type `/` in composer → filter stub skills · ↑↓ · Enter/Tab inserts `/name ` · Esc closes. Insert only (host executes). |
| Changes | Summary `+n −m · N files`, file list (`M/A/D` + path + stats), ↑↓/Home/End select, unified diff, **Copy patch** / **Copy all**. Empty state when no session edits. |
| a11y | Focus trap + `inert` on drawers/sheets; Esc matrix (permission → settings → changes → rail). |

## Session list + resume (PR8)

| Surface | Behavior |
|---------|----------|
| List (preferred) | ACP `_x.ai/session_summaries/session_list` (cwd) or `workspace_list_recent` |
| List (boot) | REST `GET /api/sessions` (+ optional `?cwd=`) with serve secret |
| Row fields | Host **`Summary`**: `info.id`, `info.cwd`, `session_summary`, `num_messages`, … |
| Resume | Select row → `session/load` `{ sessionId: info.id, cwd: info.cwd }` → transcript replay |
| TUI interop | Same on-disk Summary / `list_summaries` filter as TUI `/resume` |
| New session | `session/new` (Connect + New, or New while connected) |

Parity tests: `src/acp/sessionList.test.ts`.

## Transcript + tool cards (PR7 / PR-UI-4)

| Surface | Behavior |
|---------|----------|
| Mapping table | Documented in **`MAPPING.md`**; pure apply in `sessionUpdate.ts`. |
| Agent / user text | Streaming chunks coalesce into bubbles. |
| Thinking | Collapsible thought cards; **collapsed after stream ends**. |
| Tool call | Compact one-line card by default; expand for I/O. |
| Tool update | Merges status / output; **output truncated at 64 KiB** UTF-8. |
| Diff content | Structured `tool.diffs` + App `sessionChanges` → Changes panel. |
| Edit tools | Optional **open in Changes** deep-link. |
| Unknown variants | Generic collapsible “unsupported update” + raw JSON — **no crash**. |
| Long transcripts | Tail window (`TRANSCRIPT_WINDOW_SIZE = 120`) with “Show earlier”. |

## Explicit non-goals

- **No Inspector** right column (tool JSON dump / WS debug / session meta). Settings holds connection prefs; Changes holds file diffs only.
- Full markdown / syntax-highlight parity with TUI (later).
- Host `git status` / `git diff` API (P1; P0 is session-aggregated tool diffs).
- Browser-side skill execution (slash is insert-only).

## Tests

```bash
cd web && npm test && npm run build
```

Covered areas: identity/initialize, permission options, SessionUpdate + sessionChanges,
session-list parity, connection visual fold, slash filter, escape layer, Changes list nav.
