# SessionUpdate → UI mapping

Normative SPA mapping for ACP `session/update` notifications
(`params.update.sessionUpdate`). Hand-written TypeScript types live in
`src/acp/types.ts`; pure reducers in `src/acp/sessionUpdate.ts`.

**Pinned protocol:** host `agent-client-protocol` **0.10.x** / schema ~**0.11**  
(wire: camelCase fields, `sessionUpdate` tag in **snake_case**).

This table is the SPA contract (Key Decision 14). It mirrors pager headless
reducer **semantics** but does **not** import pager `pub(crate)` types.

## Mapping table

| ACP `sessionUpdate` | UI surface | Notes |
|---------------------|------------|--------|
| `user_message_chunk` | User bubble (stream append) | Host may echo the local prompt; SPA skips one echo when it already rendered the user row. |
| `agent_message_chunk` | Agent bubble (stream append) | Closes open thought stream. Chunks coalesce into one bubble until another update kind breaks the stream. |
| `agent_thought_chunk` | Collapsible **thinking** card | Expanded while streaming (`streaming: true` on the item); **collapsed by default after stream ends**. SVG chevron. |
| `tool_call` | **Tool card** (create / replace) | Keyed by `toolCallId`. **Compact one-line row** by default; expand for input/output. |
| `tool_call_update` | **Tool card** (merge) | Same `toolCallId`. Updates status, content, `rawOutput` / `rawInput`. Large payload **truncated at 64 KiB**. Content `type:diff` → structured `tool.diffs` + App `sessionChanges`. |
| `plan` | Inline plan card | Renders `entries[]` (`content`, `status`, `priority`). Full replace per ACP. |
| `available_commands_update` | Compact system-style chip row | Slash source for Phase 2; MVP lists command names only. |
| `current_mode_update` | System line | Shows `currentModeId`. |
| `config_option_update` | System line | Count of `configOptions` (details Phase 2). |
| `session_info_update` | System line | Title / metadata snippet when present. |
| **unknown / XAI extras** | Generic **unsupported update** card | Collapsed raw JSON; **must never crash** the transcript. |

### XAI extension updates (non-exhaustive)

Host may emit `x.ai/*` or custom `sessionUpdate` strings (e.g.
`tool_call_delta_chunk`, `subagent_finished`, `pending_interaction`). These
are **not** first-class MVP cards — they fall through to the generic
unsupported card with the raw JSON payload.

## Tool card fields

| Source field (wire) | Card field |
|---------------------|------------|
| `toolCallId` | Stable merge key |
| `title` | Card title |
| `kind` / `_meta["x.ai/tool"].kind` | Kind chip (`read`, `edit`, `execute`, …) |
| `_meta["x.ai/tool"].name` → else `title` → else `kind` → `"tool"` | Tool name |
| `status` | `pending` / `in_progress` / `completed` / `failed` (and future tokens) |
| `rawInput` | Input summary (compact JSON / string, short) |
| `rawOutput` + `content` | Output preview, **≤ 64 KiB** UTF-8 after truncation |
| `content[]` with `type: "diff"` | `tool.diffs[]` (`path`, `oldText?`, `newText`, `+added`/`−removed`, preview `lines`) + merge into App `sessionChanges` Map |
| `locations[]` | Optional path chips |

### 64 KiB truncation

Constant: `TOOL_OUTPUT_MAX_BYTES = 65536` (`src/acp/sessionUpdate.ts`).

1. Prefer stringifying `rawOutput` when present; else extract text from
   `content` blocks; else empty.
2. Measure UTF-8 byte length (`TextEncoder`).
3. If over limit, keep a valid UTF-8 prefix of 64 KiB and append  
   `… [truncated: showing N of M bytes]`.
4. Set `truncated: true` on the card so the UI can badge “truncated”.

Truncation is **display-only** — the host still holds full tool results.

## Streaming rules

