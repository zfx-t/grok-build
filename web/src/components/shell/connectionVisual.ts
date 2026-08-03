import type { ConnectionState } from "../../acp/client";

/** Folded visual chrome states (StatusBar dot + short label). */
export type VisualConnection =
  | "disconnected"
  | "connecting"
  | "ready"
  | "reconnecting"
  | "error";

/**
 * Fold raw ConnectionState (+ reconnecting flag) into StatusBar visual labels.
 * `data-connection` on the shell still exposes the raw state.
 */
export function visualConnection(
  state: ConnectionState,
  reconnecting: boolean,
): VisualConnection {
  if (reconnecting) return "reconnecting";
  if (state === "error") return "error";
  if (state === "ready") return "ready";
  if (state === "disconnected") return "disconnected";
  // connecting | open | initialized
  return "connecting";
}

/** Human-readable short label for the status live region. */
export function visualConnectionLabel(
  visual: VisualConnection,
  state: ConnectionState,
): string {
  if (visual === "reconnecting") return "reconnecting";
  if (visual === "connecting") {
    if (state === "open" || state === "initialized") return "handshaking";
    return "connecting";
  }
  return visual;
}

/** Short path for StatusBar cwd chip (last 1–2 segments). */
export function shortCwd(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "—";
  const parts = trimmed.replace(/\/+$/, "").split("/").filter(Boolean);
  if (parts.length === 0) return trimmed;
  if (parts.length === 1) return `/${parts[0]}`;
  return `…/${parts.slice(-2).join("/")}`;
}

/** Mono session chip (first 8 chars). */
export function shortSessionId(sessionId: string | null | undefined): string | null {
  if (!sessionId) return null;
  return sessionId.length > 8 ? `${sessionId.slice(0, 8)}…` : sessionId;
}

/**
 * Build the StatusBar status line: base visual label + ambient suffixes.
 * Keeps raw ConnectionState only in tooltip / data-connection.
 */
export function buildStatusLine(opts: {
  visual: VisualConnection;
  state: ConnectionState;
  paired: boolean;
  sessionShort: string | null;
  streaming: boolean;
}): string {
  const parts: string[] = [visualConnectionLabel(opts.visual, opts.state)];
  if (opts.paired) parts.push("paired");
  if (opts.sessionShort) parts.push(opts.sessionShort);
  if (opts.streaming && opts.visual === "ready") parts.push("running");
  return parts.join(" · ");
}
