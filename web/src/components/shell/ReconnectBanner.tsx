export type ReconnectBannerProps = {
  reconnecting: boolean;
  /**
   * Scheduled wait before the next reconnect attempt (ms).
   * Prefer this ambient banner over system-transcript countdown spam.
   */
  reconnectDelayMs: number | null;
};

/**
 * Full-width reconnect chrome under ErrorBanner.
 * Primary surface for reconnect delay (KD-UI-18).
 */
export function ReconnectBanner({
  reconnecting,
  reconnectDelayMs,
}: ReconnectBannerProps) {
  if (!reconnecting) return null;

  let text = "Reconnecting…";
  if (reconnectDelayMs != null && reconnectDelayMs > 0) {
    const seconds = Math.round(reconnectDelayMs / 100) / 10;
    text = `Reconnecting in ${seconds}s…`;
  }

  return (
    <div className="reconnect-banner shell-banner" aria-live="polite">
      {text}
    </div>
  );
}
