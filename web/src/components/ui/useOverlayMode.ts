import { useEffect, useState } from "react";

/** Match App.css: drawers/overlays below desktop shell breakpoint. */
export const OVERLAY_MEDIA = "(max-width: 1279px)";

/**
 * True when SessionRail / Changes use fixed drawer chrome (tablet + phone).
 * Desktop (≥1280) keeps fixed columns — no trap / Esc-close on those columns.
 */
export function useOverlayMode(): boolean {
  const [overlay, setOverlay] = useState(() => {
    if (typeof window === "undefined" || !window.matchMedia) return false;
    return window.matchMedia(OVERLAY_MEDIA).matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mql = window.matchMedia(OVERLAY_MEDIA);
    const onChange = () => setOverlay(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  return overlay;
}
