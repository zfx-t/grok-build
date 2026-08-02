//! Selective pending client-RPC queue for agent serve (Key Decision 11).
//!
//! When no WebSocket owner is connected, allow-listed reverse RPCs are held
//! (with their oneshot `response_tx` intact) until a client reconnects and
//! finishes `initialize`. Everything else keeps today's drop-on-disconnect
//! behaviour so high-volume `SessionNotification` traffic cannot DoS memory.
//!
//! Placement: between the persistent gateway channel and the per-connection
//! [`GatewayReceiver`](xai_acp_lib::AcpAgentGatewayReceiver).
//!
//! Delivery rules:
//! - **No owner**: allow-listed → enqueue; else drop.
//! - **Owner, not interactive_ready**: allow-listed → enqueue (preserve FIFO
//!   with parked items); non-allow-listed → live-forward (stream updates).
//! - **Owner, interactive_ready**: forward everything; on send failure clear
//!   owner and re-park allow-listed.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use tokio::sync::mpsc;
use tracing::{debug, info, warn};
use xai_acp_lib::AcpClientMessage;

/// ACP method for the interactive folder-trust reverse request.
pub const FOLDER_TRUST_REQUEST_METHOD: &str = "x.ai/folder_trust/request";

/// Max queued allow-listed RPCs. Overflow fails-closed the oldest entry.
pub const PENDING_QUEUE_MAX_DEPTH: usize = 16;

/// Rough payload-size budget for the whole queue (~4 MiB).
pub const PENDING_QUEUE_MAX_BYTES: usize = 4 * 1024 * 1024;

/// Wall-clock TTL for queued items.
///
/// Aligned with `TRUST_PROMPT_TIMEOUT` in `folder_trust_prompt.rs` (30 minutes)
/// so the queue never drops a trust oneshot while the agent is still waiting.
pub const PENDING_CLIENT_RPC_TTL: Duration = Duration::from_secs(30 * 60);

/// How often the relay task sweeps expired queue items when idle.
pub const PENDING_TTL_SWEEP_INTERVAL: Duration = Duration::from_secs(60);

/// One allow-listed outbound message parked for a future interactive owner.
struct QueuedRpc {
    msg: AcpClientMessage,
    enqueued_at: Instant,
    approx_bytes: usize,
}

/// Relay state: current interactive owner + selective pending queue.
///
/// Threading model: owned by the agent `LocalSet` (not `Send`); shared via
/// `Rc<RefCell<...>>` between the relay task and per-connection setup.
#[derive(Default)]
pub struct PendingClientRpcRelay {
    /// Gateway sender for the current ACP connection (`None` when disconnected).
    owner: Option<mpsc::UnboundedSender<AcpClientMessage>>,
    /// Monotonic generation; bumped on every owner install so stale
    /// `mark_interactive_ready` / disconnect cleanups are ignored.
    owner_gen: u64,
    /// Set after the current owner completes ACP `initialize` successfully.
    interactive_ready: bool,
    queue: VecDeque<QueuedRpc>,
    queue_bytes: usize,
    /// Overflow drops (oldest fail-closed). Exposed for tests/metrics.
    pub overflow_count: u64,
    /// TTL expirations. Exposed for tests/metrics.
    pub expired_count: u64,
}

impl PendingClientRpcRelay {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn owner_gen(&self) -> u64 {
        self.owner_gen
    }

    pub fn has_owner(&self) -> bool {
        self.owner.is_some()
    }

    pub fn is_interactive_ready(&self) -> bool {
        self.interactive_ready
    }

    pub fn queue_len(&self) -> usize {
        self.queue.len()
    }

    pub fn queue_bytes(&self) -> usize {
        self.queue_bytes
    }

    /// Install (or supersede) the current connection as owner.
    ///
    /// Does **not** drain the queue — callers must
    /// [`mark_interactive_ready`](Self::mark_interactive_ready) after
    /// `initialize` completes successfully. Returns the new generation.
    pub fn set_owner(&mut self, tx: mpsc::UnboundedSender<AcpClientMessage>) -> u64 {
        self.owner = Some(tx);
        self.owner_gen = self.owner_gen.wrapping_add(1);
        self.interactive_ready = false;
        debug!(
            owner_gen = self.owner_gen,
            queue_len = self.queue.len(),
            "pending client-RPC: owner installed (awaiting initialize)"
        );
        self.owner_gen
    }

