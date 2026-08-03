/**
 * Git-like session Changes panel (KD-UI-28 / PR-UI-4c + PR-UI-7 polish).
 *
 * Right column: summary strip · file list · unified diff viewer · Copy patch.
 * Not Inspector — no tool JSON / WS debug dumps.
 */

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  buildUnifiedDiffLines,
  formatFilePatch,
  formatSessionPatch,
  listSessionChanges,
  summarizeSessionChanges,
  type FileChange,
  type SessionChangesMap,
} from "../acp/sessionUpdate";
import {
  displayChangePath,
  displayChangeStatus,
  nextListIndex,
} from "./changesListNav";
import { useFocusTrap } from "./ui/useFocusTrap";

/** Initial lines shown in the viewer before “Show more”. */
const DIFF_VIEW_INITIAL = 400;
const DIFF_VIEW_STEP = 400;

export interface ChangesPanelProps {
  changes: SessionChangesMap;
  open: boolean;
  onClose: () => void;
  /**
   * When true (mobile/tablet drawer owns focus), run Tab focus trap.
   * Desktop fixed column leaves focus free. Esc is handled by App.
   */
  focusTrap?: boolean;
  /** Background inert while another overlay owns the page. */
  inert?: boolean;
  /**
   * Deep-link path from “open in Changes” / App.openChanges.
   * When set (and present in the map), that file is selected.
   */
  focusPath?: string | null;
  /** Called after focusPath has been applied (App may clear). */
  onFocusPathConsumed?: () => void;
}

