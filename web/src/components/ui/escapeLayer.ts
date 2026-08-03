/**
 * Escape key dismiss matrix (PR-UI-6 / KD-UI-8).
 *
 * Higher layers win. Permission is topmost and **never** dismisses on Esc
 * (safety). Settings, then Changes drawer, then rail drawer close one at a time.
 */
export type EscapeLayer = "permission" | "settings" | "changes" | "rail" | null;

export type EscapeLayerState = {
  permissionOpen: boolean;
  settingsOpen: boolean;
  /** Mobile/tablet overlay Changes drawer (not desktop column). */
  changesDrawerOpen: boolean;
  /** Mobile/tablet SessionRail drawer (not desktop fixed column). */
  railDrawerOpen: boolean;
};

/** Topmost Escape consumer — permission first even though it does not close. */
export function topEscapeLayer(state: EscapeLayerState): EscapeLayer {
  if (state.permissionOpen) return "permission";
  if (state.settingsOpen) return "settings";
  if (state.changesDrawerOpen) return "changes";
  if (state.railDrawerOpen) return "rail";
  return null;
}

/**
 * Which surface should own the Tab focus trap (single active trap).
 * Same priority as Escape, except permission always traps when open.
 */
export function topFocusTrapLayer(state: EscapeLayerState): EscapeLayer {
  return topEscapeLayer(state);
}
