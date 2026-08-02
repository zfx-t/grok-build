/**
 * Transcript list: windowed render + tool / thought / unsupported cards.
 */

import { useMemo, useState, type RefObject } from "react";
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

interface TranscriptProps {
  items: TranscriptItem[];
  endRef?: RefObject<HTMLDivElement | null>;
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

function ToolCard({ item }: { item: ToolRoleItem }) {
  const t = item.tool;
  const [open, setOpen] = useState(
    t.status === "in_progress" || t.status === "pending" || Boolean(t.outputPreview),
  );

  return (
    <div className={`msg tool-card ${statusClass(t.status)}`} data-tool-call-id={t.toolCallId}>
      <button
        type="button"
        className="tool-card-header"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span className="tool-card-title">
          <span className="role">tool</span>
          {t.name || t.title}
        </span>
        <span className="tool-card-meta">
          {t.kind ? <span className="chip kind">{t.kind}</span> : null}
          {t.status ? (
            <span className={`chip status ${statusClass(t.status)}`}>{t.status}</span>
          ) : null}
          {t.truncated ? <span className="chip truncate-badge">truncated 64KB</span> : null}
          <span className="tool-chevron" aria-hidden>
            {open ? "▾" : "▸"}
          </span>
        </span>
      </button>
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
  const [open, setOpen] = useState(false);
  return (
    <div className="msg thought thought-card">
      <button
        type="button"
        className="thought-header"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span className="role">thinking</span>
        <span className="muted">{open ? "hide" : "show"}</span>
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
    <div className="msg system">
      <div className="role">mode</div>
      <div className="body">
        Current mode: <code>{item.modeId}</code>
      </div>
    </div>
  );
}

function TextCard({ item }: { item: TextRoleItem }) {
  if (item.role === "thought") {
    return <ThoughtCard item={item} />;
  }
  return (
    <div className={`msg ${item.role}`}>
      <div className="role">{item.role}</div>
      <div className="body">{item.text}</div>
    </div>
  );
}

function ItemView({ item }: { item: TranscriptItem }) {
  switch (item.role) {
    case "tool":
      return <ToolCard item={item} />;
    case "unsupported":
      return <UnsupportedCard item={item} />;
    case "plan":
      return <PlanCard item={item} />;
    case "commands":
      return <CommandsCard item={item} />;
    case "mode":
      return <ModeCard item={item} />;
    default:
      return <TextCard item={item} />;
  }
}

export function Transcript({ items, endRef }: TranscriptProps) {
  const [showAll, setShowAll] = useState(false);
  const windowed = useMemo(
    () => windowTranscript(items, { showAll, windowSize: TRANSCRIPT_WINDOW_SIZE }),
    [items, showAll],
  );

  if (items.length === 0) {
    return (
      <p className="empty">
        Connect with the host serve secret, then chat. Text updates stream via{" "}
        <code>session/update</code>. Tool calls render as cards; unknown update
        kinds fall through to a safe generic card (see <code>MAPPING.md</code>).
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
        <ItemView key={m.id} item={m} />
      ))}
      <div ref={endRef} />
    </>
  );
}
