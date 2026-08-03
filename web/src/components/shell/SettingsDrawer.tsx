import { useEffect, useRef } from "react";
import { CLIENT_IDENTIFIER } from "../../acp/identity";
import { useFocusTrap } from "../ui/useFocusTrap";

export type SettingsDrawerProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  paired: boolean;
  wsUrl: string;
  onWsUrlChange: (v: string) => void;
  onUnpair: () => void;
  /** Advanced: master secret without pair (KD21). */
  serverKey: string;
  onServerKeyChange: (v: string) => void;
  sessionId: string | null;
  cwd: string;
  busy: boolean;
  pairing: boolean;
};

/**
 * Right-side settings drawer: Unpair, advanced wsUrl / master secret, about.
 * Esc + backdrop close; basic focus trap. No ACP client access.
 */
export function SettingsDrawer({
  open,
  onOpenChange,
  paired,
  wsUrl,
  onWsUrlChange,
  onUnpair,
  serverKey,
  onServerKeyChange,
  sessionId,
  cwd,
  busy,
  pairing,
}: SettingsDrawerProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(open, panelRef);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onOpenChange(false);
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open, onOpenChange]);

  if (!open) return null;

  return (
    <div className="settings-root" role="presentation">
      <button
        type="button"
        className="settings-backdrop"
        aria-label="Close settings"
        onClick={() => onOpenChange(false)}
      />
      <div
        ref={panelRef}
        className="settings-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
      >
        <header className="settings-drawer__header">
          <h2 id="settings-title">Settings</h2>
          <button
            type="button"
            className="icon-btn"
            aria-label="Close settings"
            data-autofocus
            onClick={() => onOpenChange(false)}
          >
            <span aria-hidden="true">×</span>
          </button>
        </header>

        <div className="settings-drawer__body">
          <section className="settings-section">
            <h3>Account</h3>
            <p className="settings-status">
              {paired ? (
                <span className="pair-ok">Paired</span>
              ) : (
                <span className="muted">Not paired</span>
              )}
              {paired
                ? " — short-lived ticket (memory + HttpOnly cookie)."
                : " — pair from the session rail or paste secret under Advanced."}
            </p>
            <div className="row">
              <button
                type="button"
                className="btn btn-danger"
                disabled={busy || pairing || !paired}
                onClick={() => {
                  void onUnpair();
                  onOpenChange(false);
                }}
              >
                Unpair / logout
              </button>
            </div>
          </section>

          <section className="settings-section">
            <h3>Advanced connection</h3>
            <div className="field">
              <label htmlFor="settings-ws">
                WebSocket URL{" "}
                <span className="muted">(optional; default same-origin /ws)</span>
              </label>
              <input
                id="settings-ws"
                value={wsUrl}
                onChange={(e) => onWsUrlChange(e.target.value)}
                placeholder="ws://127.0.0.1:2419/ws"
                autoComplete="off"
              />
            </div>
            <div className="field">
              <label htmlFor="settings-secret">
                Master secret without pair{" "}
                <span className="muted">(advanced / KD21)</span>
              </label>
              <input
                id="settings-secret"
                type="password"
                autoComplete="off"
                value={serverKey}
                onChange={(e) => onServerKeyChange(e.target.value)}
                placeholder={paired ? "not needed while paired" : "serve secret"}
                disabled={paired}
              />
            </div>
            <p className="hint">
              Prefer Pair for SPA use. Automation may still use{" "}
              <code>?server-key=</code>. Secret never goes to localStorage.
            </p>
          </section>

          <section className="settings-section">
            <h3>Session</h3>
            <dl className="settings-readonly">
              <div>
                <dt>Active session</dt>
                <dd>
                  <code className="mono">
                    {sessionId ?? "—"}
                  </code>
                </dd>
              </div>
              <div>
                <dt>cwd</dt>
                <dd>
                  <code className="mono">{cwd.trim() || "—"}</code>
                </dd>
              </div>
            </dl>
            <p className="hint">
              Edit cwd in the session rail footer (high-frequency).
            </p>
          </section>

          <section className="settings-section">
            <h3>About</h3>
            <p className="settings-about">
              <strong>Grok Build Web</strong>
            </p>
            <p className="hint mono">
              clientIdentifier=<code>{CLIENT_IDENTIFIER}</code>
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
