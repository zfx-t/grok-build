/**
 * Transcript list: windowed render + tool / thought / unsupported cards.
 *
 * Presentation props (`streaming`, `emptySlot`) are intentional UI extensions
 * (KD-UI-13) — they do not change ACP wire protocol.
 */

import {
  useEffect,
  useMemo,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  TRANSCRIPT_WINDOW_SIZE,
  type CommandsRoleItem,
  type ModeRoleItem,
  type PlanRoleItem,
  type TextRoleItem,
  type ToolRoleItem,
  type TranscriptItem,
  type UnsupportedRoleItem,
  windowTranscript,
} from "../acp/sessionUpdate";

export interface TranscriptProps {
  items: TranscriptItem[];
  endRef?: RefObject<HTMLDivElement | null>;
  /** Last agent turn is streaming — show caret on the latest agent bubble. */
  streaming?: boolean;
  /**
   * Empty-state content from MainColumn (CTAs). If omitted and items empty,
   * a short default hint is shown (no long MAPPING dump).
   */
  emptySlot?: ReactNode;
  /** Open Changes panel (optional link on edit tools). */
  onOpenChanges?: (path?: string) => void;
}

/** SVG chevron — no emoji / unicode-only glyphs. */
function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      className={`chevron-icon${open ? " chevron-icon--open" : ""}`}
      width="12"
      height="12"
      viewBox="0 0 12 12"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M3.5 2.5 L8.5 6 L3.5 9.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function statusClass(status?: string): string {
  switch (status) {
    case "completed":
      return "tool-status-ok";
    case "failed":
      return "tool-status-fail";
    case "in_progress":
      return "tool-status-run";
    case "pending":
      return "tool-status-pending";
    default:
      return "";
  }
}

function shortPath(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.length <= 2) return path;
  return `…/${parts.slice(-2).join("/")}`;
}

function isEditTool(t: ToolRoleItem["tool"]): boolean {
  const kind = (t.kind ?? "").toLowerCase();
  if (kind === "edit" || kind === "write" || kind === "delete") return true;
  if (t.diffs.length > 0) return true;
  return false;
}

