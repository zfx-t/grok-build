//! WebSocket server for remote agent connections.
//!
//! This module provides a WebSocket server that allows remote TUI clients to
//! connect to a grok agent running on a different machine.
//!
//! The agent persists across WebSocket reconnections: a single MvpAgent instance
//! is created on first connection and reused for all subsequent connections. This
//! ensures that session actors (and any in-flight prompts) survive client
//! disconnects — when a client reconnects and loads an existing session, ongoing
//! work continues to stream to the new connection.
//!
//! Outbound allow-listed reverse RPCs (`RequestPermission`,
//! `x.ai/folder_trust/request`) are held in a selective pending queue across
//! disconnect so ask-mode / folder-trust survive mobile reconnect (KD11).

use std::cell::RefCell;
use std::collections::HashSet;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::Arc;
use std::thread;

use axum::{
    Json, Router,
    extract::{
        ConnectInfo, Path as PathParam, Query, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode, Uri},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{any, get, post},
};
use tower_http::services::{ServeDir, ServeFile};
use futures::{SinkExt, StreamExt};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, simplex};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::time::Duration;
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};
use tracing::{info, warn};

use crate::agent::web::tickets::{
    DEFAULT_TICKET_TTL, SESSION_COOKIE_NAME, TicketStore, request_is_secure,
    session_clear_cookie, session_set_cookie,
};

use agent_client_protocol as acp;
use xai_acp_lib::{
    AcpAgentGatewayReceiver as GatewayReceiver, AcpAgentGatewaySender as GatewaySender,
    AcpClientMessage, LineBufferedRead,
};

use crate::agent::config::{Config as AgentConfig, ModelEntry};
use crate::agent::models::{ModelFetchAuth, prefetch_models_blocking};
use crate::agent::mvp_agent::MvpAgent;
use crate::agent::pending_client_rpc::{
    self, PENDING_TTL_SWEEP_INTERVAL, PendingClientRpcRelay,
};

use indexmap::IndexMap;

/// Minimum serve secret length when binding loopback only (local dev).
pub const MIN_SECRET_LEN_LOOPBACK: usize = 12;
/// Minimum serve secret length when binding a non-loopback address.
pub const MIN_SECRET_LEN_NON_LOOPBACK: usize = 32;

/// Shared relay state: current owner + selective pending client-RPC queue.
///
/// Lives on the agent `LocalSet` only (`Rc`/`RefCell`, not `Send`).
type RelayState = Rc<RefCell<PendingClientRpcRelay>>;

const MAX_BUFFER_SIZE: usize = 8 * 1024 * 1024;
const KEEPALIVE_INTERVAL_SECS: u64 = 15;

/// Configuration for the agent WebSocket server.
#[derive(Debug, Clone)]
pub struct ServerConfig {
    /// Address to bind the server to
    pub bind_addr: SocketAddr,
    /// Secret token for client authentication (required)
    pub secret: String,
    /// Explicit permission to bind a non-loopback address.
    ///
    /// Without this, non-loopback binds are refused at startup. Non-loopback
    /// still requires a strong secret ([`MIN_SECRET_LEN_NON_LOOPBACK`]).
    pub allow_non_loopback: bool,
    /// Optional raise for the minimum secret length policy.
    ///
    /// When `None`, the bind policy floor applies ([`MIN_SECRET_LEN_LOOPBACK`] or
    /// [`MIN_SECRET_LEN_NON_LOOPBACK`]). When `Some(n)`, the effective minimum is
    /// `max(floor, n)` — the override **cannot** weaken below the floor (non-loopback
    /// stays ≥ 32).
    pub min_secret_len: Option<usize>,
    /// Host browser UI static content at `/` (ServeDir / embed / placeholder).
    ///
    /// Driven by CLI `serve --ui` / `grok web` / `GROK_WEB_UI`. When false,
    /// bare serve remains ACP WebSocket + health only.
    pub enable_ui: bool,
    /// Optional override for the static asset directory (tests / future flags).
    ///
    /// When `None` and `enable_ui` is true, resolution is:
    /// 1. env `GROK_WEB_DIST` if set to an existing directory
    /// 2. else embedded `web/dist` when cargo feature `web-ui` is enabled
    /// 3. else built-in placeholder HTML
    pub static_dir: Option<PathBuf>,
}

/// Policy failure when bind address / secret strength checks fail.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum BindSecretPolicyError {
    #[error(
        "refusing non-loopback bind {bind} without --allow-non-loopback \
         (or GROK_AGENT_ALLOW_NON_LOOPBACK=1); prefer loopback + Tailscale/SSH tunnel"
    )]
    NonLoopbackNotAllowed { bind: SocketAddr },
    #[error(
        "secret too short for bind {bind}: need >= {min} characters, got {got} \
         (set GROK_AGENT_SECRET / --secret; non-loopback requires a strong secret)"
    )]
    SecretTooShort {
        bind: SocketAddr,
        min: usize,
        got: usize,
    },
}

/// Policy floor for secret length given the bind address (before optional raise).
///
/// Loopback → [`MIN_SECRET_LEN_LOOPBACK`]; non-loopback → [`MIN_SECRET_LEN_NON_LOOPBACK`].
pub fn policy_secret_len_floor(bind: SocketAddr) -> usize {
    if bind.ip().is_loopback() {
        MIN_SECRET_LEN_LOOPBACK
    } else {
        MIN_SECRET_LEN_NON_LOOPBACK
    }
}

/// Effective minimum secret length: `max(policy_floor, override.unwrap_or(0))`.
///
/// The override can only **raise** the floor; it cannot weaken non-loopback below 32
/// or loopback below 12.
pub fn effective_min_secret_len(bind: SocketAddr, min_secret_len: Option<usize>) -> usize {
    policy_secret_len_floor(bind).max(min_secret_len.unwrap_or(0))
}

impl ServerConfig {
    /// Effective minimum secret length for this bind (floor + optional raise).
    pub fn effective_min_secret_len(&self) -> usize {
        effective_min_secret_len(self.bind_addr, self.min_secret_len)
    }

    /// Validate non-loopback policy and secret strength before accepting connections.
    ///
    /// Call from CLI startup and from [`run_agent_server`] (defense in depth).
    pub fn validate_bind_and_secret(&self) -> Result<(), BindSecretPolicyError> {
        let non_loopback = !self.bind_addr.ip().is_loopback();
        if non_loopback && !self.allow_non_loopback {
            return Err(BindSecretPolicyError::NonLoopbackNotAllowed {
                bind: self.bind_addr,
            });
        }
        let min = self.effective_min_secret_len();
        if self.secret.len() < min {
            return Err(BindSecretPolicyError::SecretTooShort {
                bind: self.bind_addr,
                min,
                got: self.secret.len(),
            });
        }
        Ok(())
    }
}

/// Constant-time equality for UTF-8 secrets.
///
/// Length mismatches return `false` after a dummy compare so the success path
/// for equal-length tokens is constant-time (via [`subtle::ConstantTimeEq`]).
/// Length is not treated as secret for auto-generated fixed-length tokens.
pub fn secrets_equal(provided: &str, expected: &str) -> bool {
    let a = provided.as_bytes();
    let b = expected.as_bytes();
    if a.len() != b.len() {
        // Dummy compare so a failed length check still exercises ct_eq work.
        let _ = b.ct_eq(b);
        return false;
    }
    bool::from(a.ct_eq(b))
}

/// Shared state for the WebSocket / HTTP server.
///
/// Private on purpose: handlers that need the serve secret, agent config, or
/// agent channel must live in this module (registered before `with_state`). See
/// [`build_agent_router`] for the extension model.
struct ServerState {
    agent_config: AgentConfig,
    secret: String,
    /// Listen address reported by `/api/health` and startup logs.
    ///
    /// This is the address the process is actually listening on after bind
    /// (`TcpListener::local_addr`), not merely the pre-bind request. Callers that
    /// pass port `0` get the OS-assigned port stamped here via
    /// [`run_agent_server`].
    bind_addr: SocketAddr,
    /// Channel to send new WebSocket connections to the persistent agent thread.
    /// Lazily initialised on first connection; protected by a tokio Mutex so the
    /// axum handler (which is `Send`) can acquire it.
    agent_conn_tx: tokio::sync::Mutex<Option<mpsc::UnboundedSender<NewConnectionChannels>>>,
    /// Short-lived pair tickets (PR9). Additive to master secret (KD21).
    tickets: tokio::sync::Mutex<TicketStore>,
    /// Ticket lifetime when issuing via `POST /api/pair`.
    ticket_ttl: std::time::Duration,
}

/// JSON body for `GET /api/health`.
///
/// Kept intentionally small in PR1; later PRs may extend with host-auth / SPA
/// build id fields without changing the existing keys.
///
/// Field `authenticated` is always `false` in PR1 (host AuthManager not wired
/// into serve). Clients must treat it as a reserved best-effort flag, not as
/// proof that host credentials are absent forever — a later PR will flip it
/// based on AuthManager and may rename toward design-doc `hostAuthenticated`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct HealthResponse {
    pub status: String,
    /// Actual listen address (post-bind). See [`ServerState::bind_addr`].
    pub bind: String,
    pub version: String,
    /// Best-effort host model-credential presence. PR1 stubs this as `false`
    /// (wiring AuthManager into serve without spawning the agent is deferred).
    pub authenticated: bool,
}

