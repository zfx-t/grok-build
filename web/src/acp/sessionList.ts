/**
 * Session list: ACP list methods (preferred) + REST /api/sessions boot fallback.
 *
 * Field mapping is 1:1 with host `Summary` (persistence::Summary) — same shape
 * as TUI-created sessions on disk. **Do not invent** top-level `sessionId`,
 * `title`, or `messageCount`; read:
 *
 * | UI need        | Wire field (Summary)     |
 * |----------------|--------------------------|
 * | Session id     | `info.id`                |
 * | Workspace cwd  | `info.cwd`               |
 * | Display title  | `session_summary`        |
 * | Message count  | `num_messages`           |
 * | Model          | `current_model_id`       |
 * | Last activity  | `last_active_at` ?? `updated_at` |
 *
 * Sources (same underlying `list_summaries` / hidden+subagent filter):
 * - ACP `_x.ai/session_summaries/session_list` → `{ session_summaries: Summary[] }`
 * - ACP `_x.ai/session_summaries/workspace_list_recent` → `Summary[]`
 * - REST `GET /api/sessions` → `{ sessions: Summary[] }`
 *
 * Envelope name differs (`session_summaries` vs `sessions`); row shape does not.
 */

// ── Wire types (hand-written subset of Summary) ────────────────────────────

export interface SessionInfo {
  /** ACP SessionId — plain string on the wire. */
  id: string;
  cwd: string;
}

/**
 * Thin client view of host `Summary`. Extra fields may appear; we only rely on
 * the columns in the mapping table above.
 */
export interface SessionSummary {
  info: SessionInfo;
  session_summary: string;
  num_messages?: number;
  num_chat_messages?: number;
  current_model_id?: string;
  created_at?: string;
  updated_at?: string;
  last_active_at?: string | null;
  generated_title?: string | null;
  /** Present on disk but filtered out by list_summaries when true/hidden kind. */
  session_kind?: string | null;
  hidden?: boolean | null;
  [k: string]: unknown;
}

export type SessionListSource = "acp" | "rest";

export interface SessionListResult {
  sessions: SessionSummary[];
  source: SessionListSource;
  /** Which ACP method or REST path produced the list (for UI / debug). */
  via: string;
}

// ── Field accessors (single place for SPA ↔ Summary mapping) ───────────────

/** Session id for `session/load` — always `info.id` (TUI + REST parity). */
export function sessionIdOf(s: SessionSummary): string {
  return typeof s.info?.id === "string" ? s.info.id : "";
}

/** Absolute host cwd for `session/load` / `session/new`. */
export function sessionCwdOf(s: SessionSummary): string {
  return typeof s.info?.cwd === "string" ? s.info.cwd : "";
}

/**
 * Display title. Host REST/ACP already backfill `generated_title` into
 * `session_summary` when present; still prefer non-empty generated_title if
 * a raw fixture skipped backfill.
 */
export function sessionTitleOf(s: SessionSummary): string {
  const gen =
    typeof s.generated_title === "string" && s.generated_title.trim()
      ? s.generated_title.trim()
      : "";
  if (gen) return gen;
  const sum =
    typeof s.session_summary === "string" ? s.session_summary.trim() : "";
  if (sum) return sum;
  const id = sessionIdOf(s);
  return id ? id.slice(0, 8) + "…" : "(untitled)";
}

export function sessionMessageCountOf(s: SessionSummary): number {
  if (typeof s.num_messages === "number") return s.num_messages;
  return 0;
}

export function sessionActivityAtOf(s: SessionSummary): string | null {
  if (typeof s.last_active_at === "string" && s.last_active_at) {
    return s.last_active_at;
  }
  if (typeof s.updated_at === "string" && s.updated_at) return s.updated_at;
  return null;
}

// ── Normalize envelopes ────────────────────────────────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Coerce a JSON value into SessionSummary when it has `info.id`.
 * Rejects invented-only shapes (top-level sessionId without info).
 */
export function coerceSummary(raw: unknown): SessionSummary | null {
  if (!isRecord(raw)) return null;
  const info = raw.info;
  if (!isRecord(info)) return null;
  const id = info.id;
  const cwd = info.cwd;
  if (typeof id !== "string" || !id) return null;
  if (typeof cwd !== "string") return null;
  return {
    ...(raw as SessionSummary),
    info: { id, cwd },
    session_summary:
      typeof raw.session_summary === "string" ? raw.session_summary : "",
  };
}

export function coerceSummaryList(raw: unknown): SessionSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: SessionSummary[] = [];
  for (const item of raw) {
    const s = coerceSummary(item);
    if (s) out.push(s);
  }
  return out;
}