1. Consecutive `agent_message_chunk` append to the same agent item.
2. Consecutive `agent_thought_chunk` append to the same thought item.
3. Any non-chunk update (tool / plan / mode / …) **breaks** both stream
   cursors so the next chunk starts a new bubble.
4. `tool_call` for an existing `toolCallId` updates in place (session/load
   replay may re-emit).
5. `tool_call_update` without a prior card **creates** a card (load / late
   update safety).

## Unknown variants (no-crash invariant)

```ts
// sessionUpdate not in the known set →
{ role: "unsupported", sessionUpdate, rawJson: JSON.stringify(update) }
```

- Parsing uses defensive field access (`typeof` / optional chaining).

## Session list + resume (PR8)

List rows are host **`Summary`** JSON (same on-disk shape as TUI `/resume`).

| UI need | Wire field | Notes |
|---------|------------|--------|
| Session id for `session/load` | **`info.id`** | Never invent top-level `sessionId` |
| Workspace for load/new | **`info.cwd`** | TUI-created sessions interop |
| Title | **`session_summary`** | Host backfills `generated_title` into this for ACP+REST |
| Message count | **`num_messages`** | Not `messageCount` |
| Model | **`current_model_id`** | Plain string on the wire |
| Activity sort | **`last_active_at`** ?? `updated_at` | Newest first in SPA |

### Sources

| Prefer when | Method / path | Envelope |
|-------------|----------------|----------|
| WS ready | ACP `_x.ai/session_summaries/session_list` | `{ session_summaries: Summary[] }` |
| WS ready, no cwd | ACP `_x.ai/session_summaries/workspace_list_recent` | `Summary[]` |
| Boot / offline | REST `GET /api/sessions` | `{ sessions: Summary[] }` |

Envelope key differs; **row fields do not**. Pure helpers + parity tests: `src/acp/sessionList.ts`.

### Resume

Pick row → `session/load` with `{ sessionId: info.id, cwd: info.cwd, mcpServers: [] }` → host replays transcript as `session/update` (mapping above).
- Missing `sessionUpdate` → `"<missing>"`.
- Circular / non-JSON values stringified with a try/catch fallback.
- Render path never throws: raw JSON sits in a `<details>` block.

## Transcript windowing

Long sessions can grow large. MVP uses **simple tail windowing** (no extra
deps):

| Constant | Default | Meaning |
|----------|---------|---------|
| `TRANSCRIPT_WINDOW_SIZE` | `120` | When more items exist, render only the last N unless the user expands. |

UI shows “Show earlier (K)” when `items.length > WINDOW`. Not a true virtual
DOM list; enough for phone dogfood without jank on typical transcripts.

## Shell layout (OpenCode-style, v0.4)

| Region | Component | Notes |
|--------|-----------|--------|
| StatusBar | `shell/StatusBar.tsx` | Connection fold, cwd, Changes + Settings toggles |
| SessionRail | `shell/SessionRail.tsx` | List / pair / cwd / connect |
| MainColumn | `Transcript` + `Composer` | OpenCode-simple chat; empty CTAs via `emptySlot` |
| Changes | `ChangesPanel.tsx` | Git-like session file overview (KD-UI-28) |
| Slash | `SlashPalette.tsx` | `/` insert-only catalog (PR-UI-5b) |

**Not present:** Inspector column, tool-JSON side panel, `--inspector-width`, or
persisted `inspectorOpen` (legacy key is read-once into `changesOpen` only).

## Session changes (PR-UI-4 / 4c / PR-UI-7)

P0 aggregation (presentation only — **wire protocol unchanged**):

1. On `tool_call` / `tool_call_update`, parse `content` blocks with `type: "diff"`
   (`path`, `oldText?`, `newText` camelCase).