/// Channels bridging a single WebSocket connection to the agent thread.
struct NewConnectionChannels {
    from_ws_rx: mpsc::UnboundedReceiver<String>,
    to_ws_tx: mpsc::UnboundedSender<String>,
}

/// Query parameters for WebSocket connection and authenticated REST.
///
/// Auth sources (KD21): master secret **or** unexpired pair ticket, via
/// `Authorization: Bearer`, `?server-key=`, `?ticket=`, or `grok_web_session` cookie.
#[derive(Debug, serde::Deserialize, Default)]
pub struct WsQueryParams {
    #[serde(rename = "server-key")]
    pub server_key: Option<String>,
    /// Short-lived pair ticket (SPA default after `POST /api/pair`).
    pub ticket: Option<String>,
}

/// Query for `GET /api/sessions`: credential (same as WS) + optional cwd filter.
#[derive(Debug, serde::Deserialize, Default)]
struct SessionsQueryParams {
    #[serde(rename = "server-key")]
    server_key: Option<String>,
    ticket: Option<String>,
    /// Absolute workspace path; when set, lists only that cwd (same as
    /// `list_summaries(Some(cwd))` / ACP workspace-scoped list).
    cwd: Option<String>,
}

impl SessionsQueryParams {
    fn as_ws_auth(&self) -> WsQueryParams {
        WsQueryParams {
            server_key: self.server_key.clone(),
            ticket: self.ticket.clone(),
        }
    }
}

/// JSON body for `POST /api/pair`.
#[derive(Debug, serde::Deserialize, Default)]
struct PairRequest {
    /// Master serve secret. Also accepted via `Authorization: Bearer` / `?server-key=`.
    secret: Option<String>,
}

/// JSON body for `POST /api/logout`.
#[derive(Debug, serde::Deserialize, Default)]
struct LogoutRequest {
    /// Ticket to revoke. Also accepted via Bearer / `?ticket=` / session cookie.
    ticket: Option<String>,
}

/// JSON body for a successful pair response.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct PairResponse {
    /// Short-lived ticket (also set as HttpOnly cookie `grok_web_session`).
    pub ticket: String,
    /// Seconds until expiry (TTL).
    pub expires_in: u64,
}

/// Extract the single preferred credential from the request.
///
/// Priority (first present wins): `Authorization: Bearer` → `?ticket=` →
/// `?server-key=` → `Cookie: grok_web_session=…`.
fn provided_credential(headers: &HeaderMap, query: &WsQueryParams) -> Option<String> {
    if let Some(token) = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
    {
        if !token.is_empty() {
            return Some(token.to_string());
        }
    }
    if let Some(ref t) = query.ticket
        && !t.is_empty()
    {
        return Some(t.clone());
    }
    if let Some(ref key) = query.server_key
        && !key.is_empty()
    {
        return Some(key.clone());
    }
    cookie_value(headers, SESSION_COOKIE_NAME)
}

/// Parse a single cookie value from the `Cookie` header.
fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    let raw = headers
        .get(axum::http::header::COOKIE)
        .and_then(|v| v.to_str().ok())?;
    for part in raw.split(';') {
        let part = part.trim();
        if let Some(v) = part.strip_prefix(name)
            && let Some(v) = v.strip_prefix('=')
            && !v.is_empty()
        {
            return Some(v.to_string());
        }
    }
    None
}

/// Validate credential against master secret **or** unexpired ticket (KD21).
///
/// Master secret uses constant-time compare ([`secrets_equal`]). Tickets are
/// high-entropy random ids looked up in the process-local store.
fn validate_auth(
    headers: &HeaderMap,
    query: &WsQueryParams,
    expected_secret: &str,
    tickets: &TicketStore,
) -> bool {
    let Some(cred) = provided_credential(headers, query) else {
        return false;
    };
    if secrets_equal(&cred, expected_secret) {
        return true;
    }
    tickets.is_valid(&cred)
}

/// Async auth check for handlers (locks ticket store).
async fn authorize(
    state: &ServerState,
    headers: &HeaderMap,
    query: &WsQueryParams,
) -> bool {
    let tickets = state.tickets.lock().await;
    validate_auth(headers, query, &state.secret, &tickets)
}

/// Unauthorized response shared by WS and authenticated `/api/*` routes.
fn unauthorized_response() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        "Invalid or missing authorization token",
    )
        .into_response()
}

/// Liveness / boot helper for web and ops clients.
///
/// Unauthenticated by design: reports only that the process is up and the listen
/// address/version. Does not reveal the serve secret.
///
/// `authenticated` is hard-coded `false` until a later PR wires host AuthManager
/// (pessimistic: UIs will prompt for host login rather than assume credentials).
async fn health_handler(State(state): State<Arc<ServerState>>) -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok".to_string(),
        bind: state.bind_addr.to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        authenticated: false,
    })
}

/// WebSocket upgrade handler with authentication.
///
/// Accepts master secret **or** unexpired pair ticket (KD21). Sources:
/// Bearer, `?server-key=`, `?ticket=`, or `grok_web_session` cookie.
async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<ServerState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(query): Query<WsQueryParams>,
) -> Response {
    if !authorize(&state, &headers, &query).await {
        warn!("Unauthorized connection attempt from {}", addr);
        return unauthorized_response();
    }

    info!("Authenticated WebSocket connection from {}", addr);
    ws.on_upgrade(move |socket| handle_connection(socket, state, addr))
}

/// `POST /api/pair` — exchange master secret for a short-lived ticket + Set-Cookie.
///
/// Master secret may be supplied as JSON `{ "secret": "…" }`, `Authorization: Bearer`,
/// or `?server-key=`. Response JSON includes `ticket` + `expires_in`; cookie name is
/// `grok_web_session` (HttpOnly; Secure when HTTPS / `X-Forwarded-Proto: https`).
async fn pair_handler(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Query(query): Query<WsQueryParams>,
    body: Result<Json<PairRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    // Credential for pair is the *master secret only* (not an existing ticket).
    let body_secret = body.ok().and_then(|Json(b)| b.secret);
    let provided = body_secret
        .filter(|s| !s.is_empty())
        .or_else(|| provided_credential(&headers, &query));

    let Some(cred) = provided else {
        return unauthorized_response();
    };
    if !secrets_equal(&cred, &state.secret) {
        return unauthorized_response();
    }

    let ttl = state.ticket_ttl;
    let (ticket, _exp) = {
        let mut store = state.tickets.lock().await;
        store.issue(ttl)
    };
    let expires_in = ttl.as_secs().max(1);
    let secure = request_is_secure(&headers);
    let cookie = session_set_cookie(&ticket, expires_in, secure);

    let mut res = Json(PairResponse {
        ticket: ticket.clone(),
        expires_in,
    })
    .into_response();
    if let Ok(val) = HeaderValue::from_str(&cookie) {
        res.headers_mut().append(axum::http::header::SET_COOKIE, val);
    }
    res
}

