import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AcpClient, type ConnectionState } from "./acp/client";
import { CLIENT_IDENTIFIER } from "./acp/identity";
import type {
  ContentBlock,
  FolderTrustRequestParams,
  JsonRpcId,
  PermissionOption,
  RequestPermissionParams,
  SessionNotificationParams,
} from "./acp/types";
import "./App.css";

type MsgRole = "user" | "agent" | "thought" | "tool" | "system" | "permission" | "trust";

interface ChatMessage {
  id: string;
  role: MsgRole;
  text: string;
  /** Pending interactive RPC (permission / folder trust). */
  pendingId?: JsonRpcId;
  options?: PermissionOption[];
  trustParams?: FolderTrustRequestParams;
  resolved?: boolean;
}

/** Persist non-secret connect prefs only (never the serve secret). */
const PREFS_KEY = "grok-build-web.connect.prefs";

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

  const clientRef = useRef<AcpClient | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  /** Track open agent message for chunk append. */
  const agentStreamIdRef = useRef<string | null>(null);
  const thoughtStreamIdRef = useRef<string | null>(null);
  /**
   * When true, local UI already showed the user prompt; ignore host
   * `user_message_chunk` echoes to avoid double rows (full mapping is PR7).
   */
  const skipUserEchoRef = useRef(false);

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

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  useEffect(() => {
    return () => {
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
          // user_message_chunk — host echo of our prompt; skip if we already rendered it.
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
        const title = params.toolCall?.title ?? params.toolCall?.toolCallId ?? "tool";
        pushMsg({
          role: "permission",
          text: `Permission required: ${title}`,
          pendingId: id,
          options: params.options ?? [],
        });
      });

      client.on("folderTrust", (id, params: FolderTrustRequestParams) => {
        agentStreamIdRef.current = null;
        pushMsg({
          role: "trust",
          text: `Trust workspace?\ncwd: ${params.cwd}\nworkspace: ${params.workspace}`,
          pendingId: id,
          trustParams: params,
        });
      });

      client.on("serverRequest", (req) => {
        // MVP: auto-cancel unknown reverse-RPCs so the agent is not left hanging.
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
    },
    [appendTo, pushMsg],
  );

  const handleConnect = async () => {
    setError(null);
    setBusy(true);
    try {
      // Never persist the serve secret; only non-secret prefs.
      savePrefs(cwd, wsUrl);

      const client = new AcpClient();
      clientRef.current?.disconnect();
      clientRef.current = client;
      wireClient(client);

      await client.connect({
        serverKey,
        url: wsUrl.trim() || undefined,
      });

      pushMsg({
        role: "system",
        text: `Connected as ${CLIENT_IDENTIFIER}. Creating session…`,
      });

      const workCwd = cwd.trim() || "/tmp";
      const sess = await client.newSession({ cwd: workCwd, mcpServers: [] });
      setSessionId(sess.sessionId);
      pushMsg({
        role: "system",
        text: `Session ${sess.sessionId} ready (cwd=${workCwd}).`,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSessionId(null);
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = () => {
    clientRef.current?.disconnect();
    clientRef.current = null;
    setSessionId(null);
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
    pushMsg({ role: "system", text: "Cancel sent." });
  };

  const resolvePermission = (msgId: string, pendingId: JsonRpcId, optionId: string) => {
    clientRef.current?.selectPermission(pendingId, optionId);
    setMessages((prev) =>
      prev.map((m) =>
        m.id === msgId
          ? { ...m, resolved: true, text: `${m.text}\n→ selected ${optionId}` }
          : m,
      ),
    );
  };

  const resolveTrust = (msgId: string, pendingId: JsonRpcId, outcome: "trust" | "reject") => {
    clientRef.current?.respondFolderTrust(pendingId, outcome);
    setMessages((prev) =>
      prev.map((m) =>
        m.id === msgId
          ? { ...m, resolved: true, text: `${m.text}\n→ ${outcome}` }
          : m,
      ),
    );
  };

  const connected = state === "ready" || state === "initialized" || state === "open";
  const canChat = Boolean(sessionId) && state === "ready";

  return (
    <div className="app">
      <header className="header">
        <div>
          <h1>Grok Build Web</h1>
          <div className="meta">
            clientIdentifier=<code>{CLIENT_IDENTIFIER}</code>
          </div>
        </div>
        <span className="status-pill" data-ok={connected ? "true" : "false"}>
          {state}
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
              disabled={busy || !serverKey.trim() || connected}
              onClick={() => void handleConnect()}
            >
              Connect &amp; new session
            </button>
            <button
              type="button"
              className="btn"
              disabled={!connected}
              onClick={handleDisconnect}
            >
              Disconnect
            </button>
          </div>
          <p className="hint">
            Auth uses <code>?server-key=</code> (browsers cannot set WS
            Authorization headers). Serve secret is kept in memory only — cwd /
            WS URL prefs may be saved locally. Host: <code>grok web</code> or{" "}
            <code>agent serve --ui</code>. Dev proxy: Vite →{" "}
            <code>127.0.0.1:2419</code>.
          </p>
        </div>
        {error ? <div className="error-banner">{error}</div> : null}
      </section>

      <section className="chat">
        <div className="messages">
          {messages.length === 0 ? (
            <p className="empty">
              Connect with the host serve secret, then chat. Text updates stream
              via <code>session/update</code>.
            </p>
          ) : (
            messages.map((m) => (
              <div key={m.id} className={`msg ${m.role}`}>
                <div className="role">{m.role}</div>
                <div className="body">{m.text}</div>
                {m.role === "permission" && m.pendingId !== undefined && !m.resolved ? (
                  <div className="actions">
                    {(m.options ?? []).map((opt) => (
                      <button
                        key={opt.optionId}
                        type="button"
                        className="btn btn-primary"
                        onClick={() =>
                          resolvePermission(m.id, m.pendingId!, opt.optionId)
                        }
                      >
                        {opt.name}
                      </button>
                    ))}
                  </div>
                ) : null}
                {m.role === "trust" && m.pendingId !== undefined && !m.resolved ? (
                  <div className="actions">
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => resolveTrust(m.id, m.pendingId!, "trust")}
                    >
                      Trust
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => resolveTrust(m.id, m.pendingId!, "reject")}
                    >
                      Don&apos;t trust
                    </button>
                  </div>
                ) : null}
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
          >
            Stop
          </button>
        </div>
      </section>
    </div>
  );
}
