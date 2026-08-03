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

/** Structured view of ACP tool content `type: "diff"` (wire camelCase). */
export interface ToolDiffView {
  path: string;
  oldText?: string;
  newText: string;
  /** Lines added vs old (LCS-based). */
  added: number;
  /** Lines removed vs old (LCS-based). */
  removed: number;
  /**
   * Compact unified-ish preview lines (prefixed `+`/`-`/` `), capped for UI.
   * Full content lives in oldText/newText for ChangesPanel (PR-UI-4c).
   */
  lines: string[];
}

/**
 * Session-scoped file change (P0: aggregated from tool `type:diff` content).
 * Feeds ChangesPanel; Map key is `path`.
 */
export interface FileChange {
  path: string;
  /** M modified · A added · D deleted */
  status: "M" | "A" | "D";
  added: number;
  removed: number;
  oldText?: string;
  newText: string;
  /** Unified-ish preview lines (capped). */
  lines: string[];
  /** Last tool call that updated this path. */
  toolCallId?: string;
}

export type SessionChangesMap = Map<string, FileChange>;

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
  /** Parsed `type: "diff"` blocks from tool content (if any). */
  diffs: ToolDiffView[];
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
  /**
   * Thought only: true while `agent_thought_chunk` stream is open.
   * UI expands while streaming; collapses when the stream ends.
   */
  streaming?: boolean;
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

/**
 * Mark the open thought item as no longer streaming (collapsed default).
 * Call whenever the thought stream cursor is cleared or a turn ends.
 */
export function endThoughtStreaming(
  items: TranscriptItem[],
  thoughtId: string | null | undefined,
): TranscriptItem[] {
  if (!thoughtId) return items;
  let changed = false;
  const next = items.map((m) => {
    if (m.id !== thoughtId || m.role !== "thought" || !m.streaming) return m;
    changed = true;
    return { ...m, streaming: false };
  });
  return changed ? next : items;
}

/** End streaming on every thought item (turn complete / cancel safety). */
export function endAllThoughtStreaming(items: TranscriptItem[]): TranscriptItem[] {
  let changed = false;
  const next = items.map((m) => {
    if (m.role !== "thought" || !m.streaming) return m;
    changed = true;
    return { ...m, streaming: false };
  });
  return changed ? next : items;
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

/** Cap for unified preview lines stored on ToolDiffView / FileChange. */
const DIFF_PREVIEW_MAX_LINES = 120;

/**
 * Normalize split lines: drop a single trailing empty segment from a final `\n`.
 */
function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    return lines.slice(0, -1);
  }
  return lines;
}

/**
 * LCS length for two string arrays (O(n·m), fine for UI-sized files).
 * Used only to derive +n/−m stats — not a full patch.
 */
function lcsLength(a: string[], b: string[]): number {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) return 0;
  // Rolling two rows to save memory.
  let prev = new Array<number>(m + 1).fill(0);
  let curr = new Array<number>(m + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      curr[j] =
        a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], curr[j - 1]);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }
  return prev[m];
}

/** Line-level +added / −removed from old vs new text. */
export function countLineStats(
  oldText: string | undefined | null,
  newText: string,
): { added: number; removed: number } {
  const oldLines = oldText == null ? [] : splitLines(oldText);
  const newLines = splitLines(newText);
  if (oldLines.length === 0) {
    return { added: newLines.length, removed: 0 };
  }
  if (newLines.length === 0) {
    return { added: 0, removed: oldLines.length };
  }
  const lcs = lcsLength(oldLines, newLines);
  return {
    added: newLines.length - lcs,
    removed: oldLines.length - lcs,
  };
}

/**
 * Build unified-ish diff lines (prefixed `+`/`-`/` `).
 * When `maxLines` is set, caps output and appends a “more” marker.
 * Pass `Infinity` / omit cap for full content (ChangesPanel viewer / Copy patch).
 */