2. Compute line stats (`+n` / `−m`) and attach to the tool card as `diffs`.
3. App merges into `sessionChanges: Map<path, FileChange>` (last write wins).
4. Edit tools may show an **open in Changes** link; `ChangesPanel` selects the path.
5. **ChangesPanel** (PR-UI-4c / KD-UI-28 + PR-UI-7 polish):
   - Summary strip: `+total −total · N files`
   - File list: `M/A/D` (never blank — `?` fallback) + path label (never blank —
     `(unnamed path)`) + per-file `+n −m`
   - **Keyboard select:** ↑↓ wrap · Home/End · roving `tabIndex` + `aria-activedescendant`
   - Unified mono diff viewer (green add / red del); empty body → “No line changes…”
   - Empty session: centered copy (not a debug dump); **Copy patch** / **Copy all**
   - **Explicitly not Inspector** — no tool JSON / WS debug / session meta

Helpers: `changesListNav.ts` (labels + `nextListIndex`); patch formatters in
`sessionUpdate.ts`.

## Transcript presentation props (KD-UI-13)

| Prop | Meaning |
|------|---------|
| `streaming?` | Show stream caret on the latest agent bubble |
| `emptySlot?` | MainColumn empty CTAs (pair / connect / new session) |
| `onOpenChanges?` | Optional deep-link into Changes column |

These are **UI props only** — not ACP methods or fields.

## Connection chrome (PR-UI-5)

| Signal | Surface |
|--------|---------|
| Raw `ConnectionState` | `data-connection` on `.app-shell`; StatusBar tooltip |
| Folded visual | `visualConnection` → StatusBar dot + label (`disconnected` / `connecting` / `handshaking` for open\|initialized / `ready` / `error` / `reconnecting`) |
| `reconnecting` + `reconnectDelayMs` | **ReconnectBanner** primary (`Reconnecting in Ns…`); no system-transcript countdown spam |
| Global `error` | **ErrorBanner** under StatusBar (`role="alert"`); `listError` stays in SessionRail |
| Empty Main | CTAs: Pair → Connect → New session / Browse → soft “Message the agent…” |
| Composer | Pinned by main-column flex; Send primary; Stop active while `streaming`; disabled when `!canChat` / `busy` / `reconnecting` |

Helpers + unit tests: `src/components/shell/connectionVisual.ts`.

## Implementation map

| Concern | Path |
|---------|------|
| Types | `src/acp/types.ts` |
| Pure apply / truncate / diff parse | `src/acp/sessionUpdate.ts` |
| Unit tests | `src/acp/sessionUpdate.test.ts` |
| Render (cards + window) | `src/components/Transcript.tsx` |
| StatusBar / Composer / banners / slash | `src/components/shell/*` |
| Wire into SPA + `sessionChanges` | `src/App.tsx` |
| ChangesPanel UI | `src/components/ChangesPanel.tsx` |
| Changes list nav / labels | `src/components/changesListNav.ts` |
| Unified patch helpers | `formatFilePatch` / `formatSessionPatch` in `sessionUpdate.ts` |
| UI prefs (`changesOpen` only) | `src/uiPrefs.ts` |

## Slash palette (PR-UI-5b)

| Item | Behavior |
|------|----------|
| Trigger | Composer value matches `/^\/[\w-]*$/` (single slash token) |
| Catalog | **P0 stub** in `src/components/shell/slashCommands.ts` (`/help` `/review` `/design` `/execute-plan` …) |
| Filter | Case-insensitive prefix on command `name` |
| Keys | ↑↓ move · Enter/Tab insert `/name ` · Esc dismiss |
| a11y | Combobox textarea + `listbox` / `option` + `aria-activedescendant` |
| Empty | “No matching commands” option when filter yields nothing |
| Insert only | Browser **does not** execute skills — host agent handles `/skill` in the prompt |
| Phase 2 | Live catalog from `available_commands_update` (not yet wired) |

## Out of scope (later PRs)

- Full markdown / syntax highlight parity with TUI
- Live slash catalog from `available_commands_update` (consume host list)
- Shared TS codegen from ACP crate
- True virtualization (`@tanstack/virtual`) if windowing proves insufficient
- Host `git status` / `git diff` API (P1)
- **Inspector** (permanently cancelled — KD-UI-23′ / KD-UI-28)
