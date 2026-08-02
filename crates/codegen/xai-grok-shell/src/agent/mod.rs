pub mod activity;
pub mod app;
pub mod auth_method;
pub mod chat_modes;
pub mod config;
pub mod config_model_override_parse;
mod ext_parsers;
pub mod feedback_client;
pub mod folder_trust;
pub(crate) mod handlers;
pub mod init;
pub mod model_providers;
pub mod models;
pub mod mvp_agent;
pub(crate) mod otel_gate;
/// Selective pending client-RPC queue for agent serve reconnect (KD11 / PR6a).
pub(crate) mod pending_client_rpc;
pub(crate) mod proxy;
pub mod relay;
pub(crate) mod restore_code;
pub mod roster;
pub mod server;
pub mod session_config;
pub(crate) mod session_metrics;
pub mod session_registry_client;
pub(crate) mod subagent;
pub(crate) mod subscription_check;
pub(crate) mod update_chunk_merge;
pub(crate) mod web;

pub use mvp_agent::MvpAgent;
pub use relay::{RelayConfig, RelayHandle, spawn_relay_connection};
pub use server::{
    BindSecretPolicyError, HealthResponse, MIN_SECRET_LEN_LOOPBACK, MIN_SECRET_LEN_NON_LOOPBACK,
    ServerConfig, build_agent_router, effective_min_secret_len, policy_secret_len_floor,
    run_agent_server, secrets_equal,
};

#[cfg(test)]
mod storage_client_tests;