export function buildDiffPreviewLines(
  oldText: string | undefined | null,
  newText: string,
  maxLines: number = DIFF_PREVIEW_MAX_LINES,
): string[] {
  const oldLines = oldText == null ? [] : splitLines(oldText);
  const newLines = splitLines(newText);
  const out: string[] = [];
  const capped = Number.isFinite(maxLines);
  const limit = capped ? maxLines : Number.POSITIVE_INFINITY;

  if (oldLines.length === 0 && newLines.length === 0) return out;
  if (oldLines.length === 0) {
    for (const l of newLines) {
      if (out.length >= limit) break;
      out.push(`+${l}`);
    }
    if (capped && newLines.length > maxLines) {
      out.push(`… +${newLines.length - maxLines} more`);
    }
    return out;
  }
  if (newLines.length === 0) {
    for (const l of oldLines) {
      if (out.length >= limit) break;
      out.push(`-${l}`);
    }
    if (capped && oldLines.length > maxLines) {
      out.push(`… −${oldLines.length - maxLines} more`);
    }
    return out;
  }

  // Greedy walk: equal lines as context, otherwise emit delete then insert.
  let i = 0;
  let j = 0;
  while ((i < oldLines.length || j < newLines.length) && out.length < limit) {
    if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
      out.push(` ${oldLines[i]}`);
      i++;
      j++;
      continue;
    }
    // Look ahead a few lines for re-sync.
    let resynced = false;
    const LOOK = 8;
    for (let di = 0; di <= LOOK && i + di < oldLines.length; di++) {
      for (let dj = 0; dj <= LOOK && j + dj < newLines.length; dj++) {
        if (di === 0 && dj === 0) continue;
        if (oldLines[i + di] === newLines[j + dj]) {
          for (let k = 0; k < di && out.length < limit; k++) {
            out.push(`-${oldLines[i + k]}`);
          }
          for (let k = 0; k < dj && out.length < limit; k++) {
            out.push(`+${newLines[j + k]}`);
          }
          i += di;
          j += dj;
          resynced = true;
          break;
        }
      }
      if (resynced) break;
    }
    if (resynced) continue;
    if (i < oldLines.length) {
      out.push(`-${oldLines[i]}`);
      i++;
    }
    if (j < newLines.length && out.length < limit) {
      out.push(`+${newLines[j]}`);
      j++;
    }
  }
  const remaining = oldLines.length - i + (newLines.length - j);
  if (capped && remaining > 0 && out.length >= maxLines) {
    out.push(`… ${remaining} more lines`);
  }
  return out;
}

/** Full unified lines for ChangesPanel viewer (no “more” truncation marker). */
export function buildUnifiedDiffLines(
  oldText: string | undefined | null,
  newText: string,
): string[] {
  return buildDiffPreviewLines(oldText, newText, Number.POSITIVE_INFINITY);
}

/**
 * Classic unified-diff text for one file (headers + body) — for Copy patch.
 * Not a full Myers hunk header set; single `@@` block with all lines is fine for P0.
 */
export function formatFilePatch(change: FileChange): string {
  const path = change.path || "file";
  const oldLabel =
    change.status === "A" ? "/dev/null" : `a/${path}`;
  const newLabel =
    change.status === "D" ? "/dev/null" : `b/${path}`;
  const body = buildUnifiedDiffLines(change.oldText, change.newText);
  const oldCount = change.oldText == null ? 0 : splitLines(change.oldText).length;
  const newCount = splitLines(change.newText).length;
  const hunk =
    body.length === 0
      ? ""
      : `@@ -${oldCount === 0 ? 0 : 1},${oldCount} +${newCount === 0 ? 0 : 1},${newCount} @@\n${body.join("\n")}\n`;
  return `--- ${oldLabel}\n+++ ${newLabel}\n${hunk}`;
}

/** Concatenate patches for many files (sorted by path). */
export function formatSessionPatch(changes: Iterable<FileChange>): string {
  const list = [...changes].sort((a, b) => a.path.localeCompare(b.path));
  if (list.length === 0) return "";
  return list.map(formatFilePatch).join("\n");
}

/** Session-level +/− totals and file count for the summary strip. */
export function summarizeSessionChanges(changes: SessionChangesMap): {
  files: number;
  added: number;
  removed: number;
} {
  let added = 0;
  let removed = 0;
  for (const c of changes.values()) {
    added += c.added;
    removed += c.removed;
  }
  return { files: changes.size, added, removed };
}