/// `POST /api/logout` — revoke ticket (body/Bearer/query/cookie) and clear cookie.
///
/// Does **not** revoke the master serve secret.
async fn logout_handler(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Query(query): Query<WsQueryParams>,
    body: Result<Json<LogoutRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let body_ticket = body.ok().and_then(|Json(b)| b.ticket);
    let ticket = body_ticket
        .filter(|s| !s.is_empty())
        .or_else(|| provided_credential(&headers, &query));

    if let Some(ref t) = ticket {
        let mut store = state.tickets.lock().await;
        // Only revoke if it was a known ticket (never touch master secret).
        if !secrets_equal(t, &state.secret) {
            store.revoke(t);
        }
    }

    let secure = request_is_secure(&headers);
    let cookie = session_clear_cookie(secure);
    let mut res = (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response();
    if let Ok(val) = HeaderValue::from_str(&cookie) {
        res.headers_mut().append(axum::http::header::SET_COOKIE, val);
    }
    res
}

/// `GET /api/sessions` — thin REST view of [`crate::session::persistence::list_summaries`].
///
/// Requires master secret **or** unexpired ticket (same as `/ws`). Optional
/// `?cwd=` scopes the list. Response: `{ "sessions": [ Summary, ... ] }`.
async fn sessions_list_handler(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Query(query): Query<SessionsQueryParams>,
) -> Response {
    if !authorize(&state, &headers, &query.as_ws_auth()).await {
        return unauthorized_response();
    }

    match crate::agent::web::sessions::list_sessions_thin(query.cwd.as_deref()).await {
        Ok(body) => Json(body).into_response(),
        Err(e) => {
            warn!("list_sessions_thin failed: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, "failed to list sessions").into_response()
        }
    }
}

/// `GET /api/sessions/{id}` — single non-hidden [`crate::session::persistence::Summary`].
///
/// Same auth as the list endpoint. 404 when missing or filtered (hidden/subagent).
async fn session_get_handler(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Query(query): Query<WsQueryParams>,
    PathParam(id): PathParam<String>,
) -> Response {
    if !authorize(&state, &headers, &query).await {
        return unauthorized_response();
    }

    match crate::agent::web::sessions::get_session_thin(&id).await {
        Ok(Some(summary)) => Json(summary).into_response(),
        Ok(None) => (StatusCode::NOT_FOUND, "session not found").into_response(),
        Err(e) => {
            warn!("get_session_thin failed: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, "failed to load session").into_response()
        }
    }
}

/// Handle an authenticated WebSocket connection.
///
/// On first connection, spawns a persistent agent thread that owns the MvpAgent.
/// On subsequent connections (reconnects), sends new WS channels to the existing
/// agent thread so that session actors can continue streaming to the new client.
async fn handle_connection(ws: WebSocket, state: Arc<ServerState>, peer_addr: SocketAddr) {
    info!("New WebSocket connection from {}", peer_addr);

    let (mut ws_write, mut ws_read) = ws.split();

    // Channels for bridging WS <-> Agent thread
    let (to_agent_tx, to_agent_rx) = mpsc::unbounded_channel::<String>();
    let (from_agent_tx, mut from_agent_rx) = mpsc::unbounded_channel::<String>();

    // Ensure the persistent agent thread is running (lazy init on first connection).
    // If the previous agent thread died (panic, etc.), clear the stale sender so we
    // respawn a fresh one.
    {
        let mut agent_tx_guard = state.agent_conn_tx.lock().await;

        // Check if existing sender is still alive (receiver not dropped)
        if let Some(ref tx) = *agent_tx_guard
            && tx.is_closed()
        {
            warn!("Persistent agent thread died — will respawn");
            *agent_tx_guard = None;
        }

        if agent_tx_guard.is_none() {
            let (conn_tx, conn_rx) = mpsc::unbounded_channel();

            let agent_config = state.agent_config.clone();
            let _agent_thread = thread::Builder::new()
                .name("agent-persistent".to_string())
                .spawn(move || {
                    // Prefetch models before creating the runtime (blocking is OK here)
                    let auth = agent_config.create_auth_manager().current();
                    let fetch_auth =
                        ModelFetchAuth::resolve(&agent_config.endpoints, auth.is_some());
                    let prefetched_models = if auth.is_some()
                        || agent_config.endpoints.has_custom_endpoint()
                        || fetch_auth != ModelFetchAuth::Session
                    {
                        prefetch_models_blocking(&agent_config.endpoints, auth.as_ref(), fetch_auth)
                    } else {
                        None
                    };

                    info!("Prefetched models: {:?}", prefetched_models);

                    let rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .expect("Failed to create runtime for agent");

                    let local_set = tokio::task::LocalSet::new();
                    local_set.block_on(&rt, async move {
                        run_persistent_agent(agent_config, conn_rx, prefetched_models).await
                    });

                    warn!("Persistent agent thread exiting");
                });

            *agent_tx_guard = Some(conn_tx);
            info!("Persistent agent thread spawned");
        }

        // Send new WS channels to the agent thread
        if let Some(ref tx) = *agent_tx_guard
            && tx
                .send(NewConnectionChannels {
                    from_ws_rx: to_agent_rx,
                    to_ws_tx: from_agent_tx,
                })
                .is_err()
        {
            warn!("Failed to send connection channels to agent thread");
        }
    }

    // Task: Read from WS, send to agent thread
    let read_task = tokio::spawn(async move {
        while let Some(msg) = ws_read.next().await {
            match msg {
                Ok(Message::Text(text)) => {
                    let text_str: &str = text.as_ref();
                    let trimmed = text_str.trim_end_matches(['\r', '\n']);
                    // Skip browser keepalive pings (non-JSON text)
                    if trimmed == "ping" || trimmed.is_empty() {
                        continue;
                    }
                    if to_agent_tx.send(trimmed.to_string()).is_err() {
                        break;
                    }
                }
                Ok(Message::Binary(bin)) => {
                    if let Ok(s) = std::str::from_utf8(&bin) {
                        let trimmed = s.trim_end_matches(['\r', '\n']);
                        if trimmed == "ping" || trimmed.is_empty() {
                            continue;
                        }
                        if to_agent_tx.send(trimmed.to_string()).is_err() {
                            break;
                        }
                    }
                }
                Ok(Message::Close(frame)) => {
                    if let Some(f) = frame {
                        info!(
                            "WebSocket close from {}: {} {}",
                            peer_addr, f.code, f.reason
                        );
                    }
                    break;
                }
                Ok(Message::Ping(_)) | Ok(Message::Pong(_)) => {}
                Err(e) => {
                    warn!("WebSocket read error from {}: {:?}", peer_addr, e);
                    break;
                }
            }
        }
    });

    // Task: Read from agent thread, send to WS (with keepalive)
    let write_task = tokio::spawn(async move {
        let mut keepalive = tokio::time::interval(Duration::from_secs(KEEPALIVE_INTERVAL_SECS));

        loop {
            tokio::select! {
                Some(msg) = from_agent_rx.recv() => {
                    if ws_write.send(Message::Text(msg.into())).await.is_err() {
                        break;
                    }
                }
                _ = keepalive.tick() => {
                    if ws_write.send(Message::Ping(vec![].into())).await.is_err() {
                        break;
                    }
                }
                else => break,
            }
        }
    });

    // Wait for either task to complete
    tokio::select! {
        _ = read_task => {}
        _ = write_task => {}
    }

    info!("WebSocket connection ended for {}", peer_addr);
}

/// Run the persistent agent on a dedicated thread with LocalSet.
///
/// The MvpAgent is created **once** and reused across WebSocket reconnections.
/// A persistent gateway channel ensures that session actors (which hold cloned
/// `GatewaySender` handles) can always send notifications. A relay task forwards
/// messages from the persistent channel to the *current* ACP connection's channel,
/// so notifications reach whichever client is currently connected.
async fn run_persistent_agent(
    agent_config: AgentConfig,
    mut connection_rx: mpsc::UnboundedReceiver<NewConnectionChannels>,
    prefetched_models: Option<IndexMap<String, ModelEntry>>,
) {
    // Persistent gateway channel — the MvpAgent and all session actors hold
    // clones of `gw_tx`. This channel survives across reconnections.
    let (gw_tx, mut gw_rx) = tokio::sync::mpsc::unbounded_channel::<AcpClientMessage>();
    let gateway = GatewaySender::new(gw_tx);

    // Create MvpAgent ONCE -- it persists for the lifetime of the server.
    let auth_manager = Arc::new(agent_config.create_auth_manager());
    // Proactive token refresh; runs until process exit.
    auth_manager.start_proactive_refresh(tokio_util::sync::CancellationToken::new());
    // Restore managed policy right before bootstrap reads it — the agent is created lazily here,
    // so an earlier restore could go stale before the gate.
    crate::managed_config::ensure_managed_policy_present(&auth_manager).await;
    // Fail-closed external-OTEL gate: suppress until settings resolve, opening
    // now only for a pure env-API-key user (no remote policy). Matches the
    // stdio/leader boot; per-connection settings reopen it via `initialize`.
    crate::agent::app::apply_otel_config(&auth_manager, &agent_config.grok_com_config);
    let agent = Rc::new(
        MvpAgent::new(gateway, &agent_config, auth_manager, prefetched_models)
            .unwrap_or_else(crate::agent::init::exit_on_config_error),
    );

    // Selective pending client-RPC queue between the persistent gateway and
    // per-connection GatewayReceiver (oneshots stay intact across reconnect).
    let relay_state: RelayState = Rc::new(RefCell::new(PendingClientRpcRelay::new()));

    // Relay task: forward (or queue allow-listed) messages to the current owner.
    let relay_state_for_task = relay_state.clone();
    tokio::task::spawn_local(async move {
        let mut ttl_sweep = tokio::time::interval(PENDING_TTL_SWEEP_INTERVAL);
        ttl_sweep.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                maybe_msg = gw_rx.recv() => {
                    match maybe_msg {
                        Some(msg) => relay_state_for_task.borrow_mut().handle(msg),
                        None => break, // persistent gateway closed
                    }
                }
                _ = ttl_sweep.tick() => {
                    relay_state_for_task
                        .borrow_mut()
                        .expire_due(std::time::Instant::now());
                }
            }
        }
    });

    // Accept new connections in a loop
    while let Some(channels) = connection_rx.recv().await {
        info!("Agent thread: setting up new ACP connection (reconnect)");
        setup_acp_connection(agent.clone(), channels, relay_state.clone());
    }

    info!("Agent thread: connection channel closed, exiting");
}

/// Set up a new ACP connection for a WebSocket connection, reusing the existing
/// MvpAgent. The relay owner is updated so session actor notifications flow to
/// the new client; pending allow-listed reverse RPCs drain after `initialize`.
fn setup_acp_connection(
    agent: Rc<MvpAgent>,
    channels: NewConnectionChannels,
    relay_state: RelayState,
) {
    let NewConnectionChannels {
        mut from_ws_rx,
        to_ws_tx,
    } = channels;

    // Create new simplex IO streams for this ACP connection
    let (agent_read_rx, mut agent_read_tx) = simplex(MAX_BUFFER_SIZE);
    let (agent_write_rx, agent_write_tx) = simplex(MAX_BUFFER_SIZE);

    let incoming = agent_read_rx.compat();
    let outgoing = agent_write_tx.compat_write();

    // Create a per-connection gateway channel for the GatewayReceiver.
    // The relay task will forward persistent-channel messages here.
    let (conn_gw_tx, conn_gw_rx) = tokio::sync::mpsc::unbounded_channel::<AcpClientMessage>();

    // Supersede previous owner; queue is retained until initialize completes.
    let owner_gen = relay_state.borrow_mut().set_owner(conn_gw_tx);

    // Create new ACP connection reusing the same MvpAgent (via Rc clone).
    // `Agent` is implemented for `Rc<T: Agent>` so this works.
    let incoming = LineBufferedRead::spawn_local(incoming);
    let (conn, handle_io) = acp::AgentSideConnection::new(agent, outgoing, incoming, |fut| {
        tokio::task::spawn_local(fut);
    });
    tokio::task::spawn_local(
        GatewayReceiver::new(conn_gw_rx, conn)
            .with_on_meta(xai_file_utils::trace_context::span_from_meta_traceparent)
            .run(),
    );

    // Track in-flight `initialize` request ids so we can mark interactive_ready
    // (and drain the pending queue) once the agent answers.
    let pending_init_ids: Rc<RefCell<HashSet<serde_json::Value>>> =
        Rc::new(RefCell::new(HashSet::new()));

    // Task: Forward WS messages → agent (incoming ACP bytes).
    // Clear owner on ingress EOF so allow-listed RPCs park immediately rather
    // than racing into a dying GatewayReceiver while handle_io is still winding
    // down (handle_io clear remains as a backstop).
    let pending_init_ids_in = pending_init_ids.clone();
    let relay_state_in = relay_state.clone();
    tokio::task::spawn_local(async move {
        while let Some(msg) = from_ws_rx.recv().await {
            // Log messages that lack both `id` and `method` — the ACP layer
            // only prints "received message with neither id nor method" without
            // the payload, making debugging impossible.
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&msg)
                && v.get("id").is_none()
                && v.get("method").is_none()
            {
                warn!(
                    len = msg.len(),
                    "incoming WS message has neither id nor method"
                );
            }
            if let Some(id) = pending_client_rpc::initialize_request_id(&msg) {
                pending_init_ids_in.borrow_mut().insert(id);
            }
            if agent_read_tx.write_all(msg.as_bytes()).await.is_err() {
                break;
            }
            if agent_read_tx.write_all(b"\n").await.is_err() {
                break;
            }
        }
        // WS ingress closed — park allow-listed reverse RPCs now.
        relay_state_in.borrow_mut().clear_owner_if_gen(owner_gen);
        // Simplex writer drop causes handle_io to complete; MvpAgent stays alive.
    });

    // Task: Forward agent messages → WS (outgoing ACP bytes); mark ready on
    // successful initialize *result* so queued reverse RPCs can drain.
    let relay_state_out = relay_state.clone();
    let pending_init_ids_out = pending_init_ids;
    tokio::task::spawn_local(async move {
        let mut reader = BufReader::new(agent_write_rx);
        let mut line = String::new();

        loop {
            line.clear();
            match reader.read_line(&mut line).await {
                Ok(0) => break,
                Ok(_) => {
                    let msg = line.trim_end_matches(['\r', '\n']);
                    if !msg.is_empty() {
                        // Only a successful initialize result returns true;
                        // error responses clear the pending id without draining.
                        if pending_client_rpc::take_initialize_response_id(
                            msg,
                            &mut pending_init_ids_out.borrow_mut(),
                        ) {
                            relay_state_out.borrow_mut().mark_interactive_ready(owner_gen);
                        }
                        if to_ws_tx.send(msg.to_string()).is_err() {
                            // Egress dead — clear owner so subsequent allow-listed
                            // RPCs park instead of forwarding into a dead path.
                            relay_state_out.borrow_mut().clear_owner_if_gen(owner_gen);
                            break;
                        }
                    }
                }
                Err(_) => break,
            }
        }
    });

    // Run the ACP IO handler — fire-and-forget since we don't block the
    // connection loop. It completes when the WS disconnects.
    let relay_state_done = relay_state;
    tokio::task::spawn_local(async move {
        let _ = handle_io.await;
        info!("ACP connection IO handler completed");
        // Backstop: if this generation is still current, clear the owner so
        // subsequent allow-listed reverse RPCs park in the queue.
        relay_state_done.borrow_mut().clear_owner_if_gen(owner_gen);
    });
}

