//! Thin HTTP helpers for agent serve (`/api/*` boot/read paths).
//!
//! Control-plane RPCs stay on WebSocket/ACP. These modules only expose the same
//! on-disk data ACP already serializes (e.g. session `Summary`).

pub(crate) mod sessions;
