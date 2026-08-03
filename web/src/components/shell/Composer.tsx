import { shortCwd, shortSessionId } from "./connectionVisual";

export type ComposerProps = {
  value: string;
  canChat: boolean;
  busy: boolean;
  streaming: boolean;
  /** Disable while reconnect loop is active. */
  reconnecting?: boolean;
  sessionId?: string | null;
  cwd?: string;
  onChange: (v: string) => void;
  onSend: () => void;
  onStop: () => void;
};

/**
 * Sticky bottom composer (pinned by main-column flex, not position:sticky).
 * Clear disabled matrix: canChat · busy · streaming · reconnecting.
 */
export function Composer({
  value,
  canChat,
  busy,
  streaming,
  reconnecting = false,
  sessionId = null,
  cwd = "",
  onChange,
  onSend,
  onStop,
}: ComposerProps) {
  const inputEnabled = canChat && !busy && !reconnecting;
  const sendEnabled = inputEnabled && Boolean(value.trim());
  const stopEnabled = canChat && streaming && !reconnecting;
  const sessionShort = shortSessionId(sessionId);
  const cwdShort = shortCwd(cwd);
  const showContext = Boolean(sessionShort || cwd.trim() || streaming);

  let placeholder = "Connect first…";
  if (reconnecting) placeholder = "Reconnecting…";
  else if (canChat) placeholder = "Message the agent…";
  else if (busy) placeholder = "Working…";

  return (
    <div
      className="main-column__composer composer"
      data-streaming={streaming ? "true" : "false"}
      data-can-chat={canChat ? "true" : "false"}
    >
      {showContext ? (
        <div className="composer__context" aria-hidden="true">
          {sessionShort ? (
            <span className="composer__chip mono" title={sessionId ?? undefined}>
              {sessionShort}
            </span>
          ) : null}
          {cwd.trim() ? (
            <span className="composer__chip mono" title={cwd.trim()}>
              {cwdShort}
            </span>
          ) : null}
          {streaming ? (
            <span className="composer__chip composer__chip--running">running</span>
          ) : null}
        </div>
      ) : null}
      <div className="composer__row">
        <textarea
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          disabled={!inputEnabled}
          rows={1}
          aria-label="Message the agent"
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              if (sendEnabled) onSend();
            }
          }}
        />
        <button
          type="button"
          className="btn btn-primary"
          disabled={!sendEnabled}
          onClick={onSend}
        >
          Send
        </button>
        <button
          type="button"
          className={
            stopEnabled ? "btn btn-stop btn-stop--active" : "btn btn-stop"
          }
          disabled={!stopEnabled}
          onClick={onStop}
          title="session/cancel"
          aria-label="Stop generation"
        >
          Stop
        </button>
      </div>
    </div>
  );
}