function lineKind(line: string): "add" | "del" | "ctx" | "meta" {
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  if (
    line.startsWith("…") ||
    line.startsWith("@@") ||
    line.startsWith("---") ||
    line.startsWith("+++")
  ) {
    return "meta";
  }
  return "ctx";
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function optionId(listId: string, path: string): string {
  // path may contain chars invalid in HTML ids — hash lightly
  let h = 0;
  for (let i = 0; i < path.length; i++) {
    h = (h * 31 + path.charCodeAt(i)) | 0;
  }
  return `${listId}-opt-${(h >>> 0).toString(36)}`;
}

export function ChangesPanel({
  changes,
  open,
  onClose,
  focusTrap = false,
  inert = false,
  focusPath,
  onFocusPathConsumed,
}: ChangesPanelProps) {
  const panelRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  useFocusTrap(focusTrap, panelRef);

  const listId = useId();

  const summary = useMemo(() => summarizeSessionChanges(changes), [changes]);
  const files = useMemo(() => listSessionChanges(changes), [changes]);

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [visibleLines, setVisibleLines] = useState(DIFF_VIEW_INITIAL);
  const [copyHint, setCopyHint] = useState<string | null>(null);

  // Apply deep-link focusPath when panel opens / path requested.
  useEffect(() => {
    if (!focusPath) return;
    if (changes.has(focusPath)) {
      setSelectedPath(focusPath);
      setVisibleLines(DIFF_VIEW_INITIAL);
    }
    onFocusPathConsumed?.();
  }, [focusPath, changes, onFocusPathConsumed]);

  // Keep selection valid as the map mutates; auto-select first file when empty selection.
  useEffect(() => {
    if (files.length === 0) {
      if (selectedPath !== null) setSelectedPath(null);
      return;
    }
    if (selectedPath && changes.has(selectedPath)) return;
    setSelectedPath(files[0].path);
    setVisibleLines(DIFF_VIEW_INITIAL);
  }, [files, changes, selectedPath]);

  const selected: FileChange | null = selectedPath
    ? (changes.get(selectedPath) ?? null)
    : null;

  const selectedIndex = useMemo(() => {
    if (!selectedPath) return -1;
    return files.findIndex((f) => f.path === selectedPath);
  }, [files, selectedPath]);

  const fullDiffLines = useMemo(() => {
    if (!selected) return [];
    // Prefer full rebuild from old/new; fall back to stored preview lines.
    if (selected.oldText !== undefined || selected.newText !== undefined) {
      return buildUnifiedDiffLines(selected.oldText, selected.newText);
    }
    return selected.lines ?? [];
  }, [selected]);

  const shownLines = useMemo(
    () => fullDiffLines.slice(0, visibleLines),
    [fullDiffLines, visibleLines],
  );
  const hasMore = fullDiffLines.length > shownLines.length;

  const selectFile = useCallback((path: string) => {
    setSelectedPath(path);
    setVisibleLines(DIFF_VIEW_INITIAL);
    setCopyHint(null);
  }, []);

  const focusOption = useCallback(
    (path: string) => {
      const el = document.getElementById(optionId(listId, path));
      el?.focus();
    },
    [listId],
  );

  const handleListKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (files.length === 0) return;
      const next = nextListIndex(selectedIndex, e.key, files.length);
      if (next == null) return;
      e.preventDefault();
      const path = files[next].path;
      selectFile(path);
      // Defer focus so the option with tabIndex=0 is mounted.
      requestAnimationFrame(() => focusOption(path));
    },
    [files, selectedIndex, selectFile, focusOption],
  );

  const flashCopy = useCallback((label: string) => {
    setCopyHint(label);
    window.setTimeout(() => setCopyHint(null), 1600);
  }, []);

  const handleCopySelected = useCallback(async () => {
    if (!selected) return;
    const text = formatFilePatch(selected);
    const ok = await copyText(text);
    flashCopy(ok ? "Copied file patch" : "Copy failed");
  }, [selected, flashCopy]);

  const handleCopyAll = useCallback(async () => {
    if (files.length === 0) return;
    const text = formatSessionPatch(files);
    const ok = await copyText(text);
    flashCopy(ok ? "Copied all patches" : "Copy failed");
  }, [files, flashCopy]);

  const activeDescendant =
    selectedPath && files.length > 0
      ? optionId(listId, selectedPath)
      : undefined;

  return (
    <aside
      ref={panelRef}
      className="changes-panel"
      data-open={open ? "true" : "false"}
      aria-label="Changes"
      aria-hidden={!open}
      aria-modal={focusTrap ? true : undefined}
      role={focusTrap ? "dialog" : undefined}
      {...(inert ? { inert: true } : {})}
    >
      <div className="changes-panel__header">
        <h2>Changes</h2>
        <button
          type="button"
          className="icon-btn"
          aria-label="Collapse changes"
          data-autofocus={focusTrap ? true : undefined}
          onClick={onClose}
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>

      <div className="changes-panel__body">
        {summary.files === 0 ? (
          <div className="changes-panel__empty" role="status">
            <p className="changes-panel__empty-title">No file changes yet</p>
            <p className="muted changes-panel__empty-body">
              When the agent edits files, a session-scoped git-like summary
              appears here — status, path, and unified diff.
            </p>
            <p className="muted changes-panel__empty-hint">
              Not a debug inspector: no tool JSON or connection dumps.
            </p>
          </div>
        ) : (
          <>
            <div className="changes-panel__summary">
              <p className="changes-panel__summary-line">
                <span className="diff-add">+{summary.added}</span>{" "}
                <span className="diff-del">−{summary.removed}</span>
                <span className="muted">
                  {" "}
                  · {summary.files} file
                  {summary.files === 1 ? "" : "s"}
                </span>
              </p>
              <div className="changes-panel__actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!selected}
                  onClick={() => void handleCopySelected()}
                  title="Copy unified patch for the selected file"
                >
                  Copy patch
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={files.length === 0}
                  onClick={() => void handleCopyAll()}
                  title="Copy unified patch for all session changes"
                >
                  Copy all
                </button>
                {copyHint ? (
                  <span className="changes-panel__copy-hint muted" role="status">
                    {copyHint}
                  </span>
                ) : null}
              </div>
            </div>

            <div className="changes-panel__files-label muted" id={`${listId}-label`}>
              Files
            </div>
            <ul
              ref={listRef}
              id={listId}
              className="changes-panel__file-list"
              role="listbox"
              aria-labelledby={`${listId}-label`}
              aria-activedescendant={activeDescendant}
              tabIndex={-1}
              onKeyDown={handleListKeyDown}
            >
              {files.map((c) => {
                const active = c.path === selectedPath;
                const status = displayChangeStatus(c.status);
                const label = displayChangePath(c.path);
                return (
                  <li key={c.path} role="presentation">
                    <button
                      type="button"
                      id={optionId(listId, c.path)}
                      role="option"
                      aria-selected={active}
                      tabIndex={active ? 0 : -1}
                      className={`changes-panel__file-row${active ? " changes-panel__file-row--active" : ""}`}
                      onClick={() => selectFile(c.path)}
                      onKeyDown={handleListKeyDown}
                      title={c.path || "(unnamed path)"}
                    >
                      <span className="changes-badge" data-status={status}>
                        {status}
                      </span>
                      <span className="mono changes-path">{label}</span>
                      <span className="changes-stats">
                        <span className="diff-add">+{c.added}</span>{" "}
                        <span className="diff-del">−{c.removed}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>

            <div className="changes-panel__diff">
              {selected ? (
                <>
                  <div className="changes-panel__diff-header">
                    <span
                      className="changes-badge"
                      data-status={displayChangeStatus(selected.status)}
                    >
                      {displayChangeStatus(selected.status)}
                    </span>
                    <span
                      className="mono changes-panel__diff-path"
                      title={selected.path || undefined}
                    >
                      {displayChangePath(selected.path, true)}
                    </span>
                  </div>
                  <pre className="changes-panel__diff-body mono" tabIndex={0}>
                    {shownLines.length === 0 ? (
                      <span className="changes-diff-line changes-diff-line--meta">
                        No line changes in this file
                      </span>
                    ) : (
                      shownLines.map((line, i) => {
                        const kind = lineKind(line);
                        return (
                          <span
                            key={i}
                            className={`changes-diff-line changes-diff-line--${kind}`}
                          >
                            {line}
                            {"\n"}
                          </span>
                        );
                      })
                    )}
                  </pre>
                  {hasMore ? (
                    <button
                      type="button"
                      className="btn btn-sm changes-panel__show-more"
                      onClick={() =>
                        setVisibleLines((n) => n + DIFF_VIEW_STEP)
                      }
                    >
                      Show more ({fullDiffLines.length - shownLines.length}{" "}
                      lines)
                    </button>
                  ) : null}
                </>
              ) : (
                <p className="muted changes-panel__diff-empty">
                  Select a file to view the diff.
                </p>
              )}
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
