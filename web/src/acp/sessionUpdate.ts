/**
 * Pure SessionUpdate → transcript mapping (PR7).
 *
 * Normative table: web/MAPPING.md
 * Wire shapes: agent-client-protocol 0.10.x / schema ~0.11 (camelCase + snake_case tags).
 */

import type { ContentBlock, SessionUpdate } from "./types";

/** Max UTF-8 bytes retained for tool output / content preview. */
export const TOOL_OUTPUT_MAX_BYTES = 64 * 1024;

/** Tail window size for long transcripts (simple windowing, no virtual DOM lib). */
export const TRANSCRIPT_WINDOW_SIZE = 120;

/** Short summary length for rawInput preview. */
const INPUT_SUMMARY_CHARS = 280;

// ── Transcript item model ──────────────────────────────────────────────────

export interface ToolCardState {
  toolCallId: string;
  title: string;
  /** Canonical tool name when known (`_meta["x.ai/tool"].name`). */
  name: string;
  kind?: string;
  status?: string;
  inputSummary: string;
  outputPreview: string;
  /** True when output was cut at TOOL_OUTPUT_MAX_BYTES. */
  truncated: boolean;
  locations: Array<{ path?: string; line?: number }>;
}

export interface PlanEntryView {
  content: string;
  status?: string;
  priority?: string;
}

export type TextRoleItem = {
  id: string;
  role: "user" | "agent" | "thought" | "system" | "permission" | "trust";
  text: string;
  resolved?: boolean;
};

export type ToolRoleItem = { id: string; role: "tool"; tool: ToolCardState };
export type PlanRoleItem = { id: string; role: "plan"; entries: PlanEntryView[] };
export type CommandsRoleItem = { id: string; role: "commands"; commands: string[] };
export type ModeRoleItem = { id: string; role: "mode"; modeId: string };
export type UnsupportedRoleItem = {
  id: string;
  role: "unsupported";
  sessionUpdate: string;
  rawJson: string;
};

export type TranscriptItem =
  | TextRoleItem
  | ToolRoleItem
  | PlanRoleItem
  | CommandsRoleItem
  | ModeRoleItem
  | UnsupportedRoleItem;

/** Mutable streaming cursors held by the App (refs), not in React state. */
export interface StreamCursor {
  agentId: string | null;
  thoughtId: string | null;
  /** toolCallId → transcript item id */
  toolItemByCallId: Record<string, string>;
  /** When true, ignore the next user_message_chunk (local echo). */
  skipUserEcho: boolean;
}

export function createStreamCursor(): StreamCursor {
  return {
    agentId: null,
    thoughtId: null,
    toolItemByCallId: {},
    skipUserEcho: false,
  };
}

export function breakTextStreams(cursor: StreamCursor): void {
  cursor.agentId = null;
  cursor.thoughtId = null;
}

// ── Helpers ────────────────────────────────────────────────────────────────