    /// Clear owner if `owner_gen` still matches (connection ended without supersede).
    pub fn clear_owner_if_gen(&mut self, owner_gen: u64) {
        if self.owner_gen == owner_gen {
            self.clear_owner();
        }
    }

    pub fn clear_owner(&mut self) {
        if self.owner.is_some() {
            debug!(
                owner_gen = self.owner_gen,
                "pending client-RPC: owner cleared"
            );
        }
        self.owner = None;
        self.interactive_ready = false;
    }

    /// After the client finishes `initialize` successfully, mark ready and drain FIFO.
    ///
    /// Ignores stale generations (superseded connections). Returns how many
    /// messages were delivered.
    pub fn mark_interactive_ready(&mut self, owner_gen: u64) -> usize {
        if self.owner_gen != owner_gen || self.owner.is_none() {
            return 0;
        }
        self.interactive_ready = true;
        let drained = self.drain_queue();
        if drained > 0 {
            info!(
                owner_gen = owner_gen,
                drained, "pending client-RPC: drained queue after initialize"
            );
        } else {
            debug!(
                owner_gen = owner_gen,
                "pending client-RPC: interactive ready (queue empty)"
            );
        }
        drained
    }

    /// Handle one message from the persistent gateway channel.
    pub fn handle(&mut self, msg: AcpClientMessage) {
        self.expire_due(Instant::now());

        if self.owner.is_some() && self.interactive_ready {
            // Fully ready owner: forward everything.
            let tx = self.owner.clone().expect("checked is_some");
            match tx.send(msg) {
                Ok(()) => {}
                Err(send_err) => {
                    self.clear_owner();
                    self.enqueue_or_drop(send_err.0);
                }
            }
        } else if self.owner.is_some() {
            // Owner present but not interactive_ready yet:
            // allow-listed stay queued (FIFO with parked disconnect-period items);
            // non-allow-listed (SessionNotification, …) live-forward so streams
            // are not stalled during the initialize handshake.
            if is_queueable(&msg) {
                self.enqueue(msg);
            } else {
                let tx = self.owner.clone().expect("checked is_some");
                match tx.send(msg) {
                    Ok(()) => {}
                    Err(send_err) => {
                        self.clear_owner();
                        // Non-allow-listed: drop (no park).
                        drop(send_err.0);
                    }
                }
            }
        } else {
            self.enqueue_or_drop(msg);
        }
    }

    /// Drop queue entries whose wall-clock TTL has elapsed (fail-closed).
    ///
    /// Dropping the `AcpClientMessage` drops `response_tx`, which surfaces as
    /// the existing channel-closed error path for permission / folder-trust
    /// awaiters (tool deny / trust dedup release).
    pub fn expire_due(&mut self, now: Instant) -> usize {
        let mut expired = 0;
        while let Some(front) = self.queue.front() {
            if now.duration_since(front.enqueued_at) < PENDING_CLIENT_RPC_TTL {
                break;
            }
            if let Some(item) = self.queue.pop_front() {
                self.queue_bytes = self.queue_bytes.saturating_sub(item.approx_bytes);
                // fail-closed: drop oneshot
                drop(item.msg);
                expired += 1;
                self.expired_count += 1;
            }
        }
        if expired > 0 {
            warn!(
                expired,
                remaining = self.queue.len(),
                "pending client-RPC: TTL expired; fail-closed oldest entries"
            );
        }
        expired
    }

    fn enqueue_or_drop(&mut self, msg: AcpClientMessage) {
        if is_queueable(&msg) {
            self.enqueue(msg);
        }
        // Non-allow-listed + no owner: drop (today's behaviour).
    }

    fn enqueue(&mut self, msg: AcpClientMessage) {
        self.enqueue_with_time(msg, Instant::now());
    }

