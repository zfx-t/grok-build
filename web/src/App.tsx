import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AcpClient, type ConnectionState } from "./acp/client";
import { CLIENT_IDENTIFIER } from "./acp/identity";
import {
  normalizePermissionOptions,
  optionButtonClass,
  optionLabel,
  permissionToolTitle,
} from "./acp/permissionOptions";
import type {
  ContentBlock,
  FolderTrustRequestParams,
  JsonRpcId,
  PermissionOption,
  RequestPermissionParams,
  SessionNotificationParams,
} from "./acp/types";
import "./App.css";

type MsgRole =
  | "user"
  | "agent"
  | "thought"
  | "tool"
  | "system"
  | "permission"
  | "trust";

interface ChatMessage {
  id: string;
  role: MsgRole;
  text: string;
  resolved?: boolean;
}

/** Interactive reverse-RPC queued for bottom-sheet UI (FIFO). */
type InteractivePrompt =
  | {
      type: "permission";
      rpcId: JsonRpcId;
      params: RequestPermissionParams;
      chatMsgId: string;
      options: PermissionOption[];
    }
  | {
      type: "trust";
      rpcId: JsonRpcId;
      params: FolderTrustRequestParams;
      chatMsgId: string;
    };

/** Persist non-secret connect prefs only (never the serve secret). */
const PREFS_KEY = "grok-build-web.connect.prefs";
/** Remember last active session id for reconnect resume (non-secret). */
const SESSION_KEY = "grok-build-web.active.session";

const RECONNECT_BASE_MS = 800;
const RECONNECT_MAX_MS = 12_000;

function loadPrefs(): { cwd: string; wsUrl: string } {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (raw) {
      const v = JSON.parse(raw) as { cwd?: string; wsUrl?: string; serverKey?: string };
      return {
        cwd: v.cwd ?? "",
        wsUrl: v.wsUrl ?? "",
      };
    }
    // One-time migration: drop legacy blob that may have stored serverKey.
    const legacy = localStorage.getItem("grok-build-web.connect");
    if (legacy) {
      localStorage.removeItem("grok-build-web.connect");
      try {
        const v = JSON.parse(legacy) as { cwd?: string; wsUrl?: string };
        return { cwd: v.cwd ?? "", wsUrl: v.wsUrl ?? "" };
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return { cwd: "", wsUrl: "" };
}

function savePrefs(cwd: string, wsUrl: string): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ cwd, wsUrl }));
  } catch {
    /* ignore quota / private mode */
  }
}

function loadStoredSession(): { sessionId: string; cwd: string } | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { sessionId?: string; cwd?: string };
    if (v.sessionId && v.cwd) return { sessionId: v.sessionId, cwd: v.cwd };
  } catch {
    /* ignore */
  }
  return null;
}

function saveStoredSession(sessionId: string, cwd: string): void {
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify({ sessionId, cwd }));
  } catch {
    /* ignore */
  }
}

function clearStoredSession(): void {
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    /* ignore */
  }
}

function textFromContent(content: ContentBlock | undefined): string {
  if (!content) return "";
  if (content.type === "text" && typeof content.text === "string") {
    return content.text;
  }
  if (typeof (content as { text?: unknown }).text === "string") {
    return (content as { text: string }).text;
  }
  return "";
}