/// Placeholder HTML when UI is enabled but no external dist and no `web-ui` embed.
///
/// Prefer `GROK_WEB_DIST` or cargo feature `web-ui` (see `web/README.md`).
const UI_PLACEHOLDER_HTML: &str = r#"<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>Grok Build Web</title>
  <style>
    :root { color-scheme: dark light; font-family: system-ui, sans-serif; }
    body { max-width: 36rem; margin: 3rem auto; padding: 0 1.25rem; line-height: 1.5; }
    code { font-size: 0.95em; }
    .muted { opacity: 0.75; }
  </style>
</head>
<body>
  <h1>Grok Build Web</h1>
  <p>UI placeholder — set <code>GROK_WEB_DIST</code> or build with <code>--features web-ui</code>.</p>
  <p class="muted">ACP WebSocket: <code>/ws</code> · Health: <code>/api/health</code></p>
</body>
</html>
"#;

/// Embedded SPA index when cargo feature `web-ui` is enabled.
///
/// CI builds the real SPA into workspace `web/dist` before compiling with
/// `--features web-ui`. Until then this is the minimal placeholder under
/// `web/dist/index.html`. Path is relative to this crate's `Cargo.toml`.
#[cfg(feature = "web-ui")]
const UI_EMBEDDED_INDEX_HTML: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../web/dist/index.html"
));

/// How UI static content is sourced when `enable_ui` is true.
#[derive(Debug, Clone)]
enum UiStaticSource {
    /// Filesystem directory via `ServeDir` + SPA fallback.
    Dir(PathBuf),
    /// Compile-time embed (`web-ui` feature).
    #[cfg(feature = "web-ui")]
    Embedded,
    /// In-binary placeholder HTML (no external dist, no embed feature).
    Placeholder,
}

/// True when `dir` is usable as a UI static root (`is_dir`, preferably with index).
fn take_ui_static_dir(dir: PathBuf, source_label: &str) -> Option<PathBuf> {
    if !dir.is_dir() {
        return None;
    }
    if !dir.join("index.html").is_file() {
        warn!(
            path = %dir.display(),
            source = source_label,
            "UI static dir has no index.html; SPA fallback will 404 until one is added"
        );
    }
    Some(dir)
}

/// Resolve UI static source: `static_dir` → `GROK_WEB_DIST` → embed → placeholder.
fn resolve_ui_static_source(config: &ServerConfig) -> UiStaticSource {
    if let Some(dir) = config.static_dir.as_ref() {
        if let Some(dir) = take_ui_static_dir(dir.clone(), "ServerConfig.static_dir") {
            return UiStaticSource::Dir(dir);
        }
        warn!(
            path = %dir.display(),
            "ServerConfig.static_dir is not a directory; ignoring"
        );
    }
    if let Ok(raw) = std::env::var("GROK_WEB_DIST") {
        let path = PathBuf::from(&raw);
        if let Some(dir) = take_ui_static_dir(path.clone(), "GROK_WEB_DIST") {
            return UiStaticSource::Dir(dir);
        }
        if !raw.is_empty() {
            warn!(
                path = %path.display(),
                "GROK_WEB_DIST is set but not a directory; falling back"
            );
        }
    }
    #[cfg(feature = "web-ui")]
    {
        return UiStaticSource::Embedded;
    }
    #[cfg(not(feature = "web-ui"))]
    {
        UiStaticSource::Placeholder
    }
}

fn html_response(body: &'static str) -> impl IntoResponse {
    (
        [(
            axum::http::header::CONTENT_TYPE,
            "text/html; charset=utf-8",
        )],
        body,
    )
}

/// Paths reserved for API / WS — must never receive SPA `index.html`.
///
/// Exact registered routes (`GET /ws`, `GET /api/health`) still win; this fence
/// covers **unregistered** paths under those prefixes so a global SPA fallback
/// cannot return HTML 200 for e.g. `/api/sessions` or `/ws/extra`.
fn is_reserved_api_or_ws_path(path: &str) -> bool {
    path == "/ws"
        || path.starts_with("/ws/")
        || path == "/api"
        || path.starts_with("/api/")
}

/// 404 for unregistered `/api/*` and non-exact `/ws/*` (JSON body, not SPA HTML).
async fn reserved_prefix_not_found() -> impl IntoResponse {
    (
        StatusCode::NOT_FOUND,
        [(
            axum::http::header::CONTENT_TYPE,
            "application/json; charset=utf-8",
        )],
        r#"{"error":"not_found"}"#,
    )
}

/// SPA index for non-reserved paths (placeholder / embed modes).
async fn ui_spa_fallback(uri: Uri) -> Response {
    if is_reserved_api_or_ws_path(uri.path()) {
        return reserved_prefix_not_found().await.into_response();
    }
    ui_index_html().into_response()
}

fn ui_index_html() -> impl IntoResponse {
    #[cfg(feature = "web-ui")]
    {
        // Feature on: resolve prefers embed over placeholder for this handler.
        html_response(UI_EMBEDDED_INDEX_HTML)
    }
    #[cfg(not(feature = "web-ui"))]
    {
        html_response(UI_PLACEHOLDER_HTML)
    }
}

/// `ServeDir` with SPA fallback: missing **non-reserved** paths serve `index.html`.
///
/// Reserved `/api/*` and `/ws*` never reach this service — they are fenced on the
/// router (nested `/api` catch-all + `/ws/{*rest}`) before the fallback.
fn spa_serve_dir(dir: &Path) -> ServeDir<ServeFile> {
    let index = dir.join("index.html");
    ServeDir::new(dir).fallback(ServeFile::new(index))
}

