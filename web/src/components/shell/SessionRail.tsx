import { useRef } from "react";
import {
  sessionActivityAtOf,
  sessionCwdOf,
  sessionIdOf,
  sessionMessageCountOf,
  sessionTitleOf,
  type SessionListSource,
  type SessionSummary,
} from "../../acp/sessionList";
import { useFocusTrap } from "../ui/useFocusTrap";

export type SessionRailProps = {
  sessions: SessionSummary[];
  selectedListId: string | null;
  activeSessionId: string | null;
  listLoading: boolean;
  listError: string | null;
  listSource: SessionListSource | null;
  listVia: string | null;
  cwd: string;
  hasAuth: boolean;
  /** Ticket paired (progressive: hide big Pair chrome when true). */
  paired: boolean;
  connected: boolean;
  busy: boolean;
  reconnecting: boolean;
  pairing: boolean;
  /** Compact pair fields when not yet paired. */
  serverKey: string;
  open: boolean;
  /**
   * When true (mobile/tablet drawer owns focus), run Tab focus trap.
   * Desktop fixed column leaves focus free. Esc is handled by App.
   */
  focusTrap?: boolean;
  /** Background inert while another overlay owns the page. */
  inert?: boolean;
  onOpenChange: (open: boolean) => void;
  onCwdChange: (cwd: string) => void;
  onServerKeyChange: (key: string) => void;
  onSelect: (id: string) => void;
  onResume: (row?: SessionSummary | null) => void;
  onRefresh: () => void;
  onNewSession: () => void;
  onConnect: () => void;
  onConnectNew: () => void;
  onDisconnect: () => void;
  onPair: () => void;
};

function formatActivity(iso: string | null): string {
  if (!iso) return "—";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
    return d.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso.slice(0, 16);
  }
}

/**
 * Presentational session list + rail footer (cwd / connect).
 * ACP client and handlers live in App — only props/callbacks here.
 */
export function SessionRail({
  sessions,
  selectedListId,
  activeSessionId,
  listLoading,
  listError,
  listSource,
  listVia,
  cwd,
  hasAuth,
  paired,
  connected,
  busy,
  reconnecting,
  pairing,
  serverKey,
  open,
  focusTrap = false,
  inert = false,
  onOpenChange,
  onCwdChange,
  onServerKeyChange,
  onSelect,
  onResume,
  onRefresh,
  onNewSession,
  onConnect,
  onConnectNew,
  onDisconnect,
  onPair,
}: SessionRailProps) {
  const railRef = useRef<HTMLElement | null>(null);
  useFocusTrap(focusTrap, railRef);

  return (
    <aside
      ref={railRef}
      className="session-rail"
      data-open={open ? "true" : "false"}
      aria-label="Sessions"
      aria-modal={focusTrap ? true : undefined}
      role={focusTrap ? "dialog" : undefined}
      {...(inert ? { inert: true } : {})}
    >
      {/* Progressive pair: compact strip only when not paired. */}
      {!paired ? (
        <section className="panel pair-panel pair-panel--compact">
          <h2>Pair</h2>
          <div className="form-grid">
            <div className="field">
              <label htmlFor="rail-secret">Server secret</label>
              <input
                id="rail-secret"
                type="password"
                autoComplete="off"
                value={serverKey}
                onChange={(e) => onServerKeyChange(e.target.value)}
                placeholder="GROK_AGENT_SECRET"
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    onPair();
                  }
                }}
              />
            </div>
            <div className="row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={pairing || busy || !serverKey.trim()}
                onClick={onPair}
              >
                {pairing ? "Pairing…" : "Pair"}
              </button>
            </div>
            <p className="hint">
              One-time paste → short-lived ticket. Unpair &amp; advanced options
              in Settings.
            </p>
          </div>
        </section>
      ) : null}

      <section className="panel session-list-panel">
        <div className="session-list-header">
          <h2>Sessions</h2>
          <div className="row session-list-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={listLoading || !hasAuth || busy}
              aria-label="Refresh session list"
              onClick={onRefresh}
            >
              {listLoading ? "…" : "Refresh"}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={busy || !hasAuth || reconnecting}
              aria-label="New session"
              onClick={onNewSession}
            >
              New
            </button>
          </div>
        </div>

        {listError ? (
          <div className="error-banner list-error" aria-live="polite">
            {listError}
          </div>
        ) : null}

        {sessions.length === 0 && !listLoading ? (
          <p className="muted session-list-empty">
            {hasAuth
              ? "No sessions. Refresh or start a new one."
              : "Pair to list sessions."}
          </p>
        ) : (
          <ul className="session-list" role="listbox" aria-label="Session list">
            {sessions.map((s) => {
              const id = sessionIdOf(s);
              const selected = id === selectedListId;
              const active = id === activeSessionId;
              return (
                <li key={id}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className="session-row"
                    data-selected={selected ? "true" : "false"}
                    data-active={active ? "true" : "false"}
                    onClick={() => onSelect(id)}
                    onDoubleClick={() => {
                      onResume(s);
                      onOpenChange(false);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        onResume(s);
                        onOpenChange(false);
                      }
                    }}
                  >
                    <div className="session-row-title">
                      {sessionTitleOf(s)}
                      {active ? (
                        <span className="session-badge">active</span>
                      ) : null}
                    </div>
                    <div className="session-row-meta">
                      <span className="mono" title={id}>
                        {id.slice(0, 12)}…
                      </span>
                      <span className="mono" title={sessionCwdOf(s)}>
                        {sessionCwdOf(s)}
                      </span>
                      <span>{sessionMessageCountOf(s)} msgs</span>
                      <span>{formatActivity(sessionActivityAtOf(s))}</span>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        {selectedListId && !connected ? (
          <div className="row session-list-resume">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || !hasAuth || reconnecting}
              onClick={() => onResume()}
            >
              Resume selected
            </button>
          </div>
        ) : selectedListId && connected && selectedListId !== activeSessionId ? (
          <div className="row session-list-resume">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || reconnecting}
              onClick={() => onResume()}
            >
              Open
            </button>
          </div>
        ) : null}
      </section>

      <footer className="rail-footer panel">
        <div className="field">
          <label htmlFor="rail-cwd">cwd</label>
          <input
            id="rail-cwd"
            className="rail-cwd-input mono"
            value={cwd}
            onChange={(e) => onCwdChange(e.target.value)}
            placeholder="/home/you/project"
            title="Session cwd (absolute path on host)"
          />
        </div>
        <div className="row rail-footer-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !hasAuth || connected || reconnecting}
            onClick={onConnect}
          >
            Connect
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy || !hasAuth || reconnecting}
            onClick={onConnectNew}
            title="Connect (if needed) and session/new"
          >
            New session
          </button>
          <button
            type="button"
            className="btn"
            disabled={!connected && !reconnecting}
            onClick={onDisconnect}
          >
            Disconnect
          </button>
        </div>
        <p className="hint session-list-meta rail-list-meta">
          {listSource ? (
            <>
              <code>{listSource}</code>
              {listVia ? (
                <>
                  {" "}
                  · <code>{listVia}</code>
                </>
              ) : null}
            </>
          ) : (
            <span className="muted">list not loaded</span>
          )}
        </p>
      </footer>
    </aside>
  );
}
