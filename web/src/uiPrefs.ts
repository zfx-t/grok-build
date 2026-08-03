/**
 * UI chrome prefs — single localStorage key (design KD-UI-17).
 * Never store secrets here. Connect cwd/wsUrl stay in grok-build-web.connect.prefs.
 *
 * Right column is **Changes** only (KD-UI-28). There is no Inspector pref.
 * One-way migration: older blobs may still have `inspectorOpen`; load maps it
 * to `changesOpen` and never writes `inspectorOpen` again.
 */

export const UI_PREFS_KEY = "grok-build-web.ui.v1";

export type UiPrefsV1 = {
  version: 1;
  /** Desktop Changes column open preference. */
  changesOpen?: boolean;
  fontScale?: number;
};

/** Wire shape may still contain the removed `inspectorOpen` key on disk. */
type UiPrefsWire = Partial<UiPrefsV1> & { inspectorOpen?: boolean };

export const UI_PREFS_DEFAULTS: UiPrefsV1 = {
  version: 1,
};

export function loadUiPrefs(): UiPrefsV1 {
  try {
    const raw = localStorage.getItem(UI_PREFS_KEY);
    if (!raw) return { ...UI_PREFS_DEFAULTS };
    const v = JSON.parse(raw) as UiPrefsWire;
    if (v.version !== 1) return { ...UI_PREFS_DEFAULTS };
    return {
      version: 1,
      changesOpen:
        typeof v.changesOpen === "boolean"
          ? v.changesOpen
          : typeof v.inspectorOpen === "boolean"
            ? v.inspectorOpen
            : undefined,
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
      fontScale:
        patch.fontScale !== undefined ? patch.fontScale : current.fontScale,
    };
    localStorage.setItem(UI_PREFS_KEY, JSON.stringify(next));
  } catch {
    /* ignore quota / private mode */
  }
}