/// Attach UI static hosting as a router fallback (after `/ws` + `/api` fencing).
fn attach_ui_static(router: Router, source: UiStaticSource) -> Router {
    match source {
        UiStaticSource::Dir(dir) => {
            info!(path = %dir.display(), "Web UI static dir (ServeDir + SPA fallback)");
            router.fallback_service(spa_serve_dir(&dir))
        }
        #[cfg(feature = "web-ui")]
        UiStaticSource::Embedded => {
            info!("Web UI: embedded web/dist (feature web-ui)");
            // Unknown non-reserved paths → index.html (client-side routes).
            router.fallback(get(ui_spa_fallback))
        }
        UiStaticSource::Placeholder => {
            info!("Web UI: built-in placeholder HTML");
            router.fallback(get(ui_spa_fallback))
        }
    }
}

/// Content-Security-Policy for serve UI + API responses (PR9).
///
/// Same-origin SPA: scripts/styles from self; connect covers REST + WS.
/// `'unsafe-inline'` on style covers the built-in placeholder and Vite HMR edge.
const CSP_VALUE: &str = "default-src 'self'; \
script-src 'self'; \
style-src 'self' 'unsafe-inline'; \
img-src 'self' data:; \
font-src 'self'; \
connect-src 'self' ws: wss:; \
object-src 'none'; \
base-uri 'self'; \
form-action 'self'; \
frame-ancestors 'none'";

/// Attach security headers (CSP, nosniff, frame deny, referrer) to every response.
async fn security_headers_middleware(
    request: axum::extract::Request,
    next: Next,
) -> Response {
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    let set = |headers: &mut HeaderMap, name: &str, value: &str| {
        if let (Ok(n), Ok(v)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) {
            headers.insert(n, v);
        }
    };
    set(headers, "content-security-policy", CSP_VALUE);
    set(headers, "x-content-type-options", "nosniff");
    set(headers, "x-frame-options", "DENY");
    set(headers, "referrer-policy", "no-referrer");
    response
}

/// Build the composable axum [`Router`] for agent serve.
///
/// Routes (PR1–PR9):
/// - `GET /ws` — authenticated ACP WebSocket (master secret **or** ticket; KD21)
/// - `GET /api/health` — unauthenticated liveness JSON (under nested `/api`)
/// - `POST /api/pair` — master secret → short-lived ticket + Set-Cookie
/// - `POST /api/logout` — revoke ticket / clear cookie
/// - `GET /api/sessions` — authenticated thin list of [`crate::session::persistence::Summary`]
/// - `GET /api/sessions/{id}` — authenticated single summary (optional)
/// - unregistered `/api/*` and `/ws/*` → **404 JSON** (never SPA HTML)
/// - when `enable_ui`: static fallback (`GROK_WEB_DIST` / embed / placeholder)
///   with SPA `index.html` for unknown **non-reserved** paths
/// - **CSP** + related security headers on all responses
///
/// # Extension model (important for later PRs)
///
/// [`ServerState`] is **private** and applied via `.with_state` inside this
/// function. That means:
///
/// 1. **Stateful `/api/*` handlers** that need the serve secret, agent config,
///    or agent channel must be registered **on the nested `/api` router** (or
///    as private sibling handlers) *before* `with_state` — extend the nest
///    here so they beat the `/api` catch-all 404. Pure list logic lives in
///    [`crate::agent::web`]; auth/state stay here.
/// 2. **Stateless routes** (SPA static fallback, hashed assets, etc.) are
///    layered as a **fallback** after `/ws` and `/api/*` so they never shadow
///    those prefixes. See [`attach_ui_static`] / `web/README.md`.
/// 3. Do **not** fork a second state type that re-clones the secret; if external
///    modules truly need shared state, introduce a pre-state builder /
///    `nest`/`merge` helper in a dedicated PR rather than inventing parallel
///    auth stores.
///
/// `config.bind_addr` should be the **post-bind** listen address when used from
/// [`run_agent_server`] (which stamps `listener.local_addr()`). Health and logs
/// report this value.
pub fn build_agent_router(config: &ServerConfig, agent_config: AgentConfig) -> Router {
    let state = Arc::new(ServerState {
        agent_config,
        secret: config.secret.clone(),
        bind_addr: config.bind_addr,
        agent_conn_tx: tokio::sync::Mutex::new(None),
        tickets: tokio::sync::Mutex::new(TicketStore::new()),
        ticket_ttl: DEFAULT_TICKET_TTL,
    });

    // API + WS first (with prefix catch-alls), then optional SPA static fallback.
    // Nested `/api` fallback ensures unregistered REST paths return 404 JSON
    // rather than SPA index.html when UI fallback is attached.
    let api = Router::new()
        .route("/health", get(health_handler))
        .route("/pair", post(pair_handler))
        .route("/logout", post(logout_handler))
        .route("/sessions", get(sessions_list_handler))
        .route("/sessions/{id}", get(session_get_handler))
        .fallback(any(reserved_prefix_not_found));

    let router = Router::new()
        .route("/ws", get(ws_handler))
        // Non-exact /ws/* must not fall through to SPA HTML.
        .route("/ws/{*rest}", any(reserved_prefix_not_found))
        .nest("/api", api)
        .with_state(state);

    // UI fallback first so CSP middleware wraps static + API + WS responses.
    let router = if config.enable_ui {
        attach_ui_static(router, resolve_ui_static_source(config))
    } else {
        router
    };
    router.layer(middleware::from_fn(security_headers_middleware))
}