function uid(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export default function App() {
  const prefs = useMemo(() => loadPrefs(), []);
  /** Serve secret stays in React state only — never localStorage. */
  const [serverKey, setServerKey] = useState("");
  const [cwd, setCwd] = useState(prefs.cwd);
  const [wsUrl, setWsUrl] = useState(prefs.wsUrl);
  const [state, setState] = useState<ConnectionState>("disconnected");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [promptQueue, setPromptQueue] = useState<InteractivePrompt[]>([]);
  const [reconnecting, setReconnecting] = useState(false);

  const clientRef = useRef<AcpClient | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const agentStreamIdRef = useRef<string | null>(null);
  const thoughtStreamIdRef = useRef<string | null>(null);
  /**
   * When true, local UI already showed the user prompt; ignore host
   * `user_message_chunk` echoes to avoid double rows (full mapping is PR7).
   */
  const skipUserEchoRef = useRef(false);
  /** Suppress auto-reconnect after explicit Disconnect. */
  const intentionalDisconnectRef = useRef(false);
  const reconnectInFlightRef = useRef(false);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const cwdRef = useRef(cwd);
  const serverKeyRef = useRef(serverKey);
  const wsUrlRef = useRef(wsUrl);

  // Latest reconnect scheduler (avoid stale closures in WS close handlers).
  const onUnexpectedCloseRef = useRef<() => void>(() => {});

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);
  useEffect(() => {
    cwdRef.current = cwd;
  }, [cwd]);
  useEffect(() => {
    serverKeyRef.current = serverKey;
  }, [serverKey]);
  useEffect(() => {
    wsUrlRef.current = wsUrl;
  }, [wsUrl]);

  const pushMsg = useCallback((msg: Omit<ChatMessage, "id"> & { id?: string }) => {
    const full: ChatMessage = { id: msg.id ?? uid(), ...msg };
    setMessages((prev) => [...prev, full]);
    return full.id;
  }, []);

  const appendTo = useCallback((id: string, chunk: string) => {
    setMessages((prev) =>
      prev.map((m) => (m.id === id ? { ...m, text: m.text + chunk } : m)),
    );
  }, []);

  const clearInteractiveQueue = useCallback(() => {
    setPromptQueue([]);
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, promptQueue]);

  useEffect(() => {
    return () => {
      intentionalDisconnectRef.current = true;
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      clientRef.current?.disconnect();
    };
  }, []);

  const wireClient = useCallback(
    (client: AcpClient) => {
      client.on("state", setState);
      client.on("error", (err) => setError(err.message));

      client.on("sessionUpdate", (params: SessionNotificationParams) => {
        const update = params.update;
        const kind = update.sessionUpdate;

        if (
          kind === "agent_message_chunk" ||
          kind === "agent_thought_chunk" ||
          kind === "user_message_chunk"
        ) {
          const content = (update as { content?: ContentBlock }).content;
          const chunk = textFromContent(content);
          if (!chunk) return;

          if (kind === "agent_message_chunk") {
            thoughtStreamIdRef.current = null;
            if (!agentStreamIdRef.current) {
              agentStreamIdRef.current = pushMsg({ role: "agent", text: chunk });
            } else {
              appendTo(agentStreamIdRef.current, chunk);
            }
            return;
          }
          if (kind === "agent_thought_chunk") {
            agentStreamIdRef.current = null;
            if (!thoughtStreamIdRef.current) {
              thoughtStreamIdRef.current = pushMsg({ role: "thought", text: chunk });
            } else {
              appendTo(thoughtStreamIdRef.current, chunk);
            }
            return;
          }
          if (skipUserEchoRef.current) {
            skipUserEchoRef.current = false;
            return;
          }
          pushMsg({ role: "user", text: chunk });
          return;
        }

        if (kind === "tool_call" || kind === "tool_call_update") {
          agentStreamIdRef.current = null;
          thoughtStreamIdRef.current = null;
          const title =
            (update as { title?: string }).title ??
            (update as { toolCallId?: string }).toolCallId ??
            "tool";
          const status = (update as { status?: string }).status ?? "";
          pushMsg({
            role: "tool",
            text: `[${kind}] ${title}${status ? ` (${status})` : ""}`,
          });
        }
      });

      client.on("requestPermission", (id, params: RequestPermissionParams) => {
        agentStreamIdRef.current = null;
        const title = permissionToolTitle(params);
        const options = normalizePermissionOptions(params.options);
        const chatMsgId = pushMsg({
          role: "permission",
          text: `Permission required: ${title}`,
        });
        setPromptQueue((q) => [
          ...q,
          { type: "permission", rpcId: id, params, chatMsgId, options },
        ]);
      });

      client.on("folderTrust", (id, params: FolderTrustRequestParams) => {
        agentStreamIdRef.current = null;
        const chatMsgId = pushMsg({
          role: "trust",
          text: `Folder trust: ${params.cwd}`,
        });
        setPromptQueue((q) => [
          ...q,
          { type: "trust", rpcId: id, params, chatMsgId },
        ]);
      });

      client.on("serverRequest", (req) => {
        if (req.id !== undefined) {
          client.respondError(
            req.id,
            -32601,
            `Method not implemented by grok-build-web MVP: ${req.method}`,
          );
        }
        pushMsg({
          role: "system",
          text: `Unhandled server request: ${req.method}`,
        });
      });

      client.on("close", (info) => {
        if (info.intentional || intentionalDisconnectRef.current) return;
        // Unexpected drop: clear local pending UI (server re-drains after init).
        clearInteractiveQueue();
        setStreaming(false);
        setBusy(false);
        onUnexpectedCloseRef.current();
      });
    },
    [appendTo, clearInteractiveQueue, pushMsg],
  );

  const establishSession = useCallback(
    async (client: AcpClient, mode: "new" | "resume") => {
      const workCwd = cwdRef.current.trim() || "/tmp";
      const knownId = sessionIdRef.current;

      if (mode === "resume" && knownId) {
        try {
          await client.loadSession({
            sessionId: knownId,
            cwd: workCwd,
            mcpServers: [],
          });
          setSessionId(knownId);
          client.sessionId = knownId;
          saveStoredSession(knownId, workCwd);
          pushMsg({
            role: "system",
            text: `Resumed session ${knownId} (cwd=${workCwd}). Ready for drained permission/trust RPCs.`,
          });
          return;
        } catch (e) {
          pushMsg({
            role: "system",
            text: `session/load failed (${e instanceof Error ? e.message : String(e)}); creating new session…`,
          });
        }
      }

      const sess = await client.newSession({ cwd: workCwd, mcpServers: [] });
      setSessionId(sess.sessionId);
      sessionIdRef.current = sess.sessionId;
      saveStoredSession(sess.sessionId, workCwd);
      pushMsg({
        role: "system",
        text: `Session ${sess.sessionId} ready (cwd=${workCwd}).`,
      });
    },
    [pushMsg],
  );

  const connectInternal = useCallback(
    async (mode: "new" | "resume") => {
      const key = serverKeyRef.current.trim();
      if (!key) throw new Error("Server secret required");

      savePrefs(cwdRef.current, wsUrlRef.current);

      // Tear down previous client: its disconnect() is intentional so close
      // handlers do not schedule another reconnect loop.
      const prev = clientRef.current;
      if (prev) {
        prev.disconnect();
      }

      const client = new AcpClient();
      clientRef.current = client;
      wireClient(client);

      await client.connect({
        serverKey: key,
        url: wsUrlRef.current.trim() || undefined,
      });

      // Host may drain queued RequestPermission / folder_trust right after
      // initialize (PR6a). Handlers are already wired above.
      await establishSession(client, mode);
    },
    [establishSession, wireClient],
  );

  const scheduleReconnect = useCallback(() => {
    if (intentionalDisconnectRef.current) return;
    if (!serverKeyRef.current.trim()) return;
    if (reconnectInFlightRef.current) return;
    if (reconnectTimerRef.current) return;

    const attempt = reconnectAttemptRef.current;
    const delay = Math.min(
      RECONNECT_MAX_MS,
      RECONNECT_BASE_MS * Math.pow(2, Math.min(attempt, 4)),
    );
    setReconnecting(true);
    pushMsg({
      role: "system",
      text: `Connection lost — reconnecting in ${Math.round(delay / 100) / 10}s…`,
    });

    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null;
      void (async () => {
        if (intentionalDisconnectRef.current) {
          setReconnecting(false);
          return;
        }
        reconnectInFlightRef.current = true;
        reconnectAttemptRef.current += 1;
        try {
          if (!sessionIdRef.current) {
            const stored = loadStoredSession();
            if (stored) {
              sessionIdRef.current = stored.sessionId;
              if (!cwdRef.current.trim()) {
                setCwd(stored.cwd);
                cwdRef.current = stored.cwd;
              }
            }
          }
          await connectInternal("resume");
          reconnectAttemptRef.current = 0;
          setReconnecting(false);
          setError(null);
          pushMsg({ role: "system", text: "Reconnected." });
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
          setReconnecting(false);
          reconnectInFlightRef.current = false;
          scheduleReconnect();
          return;
        } finally {
          reconnectInFlightRef.current = false;
        }
      })();
    }, delay);
  }, [connectInternal, pushMsg]);

  onUnexpectedCloseRef.current = scheduleReconnect;

  const handleConnect = async () => {
    setError(null);
    setBusy(true);
    intentionalDisconnectRef.current = false;
    reconnectAttemptRef.current = 0;
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    try {
      // Fresh connect always creates a new session.
      sessionIdRef.current = null;
      await connectInternal("new");
      pushMsg({
        role: "system",
        text: `Connected as ${CLIENT_IDENTIFIER}.`,
      });
      setReconnecting(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSessionId(null);
      sessionIdRef.current = null;
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = () => {
    intentionalDisconnectRef.current = true;
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    setReconnecting(false);
    clearInteractiveQueue();
    clientRef.current?.disconnect();
    clientRef.current = null;
    setSessionId(null);
    sessionIdRef.current = null;
    clearStoredSession();
    agentStreamIdRef.current = null;
    thoughtStreamIdRef.current = null;
    pushMsg({ role: "system", text: "Disconnected." });
  };

  const handleSend = async () => {
    const text = prompt.trim();
    if (!text || !clientRef.current || !sessionId) return;
    setPrompt("");
    setError(null);
    agentStreamIdRef.current = null;
    thoughtStreamIdRef.current = null;
    skipUserEchoRef.current = true;
    pushMsg({ role: "user", text });
    setStreaming(true);
    setBusy(true);
    try {
      const result = await clientRef.current.prompt(text);
      agentStreamIdRef.current = null;
      thoughtStreamIdRef.current = null;
      if (result.stopReason) {
        pushMsg({
          role: "system",
          text: `Turn complete (${result.stopReason}).`,
        });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      pushMsg({
        role: "system",
        text: `Prompt failed: ${e instanceof Error ? e.message : String(e)}`,
      });
    } finally {
      setStreaming(false);
      setBusy(false);
    }
  };

  const handleCancel = () => {
    clientRef.current?.cancel();
    pushMsg({ role: "system", text: "Cancel sent (session/cancel)." });
  };

  const resolvePermission = (optionId: string) => {
    const active = promptQueue[0];
    if (!active || active.type !== "permission" || !clientRef.current) return;
    clientRef.current.selectPermission(active.rpcId, optionId);
    setMessages((prev) =>
      prev.map((m) =>
        m.id === active.chatMsgId
          ? {
              ...m,
              resolved: true,
              text: `${m.text}\n→ selected ${optionId}`,
            }
          : m,
      ),
    );
    setPromptQueue((q) => q.slice(1));
  };

  const resolveTrust = (outcome: "trust" | "reject") => {
    const active = promptQueue[0];
    if (!active || active.type !== "trust" || !clientRef.current) return;
    clientRef.current.respondFolderTrust(active.rpcId, outcome);
    setMessages((prev) =>
      prev.map((m) =>
        m.id === active.chatMsgId
          ? { ...m, resolved: true, text: `${m.text}\n→ ${outcome}` }
          : m,
      ),
    );
    setPromptQueue((q) => q.slice(1));
  };

  const connected = state === "ready" || state === "initialized" || state === "open";
  const canChat = Boolean(sessionId) && state === "ready";
  const activePrompt = promptQueue[0] ?? null;
  const queueDepth = promptQueue.length;

  return (
    <div className="app">
      <header className="header">
        <div>
          <h1>Grok Build Web</h1>
          <div className="meta">
            clientIdentifier=<code>{CLIENT_IDENTIFIER}</code>
          </div>
        </div>
        <span
          className="status-pill"
          data-ok={connected ? "true" : "false"}
          data-reconnect={reconnecting ? "true" : "false"}
        >
          {reconnecting ? "reconnecting" : state}
          {sessionId ? ` · ${sessionId.slice(0, 8)}…` : ""}
        </span>
      </header>

      <section className="panel">
        <h2>Connect</h2>
        <div className="form-grid">
          <div className="field">
            <label htmlFor="secret">Server secret (GROK_AGENT_SECRET)</label>
            <input
              id="secret"
              type="password"
              autoComplete="off"
              value={serverKey}
              onChange={(e) => setServerKey(e.target.value)}
              placeholder="serve secret"
            />
          </div>
          <div className="field">
            <label htmlFor="cwd">Session cwd (absolute path on host)</label>
            <input
              id="cwd"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              placeholder="/home/you/project"
            />
          </div>
          <div className="field">
            <label htmlFor="ws">
              WebSocket URL (optional; default same-origin <code>/ws</code>)
            </label>
            <input
              id="ws"
              value={wsUrl}
              onChange={(e) => setWsUrl(e.target.value)}
              placeholder="ws://127.0.0.1:2419/ws"
            />
          </div>
          <div className="row">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || !serverKey.trim() || connected || reconnecting}
              onClick={() => void handleConnect()}
            >
              Connect &amp; new session
            </button>
            <button
              type="button"
              className="btn"
              disabled={!connected && !reconnecting}
              onClick={handleDisconnect}
            >
              Disconnect
            </button>
          </div>
          <p className="hint">
            Auth uses <code>?server-key=</code> (browsers cannot set WS
            Authorization headers). Serve secret is kept in memory only — cwd /
            WS URL prefs may be saved locally. On unexpected WS drop the SPA
            re-initializes and <code>session/load</code>s the active session so
            PR6a can drain pending permission / folder-trust RPCs. Host:{" "}
            <code>grok web</code> or <code>agent serve --ui</code>.
          </p>
        </div>
        {error ? <div className="error-banner">{error}</div> : null}
      </section>

      <section className="chat">
        <div className="messages">
          {messages.length === 0 ? (
            <p className="empty">
              Connect with the host serve secret, then chat. Text updates stream
              via <code>session/update</code>. Permission and folder-trust
              prompts open as a bottom sheet.
            </p>
          ) : (
            messages.map((m) => (
              <div key={m.id} className={`msg ${m.role}`}>
                <div className="role">{m.role}</div>
                <div className="body">{m.text}</div>
              </div>
            ))
          )}
          <div ref={messagesEndRef} />
        </div>
        <div className="composer">
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={canChat ? "Message the agent…" : "Connect first…"}
            disabled={!canChat || busy}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
          />
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canChat || busy || !prompt.trim()}
            onClick={() => void handleSend()}
          >
            Send
          </button>
          <button
            type="button"
            className="btn"
            disabled={!canChat || !streaming}
            onClick={handleCancel}
            title="session/cancel"
          >
            Stop
          </button>
        </div>
      </section>

      {activePrompt ? (
        <div className="sheet-backdrop" role="presentation">
          <div
            className="sheet"
            role="dialog"
            aria-modal="true"
            aria-labelledby="sheet-title"
          >
            <div className="sheet-handle" aria-hidden="true" />
            {queueDepth > 1 ? (
              <div className="sheet-queue">{queueDepth} pending prompts</div>
            ) : null}

            {activePrompt.type === "permission" ? (
              <>
                <h2 id="sheet-title" className="sheet-title">
                  Permission required
                </h2>
                <p className="sheet-lead">
                  {permissionToolTitle(activePrompt.params)}
                </p>
                {activePrompt.params.toolCall?.kind ? (
                  <p className="sheet-meta">
                    kind:{" "}
                    <code>{String(activePrompt.params.toolCall.kind)}</code>
                  </p>
                ) : null}
                <div className="sheet-actions">
                  {activePrompt.options.length === 0 ? (
                    <p className="sheet-empty-opts">
                      Host sent no options — cannot decide.
                    </p>
                  ) : (
                    activePrompt.options.map((opt) => (
                      <button
                        key={opt.optionId}
                        type="button"
                        className={optionButtonClass(opt.kind)}
                        data-option-id={opt.optionId}
                        data-option-kind={opt.kind}
                        onClick={() => resolvePermission(opt.optionId)}
                      >
                        {optionLabel(opt)}
                      </button>
                    ))
                  )}
                </div>
              </>
            ) : (
              <>
                <h2 id="sheet-title" className="sheet-title">
                  Trust this folder?
                </h2>
                <dl className="trust-fields">
                  <div>
                    <dt>cwd</dt>
                    <dd>
                      <code>{activePrompt.params.cwd}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>workspace</dt>
                    <dd>
                      <code>{activePrompt.params.workspace}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>configKinds</dt>
                    <dd>
                      {(activePrompt.params.configKinds ?? []).length > 0 ? (
                        <ul className="chip-list">
                          {(activePrompt.params.configKinds ?? []).map((k) => (
                            <li key={k} className="chip">
                              {k}
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </dd>
                  </div>
                </dl>
                <div className="sheet-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => resolveTrust("trust")}
                  >
                    Trust
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    onClick={() => resolveTrust("reject")}
                  >
                    Don&apos;t trust
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
