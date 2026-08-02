/**
 * Hand-written, locked ACP JSON-RPC types for Grok Build Web.
 *
 * No codegen. Shapes mirror agent-client-protocol 0.10.x (schema ~0.11)
 * camelCase wire format. Methods for the MVP chat path:
 * initialize, session/new, session/load, session/prompt, session/update,
 * session/request_permission, session/cancel, x.ai/folder_trust/request.
 *
 * When upgrading the host ACP crate, review this file and adjust.
 */

// ── JSON-RPC envelope ──────────────────────────────────────────────────────

export type JsonRpcId = number | string;

export interface JsonRpcRequest<T = unknown> {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: T;
}

export interface JsonRpcNotification<T = unknown> {
  jsonrpc: "2.0";
  method: string;
  params?: T;
}

export interface JsonRpcSuccess<T = unknown> {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: T;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcFailure {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcSuccess
  | JsonRpcFailure;

export function isJsonRpcResponse(
  msg: JsonRpcMessage,
): msg is JsonRpcSuccess | JsonRpcFailure {
  return (
    typeof msg === "object" &&
    msg !== null &&
    "id" in msg &&
    ("result" in msg || "error" in msg)
  );
}

export function isJsonRpcRequest(msg: JsonRpcMessage): msg is JsonRpcRequest {
  return (
    typeof msg === "object" &&
    msg !== null &&
    "method" in msg &&
    "id" in msg &&
    !("result" in msg) &&
    !("error" in msg)
  );
}

export function isJsonRpcNotification(
  msg: JsonRpcMessage,
): msg is JsonRpcNotification {
  return (
    typeof msg === "object" &&
    msg !== null &&
    "method" in msg &&
    !("id" in msg)
  );
}

// ── Shared / content ───────────────────────────────────────────────────────

/** ACP `_meta` bag (extensibility). */
export type AcpMeta = Record<string, unknown>;

export interface Implementation {
  name: string;
  version?: string;
  title?: string;
}

export interface TextContent {
  type: "text";
  text: string;
  annotations?: unknown;
  _meta?: AcpMeta;
}

/** Minimal content block — text only for MVP prompts/chunks. */
export type ContentBlock = TextContent | { type: string; [k: string]: unknown };

// ── initialize ─────────────────────────────────────────────────────────────

/**
 * Folder-trust interactive capability.
 * Wire path: clientCapabilities._meta["x.ai/folderTrust"].interactive
 * (ACP schema renames the Rust `meta` field to `_meta` on the wire.)
 */
export interface FolderTrustCapability {
  interactive: boolean;
}

export interface ClientCapabilitiesMeta extends AcpMeta {
  "x.ai/folderTrust"?: FolderTrustCapability;
}

export interface ClientCapabilities {
  fs?: {
    readTextFile?: boolean;
    writeTextFile?: boolean;
  };
  terminal?: boolean;
  /** ACP wire key is `_meta` (not `meta`). */
  _meta?: ClientCapabilitiesMeta;
}

export interface InitializeMeta extends AcpMeta {
  /** MUST be "grok-build-web" — never "grok-web". */
  clientIdentifier?: string;
}

export interface InitializeParams {
  protocolVersion: number;
  clientInfo?: Implementation;
  clientCapabilities?: ClientCapabilities;
  _meta?: InitializeMeta;
}

export interface AuthMethod {
  id: string;
  name?: string;
  description?: string;
  _meta?: AcpMeta;
}

export interface InitializeResult {
  protocolVersion: number;
  agentCapabilities?: Record<string, unknown>;
  authMethods?: AuthMethod[];
  agentInfo?: Implementation;
  _meta?: AcpMeta;
}

// ── session/new ────────────────────────────────────────────────────────────

export interface NewSessionParams {
  cwd: string;
  mcpServers?: unknown[];
  _meta?: AcpMeta & { yoloMode?: boolean; modelId?: string };
}

export interface NewSessionResult {
  sessionId: string;
  modes?: unknown;
  configOptions?: unknown;
  _meta?: AcpMeta;
}

// ── session/load (reconnect / resume) ──────────────────────────────────────

/**
 * Resume an existing session after reconnect.
 * Wire: sessionId + cwd + mcpServers (same shape as session/new + id).
 * History is replayed as session/update notifications before the result.
 */
export interface LoadSessionParams {
  sessionId: string;
  cwd: string;
  mcpServers?: unknown[];
  _meta?: AcpMeta;
}

export interface LoadSessionResult {
  modes?: unknown;
  configOptions?: unknown;
  _meta?: AcpMeta;
}

// ── session/prompt ─────────────────────────────────────────────────────────

export interface PromptParams {
  sessionId: string;
  prompt: ContentBlock[];
  _meta?: AcpMeta;
}

export interface PromptResult {
  stopReason?: string;
  _meta?: AcpMeta;
}

// ── session/update (agent → client notification) ───────────────────────────

export type SessionUpdateKind =
  | "user_message_chunk"
  | "agent_message_chunk"
  | "agent_thought_chunk"
  | "tool_call"
  | "tool_call_update"
  | "plan"
  | "available_commands_update"
  | "current_mode_update"
  | string;

export interface ContentChunkUpdate {
  sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk";
  content: ContentBlock;
  _meta?: AcpMeta;
}

/**
 * Wire shape for `tool_call` and flattened `tool_call_update`
 * (ACP ToolCallUpdate fields are `#[serde(flatten)]` onto the update object).
 */
export interface ToolCallUpdate {
  sessionUpdate: "tool_call" | "tool_call_update";
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
  locations?: Array<{ path?: string; line?: number; [k: string]: unknown }>;
  _meta?: AcpMeta;
  [k: string]: unknown;
}

export interface PlanUpdate {
  sessionUpdate: "plan";
  entries?: Array<{
    content?: string;
    status?: string;
    priority?: string;
    [k: string]: unknown;
  }>;
  _meta?: AcpMeta;
}

export interface AvailableCommandsUpdate {
  sessionUpdate: "available_commands_update";
  availableCommands?: Array<{ name?: string; [k: string]: unknown }>;
  _meta?: AcpMeta;
}

export interface CurrentModeUpdate {
  sessionUpdate: "current_mode_update";
  currentModeId?: string;
  _meta?: AcpMeta;
}

export type SessionUpdate =
  | ContentChunkUpdate
  | ToolCallUpdate
  | PlanUpdate
  | AvailableCommandsUpdate
  | CurrentModeUpdate
  | { sessionUpdate: SessionUpdateKind; [k: string]: unknown };

export interface SessionNotificationParams {
  sessionId: string;
  update: SessionUpdate;
  _meta?: AcpMeta;
}

// ── session/request_permission (agent → client request) ────────────────────

export type PermissionOptionKind =
  | "allow_once"
  | "allow_always"
  | "reject_once"
  | "reject_always"
  | string;

export interface PermissionOption {
  optionId: string;
  /** Human-readable label (ACP field name). */
  name: string;
  /**
   * Optional alternate label some hosts may send.
   * UI prefers `label` then `name` then `optionId` — never hardcode option text.
   */
  label?: string;
  kind: PermissionOptionKind;
  _meta?: AcpMeta;
}

export interface RequestPermissionParams {
  sessionId: string;
  toolCall?: {
    toolCallId?: string;
    title?: string;
    kind?: string;
    status?: string;
    [k: string]: unknown;
  };
  options: PermissionOption[];
  _meta?: AcpMeta;
}

/** Wire shape of RequestPermissionResponse (ACP 0.10). */
export interface RequestPermissionResult {
  outcome:
    | { outcome: "cancelled" }
    | { outcome: "selected"; optionId: string };
  _meta?: AcpMeta;
}

// ── folder trust (x.ai extension reverse-RPC) ──────────────────────────────

export interface FolderTrustRequestParams {
  sessionId: string;
  cwd: string;
  workspace: string;
  configKinds?: string[];
}

export interface FolderTrustResult {
  /** Only `"trust"` grants; anything else is fail-closed reject. */
  outcome: "trust" | "reject";
}

// ── authenticate (optional post-init) ──────────────────────────────────────

export interface AuthenticateParams {
  methodId: string;
  _meta?: AcpMeta;
}

export type AuthenticateResult = Record<string, unknown>;

// ── Method name constants ──────────────────────────────────────────────────

export const AcpMethods = {
  initialize: "initialize",
  authenticate: "authenticate",
  sessionNew: "session/new",
  sessionLoad: "session/load",
  sessionPrompt: "session/prompt",
  sessionCancel: "session/cancel",
  sessionUpdate: "session/update",
  sessionRequestPermission: "session/request_permission",
  folderTrustRequest: "x.ai/folder_trust/request",
  /**
   * Extension methods use a leading `_` on the wire (ACP custom-method routing).
   * Params / result are the ExtRequest/ExtResponse payloads (transparent JSON).
   */
  sessionSummariesList: "_x.ai/session_summaries/session_list",
  sessionSummariesRecent: "_x.ai/session_summaries/workspace_list_recent",
} as const;