/** Stable sorted list of FileChange for the file list UI. */
export function listSessionChanges(changes: SessionChangesMap): FileChange[] {
  return [...changes.values()].sort((a, b) => a.path.localeCompare(b.path));
}

export function fileChangeStatus(
  oldText: string | undefined | null,
  newText: string,
): "M" | "A" | "D" {
  const noOld = oldText == null || oldText === "";
  const noNew = newText === "";
  if (noOld && !noNew) return "A";
  if (!noOld && noNew) return "D";
  return "M";
}

/**
 * Parse a single ACP ToolCallContent block with `type: "diff"`.
 * Wire fields: path, oldText?, newText (camelCase).
 */
export function parseDiffBlock(block: unknown): ToolDiffView | null {
  if (!block || typeof block !== "object") return null;
  const b = block as Record<string, unknown>;
  if (b.type !== "diff") return null;
  const path =
    typeof b.path === "string"
      ? b.path
      : b.path != null
        ? String(b.path)
        : "";
  if (!path) return null;
  const newText =
    typeof b.newText === "string"
      ? b.newText
      : typeof (b as { new_text?: unknown }).new_text === "string"
        ? ((b as { new_text: string }).new_text)
        : "";
  let oldText: string | undefined;
  if (typeof b.oldText === "string") oldText = b.oldText;
  else if (typeof (b as { old_text?: unknown }).old_text === "string") {
    oldText = (b as { old_text: string }).old_text;
  } else if (b.oldText === null || (b as { old_text?: unknown }).old_text === null) {
    oldText = undefined;
  }
  const { added, removed } = countLineStats(oldText, newText);
  const lines = buildDiffPreviewLines(oldText, newText);
  return { path, oldText, newText, added, removed, lines };
}

/** Extract all `type:diff` blocks from a tool update's content array. */
export function extractToolDiffs(content: unknown): ToolDiffView[] {
  if (!Array.isArray(content)) return [];
  const out: ToolDiffView[] = [];
  for (const block of content) {
    const d = parseDiffBlock(block);
    if (d) out.push(d);
  }
  return out;
}

/**
 * Merge tool diffs into session-scoped Map<path, FileChange>.
 * Last write wins for content; stats recomputed from latest old/new.
 */
export function mergeSessionChanges(
  prev: SessionChangesMap,
  diffs: ToolDiffView[],
  toolCallId?: string,
): SessionChangesMap {
  if (diffs.length === 0) return prev;
  const next = new Map(prev);
  for (const d of diffs) {
    next.set(d.path, {
      path: d.path,
      status: fileChangeStatus(d.oldText, d.newText),
      added: d.added,
      removed: d.removed,
      oldText: d.oldText,
      newText: d.newText,
      lines: d.lines,
      toolCallId,
    });
  }
  return next;
}

