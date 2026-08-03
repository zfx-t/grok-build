import { useEffect, useId, useMemo, useState } from "react";
import { shortCwd, shortSessionId } from "./connectionVisual";
import { SlashPalette } from "./SlashPalette";
import {
  STUB_SLASH_COMMANDS,
  clampIndex,
  filterSlashCommands,
  formatSlashInsert,
  isSlashToken,
  moveIndex,
  slashQuery,
  type SlashCommand,
} from "./slashCommands";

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
  /** Optional override catalog (tests / live host list later). */
  slashCommands?: readonly SlashCommand[];
};

/**
 * Sticky bottom composer (pinned by main-column flex, not position:sticky).
 * Clear disabled matrix: canChat · busy · streaming · reconnecting.
 * SlashPalette opens when value matches /^\/[\w-]*$/ (insert-only).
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
  slashCommands = STUB_SLASH_COMMANDS,
}: ComposerProps) {
  const inputEnabled = canChat && !busy && !reconnecting;
  const sendEnabled = inputEnabled && Boolean(value.trim());
  const stopEnabled = canChat && streaming && !reconnecting;
  const sessionShort = shortSessionId(sessionId);
  const cwdShort = shortCwd(cwd);
  const showContext = Boolean(sessionShort || cwd.trim() || streaming);

  const listId = useId();
  const optionId = (i: number) => `${listId}-opt-${i}`;

  const tokenMatch = isSlashToken(value);
  const query = tokenMatch ? slashQuery(value) : "";
  const filtered = useMemo(
    () => (tokenMatch ? filterSlashCommands(slashCommands, query) : []),
    [tokenMatch, slashCommands, query],
  );

  // Esc dismiss for the current value; reopens when the token changes.
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  const showPalette = inputEnabled && tokenMatch && dismissedFor !== value;

  useEffect(() => {
    if (!tokenMatch) {
      setDismissedFor(null);
    }
  }, [tokenMatch]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, showPalette]);

  useEffect(() => {
    setActiveIndex((i) => clampIndex(i, filtered.length));
  }, [filtered.length]);

  const insertCommand = (cmd: SlashCommand) => {
    onChange(formatSlashInsert(cmd.name));
    setDismissedFor(null);
  };

  let placeholder = "Connect first…";
  if (reconnecting) placeholder = "Reconnecting…";
  else if (canChat) placeholder = "Message the agent…  (type / for commands)";
  else if (busy) placeholder = "Working…";

  const activeDescendant =
    showPalette && filtered.length > 0
      ? optionId(clampIndex(activeIndex, filtered.length))
      : undefined;

  return (
    <div
      className="main-column__composer composer"
      data-streaming={streaming ? "true" : "false"}
      data-can-chat={canChat ? "true" : "false"}
      data-slash-open={showPalette ? "true" : "false"}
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

      <div className="composer__input-wrap">
        {showPalette ? (
          <SlashPalette
            commands={filtered}
            activeIndex={clampIndex(activeIndex, filtered.length)}
            query={query}
            listId={listId}
            optionId={optionId}
            onSelect={insertCommand}
            onHover={setActiveIndex}
          />
        ) : null}
        <div className="composer__row">
          <textarea
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            disabled={!inputEnabled}
            rows={1}
            aria-label="Message the agent"
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-controls={showPalette ? listId : undefined}
            aria-expanded={showPalette}
            aria-activedescendant={activeDescendant}
            role="combobox"
            onKeyDown={(e) => {
              if (showPalette) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  if (filtered.length > 0) {
                    setActiveIndex((i) => moveIndex(i, 1, filtered.length));
                  }
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  if (filtered.length > 0) {
                    setActiveIndex((i) => moveIndex(i, -1, filtered.length));
                  }
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setDismissedFor(value);
                  return;
                }
                if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
                  if (filtered.length > 0) {
                    e.preventDefault();
                    const cmd =
                      filtered[clampIndex(activeIndex, filtered.length)];
                    if (cmd) insertCommand(cmd);
                    return;
                  }
                  // No matches: don't send a bare slash token on Enter.
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    return;
                  }
                }
              }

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
    </div>
  );
}
