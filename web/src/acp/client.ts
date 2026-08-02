/**
 * Minimal ACP-over-WebSocket client for Grok Build Web.
 *
 * Wire: one JSON-RPC message per WebSocket text frame (newline optional).
 * Auth (KD21): browsers cannot set WebSocket Authorization headers, so we use
 * query params — prefer short-lived `?ticket=` (after POST /api/pair); fall back
 * to `?server-key=` for master secret / automation.
 *
 * Identity on initialize is fixed to grok-build-web — see identity.ts /
 * buildInitializeParams().
 */

import { buildInitializeParams } from "./initialize";
import {
  normalizeAcpRecentBody,
  normalizeAcpSessionSummariesBody,
  sortSessionsByActivity,
  type SessionListResult,
} from "./sessionList";
import {
  AcpMethods,
  type AuthenticateParams,
  type AuthenticateResult,
  type FolderTrustRequestParams,
  type FolderTrustResult,
  type InitializeResult,
  type JsonRpcFailure,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcSuccess,
  type LoadSessionParams,
  type LoadSessionResult,
  type NewSessionParams,
  type NewSessionResult,
  type PromptParams,
  type PromptResult,
  type RequestPermissionParams,
  type RequestPermissionResult,
  type SessionNotificationParams,
  isJsonRpcNotification,
  isJsonRpcRequest,
  isJsonRpcResponse,
} from "./types";

export { buildInitializeParams } from "./initialize";

export type ConnectionState =
  | "disconnected"
  | "connecting"
  | "open"
  | "initialized"
  | "ready"
  | "error";

export interface CloseInfo {
  /** True when App/client called disconnect() deliberately. */
  intentional: boolean;
  code?: number;
  reason?: string;
}

export interface AcpClientEvents {
  state: (state: ConnectionState) => void;
  sessionUpdate: (params: SessionNotificationParams) => void;
  requestPermission: (
    id: JsonRpcId,
    params: RequestPermissionParams,
  ) => void;
  folderTrust: (id: JsonRpcId, params: FolderTrustRequestParams) => void;
  /** Any server→client request not handled by built-in handlers. */
  serverRequest: (req: JsonRpcRequest) => void;
  notification: (note: JsonRpcNotification) => void;
  /** Fired when the WebSocket closes (after state → disconnected/error). */
  close: (info: CloseInfo) => void;
  error: (err: Error) => void;
  raw: (msg: JsonRpcMessage) => void;
}

type Pending = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
};

export interface ConnectOptions {
  /** Full ws(s) URL including path, without query. Default: same-origin /ws. */
  url?: string;
  /**
   * Short-lived pair ticket (preferred for SPA). Sent as `?ticket=`.
   * When set, `serverKey` is not put on the query string.
   */
  ticket?: string;
  /**
   * Master serve secret (GROK_AGENT_SECRET). Sent as `?server-key=` when no
   * ticket is provided (automation / KD21 regression path).
   */
  serverKey?: string;
}

function defaultWsUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/ws`;
}

export class AcpClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<string, Pending>();
  private state: ConnectionState = "disconnected";
  /** Set true only by disconnect(); unexpected closes leave this false. */
  private intentionalClose = false;
  private listeners: {
    [K in keyof AcpClientEvents]?: Set<AcpClientEvents[K]>;
  } = {};

  sessionId: string | null = null;

  on<K extends keyof AcpClientEvents>(event: K, fn: AcpClientEvents[K]): () => void {
    if (!this.listeners[event]) {
      this.listeners[event] = new Set() as never;
    }
    (this.listeners[event] as Set<AcpClientEvents[K]>).add(fn);
    return () => {
      (this.listeners[event] as Set<AcpClientEvents[K]> | undefined)?.delete(fn);
    };
  }

  private emit<K extends keyof AcpClientEvents>(
    event: K,
    ...args: Parameters<AcpClientEvents[K]>
  ): void {
    const set = this.listeners[event] as Set<AcpClientEvents[K]> | undefined;
    if (!set) return;
    for (const fn of set) {
      try {
        (fn as (...a: unknown[]) => void)(...args);
      } catch (e) {
        console.error(`AcpClient listener error (${event})`, e);
      }
    }
  }

  getState(): ConnectionState {
    return this.state;
  }

  private setState(s: ConnectionState): void {
    this.state = s;
    this.emit("state", s);
  }

  /**
   * Connect WebSocket, send initialize with grok-build-web identity,
   * optionally authenticate with first auth method, leave session for caller.
   */
  async connect(opts: ConnectOptions): Promise<InitializeResult> {
    // Tear down any prior socket without treating it as a user disconnect.
    this.teardownSocket({ intentional: false, emitClose: false });
    this.intentionalClose = false;
    this.setState("connecting");

    const base = opts.url ?? defaultWsUrl();
    const u = new URL(base, window.location.href);
    if (u.protocol === "http:") u.protocol = "ws:";
    if (u.protocol === "https:") u.protocol = "wss:";
    // Browser WebSocket cannot set Authorization headers.
    // Prefer ticket (pair flow); else master secret for automation / dogfood.
    const ticket = opts.ticket?.trim();
    const serverKey = opts.serverKey?.trim();
    if (ticket) {
      u.searchParams.set("ticket", ticket);
    } else if (serverKey) {
      u.searchParams.set("server-key", serverKey);
    } else {
      throw new Error("ticket or serverKey required to connect");
    }

    const initResult = await new Promise<InitializeResult>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        this.setState("error");
        reject(err);
      };

      try {
        this.ws = new WebSocket(u.toString());
      } catch (e) {
        fail(e instanceof Error ? e : new Error(String(e)));
        return;
      }

      this.ws.onopen = () => {
        this.setState("open");
        this.sendInitialize()
          .then((result) => {
            settled = true;
            this.setState("initialized");
            resolve(result);
          })
          .catch(fail);
      };

      this.ws.onmessage = (ev) => {
        this.handleMessage(String(ev.data));
      };

      this.ws.onerror = () => {
        this.emit("error", new Error("WebSocket error"));
        if (!settled) fail(new Error("WebSocket connection failed"));
      };

      this.ws.onclose = (ev) => {
        const intentional = this.intentionalClose;
        this.ws = null;
        for (const [, p] of this.pending) {
          p.reject(new Error("WebSocket closed"));
        }
        this.pending.clear();
        // Keep sessionId across unexpected drops so App can session/load on reconnect.
        if (!intentional) {
          /* sessionId retained */
        } else {
          this.sessionId = null;
        }
        if (this.state !== "error") {
          this.setState("disconnected");
        }
        this.emit("close", {
          intentional,
          code: ev.code,
          reason: ev.reason,
        });
        if (!settled) fail(new Error("WebSocket closed before initialize completed"));
      };
    });

    // Best-effort authenticate so session/new works when host lists auth methods.
    if (initResult.authMethods && initResult.authMethods.length > 0) {
      const method = initResult.authMethods[0];
      try {
        await this.authenticate({ methodId: method.id });
      } catch (e) {
        // Host may already be authenticated via disk; surface but do not hard-fail.
        console.warn("authenticate failed (continuing):", e);
      }
    }

    // After initialize (+ auth), host may drain queued RequestPermission /
    // folder_trust reverse-RPCs (PR6a). Handlers must already be wired.
    this.setState("ready");
    return initResult;
  }

  /**
   * Intentional disconnect — clears sessionId and suppresses auto-reconnect.
   */
  disconnect(): void {
    this.intentionalClose = true;
    this.teardownSocket({ intentional: true, emitClose: true });
    this.sessionId = null;
    this.setState("disconnected");
  }

  private teardownSocket(opts: {
    intentional: boolean;
    emitClose: boolean;
  }): void {
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onerror = null;
      this.ws.onclose = null;
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
    for (const [, p] of this.pending) {
      p.reject(new Error(opts.intentional ? "disconnected" : "WebSocket closed"));
    }
    this.pending.clear();
    if (opts.emitClose) {
      this.emit("close", { intentional: opts.intentional });
    }
  }

  private sendRaw(msg: object): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("WebSocket not open");
    }
    this.ws.send(JSON.stringify(msg));
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++;
    const msg: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    return new Promise<T>((resolve, reject) => {
      this.pending.set(String(id), {
        resolve: (v) => resolve(v as T),
        reject,
      });
      try {
        this.sendRaw(msg);
      } catch (e) {
        this.pending.delete(String(id));
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  /** Respond to a server-originated request (permission, folder trust, …). */
  respond(id: JsonRpcId, result: unknown): void {
    this.sendRaw({ jsonrpc: "2.0", id, result } satisfies JsonRpcSuccess);
  }

  respondError(id: JsonRpcId, code: number, message: string, data?: unknown): void {
    this.sendRaw({
      jsonrpc: "2.0",
      id,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    } satisfies JsonRpcFailure);
  }

  notify(method: string, params?: unknown): void {
    this.sendRaw({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    } satisfies JsonRpcNotification);
  }

  private handleMessage(raw: string): void {
    const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      let msg: JsonRpcMessage;
      try {
        msg = JSON.parse(line) as JsonRpcMessage;
      } catch {
        this.emit("error", new Error(`Invalid JSON from server: ${line.slice(0, 200)}`));
        continue;
      }
      this.emit("raw", msg);

      if (isJsonRpcResponse(msg)) {
        const key = msg.id === null || msg.id === undefined ? "" : String(msg.id);
        const p = this.pending.get(key);
        if (!p) continue;
        this.pending.delete(key);
        if ("error" in msg && msg.error) {
          p.reject(
            new Error(
              `RPC ${key} error ${msg.error.code}: ${msg.error.message}`,
            ),
          );
        } else if ("result" in msg) {
          p.resolve(msg.result);
        }
        continue;
      }

      if (isJsonRpcNotification(msg)) {
        if (msg.method === AcpMethods.sessionUpdate) {
          this.emit("sessionUpdate", msg.params as SessionNotificationParams);
        } else {
          this.emit("notification", msg);
        }
        continue;
      }

      // Server → client request (permission, folder trust, …).
      // Narrow via helper (sequential type guards can collapse to never under tsc -b).
      if (!isJsonRpcRequest(msg)) continue;
      const req: JsonRpcRequest = msg;
      if (req.method === AcpMethods.sessionRequestPermission) {
        this.emit(
          "requestPermission",
          req.id,
          req.params as RequestPermissionParams,
        );
      } else if (req.method === AcpMethods.folderTrustRequest) {
        this.emit(
          "folderTrust",
          req.id,
          req.params as FolderTrustRequestParams,
        );
      } else {
        this.emit("serverRequest", req);
      }
    }
  }

  /** Build and send the locked initialize with grok-build-web identity. */
  sendInitialize(): Promise<InitializeResult> {
    return this.request<InitializeResult>(
      AcpMethods.initialize,
      buildInitializeParams(),
    );
  }

  authenticate(params: AuthenticateParams): Promise<AuthenticateResult> {
    return this.request<AuthenticateResult>(AcpMethods.authenticate, params);
  }

  async newSession(params: NewSessionParams): Promise<NewSessionResult> {
    const result = await this.request<NewSessionResult>(AcpMethods.sessionNew, {
      mcpServers: [],
      ...params,
    });
    this.sessionId = result.sessionId;
    return result;
  }

  /**
   * Resume an existing session after reconnect / picker resume.
   * Transcript arrives as session/update notifications before the result.
   */
  async loadSession(params: LoadSessionParams): Promise<LoadSessionResult> {
    const result = await this.request<LoadSessionResult>(AcpMethods.sessionLoad, {
      mcpServers: [],
      ...params,
    });
    this.sessionId = params.sessionId;
    return result;
  }

  /**
   * List sessions for a workspace via ACP (preferred over REST when connected).
   * Wire: `_x.ai/session_summaries/session_list` → `{ session_summaries: Summary[] }`.
   * Rows use `info.id` / `info.cwd` / `session_summary` (same as REST + TUI).
   */
  async listSessionsForWorkspace(cwd: string): Promise<SessionListResult> {
    const body = await this.request<unknown>(AcpMethods.sessionSummariesList, {
      workspace_directory: cwd,
    });
    return {
      sessions: sortSessionsByActivity(normalizeAcpSessionSummariesBody(body)),
      source: "acp",
      via: "x.ai/session_summaries/session_list",
    };
  }

  /**
   * Recent sessions across workspaces (ACP).
   * Wire: `_x.ai/session_summaries/workspace_list_recent` → `Summary[]`.
   */
  async listSessionsRecent(limit = 50): Promise<SessionListResult> {
    const body = await this.request<unknown>(AcpMethods.sessionSummariesRecent, {
      limit,
    });
    return {
      sessions: sortSessionsByActivity(normalizeAcpRecentBody(body)),
      source: "acp",
      via: "x.ai/session_summaries/workspace_list_recent",
    };
  }

  /**
   * Prefer cwd-scoped list when cwd is non-empty; else recent across workspaces.
   */
  async listSessions(opts?: { cwd?: string; limit?: number }): Promise<SessionListResult> {
    const cwd = opts?.cwd?.trim();
    if (cwd) return this.listSessionsForWorkspace(cwd);
    return this.listSessionsRecent(opts?.limit ?? 50);
  }

  prompt(text: string, sessionId?: string): Promise<PromptResult> {
    const sid = sessionId ?? this.sessionId;
    if (!sid) throw new Error("No sessionId — call newSession first");
    const params: PromptParams = {
      sessionId: sid,
      prompt: [{ type: "text", text }],
    };
    return this.request<PromptResult>(AcpMethods.sessionPrompt, params);
  }

  cancel(sessionId?: string): void {
    const sid = sessionId ?? this.sessionId;
    if (!sid) return;
    this.notify(AcpMethods.sessionCancel, { sessionId: sid });
  }

  /** Helper: respond to permission with selected optionId. */
  selectPermission(id: JsonRpcId, optionId: string): void {
    const result: RequestPermissionResult = {
      outcome: { outcome: "selected", optionId },
    };
    this.respond(id, result);
  }

  cancelPermission(id: JsonRpcId): void {
    const result: RequestPermissionResult = {
      outcome: { outcome: "cancelled" },
    };
    this.respond(id, result);
  }

  respondFolderTrust(id: JsonRpcId, outcome: FolderTrustResult["outcome"]): void {
    const result: FolderTrustResult = { outcome };
    this.respond(id, result);
  }
}
