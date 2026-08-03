export type ErrorBannerProps = {
  /** Global connection / auth / prompt error. Null hides the banner. */
  error: string | null;
};

/**
 * Full-width sticky error under StatusBar (role=alert).
 * MVP: not dismissible — cleared when App setError(null).
 * listError stays inline in SessionRail.
 */
export function ErrorBanner({ error }: ErrorBannerProps) {
  if (!error) return null;
  return (
    <div className="error-banner shell-banner" role="alert">
      {error}
    </div>
  );
}