/** REST `GET /api/sessions` body → summaries. */
export function normalizeRestSessionsBody(body: unknown): SessionSummary[] {
  if (!isRecord(body)) return [];
  return coerceSummaryList(body.sessions);
}

/**
 * ACP `_x.ai/session_summaries/session_list` result.
 * Wire: `{ session_summaries: Summary[] }` (ExtResponse is transparent params).
 */
export function normalizeAcpSessionSummariesBody(
  body: unknown,
): SessionSummary[] {
  if (!isRecord(body)) return [];
  // Prefer canonical key; tolerate accidental ExtMethodResult wrap.
  if (Array.isArray(body.session_summaries)) {
    return coerceSummaryList(body.session_summaries);
  }
  if (isRecord(body.result) && Array.isArray(body.result.session_summaries)) {
    return coerceSummaryList(body.result.session_summaries);
  }
  return [];
}

/**
 * ACP `_x.ai/session_summaries/workspace_list_recent` result is a bare array.
 */
export function normalizeAcpRecentBody(body: unknown): SessionSummary[] {
  if (Array.isArray(body)) return coerceSummaryList(body);
  if (isRecord(body) && Array.isArray(body.result)) {
    return coerceSummaryList(body.result);
  }
  return [];
}

/**
 * Parity helper: extract comparable key fields (tests / debug).
 * Mirrors the mapping table in the file header — same fields REST and ACP share.
 */
export function summaryKeyFields(s: SessionSummary): {
  id: string;
  cwd: string;
  session_summary: string;
  num_messages: number;
  current_model_id: string | null;
} {
  return {
    id: sessionIdOf(s),
    cwd: sessionCwdOf(s),
    session_summary:
      typeof s.session_summary === "string" ? s.session_summary : "",
    num_messages: sessionMessageCountOf(s),
    current_model_id:
      typeof s.current_model_id === "string" ? s.current_model_id : null,
  };
}

// ── REST boot fetch ────────────────────────────────────────────────────────

export interface RestListOptions {
  /**
   * Pair ticket (preferred) or master secret. Sent as Bearer + matching query
   * (`?ticket=` or `?server-key=`).
   */
  credential: string;
  /**
   * When true, query uses `ticket=`; otherwise `server-key=` (master secret).
   * Default: false (master secret / legacy).
   */
  isTicket?: boolean;
  /** @deprecated Use `credential`. */
  serverKey?: string;
  /** Optional workspace filter (`list_summaries(Some(cwd))`). */
  cwd?: string;
  /**
   * Origin for absolute URL. Default: same-origin (Vite proxy → host).
   * e.g. `http://127.0.0.1:2419` when SPA is on another port without proxy.
   */
  baseUrl?: string;
  signal?: AbortSignal;
}

/**
 * Boot-time list via REST thin view. Prefer ACP once WS is ready.
 * Auth: `Authorization: Bearer` (fetch can set headers) + query fallback.
 * Accepts master secret **or** pair ticket (KD21).
 */
export async function fetchRestSessions(
  opts: RestListOptions,
): Promise<SessionListResult> {
  const key = (opts.credential ?? opts.serverKey ?? "").trim();
  if (!key) throw new Error("Ticket or server secret required for /api/sessions");

  const base = (opts.baseUrl ?? "").replace(/\/$/, "");
  const url = new URL(`${base}/api/sessions`, window.location.href);
  if (opts.isTicket) {
    url.searchParams.set("ticket", key);
  } else {
    url.searchParams.set("server-key", key);
  }
  const cwd = opts.cwd?.trim();
  if (cwd) url.searchParams.set("cwd", cwd);

  const res = await fetch(url.toString(), {
    method: "GET",
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${key}`,
    },
    signal: opts.signal,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(
      `/api/sessions ${res.status}: ${text.slice(0, 200) || res.statusText}`,
    );
  }

  const body: unknown = await res.json();
  return {
    sessions: normalizeRestSessionsBody(body),
    source: "rest",
    via: cwd ? "GET /api/sessions?cwd=" : "GET /api/sessions",
  };
}

/** Sort newest activity first (matches typical TUI resume picker). */
export function sortSessionsByActivity(
  sessions: SessionSummary[],
): SessionSummary[] {
  return [...sessions].sort((a, b) => {
    const ta = sessionActivityAtOf(a) ?? "";
    const tb = sessionActivityAtOf(b) ?? "";
    if (ta === tb) return sessionIdOf(b).localeCompare(sessionIdOf(a));
    return tb.localeCompare(ta);
  });
}