export function uid(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function textFromContent(content: ContentBlock | undefined): string {
  if (!content) return "";
  if (content.type === "text" && typeof content.text === "string") {
    return content.text;
  }
  if (typeof (content as { text?: unknown }).text === "string") {
    return (content as { text: string }).text;
  }
  return "";
}

/**
 * Truncate a string to at most `maxBytes` UTF-8 bytes.
 * Appends a marker when truncated so the UI can show size.
 */
export function truncateToBytes(
  text: string,
  maxBytes: number = TOOL_OUTPUT_MAX_BYTES,
): { text: string; truncated: boolean; originalBytes: number } {
  const enc = new TextEncoder();
  const bytes = enc.encode(text);
  if (bytes.length <= maxBytes) {
    return { text, truncated: false, originalBytes: bytes.length };
  }
  // Decode a safe prefix; TextDecoder replaces incomplete sequences.
  const slice = bytes.subarray(0, maxBytes);
  const dec = new TextDecoder("utf-8", { fatal: false });
  let cut = dec.decode(slice);
  // Drop trailing replacement char from a split multi-byte sequence.
  if (cut.endsWith("\uFFFD")) {
    cut = cut.slice(0, -1);
  }
  const marker = `\n… [truncated: showing ${maxBytes} of ${bytes.length} bytes]`;
  return {
    text: cut + marker,
    truncated: true,
    originalBytes: bytes.length,
  };
}

/** Safe JSON stringify for previews / unsupported cards. */
export function safeStringify(value: unknown, space?: number): string {
  try {
    return JSON.stringify(value, null, space) ?? String(value);
  } catch {
    try {
      return String(value);
    } catch {
      return "[unserializable]";
    }
  }
}

/** Compact single-line-ish summary of tool input. */
export function summarizeInput(rawInput: unknown): string {
  if (rawInput === undefined || rawInput === null) return "";
  if (typeof rawInput === "string") {
    return rawInput.length > INPUT_SUMMARY_CHARS
      ? rawInput.slice(0, INPUT_SUMMARY_CHARS) + "…"
      : rawInput;
  }
  const s = safeStringify(rawInput);
  return s.length > INPUT_SUMMARY_CHARS
    ? s.slice(0, INPUT_SUMMARY_CHARS) + "…"
    : s;
}

/** Prefer rawOutput; else join text content blocks; then stringify content. */
export function extractToolOutput(update: {
  rawOutput?: unknown;
  content?: unknown;
}): { text: string; truncated: boolean } {
  let raw = "";
  if (update.rawOutput !== undefined && update.rawOutput !== null) {
    raw =
      typeof update.rawOutput === "string"
        ? update.rawOutput
        : safeStringify(update.rawOutput, 2);
  } else if (Array.isArray(update.content)) {
    const parts: string[] = [];
    for (const block of update.content) {
      if (!block || typeof block !== "object") {
        parts.push(safeStringify(block));
        continue;
      }
      const b = block as Record<string, unknown>;
      // ToolCallContent::Content wraps ContentBlock under `content`
      if (b.type === "content" && b.content && typeof b.content === "object") {
        const inner = b.content as ContentBlock;
        const t = textFromContent(inner);
        if (t) parts.push(t);
        else parts.push(safeStringify(b.content));
      } else if (b.type === "diff") {
        parts.push(safeStringify(b, 2));
      } else if (typeof b.text === "string") {
        parts.push(b.text);
      } else {
        parts.push(safeStringify(b));
      }
    }
    raw = parts.join("\n");
  } else if (update.content !== undefined && update.content !== null) {
    raw = safeStringify(update.content, 2);
  }

  const { text, truncated } = truncateToBytes(raw);
  return { text, truncated };
}

function toolNameFrom(update: Record<string, unknown>, title: string, kind?: string): string {
  const meta = update._meta as Record<string, unknown> | undefined;
  const xaiTool = meta?.["x.ai/tool"] as Record<string, unknown> | undefined;
  if (typeof xaiTool?.name === "string" && xaiTool.name) {
    return xaiTool.name;
  }
  if (title) return title;
  if (kind) return kind;
  return "tool";
}

function toolKindFrom(update: Record<string, unknown>, kind?: string): string | undefined {
  const meta = update._meta as Record<string, unknown> | undefined;
  const xaiTool = meta?.["x.ai/tool"] as Record<string, unknown> | undefined;
  if (typeof xaiTool?.kind === "string" && xaiTool.kind) {
    return xaiTool.kind;
  }
  return kind;
}

function parseLocations(raw: unknown): Array<{ path?: string; line?: number }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ path?: string; line?: number }> = [];
  for (const loc of raw) {
    if (!loc || typeof loc !== "object") continue;
    const l = loc as { path?: unknown; line?: unknown };
    out.push({
      path: typeof l.path === "string" ? l.path : undefined,
      line: typeof l.line === "number" ? l.line : undefined,
    });
  }
  return out;
}

