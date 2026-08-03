import type { ConnectionState } from "../../acp/client";
import {
  buildStatusLine,
  shortCwd,
  shortSessionId,
  visualConnection,
} from "./connectionVisual";

export type StatusBarProps = {
  /** Raw ACP client ConnectionState — also used as data-connection / tooltip. */
  state: ConnectionState;
  reconnecting: boolean;
  paired: boolean;
  sessionId: string | null;
  cwd: string;
  streaming: boolean;
  /** Permission / trust queue non-empty → ambient "action required" badge. */
  actionRequired: boolean;
  railOpen: boolean;
  changesOpen: boolean;
  settingsOpen: boolean;
  settingsAllowed: boolean;
  /** Optional last error for tooltip context. */
  error?: string | null;
  onToggleRail: () => void;
  onToggleChanges: () => void;
  onOpenSettings: () => void;
};

/**
 * Ambient chrome: title, connection visual mapping, cwd, Changes + Settings.
 * Presentational only — no AcpClient access.
 */
export function StatusBar({
  state,
  reconnecting,
  paired,
  sessionId,
  cwd,
  streaming,
  actionRequired,
  railOpen,
  changesOpen,
  settingsOpen,
  settingsAllowed,
  error,
  onToggleRail,
  onToggleChanges,
  onOpenSettings,
}: StatusBarProps) {
  const visual = visualConnection(state, reconnecting);
  const sessionShort = shortSessionId(sessionId);
  const cwdShort = shortCwd(cwd);
  const statusLine = buildStatusLine({
    visual,
    state,
    paired,
    sessionShort,
    streaming,
  });
  const titleParts: string[] = [state];
  if (error) titleParts.push(error);
  const statusTitle = titleParts.join(" — ");
  const showSpinner = visual === "connecting" || visual === "reconnecting";

  return (
    <header className="status-bar" role="banner">
      <div className="status-bar__left">
        <button
          type="button"
          className="icon-btn status-bar__rail-toggle"
          aria-label={railOpen ? "Close sessions" : "Open sessions"}
          aria-expanded={railOpen}
          onClick={onToggleRail}
        >
          <span aria-hidden="true">☰</span>
        </button>
        <span className="status-bar__title">Grok Build</span>
      </div>
      <div
        className="status-bar__center"
        role="status"
        aria-live="polite"
        title={statusTitle}
      >
        <span
          className={
            showSpinner ? "status-dot status-dot--pulse" : "status-dot"
          }
          data-visual={visual}
          aria-hidden="true"
        />
        <span className="status-label">{statusLine}</span>
        {actionRequired ? (
          <span className="status-badge status-badge--action" title="Respond to permission or trust prompt">
            action required
          </span>
        ) : null}
      </div>
      <div className="status-bar__right">
        {sessionShort ? (
          <span className="status-session mono" title={sessionId ?? undefined}>
            {sessionShort}
          </span>
        ) : null}
        <span className="status-cwd mono" title={cwd.trim() || undefined}>
          {cwdShort}
        </span>
        <button
          type="button"
          className="icon-btn"
          aria-label={changesOpen ? "Hide changes" : "Show changes"}
          aria-pressed={changesOpen}
          onClick={onToggleChanges}
        >
          Changes
        </button>
        <button
          type="button"
          className="icon-btn status-bar__gear"
          aria-label="Settings"
          aria-expanded={settingsOpen}
          aria-haspopup="dialog"
          disabled={!settingsAllowed}
          title={
            settingsAllowed
              ? "Settings"
              : "Close permission prompts before opening Settings"
          }
          onClick={() => {
            if (!settingsAllowed) return;
            onOpenSettings();
          }}
        >
          <span aria-hidden="true">⚙</span>
        </button>
      </div>
    </header>
  );
}