/// Run the agent WebSocket server.
///
/// This starts a WebSocket server that accepts authenticated connections from
/// remote TUI clients. A single agent instance is shared across all connections
/// (persisted across reconnections) so that in-flight session work survives
/// client disconnects.
///
/// Binds first, then builds the router with the OS-assigned
/// [`TcpListener::local_addr`] so `/api/health` `bind` matches the real listen
/// address (including when the configured port is `0`).
///
/// # Arguments
/// * `config` - Server configuration (bind address and secret)
/// * `agent_config` - Agent configuration to use for each connection
///
/// # Example
/// ```ignore
/// let server_config = ServerConfig {
///     bind_addr: "127.0.0.1:9000".parse().unwrap(),
///     secret: "my-secret-token-at-least-12-chars".to_string(),
///     allow_non_loopback: false,
///     min_secret_len: None,
///     enable_ui: false,
///     static_dir: None,
/// };
/// run_agent_server(server_config, agent_config).await?;
/// ```
pub async fn run_agent_server(
    config: ServerConfig,
    agent_config: AgentConfig,
) -> anyhow::Result<()> {
    // Enforce bind/secret policy before opening a socket (CLI also validates).
    config.validate_bind_and_secret()?;

    // Bind before building the router so health/logs report the real listen addr
    // (port 0 → OS-assigned port).
    let listener = TcpListener::bind(config.bind_addr).await?;
    let listen_addr = listener.local_addr()?;
    let config = ServerConfig {
        bind_addr: listen_addr,
        secret: config.secret,
        allow_non_loopback: config.allow_non_loopback,
        min_secret_len: config.min_secret_len,
        enable_ui: config.enable_ui,
        static_dir: config.static_dir,
    };
    let app = build_agent_router(&config, agent_config);

    info!("Agent server listening on ws://{}/ws", listen_addr);
    info!("Health endpoint: http://{}/api/health", listen_addr);
    if config.enable_ui {
        info!("Web UI: http://{}/", listen_addr);
    }
    // Do not log the serve secret or a full ?server-key= URL.
    info!(
        "Clients should connect with: --remote ws://{}:{}/ws and secret via env/flag",
        listen_addr.ip(),
        listen_addr.port()
    );

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use tokio_tungstenite::{
        connect_async,
        tungstenite::{client::IntoClientRequest, http::header::AUTHORIZATION},
    };

    fn test_config(bind_addr: SocketAddr, secret: &str) -> ServerConfig {
        ServerConfig {
            bind_addr,
            secret: secret.to_string(),
            allow_non_loopback: false,
            min_secret_len: None,
            enable_ui: false,
            static_dir: None,
        }
    }

    /// Wait until `/api/health` succeeds (server accept loop is up).
    async fn wait_ready(client: &reqwest::Client, addr: SocketAddr) {
        let mut delay = Duration::from_millis(5);
        for _ in 0..40 {
            if client
                .get(format!("http://{addr}/api/health"))
                .send()
                .await
                .map(|r| r.status().is_success())
                .unwrap_or(false)
            {
                return;
            }
            tokio::time::sleep(delay).await;
            delay = (delay * 2).min(Duration::from_millis(100));
        }
        panic!("server did not become ready on /api/health");
    }

    /// Live test server; aborts the accept task on drop.
    struct TestServer {
        addr: SocketAddr,
        handle: tokio::task::JoinHandle<()>,
    }

    impl Drop for TestServer {
        fn drop(&mut self) {
            self.handle.abort();
        }
    }

    /// Spin up `build_agent_router` on an ephemeral port; wait until ready.
    async fn spawn_test_server(secret: &str) -> TestServer {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let config = test_config(addr, secret);
        // Minimal agent config — authenticated WS may spawn the agent thread;
        // unauthorized / health paths never do.
        let app = build_agent_router(&config, AgentConfig::default());

        let handle = tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap();
        });

        // Retry/backoff readiness: fixed sleep races under loaded CI.
        let client = reqwest::Client::new();
        let health_url = format!("http://{addr}/api/health");
        let mut delay = Duration::from_millis(5);
        let mut ready = false;
        for _ in 0..40 {
            match client.get(&health_url).send().await {
                Ok(resp) if resp.status().is_success() => {
                    ready = true;
                    break;
                }
                _ => {
                    tokio::time::sleep(delay).await;
                    delay = (delay.saturating_mul(2)).min(Duration::from_millis(100));
                }
            }
        }
        assert!(
            ready,
            "test server at {addr} did not become ready on /api/health"
        );

        TestServer { addr, handle }
    }

    fn empty_tickets() -> TicketStore {
        TicketStore::new()
    }

    #[test]
    fn validate_auth_accepts_bearer_header() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "authorization",
            HeaderValue::from_static("Bearer test-secret"),
        );
        let query = WsQueryParams::default();
        assert!(validate_auth(
            &headers,
            &query,
            "test-secret",
            &empty_tickets()
        ));
    }

    #[test]
    fn validate_auth_accepts_server_key_query() {
        let headers = HeaderMap::new();
        let query = WsQueryParams {
            server_key: Some("test-secret".to_string()),
            ticket: None,
        };
        assert!(validate_auth(
            &headers,
            &query,
            "test-secret",
            &empty_tickets()
        ));
    }

    #[test]
    fn validate_auth_rejects_missing_and_wrong_secret() {
        let tickets = empty_tickets();
        let headers = HeaderMap::new();
        let query = WsQueryParams::default();
        assert!(!validate_auth(&headers, &query, "test-secret", &tickets));

        let mut headers = HeaderMap::new();
        headers.insert(
            "authorization",
            HeaderValue::from_static("Bearer wrong-secret"),
        );
        assert!(!validate_auth(
            &headers,
            &query,
            "test-secret",
            &tickets
        ));

        let query = WsQueryParams {
            server_key: Some("wrong".to_string()),
            ticket: None,
        };
        assert!(!validate_auth(
            &HeaderMap::new(),
            &query,
            "test-secret",
            &tickets
        ));
    }

    #[test]
    fn validate_auth_prefers_bearer_over_query() {
        // Wire format: Authorization Bearer is checked first; query is fallback.
        let mut headers = HeaderMap::new();
        headers.insert("authorization", HeaderValue::from_static("Bearer correct"));
        let query = WsQueryParams {
            server_key: Some("also-present".to_string()),
            ticket: None,
        };
        let tickets = empty_tickets();
        assert!(validate_auth(&headers, &query, "correct", &tickets));
        assert!(!validate_auth(
            &headers,
            &query,
            "also-present",
            &tickets
        ));
    }

    #[test]
    fn validate_auth_accepts_unexpired_ticket() {
        let mut tickets = TicketStore::new();
        let (ticket, _) = tickets.issue(std::time::Duration::from_secs(60));
        let query = WsQueryParams {
            ticket: Some(ticket.clone()),
            server_key: None,
        };
        assert!(validate_auth(
            &HeaderMap::new(),
            &query,
            "master-secret-xx",
            &tickets
        ));
        // Master secret still works (KD21 additive).
        let query_master = WsQueryParams {
            server_key: Some("master-secret-xx".to_string()),
            ticket: None,
        };
        assert!(validate_auth(
            &HeaderMap::new(),
            &query_master,
            "master-secret-xx",
            &tickets
        ));
        // Expired ticket rejected.
        let past = std::time::Instant::now() - std::time::Duration::from_secs(1);
        tickets.insert_for_test("expired-ticket-aaaaaaaa", past);
        let q_exp = WsQueryParams {
            ticket: Some("expired-ticket-aaaaaaaa".to_string()),
            server_key: None,
        };
        assert!(!validate_auth(
            &HeaderMap::new(),
            &q_exp,
            "master-secret-xx",
            &tickets
        ));
    }

    #[test]
    fn validate_auth_accepts_session_cookie_ticket() {
        let mut tickets = TicketStore::new();
        let (ticket, _) = tickets.issue(std::time::Duration::from_secs(60));
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::COOKIE,
            HeaderValue::from_str(&format!("{SESSION_COOKIE_NAME}={ticket}")).unwrap(),
        );
        assert!(validate_auth(
            &headers,
            &WsQueryParams::default(),
            "master-secret-xx",
            &tickets
        ));
    }

    #[tokio::test]
    async fn health_endpoint_returns_ok_json() {
        let secret = "health-test-secret";
        let server = spawn_test_server(secret).await;
        let addr = server.addr;

        let url = format!("http://{addr}/api/health");
        let raw = reqwest::Client::new()
            .get(&url)
            .send()
            .await
            .expect("health request")
            .error_for_status()
            .expect("health status")
            .text()
            .await
            .expect("health body");

        // Raw body must not leak the serve secret (typed deserialize would drop extras).
        assert!(
            !raw.contains(secret),
            "health body must not contain serve secret; body={raw}"
        );

        let value: serde_json::Value = serde_json::from_str(&raw).expect("health json value");
        let obj = value.as_object().expect("health must be a JSON object");
        let mut keys: Vec<&str> = obj.keys().map(|k| k.as_str()).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec!["authenticated", "bind", "status", "version"],
            "health keys must be exactly the PR1 schema; body={raw}"
        );

        let body: HealthResponse = serde_json::from_str(&raw).expect("health typed");
        assert_eq!(body.status, "ok");
        assert_eq!(body.bind, addr.to_string());
        assert_eq!(body.version, env!("CARGO_PKG_VERSION"));
        // PR1 stubs host auth; field must be present for clients.
        assert!(!body.authenticated);
    }

    #[tokio::test]
    async fn ws_route_rejects_unauthenticated_and_wrong_secret() {
        // Live HTTP smoke that `/ws` still exists and enforces the serve secret.
        // Successful upgrade is covered by `validate_auth_*` unit tests without
        // spawning MvpAgent (zero-regression gate for remote TUI wire format).
        let secret = "ws-auth-regression-secret";
        let server = spawn_test_server(secret).await;
        let addr = server.addr;

        // Missing auth → connection failure / non-101.
        let bare = format!("ws://{addr}/ws");
        let bare_result = connect_async(&bare).await;
        assert!(
            bare_result.is_err(),
            "unauthenticated /ws must be rejected, got {bare_result:?}"
        );

        // Wrong server-key query (historical remote TUI wire format).
        let wrong_q = format!("ws://{addr}/ws?server-key=not-the-secret");
        let wrong_result = connect_async(&wrong_q).await;
        assert!(
            wrong_result.is_err(),
            "wrong server-key must be rejected, got {wrong_result:?}"
        );

        // Wrong Bearer header.
        let mut req = format!("ws://{addr}/ws")
            .into_client_request()
            .expect("ws request");
        req.headers_mut().insert(
            AUTHORIZATION,
            HeaderValue::from_static("Bearer not-the-secret"),
        );
        let wrong_bearer = connect_async(req).await;
        assert!(
            wrong_bearer.is_err(),
            "wrong Bearer must be rejected, got {wrong_bearer:?}"
        );
    }

    /// KD21 regression: master secret (`?server-key=`) still upgrades after pair/tickets land.
    #[tokio::test]
    async fn ws_accepts_master_secret_server_key_query() {
        let secret = "master-secret-ws-ok";
        let server = spawn_test_server(secret).await;
        let addr = server.addr;

        let url = format!("ws://{addr}/ws?server-key={secret}");
        let result = connect_async(&url).await;
        assert!(
            result.is_ok(),
            "master secret ?server-key= must still authenticate /ws (KD21); got {result:?}"
        );
        // Drop the socket cleanly.
        drop(result.unwrap());
    }

    /// Pair issues a ticket + Set-Cookie; ticket authenticates /ws; logout revokes.
    #[tokio::test]
    async fn pair_issues_ticket_and_ticket_auths_ws() {
        let secret = "pair-flow-secret-ok";
        let server = spawn_test_server(secret).await;
        let addr = server.addr;
        let client = reqwest::Client::new();

        // Wrong secret → 401, no Set-Cookie ticket.
        let bad = client
            .post(format!("http://{addr}/api/pair"))
            .json(&serde_json::json!({ "secret": "wrong-secret!!" }))
            .send()
            .await
            .expect("pair bad");
        assert_eq!(bad.status(), StatusCode::UNAUTHORIZED);

        // Good secret → ticket + cookie.
        let good = client
            .post(format!("http://{addr}/api/pair"))
            .json(&serde_json::json!({ "secret": secret }))
            .send()
            .await
            .expect("pair ok");
        assert!(
            good.status().is_success(),
            "pair should succeed, got {}",
            good.status()
        );
        let set_cookie = good
            .headers()
            .get_all(axum::http::header::SET_COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .find(|v| v.contains(SESSION_COOKIE_NAME))
            .map(|s| s.to_string());
        assert!(
            set_cookie
                .as_deref()
                .is_some_and(|c| c.contains("HttpOnly") && c.contains("SameSite=Strict")),
            "pair must Set-Cookie HttpOnly SameSite=Strict; got {set_cookie:?}"
        );
        // Local HTTP test: Secure flag only when X-Forwarded-Proto: https.
        assert!(
            set_cookie.as_deref().is_some_and(|c| !c.contains("Secure")),
            "HTTP pair without forwarded proto must not set Secure; got {set_cookie:?}"
        );

        let body: PairResponse = good.json().await.expect("pair json");
        assert!(!body.ticket.is_empty());
        assert!(body.expires_in >= 60);

        // Ticket query authenticates /ws.
        let ticket_url = format!("ws://{addr}/ws?ticket={}", body.ticket);
        let ticket_ws = connect_async(&ticket_url).await;
        assert!(
            ticket_ws.is_ok(),
            "unexpired ticket must authenticate /ws; got {ticket_ws:?}"
        );
        drop(ticket_ws.unwrap());

        // Master secret still works after pair (additive).
        let master_url = format!("ws://{addr}/ws?server-key={secret}");
        let master_ws = connect_async(&master_url).await;
        assert!(
            master_ws.is_ok(),
            "master secret must remain valid after pair; got {master_ws:?}"
        );
        drop(master_ws.unwrap());

        // HTTPS-forwarded pair sets Secure on cookie.
        let https_pair = client
            .post(format!("http://{addr}/api/pair"))
            .header("x-forwarded-proto", "https")
            .json(&serde_json::json!({ "secret": secret }))
            .send()
            .await
            .expect("pair https");
        assert!(https_pair.status().is_success());
        let https_cookie = https_pair
            .headers()
            .get_all(axum::http::header::SET_COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .find(|v| v.contains(SESSION_COOKIE_NAME))
            .map(|s| s.to_string());
        assert!(
            https_cookie.as_deref().is_some_and(|c| c.contains("Secure")),
            "X-Forwarded-Proto: https must set Secure; got {https_cookie:?}"
        );

        // Logout revokes the first ticket.
        let logout = client
            .post(format!("http://{addr}/api/logout"))
            .json(&serde_json::json!({ "ticket": body.ticket }))
            .send()
            .await
            .expect("logout");
        assert!(logout.status().is_success());
        let revoked = connect_async(&ticket_url).await;
        assert!(
            revoked.is_err(),
            "revoked ticket must not authenticate /ws; got {revoked:?}"
        );
    }

    #[tokio::test]
    async fn security_headers_present_on_health_and_ui() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mut config = test_config(addr, "csp-headers-secret");
        config.enable_ui = true;
        let app = build_agent_router(&config, AgentConfig::default());
        let handle = tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap();
        });
        let client = reqwest::Client::new();
        wait_ready(&client, addr).await;

        for path in ["/", "/api/health"] {
            let resp = client
                .get(format!("http://{addr}{path}"))
                .send()
                .await
                .unwrap_or_else(|e| panic!("GET {path}: {e}"));
            assert!(resp.status().is_success(), "{path} status");
            let csp = resp
                .headers()
                .get("content-security-policy")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            assert!(
                csp.contains("default-src 'self'"),
                "{path} missing CSP; got {csp:?}"
            );
            assert_eq!(
                resp.headers()
                    .get("x-content-type-options")
                    .and_then(|v| v.to_str().ok()),
                Some("nosniff")
            );
            assert_eq!(
                resp.headers()
                    .get("x-frame-options")
                    .and_then(|v| v.to_str().ok()),
                Some("DENY")
            );
        }

        handle.abort();
    }

    #[test]
    fn secrets_equal_accepts_match_rejects_mismatch() {
        assert!(secrets_equal("abcdef012345", "abcdef012345"));
        assert!(!secrets_equal("abcdef012345", "abcdef012346"));
        assert!(!secrets_equal("short", "longer-secret"));
        assert!(!secrets_equal("longer-secret", "short"));
        assert!(!secrets_equal("", "x"));
        assert!(secrets_equal("", ""));
    }

    #[test]
    fn validate_bind_rejects_non_loopback_without_allow() {
        let cfg = ServerConfig {
            bind_addr: "0.0.0.0:2419".parse().unwrap(),
            secret: "a".repeat(MIN_SECRET_LEN_NON_LOOPBACK),
            allow_non_loopback: false,
            min_secret_len: None,
            enable_ui: false,
            static_dir: None,
        };
        assert!(matches!(
            cfg.validate_bind_and_secret(),
            Err(BindSecretPolicyError::NonLoopbackNotAllowed { .. })
        ));
    }

    #[test]
    fn validate_bind_allows_non_loopback_with_flag_and_strong_secret() {
        let cfg = ServerConfig {
            bind_addr: "0.0.0.0:2419".parse().unwrap(),
            secret: "a".repeat(MIN_SECRET_LEN_NON_LOOPBACK),
            allow_non_loopback: true,
            min_secret_len: None,
            enable_ui: false,
            static_dir: None,
        };
        assert!(cfg.validate_bind_and_secret().is_ok());
    }

    #[test]
    fn validate_bind_rejects_weak_secret_on_non_loopback() {
        let cfg = ServerConfig {
            bind_addr: "0.0.0.0:2419".parse().unwrap(),
            secret: "a".repeat(MIN_SECRET_LEN_LOOPBACK), // 12 < 32
            allow_non_loopback: true,
            min_secret_len: None,
            enable_ui: false,
            static_dir: None,
        };
        match cfg.validate_bind_and_secret() {
            Err(BindSecretPolicyError::SecretTooShort { min, got, .. }) => {
                assert_eq!(min, MIN_SECRET_LEN_NON_LOOPBACK);
                assert_eq!(got, MIN_SECRET_LEN_LOOPBACK);
            }
            other => panic!("expected SecretTooShort, got {other:?}"),
        }
    }

    #[test]
    fn validate_bind_accepts_loopback_with_dev_secret() {
        let cfg = ServerConfig {
            bind_addr: "127.0.0.1:2419".parse().unwrap(),
            secret: "a".repeat(MIN_SECRET_LEN_LOOPBACK),
            allow_non_loopback: false,
            min_secret_len: None,
            enable_ui: false,
            static_dir: None,
        };
        assert!(cfg.validate_bind_and_secret().is_ok());
    }

    #[test]
    fn validate_bind_rejects_short_secret_on_loopback() {
        let cfg = ServerConfig {
            bind_addr: "127.0.0.1:2419".parse().unwrap(),
            secret: "tooshort".to_string(),
            allow_non_loopback: false,
            min_secret_len: None,
            enable_ui: false,
            static_dir: None,
        };
        assert!(matches!(
            cfg.validate_bind_and_secret(),
            Err(BindSecretPolicyError::SecretTooShort { .. })
        ));
    }

    #[test]
    fn validate_bind_honors_min_secret_len_raise() {
        // Override may raise the loopback floor (12 → 20).
        let cfg = ServerConfig {
            bind_addr: "127.0.0.1:2419".parse().unwrap(),
            secret: "abcdefghijkl".to_string(), // 12 chars
            allow_non_loopback: false,
            min_secret_len: Some(20),
            enable_ui: false,
            static_dir: None,
        };
        assert!(matches!(
            cfg.validate_bind_and_secret(),
            Err(BindSecretPolicyError::SecretTooShort { min: 20, .. })
        ));
    }

    #[test]
    fn min_secret_len_cannot_weaken_non_loopback_floor() {
        // Override below 32 must not allow a weak non-loopback secret.
        let cfg = ServerConfig {
            bind_addr: "0.0.0.0:2419".parse().unwrap(),
            secret: "x".to_string(),
            allow_non_loopback: true,
            min_secret_len: Some(1),
            enable_ui: false,
            static_dir: None,
        };
        match cfg.validate_bind_and_secret() {
            Err(BindSecretPolicyError::SecretTooShort { min, got, .. }) => {
                assert_eq!(min, MIN_SECRET_LEN_NON_LOOPBACK);
                assert_eq!(got, 1);
            }
            other => panic!("expected SecretTooShort at floor 32, got {other:?}"),
        }
        assert_eq!(
            effective_min_secret_len("0.0.0.0:2419".parse().unwrap(), Some(1)),
            MIN_SECRET_LEN_NON_LOOPBACK
        );
        assert_eq!(
            effective_min_secret_len("0.0.0.0:2419".parse().unwrap(), Some(64)),
            64
        );
    }

    #[test]
    fn ipv6_loopback_is_treated_as_loopback() {
        let cfg = ServerConfig {
            bind_addr: "[::1]:2419".parse().unwrap(),
            secret: "a".repeat(MIN_SECRET_LEN_LOOPBACK),
            allow_non_loopback: false,
            min_secret_len: None,
            enable_ui: false,
            static_dir: None,
        };
        assert!(cfg.validate_bind_and_secret().is_ok());
    }

    #[tokio::test]
    async fn ui_placeholder_served_when_enable_ui() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mut config = test_config(addr, "test-secret-12");
        config.enable_ui = true;
        let app = build_agent_router(&config, AgentConfig::default());
        let handle = tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap();
        });
        let client = reqwest::Client::new();
        wait_ready(&client, addr).await;

        // Root index (placeholder or embed depending on feature)
        let root = client
            .get(format!("http://{addr}/"))
            .send()
            .await
            .expect("GET /");
        assert!(root.status().is_success());
        let root_body = root.text().await.unwrap_or_default();
        assert!(
            root_body.contains("Grok Build Web"),
            "expected UI HTML at /, got: {root_body:?}"
        );

        // SPA fallback: unknown client route still returns index HTML
        let spa = client
            .get(format!("http://{addr}/session/abc"))
            .send()
            .await
            .expect("GET /session/abc");
        assert!(
            spa.status().is_success(),
            "SPA fallback should return 200, got {}",
            spa.status()
        );
        let spa_body = spa.text().await.unwrap_or_default();
        assert!(
            spa_body.contains("Grok Build Web"),
            "expected SPA index HTML, got: {spa_body:?}"
        );

        // Health still succeeds with UI on (no route shadow).
        let health = client
            .get(format!("http://{addr}/api/health"))
            .send()
            .await
            .expect("GET /api/health");
        assert!(health.status().is_success());
        let health_ct = health
            .headers()
            .get(axum::http::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(
            health_ct.contains("json"),
            "SPA fallback must not shadow /api/health; content-type={health_ct}"
        );

        // Unregistered /api/* must be 404 JSON — never SPA HTML (prefix fence).
                // Unregistered API stays 404 JSON; registered /api/sessions without auth is 401.
        // Neither may return SPA HTML.
        for (path, expected) in [
            ("/api/nope", StatusCode::NOT_FOUND),
            ("/api/sessions", StatusCode::UNAUTHORIZED),
        ] {
            let resp = client
                .get(format!("http://{addr}{path}"))
                .send()
                .await
                .unwrap_or_else(|e| panic!("GET {path}: {e}"));
            assert_eq!(
                resp.status(),
                expected,
                "{path} must be {expected:?}, not SPA"
            );
            let ct = resp
                .headers()
                .get(axum::http::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let body = resp.text().await.unwrap_or_default();
            assert!(
                !body.contains("Grok Build Web")
                    && !body.contains("<!DOCTYPE")
                    && !ct.contains("text/html"),
                "SPA must not claim {path}: ct={ct} body={body:?}"
            );
        }

        // Non-exact /ws/* must not be SPA HTML either.
        let ws_extra = client
            .get(format!("http://{addr}/ws/nope"))
            .send()
            .await
            .expect("GET /ws/nope");
        assert_eq!(ws_extra.status(), StatusCode::NOT_FOUND);
        let ws_extra_body = ws_extra.text().await.unwrap_or_default();
        assert!(
            !ws_extra_body.contains("Grok Build Web"),
            "/ws/nope must not return SPA HTML: {ws_extra_body:?}"
        );

        // Unauthenticated /ws must still fail with UI enabled (not HTML/200).
        let bare_ws = connect_async(&format!("ws://{addr}/ws")).await;
        assert!(
            bare_ws.is_err(),
            "UI routes must not shadow /ws auth; got {bare_ws:?}"
        );

        handle.abort();
    }

    #[tokio::test]
    async fn ui_servedir_spa_from_static_dir() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("index.html"),
            "<!doctype html><title>dist-ui</title><h1>Grok Build Web</h1><p>from-static-dir</p>",
        )
        .unwrap();
        std::fs::write(dir.path().join("app.js"), "console.log('dist');").unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mut config = test_config(addr, "test-secret-12");
        config.enable_ui = true;
        config.static_dir = Some(dir.path().to_path_buf());
        let app = build_agent_router(&config, AgentConfig::default());
        let handle = tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap();
        });
        let client = reqwest::Client::new();
        wait_ready(&client, addr).await;

        let root = client
            .get(format!("http://{addr}/"))
            .send()
            .await
            .expect("GET /");
        assert!(root.status().is_success());
        let root_body = root.text().await.unwrap_or_default();
        assert!(
            root_body.contains("from-static-dir"),
            "ServeDir should serve index.html, got: {root_body:?}"
        );

        let asset = client
            .get(format!("http://{addr}/app.js"))
            .send()
            .await
            .expect("GET /app.js");
        assert!(asset.status().is_success());
        assert!(
            asset.text().await.unwrap_or_default().contains("dist"),
            "hashed/static assets must be served from dist"
        );

        // Missing path → SPA index (200), not 404 empty
        let spa = client
            .get(format!("http://{addr}/chat/42"))
            .send()
            .await
            .expect("GET /chat/42");
        assert!(spa.status().is_success());
        assert!(
            spa.text()
                .await
                .unwrap_or_default()
                .contains("from-static-dir"),
            "SPA fallback must serve index.html for unknown paths"
        );

        // /api and /ws still not shadowed
        let health = client
            .get(format!("http://{addr}/api/health"))
            .send()
            .await
            .expect("health");
        assert!(health.status().is_success());
        assert!(connect_async(&format!("ws://{addr}/ws")).await.is_err());

        // ServeDir mode: unregistered /api/* still fenced (not index.html)
        let api_miss = client
            .get(format!("http://{addr}/api/nope"))
            .send()
            .await
            .expect("GET /api/nope under ServeDir UI");
        assert_eq!(api_miss.status(), StatusCode::NOT_FOUND);
        let api_miss_body = api_miss.text().await.unwrap_or_default();
        assert!(
            !api_miss_body.contains("from-static-dir") && !api_miss_body.contains("<!DOCTYPE"),
            "ServeDir SPA must not claim /api/*: {api_miss_body:?}"
        );

        handle.abort();
    }

    #[test]
    fn reserved_prefix_helper_covers_api_and_ws() {
        assert!(is_reserved_api_or_ws_path("/api"));
        assert!(is_reserved_api_or_ws_path("/api/"));
        assert!(is_reserved_api_or_ws_path("/api/health"));
        assert!(is_reserved_api_or_ws_path("/api/sessions"));
        assert!(is_reserved_api_or_ws_path("/ws"));
        assert!(is_reserved_api_or_ws_path("/ws/"));
        assert!(is_reserved_api_or_ws_path("/ws/extra"));
        assert!(!is_reserved_api_or_ws_path("/"));
        assert!(!is_reserved_api_or_ws_path("/session/abc"));
        assert!(!is_reserved_api_or_ws_path("/index.html"));
        assert!(!is_reserved_api_or_ws_path("/assets/app.js"));
        // Do not over-fence lookalikes
        assert!(!is_reserved_api_or_ws_path("/apiary"));
        assert!(!is_reserved_api_or_ws_path("/wsocket"));
    }

    #[test]
    fn resolve_ui_static_prefers_static_dir_override() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = ServerConfig {
            bind_addr: "127.0.0.1:0".parse().unwrap(),
            secret: "test-secret-12".into(),
            allow_non_loopback: false,
            min_secret_len: None,
            enable_ui: true,
            static_dir: Some(dir.path().to_path_buf()),
        };
        match resolve_ui_static_source(&cfg) {
            UiStaticSource::Dir(p) => assert_eq!(p, dir.path()),
            other => panic!("expected Dir, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn root_not_found_when_ui_disabled() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let config = test_config(addr, "test-secret-12");
        let app = build_agent_router(&config, AgentConfig::default());
        let handle = tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap();
        });
        let client = reqwest::Client::new();
        wait_ready(&client, addr).await;
        let status = client
            .get(format!("http://{addr}/"))
            .send()
            .await
            .map(|r| r.status())
            .expect("root request");
        handle.abort();
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn sessions_list_requires_auth_and_returns_summary_envelope() {
        let secret = "sessions-list-secret";
        let server = spawn_test_server(secret).await;
        let addr = server.addr;
        let client = reqwest::Client::new();
        let url = format!("http://{addr}/api/sessions");

        // Health stays open (control: secret not required).
        let health = client
            .get(format!("http://{addr}/api/health"))
            .send()
            .await
            .expect("health");
        assert!(health.status().is_success());

        // Missing auth → 401
        let unauth = client.get(&url).send().await.expect("unauth");
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        // Wrong secret → 401
        let wrong = client
            .get(&url)
            .header("authorization", "Bearer wrong")
            .send()
            .await
            .expect("wrong");
        assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);

        // Bearer OK → 200 with `{ sessions: [...] }` (Summary fields, not aliases)
        let ok = client
            .get(&url)
            .header("authorization", format!("Bearer {secret}"))
            .send()
            .await
            .expect("ok")
            .error_for_status()
            .expect("sessions status");
        let raw = ok.text().await.expect("body");
        assert!(
            !raw.contains(secret),
            "sessions body must not leak serve secret; body={raw}"
        );
        let value: serde_json::Value = serde_json::from_str(&raw).expect("json");
        let sessions = value
            .get("sessions")
            .and_then(|s| s.as_array())
            .expect("sessions array");
        // No invented top-level aliases on any row
        for s in sessions {
            assert!(s.get("sessionId").is_none());
            assert!(s.get("title").is_none());
            assert!(s.get("messageCount").is_none());
            if s.get("info").is_some() {
                assert!(s.pointer("/info/id").is_some());
            }
        }

        // Query-param auth path (browser / historical wire format)
        let q_url = format!("http://{addr}/api/sessions?server-key={secret}");
        let q_ok = client
            .get(&q_url)
            .send()
            .await
            .expect("query auth")
            .error_for_status()
            .expect("query status");
        let q_val: serde_json::Value = q_ok.json().await.expect("query json");
        assert!(q_val.get("sessions").and_then(|s| s.as_array()).is_some());
    }

    #[tokio::test]
    async fn session_get_requires_auth_and_404s_unknown() {
        let secret = "session-get-secret";
        let server = spawn_test_server(secret).await;
        let addr = server.addr;
        let client = reqwest::Client::new();
        let url = format!("http://{addr}/api/sessions/does-not-exist-id");

        let unauth = client.get(&url).send().await.expect("unauth");
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        let missing = client
            .get(&url)
            .header("authorization", format!("Bearer {secret}"))
            .send()
            .await
            .expect("missing");
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    }
}