function parsePlanEntries(raw: unknown): PlanEntryView[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((e) => {
    if (!e || typeof e !== "object") {
      return { content: safeStringify(e) };
    }
    const o = e as Record<string, unknown>;
    return {
      content: typeof o.content === "string" ? o.content : safeStringify(o),
      status: typeof o.status === "string" ? o.status : undefined,
      priority: typeof o.priority === "string" ? o.priority : undefined,
    };
  });
}

function asRecord(update: SessionUpdate): Record<string, unknown> {
  return update as unknown as Record<string, unknown>;
}

// ── Apply one SessionUpdate ────────────────────────────────────────────────

export interface ApplyResult {
  items: TranscriptItem[];
  cursor: StreamCursor;
  /** Id of the item that was created or last mutated (for scroll). */
  touchedId?: string;
}

/**
 * Fold a single ACP SessionUpdate into the transcript.
 * Never throws for unknown shapes — falls back to an unsupported card.
 */
export function applySessionUpdate(
  items: TranscriptItem[],
  update: SessionUpdate | null | undefined,
  cursor: StreamCursor,
): ApplyResult {
  try {
    return applySessionUpdateInner(items, update, cursor);
  } catch (e) {
    const id = uid();
    const rawJson = safeStringify(update, 2);
    const kind =
      update && typeof update === "object" && "sessionUpdate" in update
        ? String((update as { sessionUpdate?: unknown }).sessionUpdate ?? "<error>")
        : "<error>";
    return {
      items: [
        ...items,
        {
          id,
          role: "unsupported",
          sessionUpdate: kind,
          rawJson: `${rawJson}\n/* apply error: ${e instanceof Error ? e.message : String(e)} */`,
        },
      ],
      cursor,
      touchedId: id,
    };
  }
}

