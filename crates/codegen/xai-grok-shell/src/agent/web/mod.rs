//! Thin HTTP helpers for agent serve (`/api/*` boot/read paths).
//!
//! Control-plane RPCs stay on WebSocket/ACP. These modules only expose the same
//! on-disk data ACP already serializes (e.g. session `Summary`), plus the
//! in-process pair/ticket store used by browser SPA auth (PR9 / KD21).

pub(crate) mod sessions;
pub(crate) mod tickets;
