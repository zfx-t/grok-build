/**
 * Parity tests: REST `/api/sessions` vs ACP `session_summaries` row shape.
 *
 * Host serializes the same `Summary` struct for both (see
 * `agent::web::sessions` + `handlers::session::backfill_session_summary`).
 * SPA must read `info.id` / `info.cwd` / `session_summary` — never invented
 * aliases — so TUI-created sessions resume correctly via `session/load`.
 */

import { describe, expect, it } from "vitest";
import {
  coerceSummary,
  normalizeAcpRecentBody,
  normalizeAcpSessionSummariesBody,
  normalizeRestSessionsBody,
  sessionActivityAtOf,
  sessionCwdOf,
  sessionIdOf,
  sessionMessageCountOf,
  sessionTitleOf,
  sortSessionsByActivity,
  summaryKeyFields,
  type SessionSummary,
} from "./sessionList";

/** Fixture matching host Summary JSON (snake_case fields, info.id). */
function sampleSummary(
  overrides: Partial<SessionSummary> & { id?: string; cwd?: string } = {},
): SessionSummary {
  const id = overrides.id ?? "019abc-tui-created-session";
  const cwd = overrides.cwd ?? "/home/u/proj";
  const { id: _dropId, cwd: _dropCwd, info: _dropInfo, ...rest } = overrides;
  return {
    session_summary: "fix OAuth login flow",
    num_messages: 4,
    num_chat_messages: 3,
    current_model_id: "grok-4",
    created_at: "2026-08-01T10:00:00Z",
    updated_at: "2026-08-01T12:00:00Z",
    last_active_at: "2026-08-01T12:30:00Z",
    generated_title: null,
    ...rest,
    info: { id, cwd },
  };
}

describe("Summary field mapping (REST ↔ ACP parity)", () => {
  it("reads session id from info.id — not invented sessionId", () => {
    const s = sampleSummary({ id: "sess-42" });
    expect(sessionIdOf(s)).toBe("sess-42");
    // Invented alias alone is not a Summary
    expect(
      coerceSummary({
        sessionId: "sess-42",
        session_summary: "nope",
      }),
    ).toBeNull();
  });

  it("reads cwd from info.cwd for session/load interop with TUI sessions", () => {
    const s = sampleSummary({ cwd: "/tmp/tui-workspace" });
    expect(sessionCwdOf(s)).toBe("/tmp/tui-workspace");
  });

  it("title comes from session_summary (display title after host backfill)", () => {
    const s = sampleSummary({ session_summary: "Manual /rename title" });
    expect(sessionTitleOf(s)).toBe("Manual /rename title");
    expect(sessionMessageCountOf(s)).toBe(4);
  });

  it("prefers generated_title when present (pre-backfill fixtures)", () => {
    const s = sampleSummary({
      session_summary: "auto",
      generated_title: "Nice Title",
    });
    expect(sessionTitleOf(s)).toBe("Nice Title");
  });

  it("REST envelope { sessions } and ACP { session_summaries } share key fields", () => {
    const row = sampleSummary({ id: "same-id", cwd: "/w" });
    const restBody = { sessions: [row] };
    const acpBody = { session_summaries: [row] };

    const fromRest = normalizeRestSessionsBody(restBody);
    const fromAcp = normalizeAcpSessionSummariesBody(acpBody);

    expect(fromRest).toHaveLength(1);
    expect(fromAcp).toHaveLength(1);
    expect(summaryKeyFields(fromRest[0]!)).toEqual(
      summaryKeyFields(fromAcp[0]!),
    );
    expect(sessionIdOf(fromRest[0]!)).toBe("same-id");
    expect(sessionCwdOf(fromAcp[0]!)).toBe("/w");
    expect(sessionTitleOf(fromRest[0]!)).toBe(sessionTitleOf(fromAcp[0]!));
  });

  it("ACP workspace_list_recent is a bare Summary array", () => {
    const rows = [
      sampleSummary({ id: "a", last_active_at: "2026-08-02T00:00:00Z" }),
      sampleSummary({ id: "b", last_active_at: "2026-08-01T00:00:00Z" }),
    ];
    const parsed = normalizeAcpRecentBody(rows);
    expect(parsed.map(sessionIdOf)).toEqual(["a", "b"]);
  });

  it("tolerates ExtMethodResult wrap { result: { session_summaries } }", () => {
    const row = sampleSummary({ id: "wrapped" });
    const body = { result: { session_summaries: [row] }, error: null };
    expect(normalizeAcpSessionSummariesBody(body).map(sessionIdOf)).toEqual([
      "wrapped",
    ]);
  });

  it("rejects rows missing info.id (no silent sessionId fallback)", () => {
    expect(
      coerceSummary({
        session_summary: "orphan",
        num_messages: 1,
      }),
    ).toBeNull();
    expect(
      normalizeRestSessionsBody({
        sessions: [{ sessionId: "alias-only", title: "x" }],
      }),
    ).toEqual([]);
  });

  it("sortSessionsByActivity puts newest last_active_at first", () => {
    const older = sampleSummary({
      id: "old",
      last_active_at: "2026-07-01T00:00:00Z",
    });
    const newer = sampleSummary({
      id: "new",
      last_active_at: "2026-08-01T00:00:00Z",
    });
    expect(sortSessionsByActivity([older, newer]).map(sessionIdOf)).toEqual([
      "new",
      "old",
    ]);
  });

  it("sessionActivityAtOf falls back to updated_at", () => {
    const s = sampleSummary({
      last_active_at: null,
      updated_at: "2026-06-01T00:00:00Z",
    });
    expect(sessionActivityAtOf(s)).toBe("2026-06-01T00:00:00Z");
  });

  it("documents that load params use info.id + info.cwd (resume contract)", () => {
    // session/load params built by App from these accessors — must match TUI disk.
    const s = sampleSummary({
      id: "0193deadbeef",
      cwd: "/home/u/from-tui",
      session_summary: "from TUI /resume picker",
    });
    const loadParams = {
      sessionId: sessionIdOf(s),
      cwd: sessionCwdOf(s),
      mcpServers: [] as unknown[],
    };
    expect(loadParams).toEqual({
      sessionId: "0193deadbeef",
      cwd: "/home/u/from-tui",
      mcpServers: [],
    });
  });
});
