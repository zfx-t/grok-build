import type { SlashCommand } from "./slashCommands";

export type SlashPaletteProps = {
  commands: readonly SlashCommand[];
  activeIndex: number;
  /** Query after `/` — used to highlight the matched prefix. */
  query: string;
  listId: string;
  optionId: (index: number) => string;
  onSelect: (command: SlashCommand) => void;
  onHover: (index: number) => void;
};

/**
 * Floating slash command listbox (presentational).
 * Keyboard navigation lives in Composer; this only renders options.
 * Does **not** execute skills — selection only reports a command name.
 */
export function SlashPalette({
  commands,
  activeIndex,
  query,
  listId,
  optionId,
  onSelect,
  onHover,
}: SlashPaletteProps) {
  if (commands.length === 0) {
    return (
      <div
        className="slash-palette"
        id={listId}
        role="listbox"
        aria-label="Slash commands"
        data-empty="true"
      >
        <div className="slash-palette__empty" role="option" aria-selected="false" aria-disabled="true">
          No matching commands
        </div>
      </div>
    );
  }

  const q = query.toLowerCase();

  return (
    <ul
      className="slash-palette"
      id={listId}
      role="listbox"
      aria-label="Slash commands"
    >
      {commands.map((cmd, i) => {
        const selected = i === activeIndex;
        const name = cmd.name;
        const matchLen =
          q && name.toLowerCase().startsWith(q) ? q.length : 0;
        return (
          <li key={cmd.name} className="slash-palette__item-wrap" role="presentation">
            <button
              type="button"
              id={optionId(i)}
              role="option"
              aria-selected={selected}
              className="slash-palette__item"
              data-active={selected ? "true" : "false"}
              onMouseEnter={() => onHover(i)}
              onMouseDown={(e) => {
                // Keep focus on the textarea; prevent blur before click insert.
                e.preventDefault();
              }}
              onClick={() => onSelect(cmd)}
            >
              <span className="slash-palette__name mono">
                <span className="slash-palette__slash">/</span>
                {matchLen > 0 ? (
                  <>
                    <span className="slash-palette__match">{name.slice(0, matchLen)}</span>
                    <span>{name.slice(matchLen)}</span>
                  </>
                ) : (
                  name
                )}
              </span>
              <span className="slash-palette__desc">{cmd.description}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