function ToolCard({
  item,
  onOpenChanges,
}: {
  item: ToolRoleItem;
  onOpenChanges?: (path?: string) => void;
}) {
  const t = item.tool;
  // Compact one-line default; user expands for full input/output (PR-UI-4).
  const [open, setOpen] = useState(false);

  const primaryPath =
    t.diffs[0]?.path ??
    t.locations.find((l) => l.path)?.path ??
    undefined;

  const diffStats =
    t.diffs.length > 0
      ? t.diffs.reduce(
          (acc, d) => ({
            added: acc.added + d.added,
            removed: acc.removed + d.removed,
          }),
          { added: 0, removed: 0 },
        )
      : null;

  const showOpenInChanges = isEditTool(t) && Boolean(onOpenChanges);

  return (
    <div
      className={`msg tool-card tool-card--compact ${statusClass(t.status)}`}
      data-tool-call-id={t.toolCallId}
      data-tool-kind={t.kind ?? ""}
    >
      <button
        type="button"
        className="tool-card-header tool-card-header--row"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span className="tool-card-title tool-card-title--inline">
          <span className="role">tool</span>
          <span className="tool-name">{t.name || t.title}</span>
        </span>
        <span className="tool-card-meta">
          {t.kind ? <span className="chip kind">{t.kind}</span> : null}
          {t.status ? (
            <span className={`chip status ${statusClass(t.status)}`}>
              {t.status}
            </span>
          ) : null}
          {diffStats ? (
            <span className="chip diff-stats" title={primaryPath}>
              <span className="diff-add">+{diffStats.added}</span>{" "}
              <span className="diff-del">−{diffStats.removed}</span>
            </span>
          ) : null}
          {t.truncated ? (
            <span className="chip truncate-badge">truncated 64KB</span>
          ) : null}
          <span className="tool-chevron" aria-hidden>
            <ChevronIcon open={open} />
          </span>
        </span>
      </button>
      {showOpenInChanges ? (
        <div className="tool-card-actions">
          <button
            type="button"
            className="link-btn tool-open-changes"
            onClick={(e) => {
              e.stopPropagation();
              onOpenChanges?.(primaryPath);
            }}
          >
            {primaryPath
              ? `open in Changes · ${shortPath(primaryPath)}`
              : "open in Changes"}
          </button>
        </div>
      ) : null}
      {open ? (
        <div className="tool-card-body">
          {t.title && t.title !== t.name ? (
            <div className="tool-line">
              <span className="tool-label">title</span>
              <span>{t.title}</span>
            </div>
          ) : null}
          {t.inputSummary ? (
            <div className="tool-block">
              <div className="tool-label">input</div>
              <pre className="tool-pre">{t.inputSummary}</pre>
            </div>
          ) : null}
          {t.diffs.length > 0 ? (
            <div className="tool-block">
              <div className="tool-label">diff</div>
              {t.diffs.map((d) => (
                <div key={d.path} className="tool-diff">
                  <div className="tool-diff-path mono">
                    {d.path}{" "}
                    <span className="diff-add">+{d.added}</span>{" "}
                    <span className="diff-del">−{d.removed}</span>
                  </div>
                  {d.lines.length > 0 ? (
                    <pre className="tool-pre tool-pre--diff">
                      {d.lines.join("\n")}
                    </pre>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
          {t.outputPreview ? (
            <div className="tool-block">
              <div className="tool-label">
                output{t.truncated ? " (truncated)" : ""}
              </div>
              <pre className="tool-pre">{t.outputPreview}</pre>
            </div>
          ) : null}
          {t.locations.length > 0 ? (
            <div className="tool-locations">
              {t.locations.map((loc, i) => (
                <span key={`${loc.path ?? ""}-${i}`} className="chip">
                  {loc.path}
                  {loc.line != null ? `:${loc.line}` : ""}
                </span>
              ))}
            </div>
          ) : null}
          <div className="tool-id muted">{t.toolCallId}</div>
        </div>
      ) : null}
    </div>
  );
}

function ThoughtCard({ item }: { item: TextRoleItem }) {
  const streaming = Boolean(item.streaming);
  // Expanded while streaming; collapse after stream ends (default).
  const [open, setOpen] = useState(streaming);
  const [userToggled, setUserToggled] = useState(false);

  useEffect(() => {
    if (userToggled) return;
    setOpen(streaming);
  }, [streaming, userToggled]);

  return (
    <div
      className="msg thought thought-card"
      data-streaming={streaming ? "true" : "false"}
    >
      <button
        type="button"
        className="thought-header"
        onClick={() => {
          setUserToggled(true);
          setOpen((v) => !v);
        }}
        aria-expanded={open}
      >
        <span className="role">thinking</span>
        <span className="thought-header-meta muted">
          {streaming ? "streaming" : open ? "hide" : "show"}
          <span className="tool-chevron" aria-hidden>
            <ChevronIcon open={open} />
          </span>
        </span>
      </button>
      {open ? <div className="body thought-body">{item.text}</div> : null}
      {!open && item.text ? (
        <div className="thought-preview muted">
          {item.text.slice(0, 80)}
          {item.text.length > 80 ? "…" : ""}
        </div>
      ) : null}
    </div>
  );
}

function UnsupportedCard({ item }: { item: UnsupportedRoleItem }) {
  return (
    <div className="msg unsupported-card">
      <details>
        <summary>
          <span className="role">unsupported update</span>
          <code className="unsupported-kind">{item.sessionUpdate}</code>
        </summary>
        <pre className="tool-pre raw-json">{item.rawJson}</pre>
      </details>
    </div>
  );
}

function PlanCard({ item }: { item: PlanRoleItem }) {
  return (
    <div className="msg plan-card">
      <div className="role">plan</div>
      <ol className="plan-list">
        {item.entries.map((e, i) => (
          <li key={i} data-status={e.status ?? ""}>
            <span className="plan-content">{e.content}</span>
            {e.status ? <span className="chip status">{e.status}</span> : null}
            {e.priority ? <span className="chip muted-chip">{e.priority}</span> : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

function CommandsCard({ item }: { item: CommandsRoleItem }) {
  return (
    <div className="msg commands-card">
      <div className="role">commands</div>
      <div className="chip-list">
        {item.commands.length === 0 ? (
          <span className="muted">—</span>
        ) : (
          item.commands.map((c) => (
            <span key={c} className="chip">
              /{c}
            </span>
          ))
        )}
      </div>
    </div>
  );
}

function ModeCard({ item }: { item: ModeRoleItem }) {
  return (
    <div className="msg system mode-card">
      <div className="role">mode</div>
      <div className="body">
        Current mode: <code className="mono mode-id">{item.modeId}</code>
      </div>
    </div>
  );
}

function TextCard({
  item,
  showCaret,
}: {
  item: TextRoleItem;
  showCaret?: boolean;
}) {
  if (item.role === "thought") {
    return <ThoughtCard item={item} />;
  }
  return (
    <div className={`msg ${item.role}`}>
      <div className="role">{item.role}</div>
      <div className="body">
        {item.text}
        {showCaret ? <span className="stream-caret" aria-hidden="true" /> : null}
      </div>
    </div>
  );
}

function ItemView({
  item,
  showCaret,
  onOpenChanges,
}: {
  item: TranscriptItem;
  showCaret?: boolean;
  onOpenChanges?: (path?: string) => void;
}) {
  switch (item.role) {
    case "tool":
      return <ToolCard item={item} onOpenChanges={onOpenChanges} />;
    case "unsupported":
      return <UnsupportedCard item={item} />;
    case "plan":
      return <PlanCard item={item} />;
    case "commands":
      return <CommandsCard item={item} />;
    case "mode":
      return <ModeCard item={item} />;
    default:
      return <TextCard item={item} showCaret={showCaret} />;
  }
}

export function Transcript({
  items,
  endRef,
  streaming = false,
  emptySlot,
  onOpenChanges,
}: TranscriptProps) {
  const [showAll, setShowAll] = useState(false);
  const windowed = useMemo(
    () => windowTranscript(items, { showAll, windowSize: TRANSCRIPT_WINDOW_SIZE }),
    [items, showAll],
  );

  // Caret on the last visible agent text item while the turn streams.
  const caretItemId = useMemo(() => {
    if (!streaming) return null;
    for (let i = windowed.visible.length - 1; i >= 0; i--) {
      const it = windowed.visible[i];
      if (it.role === "agent") return it.id;
    }
    return null;
  }, [streaming, windowed.visible]);

  if (items.length === 0) {
    if (emptySlot != null) {
      return <div className="transcript-empty">{emptySlot}</div>;
    }
    return (
      <p className="empty transcript-empty-default">
        Message the agent to begin. Tool calls render as compact rows; thinking
        folds after the stream ends.
      </p>
    );
  }

  return (
    <>
      {windowed.hiddenCount > 0 ? (
        <button
          type="button"
          className="btn transcript-window-btn"
          onClick={() => setShowAll(true)}
        >
          Show earlier ({windowed.hiddenCount} hidden · window{" "}
          {TRANSCRIPT_WINDOW_SIZE})
        </button>
      ) : null}
      {showAll && items.length > TRANSCRIPT_WINDOW_SIZE ? (
        <button
          type="button"
          className="btn transcript-window-btn"
          onClick={() => setShowAll(false)}
        >
          Collapse to last {TRANSCRIPT_WINDOW_SIZE}
        </button>
      ) : null}
      {windowed.visible.map((m) => (
        <ItemView
          key={m.id}
          item={m}
          showCaret={m.id === caretItemId}
          onOpenChanges={onOpenChanges}
        />
      ))}
      <div ref={endRef} />
    </>
  );
}
