/**
 * Pure helpers for ChangesPanel file-list keyboard nav + empty labels (PR-UI-7).
 */

/** Shorten a path for the file list; never return a blank label. */
export function displayChangePath(path: string, full = false): string {
  const raw = (path ?? "").trim();
  if (!raw) return "(unnamed path)";
  if (full) return raw;
  const parts = raw.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.length <= 2) return raw;
  return `…/${parts.slice(-2).join("/")}`;
}

/** Status badge text — M/A/D; never empty. */
export function displayChangeStatus(status: string | undefined | null): string {
  const s = (status ?? "").trim();
  return s || "?";
}

/**
 * Compute next index from a listbox key.
 * Returns null when the key is not a list navigation key.
 */
export function nextListIndex(
  current: number,
  key: string,
  length: number,
): number | null {
  if (length <= 0) return null;
  const cur = Math.max(0, Math.min(current < 0 ? 0 : current, length - 1));
  switch (key) {
    case "ArrowDown":
      return (cur + 1) % length;
    case "ArrowUp":
      return (cur - 1 + length) % length;
    case "Home":
      return 0;
    case "End":
      return length - 1;
    default:
      return null;
  }
}
