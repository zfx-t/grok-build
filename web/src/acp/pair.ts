/**
 * Pair / ticket helpers for browser SPA auth (PR9 / KD21).
 *
 * Flow: paste master secret once → POST /api/pair → short-lived ticket
 * (also Set-Cookie HttpOnly). SPA keeps ticket in memory for WS `?ticket=`;
 * master secret is not stored in localStorage.
 */

export interface PairResult {
  ticket: string;
  expiresIn: number;
}

export interface PairOptions {
  /** Master serve secret (GROK_AGENT_SECRET). */
  secret: string;
  /** Optional absolute origin when SPA is on another host/port. */
  baseUrl?: string;
  signal?: AbortSignal;
}

/**
 * Exchange master secret for a short-lived ticket.
 * Server also sets `grok_web_session` HttpOnly cookie (same-origin).
 */
export async function pairWithSecret(opts: PairOptions): Promise<PairResult> {
  const secret = opts.secret.trim();
  if (!secret) throw new Error("Server secret required to pair");

  const base = (opts.baseUrl ?? "").replace(/\/$/, "");
  const origin =
    typeof window !== "undefined" && window.location?.href
      ? window.location.href
      : "http://localhost/";
  const url = new URL(`${base}/api/pair`, origin);

  const res = await fetch(url.toString(), {
    method: "POST",
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${secret}`,
    },
    body: JSON.stringify({ secret }),
    signal: opts.signal,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(
      `/api/pair ${res.status}: ${text.slice(0, 200) || res.statusText}`,
    );
  }

  const body: unknown = await res.json();
  if (!body || typeof body !== "object") {
    throw new Error("/api/pair returned unexpected body");
  }
  const ticket = (body as { ticket?: unknown }).ticket;
  const expiresIn = (body as { expires_in?: unknown }).expires_in;
  if (typeof ticket !== "string" || !ticket) {
    throw new Error("/api/pair response missing ticket");
  }
  return {
    ticket,
    expiresIn: typeof expiresIn === "number" ? expiresIn : 300,
  };
}

/** Revoke ticket server-side and clear cookie. Best-effort. */
export async function logoutTicket(opts: {
  ticket?: string;
  baseUrl?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const base = (opts.baseUrl ?? "").replace(/\/$/, "");
  const origin =
    typeof window !== "undefined" && window.location?.href
      ? window.location.href
      : "http://localhost/";
  const url = new URL(`${base}/api/logout`, origin);
  const ticket = opts.ticket?.trim();
  await fetch(url.toString(), {
    method: "POST",
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(ticket ? { Authorization: `Bearer ${ticket}` } : {}),
    },
    body: JSON.stringify(ticket ? { ticket } : {}),
    signal: opts.signal,
  }).catch(() => {
    /* best-effort */
  });
}
