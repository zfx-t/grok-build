//! Thin REST view of session list data (`list_summaries` / `Summary`).
//!
//! Field mapping is 1:1 with [`Summary`] — no invented top-level `sessionId`,
//! `title`, or `messageCount`. Session id lives at `info.id`; title at
//! `session_summary` (after the same display-title backfill as ACP handlers).
//!
//! Filtering matches TUI/ACP history listings: `list_summaries` already drops
//! hidden and subagent sessions via [`Summary::is_hidden`].

use std::io;

use serde::Serialize;

use crate::agent::handlers::session::backfill_session_summary;
use crate::session::persistence::{Summary, list_summaries};

/// Response body for `GET /api/sessions`.
///
/// `sessions` is a `Vec<Summary>` serialized as-is (same shape as ACP
/// session_summaries handlers, wrapped for the REST list envelope in the
/// design doc).
#[derive(Debug, Clone, Serialize)]
pub struct SessionsListResponse {
    pub sessions: Vec<Summary>,
}

/// List session summaries for the optional workspace `cwd` filter.
///
/// Uses the same [`list_summaries`] path and hidden/subagent filtering as the
/// TUI picker / ACP `x.ai/session_summaries/*` handlers, plus
/// [`backfill_session_summary`] so `session_summary` matches display title.
pub async fn list_sessions_thin(cwd: Option<&str>) -> io::Result<SessionsListResponse> {
    let mut sessions = list_summaries(cwd).await?;
    for s in &mut sessions {
        backfill_session_summary(s);
    }
    Ok(SessionsListResponse { sessions })
}

/// Look up one non-hidden session by id (scan of the same filtered list).
///
/// Returns `Ok(None)` when the id is missing or filtered as hidden/subagent
/// (picker-parity: those sessions are not listable).
pub async fn get_session_thin(id: &str) -> io::Result<Option<Summary>> {
    let SessionsListResponse { sessions } = list_sessions_thin(None).await?;
    Ok(sessions.into_iter().find(|s| s.info.id.0.as_ref() == id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol as acp;
    use xai_grok_shared::session::Info;

    fn sample_summary(id: &str, session_summary: &str, generated_title: Option<&str>) -> Summary {
        let mut s = Summary::new(
            &Info {
                id: acp::SessionId::new(id),
                cwd: "/tmp/proj".into(),
            },
            crate::session::persistence::default_model_id(),
        )
        .expect("summary");
        s.session_summary = session_summary.into();
        s.generated_title = generated_title.map(str::to_owned);
        s.num_messages = 3;
        s.num_chat_messages = 2;
        s
    }

    #[test]
    fn list_response_serializes_summary_fields_not_aliases() {
        let body = SessionsListResponse {
            sessions: vec![sample_summary("abc-1", "fix login", None)],
        };
        let v = serde_json::to_value(&body).expect("json");
        let sessions = v.get("sessions").and_then(|s| s.as_array()).expect("arr");
        assert_eq!(sessions.len(), 1);
        let s = &sessions[0];
        // id under info.id — no invented sessionId
        assert_eq!(s.pointer("/info/id").and_then(|x| x.as_str()), Some("abc-1"));
        assert_eq!(s.pointer("/info/cwd").and_then(|x| x.as_str()), Some("/tmp/proj"));
        assert_eq!(
            s.get("session_summary").and_then(|x| x.as_str()),
            Some("fix login")
        );
        assert_eq!(s.get("num_messages").and_then(|x| x.as_u64()), Some(3));
        assert!(s.get("sessionId").is_none());
        assert!(s.get("title").is_none());
        assert!(s.get("messageCount").is_none());
    }

    #[test]
    fn backfill_mirrors_generated_title_into_session_summary() {
        let mut s = sample_summary("id", "auto summary", Some("Manual Rename"));
        backfill_session_summary(&mut s);
        assert_eq!(s.session_summary, "Manual Rename");
        let body = SessionsListResponse {
            sessions: vec![s],
        };
        let v = serde_json::to_value(&body).unwrap();
        assert_eq!(
            v.pointer("/sessions/0/session_summary")
                .and_then(|x| x.as_str()),
            Some("Manual Rename")
        );
    }
}
