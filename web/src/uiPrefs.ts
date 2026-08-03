/**
 * UI chrome prefs — single localStorage key (design KD-UI-17).
 * Never store secrets here. Connect cwd/wsUrl stay in grok-build-web.connect.prefs.
 */

export const UI_PREFS_KEY = "grok-build-web.ui.v1";

export type UiPrefsV1 = {
  version: 1;
  /** Desktop Changes column open preference (replaces inspectorOpen). */
  changesOpen?: boolean;
  /** Reserved / alias for design docs that still say inspectorOpen. */
  inspectorOpen?: boolean;
  fontScale?: number;
};

export const UI_PREFS_DEFAULTS: UiPrefsV1 = {
  version: 1,
};

export function loadUiPrefs(): UiPrefsV1 {
  try {
    const raw = localStorage.getItem(UI_PREFS_KEY);
    if (!raw) return { ...UI_PREFS_DEFAULTS };
    const v = JSON.parse(raw) as Partial<UiPrefsV1>;
    if (v.version !== 1) return { ...UI_PREFS_DEFAULTS };
    return {
      version: 1,
      changesOpen:
        typeof v.changesOpen === "boolean"
          ? v.changesOpen
          : typeof v.inspectorOpen === "boolean"
            ? v.inspectorOpen
            : undefined,
      inspectorOpen:
        typeof v.inspectorOpen === "boolean" ? v.inspectorOpen : undefined,
      fontScale: typeof v.fontScale === "number" ? v.fontScale : undefined,
    };
  } catch {
    return { ...UI_PREFS_DEFAULTS };
  }
}

export function saveUiPrefs(patch: Partial<Omit<UiPrefsV1, "version">>): void {
  try {
    const current = loadUiPrefs();
    const next: UiPrefsV1 = {
      version: 1,
      changesOpen:
        patch.changesOpen !== undefined
          ? patch.changesOpen
          : current.changesOpen,
      inspectorOpen:
        patch.inspectorOpen !== undefined
          ? patch.inspectorOpen
          : current.inspectorOpen,
      fontScale:
        patch.fontScale !== undefined ? patch.fontScale : current.fontScale,
    };
    // Keep inspectorOpen in sync with changesOpen when only one is patched.
    if (patch.changesOpen !== undefined && patch.inspectorOpen === undefined) {
      next.inspectorOpen = patch.changesOpen;
    }
    if (patch.inspectorOpen !== undefined && patch.changesOpen === undefined) {
      next.changesOpen = patch.inspectorOpen;
    }
    localStorage.setItem(UI_PREFS_KEY, JSON.stringify(next));
  } catch {
    /* ignore quota / private mode */
  }
}