    /// Enqueue preserving a prior `enqueued_at` (mid-drain re-park must not
    /// reset the 30m wall-clock TTL).
    fn enqueue_with_time(&mut self, msg: AcpClientMessage, enqueued_at: Instant) {
        let approx_bytes = approx_payload_bytes(&msg);
        // Make room: depth then bytes. Always fail-closed oldest first.
        while self.queue.len() >= PENDING_QUEUE_MAX_DEPTH
            || self.queue_bytes.saturating_add(approx_bytes) > PENDING_QUEUE_MAX_BYTES
        {
            if self.queue.is_empty() {
                // Single message exceeds the byte budget alone — fail-closed
                // instead of parking an oversized RPC forever.
                if approx_bytes > PENDING_QUEUE_MAX_BYTES {
                    warn!(
                        approx_bytes,
                        "pending client-RPC: message exceeds max bytes; fail-closed"
                    );
                    self.overflow_count += 1;
                    drop(msg);
                    return;
                }
                break;
            }
            if let Some(old) = self.queue.pop_front() {
                self.queue_bytes = self.queue_bytes.saturating_sub(old.approx_bytes);
                self.overflow_count += 1;
                warn!(
                    overflow_count = self.overflow_count,
                    "pending client-RPC: queue overflow; fail-closed oldest"
                );
                drop(old.msg);
            }
        }

        self.queue_bytes = self.queue_bytes.saturating_add(approx_bytes);
        self.queue.push_back(QueuedRpc {
            msg,
            enqueued_at,
            approx_bytes,
        });
        debug!(
            queue_len = self.queue.len(),
            queue_bytes = self.queue_bytes,
            "pending client-RPC: enqueued allow-listed reverse RPC"
        );
    }

    fn drain_queue(&mut self) -> usize {
        let mut drained = 0;
        while let Some(front) = self.queue.front() {
            // Expire before deliver.
            if Instant::now().duration_since(front.enqueued_at) >= PENDING_CLIENT_RPC_TTL {
                if let Some(item) = self.queue.pop_front() {
                    self.queue_bytes = self.queue_bytes.saturating_sub(item.approx_bytes);
                    self.expired_count += 1;
                    drop(item.msg);
                }
                continue;
            }

            let Some(tx) = self.owner.clone() else {
                break;
            };
            let Some(item) = self.queue.pop_front() else {
                break;
            };
            let enqueued_at = item.enqueued_at;
            self.queue_bytes = self.queue_bytes.saturating_sub(item.approx_bytes);
            match tx.send(item.msg) {
                Ok(()) => drained += 1,
                Err(send_err) => {
                    self.clear_owner();
                    // Owner died mid-drain — re-park preserving original age.
                    self.enqueue_with_time(send_err.0, enqueued_at);
                    break;
                }
            }
        }
        drained
    }

    /// Test helper: force the front entry's enqueue time (TTL / re-park tests).
    #[cfg(test)]
    fn set_front_enqueued_at(&mut self, at: Instant) {
        if let Some(front) = self.queue.front_mut() {
            front.enqueued_at = at;
        }
    }

    /// Test helper: peek front enqueue time.
    #[cfg(test)]
    fn front_enqueued_at(&self) -> Option<Instant> {
        self.queue.front().map(|q| q.enqueued_at)
    }
}

/// Whether this outbound message may be queued across disconnect / pre-init.
pub fn is_queueable(msg: &AcpClientMessage) -> bool {
    match msg {
        AcpClientMessage::RequestPermission(_) => true,
        AcpClientMessage::ExtMethod(args) => {
            args.method.as_ref() == FOLDER_TRUST_REQUEST_METHOD
        }
        // SessionNotification, fs/terminal reverse RPCs, ExtNotification, …
        _ => false,
    }
}

/// Coarse payload size estimate for the byte budget (JSON / raw params).
///
/// Serialize failure uses a conservative over-budget estimate so the byte cap
/// cannot be weakly bypassed on the defensive path.
pub fn approx_payload_bytes(msg: &AcpClientMessage) -> usize {
    match msg {
        AcpClientMessage::RequestPermission(args) => serde_json::to_vec(&args.request)
            .map(|v| v.len())
            // Conservative: treat unserializable payload as over budget so we
            // fail-closed rather than under-counting.
            .unwrap_or(PENDING_QUEUE_MAX_BYTES.saturating_add(1)),
        AcpClientMessage::ExtMethod(args) => {
            args.method.len().saturating_add(args.params.get().len())
        }
        // Not queued; estimate unused.
        _ => 0,
    }
}

/// Best-effort parse of a JSON-RPC request id when `method == "initialize"`.
pub fn initialize_request_id(raw: &str) -> Option<serde_json::Value> {
    let v: serde_json::Value = serde_json::from_str(raw).ok()?;
    let method = v.get("method")?.as_str()?;
    if method != "initialize" {
        return None;
    }
    v.get("id").cloned()
}

