/**
 * Slash command catalog + pure helpers for SlashPalette (PR-UI-5b).
 *
 * P0: static stub aligned with common TUI / skills. Host live catalog via
 * `available_commands_update` is Phase 2 — browser never executes skills.
 */

export type SlashCommand = {
  /** Command name without leading slash (e.g. "help"). */
  name: string;
  /** One-line description for the palette. */
  description: string;
  /** Optional kind for future grouping (command vs skill). */
  kind?: "command" | "skill";
};

/** Entire composer value is a single slash token (open palette). */
export const SLASH_TOKEN_RE = /^\/[\w-]*$/;

/** Built-in stub list — insert-only; host agent handles execution. */
export const STUB_SLASH_COMMANDS: readonly SlashCommand[] = [
  { name: "help", description: "Browse commands and keyboard shortcuts", kind: "command" },
  { name: "review", description: "Review code changes and suggest improvements", kind: "skill" },
  { name: "design", description: "Draft or refine a design / architecture proposal", kind: "skill" },
  {
    name: "execute-plan",
    description: "Execute a multi-step plan with tracked progress",
    kind: "skill",
  },
  { name: "compact", description: "Compress conversation history to save context", kind: "command" },
  { name: "clear", description: "Clear the transcript / start fresh context", kind: "command" },
  { name: "model", description: "Show or switch the active model", kind: "command" },
  { name: "resume", description: "Resume a previous session", kind: "command" },
  { name: "context", description: "Show context window usage and session stats", kind: "command" },
  { name: "session-info", description: "Show session details (model, turns, usage)", kind: "command" },
  { name: "memory", description: "Browse, view, and manage memories", kind: "command" },
  { name: "dream", description: "Run memory consolidation", kind: "command" },
  { name: "workflow", description: "Launch or manage a saved workflow", kind: "command" },
  { name: "goal", description: "Set, manage, or check an autonomous goal", kind: "command" },
  { name: "loop", description: "Run a prompt on a recurring interval", kind: "command" },
  {
    name: "deep-research",
    description: "Research with parallel agents and a cited report",
    kind: "skill",
  },
  {
    name: "always-approve",
    description: "Toggle always-approve mode (skip permission prompts)",
    kind: "command",
  },
  { name: "feedback", description: "Send feedback about the current session", kind: "command" },
] as const;

export function isSlashToken(value: string): boolean {
  return SLASH_TOKEN_RE.test(value);
}

/** Query after `/` (case-insensitive filtering uses lowercased form). */
export function slashQuery(value: string): string {
  if (!value.startsWith("/")) return "";
  return value.slice(1);
}

/**
 * Filter catalog by prefix on the name (case-insensitive).
 * Empty query returns the full list (stable order).
 */
export function filterSlashCommands(
  commands: readonly SlashCommand[],
  query: string,
): SlashCommand[] {
  const q = query.toLowerCase();
  if (!q) return [...commands];
  return commands.filter((c) => c.name.toLowerCase().startsWith(q));
}

/** Insert form: `/name ` (trailing space for args). */
export function formatSlashInsert(name: string): string {
  const n = name.replace(/^\//, "").trim();
  return `/${n} `;
}

/**
 * Clamp active index into [0, len) (or 0 when empty).
 */
export function clampIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  if (index < 0) return 0;
  if (index >= length) return length - 1;
  return index;
}

/** Move selection with wrap-around. */
export function moveIndex(index: number, delta: number, length: number): number {
  if (length <= 0) return 0;
  return (index + delta + length * 10) % length;
}
