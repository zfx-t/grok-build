/**
 * Minimal ACP-over-WebSocket client for Grok Build Web.
 *
 * Wire: one JSON-RPC message per WebSocket text frame (newline optional).
 * Auth: `?server-key=` (browsers cannot set WebSocket Authorization headers).
 *
 * Identity on initialize is fixed to grok-build-web — see identity.ts /
 * buildInitializeParams().
 */

import { buildInitializeParams } from "./initialize";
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
  /** Serve secret (GROK_AGENT_SECRET). Sent as ?server-key=. */
  serverKey: string;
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
    this.disconnect();
    this.setState("connecting");

    const base = opts.url ?? defaultWsUrl();
    const u = new URL(base, window.location.href);
    if (u.protocol === "http:") u.protocol = "ws:";
    if (u.protocol === "https:") u.protocol = "wss:";
    // Browser WebSocket cannot set Authorization; server accepts ?server-key=.
    u.searchParams.set("server-key", opts.serverKey);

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

      this.ws.onclose = () => {
        this.ws = null;
        for (const [, p] of this.pending) {
          p.reject(new Error("WebSocket closed"));
        }
        this.pending.clear();
        if (this.state !== "error") {
          this.setState("disconnected");
        }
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

    this.setState("ready");
    return initResult;
  }

  disconnect(): void {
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
      p.reject(new Error("disconnected"));
    }
    this.pending.clear();
    this.sessionId = null;
    this.setState("disconnected");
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