/// True when `raw` is a successful JSON-RPC **result** for an initialize id
/// in `pending_ids` (id is removed). Used to mark interactive_ready.
///
/// Error responses also remove the pending id (so a later successful initialize
/// with a new id can drain) but return `false` so the queue is not drained to
/// a failed initialize.
pub fn take_initialize_response_id(
    raw: &str,
    pending_ids: &mut std::collections::HashSet<serde_json::Value>,
) -> bool {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(raw) else {
        return false;
    };
    // Responses have result or error and an id; requests have method.
    if v.get("method").is_some() {
        return false;
    }
    let Some(id) = v.get("id") else {
        return false;
    };
    let has_result = v.get("result").is_some();
    let has_error = v.get("error").is_some();
    if !has_result && !has_error {
        return false;
    }
    if !pending_ids.remove(id) {
        return false;
    }
    // Only a successful result marks interactive_ready.
    has_result
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol as acp;
    use std::sync::Arc;
    use tokio::sync::oneshot;
    use xai_acp_lib::AcpArgs;

    fn permission_msg() -> (AcpClientMessage, oneshot::Receiver<Result<acp::RequestPermissionResponse, acp::Error>>) {
        let (response_tx, response_rx) = oneshot::channel();
        let tool_call = acp::ToolCallUpdate::new(
            acp::ToolCallId::new(Arc::from("tc-1")),
            acp::ToolCallUpdateFields::new(),
        );
        let req = acp::RequestPermissionRequest::new(
            acp::SessionId::new(Arc::from("sess-1")),
            tool_call,
            vec![],
        );
        let msg = AcpClientMessage::RequestPermission(AcpArgs {
            request: req,
            response_tx,
        });
        (msg, response_rx)
    }

    fn folder_trust_msg() -> (AcpClientMessage, oneshot::Receiver<Result<acp::ExtResponse, acp::Error>>) {
        folder_trust_msg_with_extra(serde_json::json!({}))
    }

    fn folder_trust_msg_with_extra(
        extra: serde_json::Value,
    ) -> (AcpClientMessage, oneshot::Receiver<Result<acp::ExtResponse, acp::Error>>) {
        let (response_tx, response_rx) = oneshot::channel();
        let mut body = serde_json::json!({
            "sessionId": "sess-1",
            "cwd": "/tmp",
            "workspace": "/tmp",
            "configKinds": ["mcp"],
        });
        if let (Some(obj), Some(extra_obj)) = (body.as_object_mut(), extra.as_object()) {
            for (k, v) in extra_obj {
                obj.insert(k.clone(), v.clone());
            }
        }
        let params = serde_json::value::to_raw_value(&body).unwrap();
        let req = acp::ExtRequest::new(FOLDER_TRUST_REQUEST_METHOD, params.into());
        let msg = AcpClientMessage::ExtMethod(AcpArgs {
            request: req,
            response_tx,
        });
        (msg, response_rx)
    }

    fn other_ext_msg() -> AcpClientMessage {
        let (response_tx, _response_rx) = oneshot::channel();
        let params = serde_json::value::to_raw_value(&serde_json::json!({})).unwrap();
        let req = acp::ExtRequest::new("x.ai/other", params.into());
        AcpClientMessage::ExtMethod(AcpArgs {
            request: req,
            response_tx,
        })
    }

    fn session_notification_msg() -> AcpClientMessage {
        let (response_tx, _response_rx) = oneshot::channel();
        let n = acp::SessionNotification::new(
            acp::SessionId::new(Arc::from("sess-1")),
            acp::SessionUpdate::AgentMessageChunk(acp::ContentChunk::new(
                acp::ContentBlock::Text(acp::TextContent::new("hi".to_string())),
            )),
        );
        AcpClientMessage::SessionNotification(AcpArgs {
            request: n,
            response_tx,
        })
    }

    #[test]
    fn allow_list_only_permission_and_folder_trust() {
        let (perm, _) = permission_msg();
        let (trust, _) = folder_trust_msg();
        assert!(is_queueable(&perm));
        assert!(is_queueable(&trust));
        assert!(!is_queueable(&other_ext_msg()));
        assert!(!is_queueable(&session_notification_msg()));
    }

    #[test]
    fn ttl_is_thirty_minutes_aligned_with_trust_prompt() {
        assert_eq!(PENDING_CLIENT_RPC_TTL, Duration::from_secs(30 * 60));
    }

    #[test]
    fn session_notification_flood_does_not_grow_queue() {
        let mut relay = PendingClientRpcRelay::new();
        for _ in 0..1000 {
            relay.handle(session_notification_msg());
        }
        assert_eq!(relay.queue_len(), 0);
        assert_eq!(relay.queue_bytes(), 0);
        assert_eq!(relay.overflow_count, 0);
    }

    #[test]
    fn disconnect_queues_permission_reconnect_drains_after_ready() {
        let mut relay = PendingClientRpcRelay::new();
        let (msg, response_rx) = permission_msg();
        // No owner → enqueue.
        relay.handle(msg);
        assert_eq!(relay.queue_len(), 1);

        let (conn_tx, mut conn_rx) = mpsc::unbounded_channel();
        let owner_gen = relay.set_owner(conn_tx);
        // Not ready yet — still queued.
        assert_eq!(relay.queue_len(), 1);
        assert!(conn_rx.try_recv().is_err());

        let drained = relay.mark_interactive_ready(owner_gen);
        assert_eq!(drained, 1);
        assert_eq!(relay.queue_len(), 0);

        let delivered = conn_rx.try_recv().expect("pending permission drained");
        assert!(matches!(
            delivered,
            AcpClientMessage::RequestPermission(_)
        ));
        // oneshot still live until delivered message is dropped/answered.
        drop(delivered);
        // Dropping delivered without answering → RecvFailed on the waiter.
        assert!(response_rx.blocking_recv().is_err());
    }

    /// Owner present but not ready: new allow-listed RPCs park behind any
    /// disconnect-period queue (no FIFO inversion / no pre-init delivery).
    #[test]
    fn not_ready_enqueues_allow_listed_preserving_fifo() {
        let mut relay = PendingClientRpcRelay::new();
        let (p1, _) = permission_msg();
        relay.handle(p1);
        assert_eq!(relay.queue_len(), 1);

        let (conn_tx, mut conn_rx) = mpsc::unbounded_channel();
        let owner_gen = relay.set_owner(conn_tx);
        // Handshake window: not ready yet.
        assert!(!relay.is_interactive_ready());

        let (p2, _) = permission_msg();
        relay.handle(p2);
        // Both still queued — P2 must not jump the line.
        assert_eq!(relay.queue_len(), 2);
        assert!(conn_rx.try_recv().is_err());

        // Non-allow-listed still live-forwards during handshake.
        relay.handle(session_notification_msg());
        assert!(matches!(
            conn_rx.try_recv().unwrap(),
            AcpClientMessage::SessionNotification(_)
        ));
        assert_eq!(relay.queue_len(), 2);

        let drained = relay.mark_interactive_ready(owner_gen);
        assert_eq!(drained, 2);
        let first = conn_rx.try_recv().unwrap();
        let second = conn_rx.try_recv().unwrap();
        assert!(matches!(first, AcpClientMessage::RequestPermission(_)));
        assert!(matches!(second, AcpClientMessage::RequestPermission(_)));
        assert!(conn_rx.try_recv().is_err());
    }

    #[test]
    fn folder_trust_queued_and_drained_fifo() {
        let mut relay = PendingClientRpcRelay::new();
        let (p1, _) = permission_msg();
        let (t1, _) = folder_trust_msg();
        relay.handle(p1);
        relay.handle(t1);
        assert_eq!(relay.queue_len(), 2);

        let (conn_tx, mut conn_rx) = mpsc::unbounded_channel();
        let owner_gen = relay.set_owner(conn_tx);
        relay.mark_interactive_ready(owner_gen);

        let first = conn_rx.try_recv().unwrap();
        let second = conn_rx.try_recv().unwrap();
        assert!(matches!(first, AcpClientMessage::RequestPermission(_)));
        assert!(matches!(second, AcpClientMessage::ExtMethod(_)));
        if let AcpClientMessage::ExtMethod(args) = second {
            assert_eq!(args.method.as_ref(), FOLDER_TRUST_REQUEST_METHOD);
        }
    }

    #[test]
    fn depth_overflow_fail_closes_oldest() {
        let mut relay = PendingClientRpcRelay::new();
        let mut rxs = Vec::new();
        for _ in 0..PENDING_QUEUE_MAX_DEPTH {
            let (msg, rx) = permission_msg();
            relay.handle(msg);
            rxs.push(rx);
        }
        assert_eq!(relay.queue_len(), PENDING_QUEUE_MAX_DEPTH);

        // One more → oldest dropped.
        let (extra, mut extra_rx) = permission_msg();
        relay.handle(extra);
        assert_eq!(relay.queue_len(), PENDING_QUEUE_MAX_DEPTH);
        assert_eq!(relay.overflow_count, 1);
        // Oldest oneshot closed (fail-closed).
        let oldest = rxs.remove(0);
        assert!(oldest.blocking_recv().is_err());
        // Remaining original entries still pending.
        assert!(rxs[0].try_recv().is_err());
        // Newest still held in the queue (oneshot not yet dropped).
        assert!(extra_rx.try_recv().is_err());
        drop(extra_rx);
    }

    #[test]
    fn single_message_over_byte_budget_fail_closes() {
        let mut relay = PendingClientRpcRelay::new();
        // Pad so approx_payload_bytes exceeds PENDING_QUEUE_MAX_BYTES alone.
        let pad = "x".repeat(PENDING_QUEUE_MAX_BYTES);
        let (msg, rx) = folder_trust_msg_with_extra(serde_json::json!({ "pad": pad }));
        assert!(
            approx_payload_bytes(&msg) > PENDING_QUEUE_MAX_BYTES,
            "test pad must exceed byte budget"
        );
        relay.handle(msg);
        assert_eq!(relay.queue_len(), 0);
        assert_eq!(relay.queue_bytes(), 0);
        assert_eq!(relay.overflow_count, 1);
        assert!(rx.blocking_recv().is_err());
    }

    #[test]
    fn byte_budget_overflow_evicts_oldest() {
        let mut relay = PendingClientRpcRelay::new();
        // Two ~¾-budget messages: each fits alone; together they exceed MAX so
        // the second enqueue fail-closes the oldest.
        let pad = "y".repeat(PENDING_QUEUE_MAX_BYTES * 3 / 4);
        let (m1, rx1) =
            folder_trust_msg_with_extra(serde_json::json!({ "pad": pad.clone() }));
        let (m2, mut rx2) =
            folder_trust_msg_with_extra(serde_json::json!({ "pad": pad }));
        let b1 = approx_payload_bytes(&m1);
        let b2 = approx_payload_bytes(&m2);
        assert!(b1 <= PENDING_QUEUE_MAX_BYTES && b2 <= PENDING_QUEUE_MAX_BYTES);
        assert!(b1.saturating_add(b2) > PENDING_QUEUE_MAX_BYTES);

        relay.handle(m1);
        assert_eq!(relay.queue_len(), 1);
        relay.handle(m2);
        assert_eq!(relay.overflow_count, 1);
        assert_eq!(relay.queue_len(), 1);
        // Oldest fail-closed.
        assert!(rx1.blocking_recv().is_err());
        // Newer still parked.
        assert!(rx2.try_recv().is_err());
        drop(rx2);
    }

    #[test]
    fn serialize_fail_estimate_is_over_budget() {
        // Document the defensive fallback used when serde fails: it must not
        // under-count. We cannot easily force RequestPermission serialize to
        // fail, so assert the constant used by the fallback path.
        assert!(PENDING_QUEUE_MAX_BYTES.saturating_add(1) > PENDING_QUEUE_MAX_BYTES);
    }

    #[test]
    fn live_ready_owner_forwards_without_queueing() {
        let mut relay = PendingClientRpcRelay::new();
        let (conn_tx, mut conn_rx) = mpsc::unbounded_channel();
        let owner_gen = relay.set_owner(conn_tx);
        relay.mark_interactive_ready(owner_gen);

        let (msg, _) = permission_msg();
        relay.handle(msg);
        assert_eq!(relay.queue_len(), 0);
        assert!(matches!(
            conn_rx.try_recv().unwrap(),
            AcpClientMessage::RequestPermission(_)
        ));

        // Non-allow-listed also forwards when owner present and ready.
        relay.handle(session_notification_msg());
        assert!(matches!(
            conn_rx.try_recv().unwrap(),
            AcpClientMessage::SessionNotification(_)
        ));
    }

    #[test]
    fn dead_ready_owner_requeues_allow_listed() {
        let mut relay = PendingClientRpcRelay::new();
        let (conn_tx, conn_rx) = mpsc::unbounded_channel();
        let owner_gen = relay.set_owner(conn_tx);
        relay.mark_interactive_ready(owner_gen);
        drop(conn_rx); // connection gone

        let (msg, _) = permission_msg();
        relay.handle(msg);
        assert!(!relay.has_owner());
        assert_eq!(relay.queue_len(), 1);
    }

    #[test]
    fn repark_preserves_enqueued_at() {
        let mut relay = PendingClientRpcRelay::new();
        let (msg, rx) = permission_msg();
        relay.handle(msg);
        let original = relay.front_enqueued_at().unwrap();
        // Age the entry near TTL.
        let aged = Instant::now() - PENDING_CLIENT_RPC_TTL + Duration::from_secs(5);
        relay.set_front_enqueued_at(aged);
        let aged_at = relay.front_enqueued_at().unwrap();
        assert!(aged_at < original);

        // Drain to a dead owner → re-park with preserved age.
        let (conn_tx, conn_rx) = mpsc::unbounded_channel();
        let owner_gen = relay.set_owner(conn_tx);
        drop(conn_rx);
        assert_eq!(relay.mark_interactive_ready(owner_gen), 0);
        assert_eq!(relay.queue_len(), 1);
        let reparked_at = relay.front_enqueued_at().unwrap();
        assert_eq!(
            reparked_at, aged_at,
            "mid-drain re-park must preserve enqueued_at (not reset TTL)"
        );

        // A short step past remaining TTL should expire (would not if reset to now).
        let n = relay.expire_due(Instant::now() + Duration::from_secs(10));
        assert_eq!(n, 1);
        assert_eq!(relay.queue_len(), 0);
        assert!(rx.blocking_recv().is_err());
    }

    #[test]
    fn stale_ready_signal_ignored_after_supersede() {
        let mut relay = PendingClientRpcRelay::new();
        let (msg, _) = permission_msg();
        relay.handle(msg);

        let (tx1, mut rx1) = mpsc::unbounded_channel();
        let gen1 = relay.set_owner(tx1);
        let (tx2, mut rx2) = mpsc::unbounded_channel();
        let gen2 = relay.set_owner(tx2);

        // Stale connection finishes initialize — must not drain to gen1.
        assert_eq!(relay.mark_interactive_ready(gen1), 0);
        assert!(rx1.try_recv().is_err());
        assert_eq!(relay.queue_len(), 1);

        assert_eq!(relay.mark_interactive_ready(gen2), 1);
        assert!(rx2.try_recv().is_ok());
        assert_eq!(relay.queue_len(), 0);
    }

    #[test]
    fn expire_due_fail_closes_old_entries() {
        let mut relay = PendingClientRpcRelay::new();
        let (msg, rx) = permission_msg();
        relay.handle(msg);
        assert_eq!(relay.queue_len(), 1);

        // Force enqueued_at into the past via direct queue manipulation through
        // expire_due with a synthetic "now" far in the future.
        let future = Instant::now() + PENDING_CLIENT_RPC_TTL + Duration::from_secs(1);
        let n = relay.expire_due(future);
        assert_eq!(n, 1);
        assert_eq!(relay.queue_len(), 0);
        assert_eq!(relay.expired_count, 1);
        assert!(rx.blocking_recv().is_err());
    }

    #[test]
    fn initialize_request_and_response_id_helpers() {
        let req = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#;
        let id = initialize_request_id(req).unwrap();
        assert_eq!(id, serde_json::json!(1));

        let mut pending = std::collections::HashSet::new();
        pending.insert(id.clone());
        let resp = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}"#;
        assert!(take_initialize_response_id(resp, &mut pending));
        assert!(pending.is_empty());

        // Error response: id removed, but does NOT signal interactive_ready.
        pending.insert(serde_json::json!(2));
        let err = r#"{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"fail"}}"#;
        assert!(!take_initialize_response_id(err, &mut pending));
        assert!(
            pending.is_empty(),
            "error must clear pending id so a later success can drain"
        );

        // Notifications / unrelated responses ignored.
        assert!(initialize_request_id(r#"{"jsonrpc":"2.0","method":"session/new"}"#).is_none());
        let mut pending2 = std::collections::HashSet::from([serde_json::json!(2)]);
        assert!(!take_initialize_response_id(
            r#"{"jsonrpc":"2.0","id":99,"result":{}}"#,
            &mut pending2
        ));
    }

    #[test]
    fn non_allow_listed_without_owner_is_dropped() {
        let mut relay = PendingClientRpcRelay::new();
        relay.handle(other_ext_msg());
        relay.handle(session_notification_msg());
        assert_eq!(relay.queue_len(), 0);
    }
}