function applySessionUpdateInner(
  items: TranscriptItem[],
  update: SessionUpdate | null | undefined,
  cursor: StreamCursor,
): ApplyResult {
  if (!update || typeof update !== "object") {
    const id = uid();
    return {
      items: [
        ...items,
        {
          id,
          role: "unsupported",
          sessionUpdate: "<missing>",
          rawJson: safeStringify(update, 2),
        },
      ],
      cursor,
      touchedId: id,
    };
  }

  const rec = asRecord(update);
  const kind =
    typeof rec.sessionUpdate === "string" ? rec.sessionUpdate : "<missing>";

  // ── text chunks ────────────────────────────────────────────────────────
  if (
    kind === "agent_message_chunk" ||
    kind === "agent_thought_chunk" ||
    kind === "user_message_chunk"
  ) {
    const content = rec.content as ContentBlock | undefined;
    const chunk = textFromContent(content);
    if (!chunk) {
      return { items, cursor };
    }

    if (kind === "agent_message_chunk") {
      cursor.thoughtId = null;
      if (cursor.agentId) {
        const next = items.map((m) =>
          m.id === cursor.agentId && m.role === "agent"
            ? { ...m, text: m.text + chunk }
            : m,
        );
        return { items: next, cursor, touchedId: cursor.agentId };
      }
      const id = uid();
      cursor.agentId = id;
      return {
        items: [...items, { id, role: "agent", text: chunk }],
        cursor,
        touchedId: id,
      };
    }

    if (kind === "agent_thought_chunk") {
      cursor.agentId = null;
      if (cursor.thoughtId) {
        const next = items.map((m) =>
          m.id === cursor.thoughtId && m.role === "thought"
            ? { ...m, text: m.text + chunk }
            : m,
        );
        return { items: next, cursor, touchedId: cursor.thoughtId };
      }
      const id = uid();
      cursor.thoughtId = id;
      return {
        items: [...items, { id, role: "thought", text: chunk }],
        cursor,
        touchedId: id,
      };
    }

    // user_message_chunk
    if (cursor.skipUserEcho) {
      cursor.skipUserEcho = false;
      return { items, cursor };
    }
    breakTextStreams(cursor);
    const id = uid();
    return {
      items: [...items, { id, role: "user", text: chunk }],
      cursor,
      touchedId: id,
    };
  }

  // ── tool_call / tool_call_update ───────────────────────────────────────
  if (kind === "tool_call" || kind === "tool_call_update") {
    breakTextStreams(cursor);
    return applyToolUpdate(items, rec, cursor, kind);
  }

  // ── plan ───────────────────────────────────────────────────────────────
  if (kind === "plan") {
    breakTextStreams(cursor);
    const id = uid();
    const entries = parsePlanEntries(rec.entries);
    return {
      items: [...items, { id, role: "plan", entries }],
      cursor,
      touchedId: id,
    };
  }

  // ── available_commands_update ──────────────────────────────────────────
  if (kind === "available_commands_update") {
    breakTextStreams(cursor);
    const cmds = Array.isArray(rec.availableCommands)
      ? (rec.availableCommands as unknown[])
          .map((c) => {
            if (c && typeof c === "object" && typeof (c as { name?: unknown }).name === "string") {
              return (c as { name: string }).name;
            }
            return null;
          })
          .filter((n): n is string => Boolean(n))
      : [];
    const id = uid();
    return {
      items: [...items, { id, role: "commands", commands: cmds }],
      cursor,
      touchedId: id,
    };
  }

  // ── current_mode_update ────────────────────────────────────────────────
  if (kind === "current_mode_update") {
    breakTextStreams(cursor);
    const modeId =
      typeof rec.currentModeId === "string"
        ? rec.currentModeId
        : safeStringify(rec.currentModeId ?? "");
    const id = uid();
    return {
      items: [...items, { id, role: "mode", modeId }],
      cursor,
      touchedId: id,
    };
  }

  // ── config_option_update ───────────────────────────────────────────────
  if (kind === "config_option_update") {
    breakTextStreams(cursor);
    const n = Array.isArray(rec.configOptions) ? rec.configOptions.length : 0;
    const id = uid();
    return {
      items: [
        ...items,
        {
          id,
          role: "system",
          text: `Config options updated (${n}).`,
        },
      ],
      cursor,
      touchedId: id,
    };
  }

  // ── session_info_update ────────────────────────────────────────────────
  if (kind === "session_info_update") {
    breakTextStreams(cursor);
    const title =
      typeof rec.title === "string"
        ? rec.title
        : rec.title === null
          ? "(cleared)"
          : undefined;
    const id = uid();
    return {
      items: [
        ...items,
        {
          id,
          role: "system",
          text: title
            ? `Session info: title=${title}`
            : `Session info updated.`,
        },
      ],
      cursor,
      touchedId: id,
    };
  }

  // ── unknown / XAI extension ────────────────────────────────────────────
  breakTextStreams(cursor);
  const id = uid();
  return {
    items: [
      ...items,
      {
        id,
        role: "unsupported",
        sessionUpdate: kind,
        rawJson: safeStringify(update, 2),
      },
    ],
    cursor,
    touchedId: id,
  };
}

