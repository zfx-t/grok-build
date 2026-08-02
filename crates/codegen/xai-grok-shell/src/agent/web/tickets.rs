//! In-process short-lived pair tickets for browser SPA auth (PR9 / KD21).
//!
//! Tickets are **additive** credentials: `/ws` and authenticated `/api/*` still
//! accept the master serve secret (`GROK_AGENT_SECRET` / `?server-key=` /
//! `Authorization: Bearer`). Pair exchanges the master secret once for a
//! random ticket (TTL default 5 minutes) stored only in process memory.
//!
//! Restarting the serve process invalidates all tickets — re-pair is required.

use std::collections::HashMap;
use std::time::{Duration, Instant};

/// Default ticket lifetime (design: 5 minutes).
pub const DEFAULT_TICKET_TTL: Duration = Duration::from_secs(5 * 60);

/// HttpOnly cookie name for the SPA session ticket.
pub const SESSION_COOKIE_NAME: &str = "grok_web_session";

/// In-memory ticket → expiry map (not shared across process restarts).
#[derive(Debug, Default)]
pub struct TicketStore {
    /// ticket value → absolute expiry
    entries: HashMap<String, Instant>,
}

impl TicketStore {
    pub fn new() -> Self {
        Self {
            entries: HashMap::new(),
        }
    }

    /// Issue a new random ticket valid for `ttl`. Returns `(ticket, expires_at)`.
    pub fn issue(&mut self, ttl: Duration) -> (String, Instant) {
        self.purge_expired(Instant::now());
        let ticket = generate_ticket();
        let expires_at = Instant::now() + ttl;
        self.entries.insert(ticket.clone(), expires_at);
        (ticket, expires_at)
    }

    /// True when `ticket` is present and not expired.
    ///
    /// Lookup is by exact map key (tickets are 256-bit random; no short-circuit
    /// secret compare needed beyond map equality of the full token).
    pub fn is_valid(&self, ticket: &str) -> bool {
        self.is_valid_at(ticket, Instant::now())
    }

    pub fn is_valid_at(&self, ticket: &str, now: Instant) -> bool {
        match self.entries.get(ticket) {
            Some(exp) => *exp > now,
            None => false,
        }
    }

    /// Remove a ticket (logout). Returns true if it was present.
    pub fn revoke(&mut self, ticket: &str) -> bool {
        self.entries.remove(ticket).is_some()
    }

    /// Drop expired entries.
    pub fn purge_expired(&mut self, now: Instant) {
        self.entries.retain(|_, exp| *exp > now);
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Test helper: insert a known ticket with an absolute expiry.
    #[cfg(test)]
    pub fn insert_for_test(&mut self, ticket: impl Into<String>, expires_at: Instant) {
        self.entries.insert(ticket.into(), expires_at);
    }
}

/// 128-bit random ticket as lowercase hex (32 chars) — distinct from short master secrets.
fn generate_ticket() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// Build `Set-Cookie` value for the session ticket.
///
/// - Always: `HttpOnly`, `Path=/`, `SameSite=Strict`, `Max-Age=<secs>`
/// - `Secure` when `secure` is true (HTTPS / `X-Forwarded-Proto: https`)
pub fn session_set_cookie(ticket: &str, max_age_secs: u64, secure: bool) -> String {
    let mut v = format!(
        "{SESSION_COOKIE_NAME}={ticket}; HttpOnly; Path=/; Max-Age={max_age_secs}; SameSite=Strict"
    );
    if secure {
        v.push_str("; Secure");
    }
    v
}

/// Clear cookie (`Max-Age=0`).
pub fn session_clear_cookie(secure: bool) -> String {
    let mut v =
        format!("{SESSION_COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0; SameSite=Strict");
    if secure {
        v.push_str("; Secure");
    }
    v
}

/// True when the request should be treated as HTTPS for cookie `Secure`.
pub fn request_is_secure(headers: &axum::http::HeaderMap) -> bool {
    if let Some(proto) = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
    {
        // May be a comma-separated list; first hop matters.
        let first = proto.split(',').next().unwrap_or("").trim();
        if first.eq_ignore_ascii_case("https") {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issue_and_validate_ticket() {
        let mut store = TicketStore::new();
        let (ticket, _) = store.issue(Duration::from_secs(60));
        assert!(store.is_valid(&ticket));
        assert!(!store.is_valid("not-a-ticket"));
        assert!(!store.is_valid(""));
    }

    #[test]
    fn expired_ticket_rejected() {
        let mut store = TicketStore::new();
        let past = Instant::now() - Duration::from_secs(1);
        store.insert_for_test("expired-ticket-value-xx", past);
        assert!(!store.is_valid("expired-ticket-value-xx"));
    }

    #[test]
    fn revoke_removes_ticket() {
        let mut store = TicketStore::new();
        let (ticket, _) = store.issue(Duration::from_secs(60));
        assert!(store.revoke(&ticket));
        assert!(!store.is_valid(&ticket));
        assert!(!store.revoke(&ticket));
    }

    #[test]
    fn set_cookie_includes_flags() {
        let c = session_set_cookie("abc", 300, true);
        assert!(c.contains("grok_web_session=abc"));
        assert!(c.contains("HttpOnly"));
        assert!(c.contains("SameSite=Strict"));
        assert!(c.contains("Max-Age=300"));
        assert!(c.contains("Secure"));
        let plain = session_set_cookie("abc", 300, false);
        assert!(!plain.contains("Secure"));
    }

    #[test]
    fn request_is_secure_from_forwarded_proto() {
        let mut h = axum::http::HeaderMap::new();
        assert!(!request_is_secure(&h));
        h.insert("x-forwarded-proto", "https".parse().unwrap());
        assert!(request_is_secure(&h));
        h.insert("x-forwarded-proto", "http".parse().unwrap());
        assert!(!request_is_secure(&h));
        h.insert("x-forwarded-proto", "https, http".parse().unwrap());
        assert!(request_is_secure(&h));
    }
}