export function emptySessionChanges(): SessionChangesMap {
  return new Map();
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
        const parsed = parseDiffBlock(b);
        if (parsed) {
          parts.push(
            `diff ${parsed.path} (+${parsed.added} −${parsed.removed})`,
          );
          if (parsed.lines.length > 0) {
            parts.push(parsed.lines.slice(0, 40).join("\n"));
          }
        } else {
          parts.push(safeStringify(b, 2));
        }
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
  /**
   * Structured diffs extracted from this update (tool content `type:diff`).
   * App merges into `sessionChanges` Map — presentation only; wire unchanged.
   */
  diffs?: ToolDiffView[];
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
      // Closing a thought stream collapses the thought card.
      let base = endThoughtStreaming(items, cursor.thoughtId);
      cursor.thoughtId = null;
      if (cursor.agentId) {
        const next = base.map((m) =>
          m.id === cursor.agentId && m.role === "agent"
            ? { ...m, text: m.text + chunk }
            : m,
        );
        return { items: next, cursor, touchedId: cursor.agentId };
      }
      const id = uid();
      cursor.agentId = id;
      return {
        items: [...base, { id, role: "agent", text: chunk }],
        cursor,
        touchedId: id,
      };
    }

    if (kind === "agent_thought_chunk") {
      cursor.agentId = null;
      if (cursor.thoughtId) {
        const next = items.map((m) =>
          m.id === cursor.thoughtId && m.role === "thought"
            ? { ...m, text: m.text + chunk, streaming: true }
            : m,
        );
        return { items: next, cursor, touchedId: cursor.thoughtId };
      }
      const id = uid();
      cursor.thoughtId = id;
      return {
        items: [
          ...items,
          { id, role: "thought", text: chunk, streaming: true },
        ],
        cursor,
        touchedId: id,
      };
    }

    // user_message_chunk
    if (cursor.skipUserEcho) {
      cursor.skipUserEcho = false;
      return { items, cursor };
    }
    {
      const base = endThoughtStreaming(items, cursor.thoughtId);
      breakTextStreams(cursor);
      const id = uid();
      return {
        items: [...base, { id, role: "user", text: chunk }],
        cursor,
        touchedId: id,
      };
    }
  }

  // ── tool_call / tool_call_update ───────────────────────────────────────
  if (kind === "tool_call" || kind === "tool_call_update") {
    const base = endThoughtStreaming(items, cursor.thoughtId);
    breakTextStreams(cursor);
    return applyToolUpdate(base, rec, cursor, kind);
  }

  // ── plan ───────────────────────────────────────────────────────────────
  if (kind === "plan") {
    const base = endThoughtStreaming(items, cursor.thoughtId);
    breakTextStreams(cursor);
    const id = uid();
    const entries = parsePlanEntries(rec.entries);
    return {
      items: [...base, { id, role: "plan", entries }],
      cursor,
      touchedId: id,
    };
  }

  // ── available_commands_update ──────────────────────────────────────────
  if (kind === "available_commands_update") {
    const base = endThoughtStreaming(items, cursor.thoughtId);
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
      items: [...base, { id, role: "commands", commands: cmds }],
      cursor,
      touchedId: id,
    };
  }

  // ── current_mode_update ────────────────────────────────────────────────
  if (kind === "current_mode_update") {
    const base = endThoughtStreaming(items, cursor.thoughtId);
    breakTextStreams(cursor);
    const modeId =
      typeof rec.currentModeId === "string"
        ? rec.currentModeId
        : safeStringify(rec.currentModeId ?? "");
    const id = uid();
    return {
      items: [...base, { id, role: "mode", modeId }],
      cursor,
      touchedId: id,
    };
  }

  // ── config_option_update ───────────────────────────────────────────────
  if (kind === "config_option_update") {
    const base = endThoughtStreaming(items, cursor.thoughtId);
    breakTextStreams(cursor);
    const n = Array.isArray(rec.configOptions) ? rec.configOptions.length : 0;
    const id = uid();
    return {
      items: [
        ...base,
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
    const base = endThoughtStreaming(items, cursor.thoughtId);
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
        ...base,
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
  {
    const base = endThoughtStreaming(items, cursor.thoughtId);
    breakTextStreams(cursor);
    const id = uid();
    return {
      items: [
        ...base,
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

  // Structured diffs from content (independent of rawOutput preference).
  const parsedDiffs =
    rec.content !== undefined ? extractToolDiffs(rec.content) : undefined;

  const existingItemId = cursor.toolItemByCallId[toolCallId];
  if (existingItemId) {
    let emittedDiffs: ToolDiffView[] | undefined;
    const next = items.map((m) => {
      if (m.id !== existingItemId || m.role !== "tool") return m;
      const prev = m.tool;
      const diffs =
        parsedDiffs !== undefined && parsedDiffs.length > 0
          ? parsedDiffs
          : prev.diffs;
      if (parsedDiffs && parsedDiffs.length > 0) {
        emittedDiffs = parsedDiffs;
      }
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
        diffs,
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
    return {
      items: next,
      cursor,
      touchedId: existingItemId,
      diffs: emittedDiffs,
    };
  }

  // Create new card (tool_call, or update that arrived first).
  const id = uid();
  cursor.toolItemByCallId[toolCallId] = id;
  const diffs = parsedDiffs ?? [];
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
    diffs,
  };
  return {
    items: [...items, { id, role: "tool", tool }],
    cursor,
    touchedId: id,
    diffs: diffs.length > 0 ? diffs : undefined,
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