function applyToolUpdate(
  items: TranscriptItem[],
  rec: Record<string, unknown>,
  cursor: StreamCursor,
  kind: "tool_call" | "tool_call_update",
): ApplyResult {
  const toolCallId =
    typeof rec.toolCallId === "string" && rec.toolCallId
      ? rec.toolCallId
      : `anon-${uid()}`;

  const title =
    typeof rec.title === "string" && rec.title
      ? rec.title
      : toolCallId;
  const wireKind = typeof rec.kind === "string" ? rec.kind : undefined;
  const status = typeof rec.status === "string" ? rec.status : undefined;
  const name = toolNameFrom(rec, title, wireKind);
  const resolvedKind = toolKindFrom(rec, wireKind);
  const locations =
    rec.locations !== undefined ? parseLocations(rec.locations) : undefined;

  const hasOutput =
    rec.rawOutput !== undefined ||
    rec.content !== undefined;
  const output = hasOutput
    ? extractToolOutput({
        rawOutput: rec.rawOutput,
        content: rec.content,
      })
    : null;

  const inputSummary =
    rec.rawInput !== undefined ? summarizeInput(rec.rawInput) : undefined;

  const existingItemId = cursor.toolItemByCallId[toolCallId];
  if (existingItemId) {
    const next = items.map((m) => {
      if (m.id !== existingItemId || m.role !== "tool") return m;
      const prev = m.tool;
      const tool: ToolCardState = {
        toolCallId,
        title: typeof rec.title === "string" && rec.title ? rec.title : prev.title,
        name:
          typeof (rec._meta as { "x.ai/tool"?: { name?: string } } | undefined)?.[
            "x.ai/tool"
          ]?.name === "string"
            ? toolNameFrom(rec, title, wireKind)
            : typeof rec.title === "string" && rec.title && kind === "tool_call"
              ? name
              : prev.name,
        kind: resolvedKind ?? prev.kind,
        status: status ?? prev.status,
        inputSummary:
          inputSummary !== undefined ? inputSummary : prev.inputSummary,
        outputPreview: output ? output.text : prev.outputPreview,
        truncated: output ? output.truncated : prev.truncated,
        locations: locations !== undefined ? locations : prev.locations,
      };
      // Prefer meta name on any update that carries it.
      if (
        typeof (rec._meta as { "x.ai/tool"?: { name?: string } } | undefined)?.[
          "x.ai/tool"
        ]?.name === "string"
      ) {
        tool.name = toolNameFrom(rec, tool.title, tool.kind);
      }
      return { ...m, tool };
    });
    return { items: next, cursor, touchedId: existingItemId };
  }

  // Create new card (tool_call, or update that arrived first).
  const id = uid();
  cursor.toolItemByCallId[toolCallId] = id;
  const tool: ToolCardState = {
    toolCallId,
    title,
    name,
    kind: resolvedKind,
    status: status ?? (kind === "tool_call" ? "pending" : undefined),
    inputSummary: inputSummary ?? "",
    outputPreview: output?.text ?? "",
    truncated: output?.truncated ?? false,
    locations: locations ?? [],
  };
  return {
    items: [...items, { id, role: "tool", tool }],
    cursor,
    touchedId: id,
  };
}

// ── Windowing ──────────────────────────────────────────────────────────────

export interface WindowedTranscript {
  /** Items to render. */
  visible: TranscriptItem[];
  /** How many items are hidden above the window. */
  hiddenCount: number;
  /** Total item count. */
  total: number;
}

/**
 * Simple tail windowing: keep the last `windowSize` items unless `showAll`.
 */
export function windowTranscript(
  items: TranscriptItem[],
  opts: { windowSize?: number; showAll?: boolean } = {},
): WindowedTranscript {
  const windowSize = opts.windowSize ?? TRANSCRIPT_WINDOW_SIZE;
  const showAll = opts.showAll ?? false;
  const total = items.length;
  if (showAll || total <= windowSize) {
    return { visible: items, hiddenCount: 0, total };
  }
  const hiddenCount = total - windowSize;
  return {
    visible: items.slice(hiddenCount),
    hiddenCount,
    total,
  };
}

/** Push a local (non-ACP) system / user / permission row. */
export function pushLocal(
  items: TranscriptItem[],
  item: Omit<TextRoleItem, "id"> & { id?: string },
): { items: TranscriptItem[]; id: string } {
  const id = item.id ?? uid();
  const full: TextRoleItem = {
    id,
    role: item.role,
    text: item.text,
    resolved: item.resolved,
  };
  return {
    items: [...items, full],
    id,
  };
}
