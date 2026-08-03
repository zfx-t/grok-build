import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AcpClient, type ConnectionState } from "./acp/client";
import { CLIENT_IDENTIFIER } from "./acp/identity";
import {
  normalizePermissionOptions,
  optionButtonClass,
  optionLabel,
  permissionToolTitle,
} from "./acp/permissionOptions";
import { logoutTicket, pairWithSecret } from "./acp/pair";
import {
  fetchRestSessions,
  sessionActivityAtOf,
  sessionCwdOf,
  sessionIdOf,
  sessionMessageCountOf,
  sessionTitleOf,
  sortSessionsByActivity,
  type SessionListSource,
  type SessionSummary,
} from "./acp/sessionList";
import {
  applySessionUpdate,
  breakTextStreams,
  createStreamCursor,
  emptySessionChanges,
  endAllThoughtStreaming,
  mergeSessionChanges,
  pushLocal,
  uid,
  type SessionChangesMap,
  type StreamCursor,
  type TextRoleItem,
  type TranscriptItem,
} from "./acp/sessionUpdate";
import type {
  FolderTrustRequestParams,
  JsonRpcId,
  PermissionOption,
  RequestPermissionParams,
  SessionNotificationParams,
} from "./acp/types";
import { Transcript } from "./components/Transcript";
import "./App.css";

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

function formatActivity(iso: string | null): string {
  if (!iso) return "—";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
    return d.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso.slice(0, 16);
  }
}

/** Fold ConnectionState (+ reconnecting) into StatusBar visual labels. */
function visualConnection(
  state: ConnectionState,
  reconnecting: boolean,
): "disconnected" | "connecting" | "ready" | "reconnecting" | "error" {
  if (reconnecting) return "reconnecting";
  if (state === "error") return "error";
  if (state === "ready") return "ready";
  if (state === "disconnected") return "disconnected";
  // connecting | open | initialized
  return "connecting";
}

function visualConnectionLabel(
  visual: ReturnType<typeof visualConnection>,
  state: ConnectionState,
): string {
  if (visual === "reconnecting") return "reconnecting";
  if (visual === "connecting") {
    if (state === "open" || state === "initialized") return "handshaking";
    return "connecting";
  }
  return visual;
}

/** Short path for StatusBar cwd chip (last 1–2 segments). */
function shortCwd(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "—";
  const parts = trimmed.replace(/\/+$/, "").split("/").filter(Boolean);
  if (parts.length === 0) return trimmed;
  if (parts.length === 1) return `/${parts[0]}`;
  return `…/${parts.slice(-2).join("/")}`;
}

function preferDesktopChangesOpen(): boolean {
  if (typeof window === "undefined") return true;
  return window.matchMedia("(min-width: 1280px)").matches;
}

export default function App() {
  const prefs = useMemo(() => loadPrefs(), []);
  /**
   * Master secret for pair only — never localStorage. Cleared after successful pair.
   * Advanced path: still usable for direct connect without ticket.
   */
  const [serverKey, setServerKey] = useState("");
  /** Short-lived pair ticket (memory only) — preferred WS/REST credential. */
  const [ticket, setTicket] = useState<string | null>(null);
  const [cwd, setCwd] = useState(prefs.cwd);
  const [wsUrl, setWsUrl] = useState(prefs.wsUrl);
  const [state, setState] = useState<ConnectionState>("disconnected");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [messages, setMessages] = useState<TranscriptItem[]>([]);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [promptQueue, setPromptQueue] = useState<InteractivePrompt[]>([]);
  const [reconnecting, setReconnecting] = useState(false);
  const [pairing, setPairing] = useState(false);

  // Session list (ACP preferred; REST boot fallback)
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [listSource, setListSource] = useState<SessionListSource | null>(null);
  const [listVia, setListVia] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedListId, setSelectedListId] = useState<string | null>(null);

  // Shell chrome (PR-UI-2): rail drawer + Changes column collapse.
  const [railOpen, setRailOpen] = useState(false);
  const [changesOpen, setChangesOpen] = useState(preferDesktopChangesOpen);

  /**
   * P0 session-scoped file changes from tool content `type:diff`
   * (Map<path, FileChange>). Feeds ChangesPanel in PR-UI-4c.
   */
  const [sessionChanges, setSessionChanges] =
    useState<SessionChangesMap>(emptySessionChanges);

  const clientRef = useRef<AcpClient | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  /** visualViewport target — outermost app shell root. */
  const appRef = useRef<HTMLDivElement | null>(null);
  const streamCursorRef = useRef<StreamCursor>(createStreamCursor());
  /** Suppress auto-reconnect after explicit Disconnect. */
  const intentionalDisconnectRef = useRef(false);
  const reconnectInFlightRef = useRef(false);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const cwdRef = useRef(cwd);
  const serverKeyRef = useRef(serverKey);
  const ticketRef = useRef<string | null>(ticket);
  const wsUrlRef = useRef(wsUrl);
  const listAbortRef = useRef<AbortController | null>(null);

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
    ticketRef.current = ticket;
  }, [ticket]);
  useEffect(() => {
    wsUrlRef.current = wsUrl;
  }, [wsUrl]);

  /**
   * Keep shell height aligned with visualViewport (mobile browser chrome).
   * Bound to outermost `.app-shell` via appRef — do not move off the shell root.
   */
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const sync = () => {
      const el = appRef.current;
      if (!el) return;
      el.style.height = `${vv.height}px`;
      // Offset when the visual viewport shifts (soft keyboard).
      el.style.transform =
        vv.offsetTop > 0 ? `translateY(${vv.offsetTop}px)` : "";
    };
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
    };
  }, []);

  const pushMsg = useCallback(
    (msg: Omit<TextRoleItem, "id"> & { id?: string }) => {
      const id = msg.id ?? uid();
      setMessages((prev) => pushLocal(prev, { ...msg, id }).items);
      return id;
    },
    [],
  );

  const clearInteractiveQueue = useCallback(() => {
    setPromptQueue([]);
  }, []);

  const resetTranscript = useCallback(() => {
    streamCursorRef.current = createStreamCursor();
    setMessages([]);
    setSessionChanges(emptySessionChanges());
    clearInteractiveQueue();
  }, [clearInteractiveQueue]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, promptQueue]);

  useEffect(() => {
    return () => {
      intentionalDisconnectRef.current = true;
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      listAbortRef.current?.abort();
      clientRef.current?.disconnect();
    };
  }, []);

  const wireClient = useCallback(
    (client: AcpClient) => {
      client.on("state", setState);
      client.on("error", (err) => setError(err.message));

      client.on("sessionUpdate", (params: SessionNotificationParams) => {
        setMessages((prev) => {
          const r = applySessionUpdate(
            prev,
            params.update,
            streamCursorRef.current,
          );
          if (r.diffs && r.diffs.length > 0) {
            const toolCallId =
              params.update &&
              typeof params.update === "object" &&
              typeof (params.update as { toolCallId?: unknown }).toolCallId ===
                "string"
                ? (params.update as { toolCallId: string }).toolCallId
                : undefined;
            setSessionChanges((sc) =>
              mergeSessionChanges(sc, r.diffs!, toolCallId),
            );
          }
          return r.items;
        });
      });

      client.on("requestPermission", (id, params: RequestPermissionParams) => {
        breakTextStreams(streamCursorRef.current);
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
        breakTextStreams(streamCursorRef.current);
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
    [clearInteractiveQueue, pushMsg],
  );

  /** Active credential: ticket preferred, else master secret (advanced). */
  const authCredential = useCallback((): {
    value: string;
    isTicket: boolean;
  } | null => {
    const t = ticketRef.current?.trim();
    if (t) return { value: t, isTicket: true };
    const k = serverKeyRef.current.trim();
    if (k) return { value: k, isTicket: false };
    return null;
  }, []);

  /** Refresh session list — ACP when ready, else REST boot. */
  const refreshSessionList = useCallback(
    async (prefer: "acp" | "rest" | "auto" = "auto") => {
      const cred = authCredential();
      if (!cred) {
        setListError("Pair with server secret (or enter secret) to list sessions");
        return;
      }

      listAbortRef.current?.abort();
      const ac = new AbortController();
      listAbortRef.current = ac;
      setListLoading(true);
      setListError(null);

      const workCwd = cwdRef.current.trim();
      const client = clientRef.current;
      const acpReady =
        client !== null &&
        (client.getState() === "ready" ||
          client.getState() === "initialized" ||
          client.getState() === "open");

      try {
        if (prefer !== "rest" && acpReady && client) {
          try {
            const result = await client.listSessions({
              cwd: workCwd || undefined,
              limit: 50,
            });
            if (ac.signal.aborted) return;
            setSessions(result.sessions);
            setListSource(result.source);
            setListVia(result.via);
            return;
          } catch (e) {
            // Fall through to REST if ACP list fails while connected.
            if (prefer === "acp") throw e;
            pushMsg({
              role: "system",
              text: `ACP session list failed (${e instanceof Error ? e.message : String(e)}); trying REST…`,
            });
          }
        }

        const result = await fetchRestSessions({
          credential: cred.value,
          isTicket: cred.isTicket,
          cwd: workCwd || undefined,
          signal: ac.signal,
        });
        if (ac.signal.aborted) return;
        setSessions(sortSessionsByActivity(result.sessions));
        setListSource(result.source);
        setListVia(result.via);
      } catch (e) {
        if (ac.signal.aborted) return;
        setListError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!ac.signal.aborted) setListLoading(false);
      }
    },
    [authCredential, pushMsg],
  );

  const establishSession = useCallback(
    async (
      client: AcpClient,
      mode: "new" | "resume" | "none",
      opts?: { clearTranscript?: boolean },
    ) => {
      const workCwd = cwdRef.current.trim() || "/tmp";
      const knownId = sessionIdRef.current;

      if (mode === "none") {
        setSessionId(null);
        client.sessionId = null;
        return;
      }

      if (mode === "resume" && knownId) {
        // session/load replays transcript as session/update — start clean.
        if (opts?.clearTranscript !== false) {
          resetTranscript();
        }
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
            text: `Resumed session ${knownId} (cwd=${workCwd}) via session/load. Transcript replayed.`,
          });
          return;
        } catch (e) {
          pushMsg({
            role: "system",
            text: `session/load failed (${e instanceof Error ? e.message : String(e)}); creating new session…`,
          });
          // Keep the failure line; do not wipe again before session/new.
        }
      } else if (opts?.clearTranscript !== false) {
        resetTranscript();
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
    [pushMsg, resetTranscript],
  );

  const connectInternal = useCallback(
    async (mode: "new" | "resume" | "none") => {
      const t = ticketRef.current?.trim();
      const key = serverKeyRef.current.trim();
      if (!t && !key) throw new Error("Pair first (or enter server secret)");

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
        ticket: t || undefined,
        serverKey: t ? undefined : key || undefined,
        url: wsUrlRef.current.trim() || undefined,
      });

      // Host may drain queued RequestPermission / folder_trust right after
      // initialize (PR6a). Handlers are already wired above.
      await establishSession(client, mode, {
        // Reconnect resume: clear so load replay is not doubled.
        clearTranscript: mode === "resume" || mode === "new",
      });
    },
    [establishSession, wireClient],
  );

  const scheduleReconnect = useCallback(() => {
    if (intentionalDisconnectRef.current) return;
    if (!ticketRef.current?.trim() && !serverKeyRef.current.trim()) return;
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
          await connectInternal(
            sessionIdRef.current ? "resume" : "none",
          );
          reconnectAttemptRef.current = 0;
          setReconnecting(false);
          setError(null);
          pushMsg({ role: "system", text: "Reconnected." });
          void refreshSessionList("acp");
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
  }, [connectInternal, pushMsg, refreshSessionList]);

  onUnexpectedCloseRef.current = scheduleReconnect;

  /** Paste master secret once → short-lived ticket (HttpOnly cookie + memory). */
  const handlePair = async () => {
    const secret = serverKey.trim();
    if (!secret) {
      setError("Enter the serve secret to pair");
      return;
    }
    setError(null);
    setPairing(true);
    try {
      const result = await pairWithSecret({ secret });
      setTicket(result.ticket);
      ticketRef.current = result.ticket;
      // Drop master secret from the input after successful pair.
      setServerKey("");
      serverKeyRef.current = "";
      pushMsg({
        role: "system",
        text: `Paired — ticket valid ~${result.expiresIn}s. Connect without pasting the master secret again.`,
      });
      void refreshSessionList("rest");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPairing(false);
    }
  };

  const handleUnpair = async () => {
    intentionalDisconnectRef.current = true;
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    setReconnecting(false);
    clientRef.current?.disconnect();
    clientRef.current = null;
    setSessionId(null);
    sessionIdRef.current = null;
    clearStoredSession();
    const t = ticketRef.current;
    setTicket(null);
    ticketRef.current = null;
    await logoutTicket({ ticket: t ?? undefined });
    pushMsg({ role: "system", text: "Unpaired — ticket revoked." });
  };

  /** Connect WS without creating a session (list / resume first). */
  const handleConnectOnly = async () => {
    setError(null);
    setBusy(true);
    intentionalDisconnectRef.current = false;
    reconnectAttemptRef.current = 0;
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    try {
      sessionIdRef.current = null;
      await connectInternal("none");
      pushMsg({
        role: "system",
        text: `Connected as ${CLIENT_IDENTIFIER}. Pick a session to resume or start a new one.`,
      });
      setReconnecting(false);
      void refreshSessionList("acp");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSessionId(null);
      sessionIdRef.current = null;
    } finally {
      setBusy(false);
    }
  };

  const handleConnectNew = async () => {
    setError(null);
    setBusy(true);
    intentionalDisconnectRef.current = false;
    reconnectAttemptRef.current = 0;
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    try {
      sessionIdRef.current = null;
      await connectInternal("new");
      pushMsg({
        role: "system",
        text: `Connected as ${CLIENT_IDENTIFIER}.`,
      });
      setReconnecting(false);
      void refreshSessionList("acp");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSessionId(null);
      sessionIdRef.current = null;
    } finally {
      setBusy(false);
    }
  };

  const handleNewSession = async () => {
    const client = clientRef.current;
    if (!client || client.getState() !== "ready") {
      await handleConnectNew();
      return;
    }
    setError(null);
    setBusy(true);
    try {
      sessionIdRef.current = null;
      await establishSession(client, "new");
      void refreshSessionList("acp");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleResume = async (row?: SessionSummary | null) => {
    const target =
      row ?? sessions.find((s) => sessionIdOf(s) === selectedListId) ?? null;
    if (!target) {
      setError("Select a session from the list to resume");
      return;
    }
    const id = sessionIdOf(target);
    const workCwd = sessionCwdOf(target) || cwdRef.current.trim() || "/tmp";
    if (!id) {
      setError("Selected row has no info.id");
      return;
    }

    setError(null);
    setBusy(true);
    intentionalDisconnectRef.current = false;
    try {
      setCwd(workCwd);
      cwdRef.current = workCwd;
      sessionIdRef.current = id;
      setSelectedListId(id);
      savePrefs(workCwd, wsUrlRef.current);

      const client = clientRef.current;
      if (!client || client.getState() !== "ready") {
        await connectInternal("resume");
      } else {
        await establishSession(client, "resume");
      }
      setReconnecting(false);
      void refreshSessionList("acp");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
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
    streamCursorRef.current = createStreamCursor();
    pushMsg({ role: "system", text: "Disconnected." });
  };

  const handleSend = async () => {
    const text = prompt.trim();
    if (!text || !clientRef.current || !sessionId) return;
    setPrompt("");
    setError(null);
    breakTextStreams(streamCursorRef.current);
    streamCursorRef.current.skipUserEcho = true;
    pushMsg({ role: "user", text });
    setStreaming(true);
    setBusy(true);
    try {
      const result = await clientRef.current.prompt(text);
      breakTextStreams(streamCursorRef.current);
      setMessages((prev) => endAllThoughtStreaming(prev));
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
      setMessages((prev) => endAllThoughtStreaming(prev));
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
      prev.map((m) => {
        if (m.id !== active.chatMsgId || m.role !== "permission") return m;
        return {
          ...m,
          resolved: true,
          text: `${m.text}\n→ selected ${optionId}`,
        };
      }),
    );
    setPromptQueue((q) => q.slice(1));
  };

  const resolveTrust = (outcome: "trust" | "reject") => {
    const active = promptQueue[0];
    if (!active || active.type !== "trust" || !clientRef.current) return;
    clientRef.current.respondFolderTrust(active.rpcId, outcome);
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== active.chatMsgId || m.role !== "trust") return m;
        return {
          ...m,
          resolved: true,
          text: `${m.text}\n→ ${outcome}`,
        };
      }),
    );
    setPromptQueue((q) => q.slice(1));
  };

  const connected = state === "ready" || state === "initialized" || state === "open";
  const canChat = Boolean(sessionId) && state === "ready";
  const activePrompt = promptQueue[0] ?? null;
  const queueDepth = promptQueue.length;
  const paired = Boolean(ticket?.trim());
  const hasAuth = paired || Boolean(serverKey.trim());
  const visual = visualConnection(state, reconnecting);
  const statusLabel = visualConnectionLabel(visual, state);
  const cwdShort = shortCwd(cwd);
  const sessionShort = sessionId ? `${sessionId.slice(0, 8)}…` : null;

  const changesSummary = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const c of sessionChanges.values()) {
      added += c.added;
      removed += c.removed;
    }
    return { files: sessionChanges.size, added, removed };
  }, [sessionChanges]);

  const handleOpenChanges = useCallback((path?: string) => {
    setChangesOpen(true);
    // Path selection is owned by ChangesPanel (PR-UI-4c); keep for deep-link later.
    void path;
  }, []);

  /** Empty-state CTAs for MainColumn → Transcript.emptySlot (KD-UI-13). */
  let transcriptEmptySlot: ReactNode;
  if (!hasAuth) {
    transcriptEmptySlot = (
      <div className="empty-cta">
        <p className="empty-cta__title">Pair to get started</p>
        <p className="muted">
          Enter the host serve secret in the sessions rail and pair for a
          short-lived ticket.
        </p>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => setRailOpen(true)}
        >
          Open sessions / Pair
        </button>
      </div>
    );
  } else if (!connected) {
    transcriptEmptySlot = (
      <div className="empty-cta">
        <p className="empty-cta__title">Connect to the host</p>
        <p className="muted">
          Auth is ready. Connect over WebSocket, then start or resume a
          session.
        </p>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || reconnecting}
          onClick={() => void handleConnectOnly()}
        >
          Connect
        </button>
      </div>
    );
  } else if (!sessionId) {
    transcriptEmptySlot = (
      <div className="empty-cta">
        <p className="empty-cta__title">Start or resume a session</p>
        <p className="muted">
          Pick a session from the rail or create a new one in the workspace cwd.
        </p>
        <div className="row empty-cta__row">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || reconnecting}
            onClick={() => void handleNewSession()}
          >
            New session
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => setRailOpen(true)}
          >
            Browse sessions
          </button>
        </div>
      </div>
    );
  } else {
    transcriptEmptySlot = (
      <div className="empty-cta empty-cta--soft">
        <p className="empty-cta__title">Message the agent…</p>
        <p className="muted">Session ready. Type below to begin.</p>
      </div>
    );
  }

  return (
    <div
      className="app-shell"
      ref={appRef}
      data-connection={state}
      data-visual-connection={visual}
      data-paired={paired ? "true" : "false"}
      data-streaming={streaming ? "true" : "false"}
      data-changes={changesOpen ? "on" : "off"}
      data-rail-open={railOpen ? "true" : "false"}
    >
      {/* ── StatusBar (minimal chrome; full mapping in PR-UI-5) ─────────── */}
      <header className="status-bar" role="banner">
        <div className="status-bar__left">
          <button
            type="button"
            className="icon-btn status-bar__rail-toggle"
            aria-label={railOpen ? "Close sessions" : "Open sessions"}
            aria-expanded={railOpen}
            onClick={() => setRailOpen((o) => !o)}
          >
            <span aria-hidden="true">☰</span>
          </button>
          <span className="status-bar__title">Grok Build</span>
        </div>
        <div
          className="status-bar__center"
          role="status"
          aria-live="polite"
          title={state}
        >
          <span
            className="status-dot"
            data-visual={visual}
            aria-hidden="true"
          />
          <span className="status-label">
            {statusLabel}
            {paired ? " · paired" : ""}
            {sessionShort ? ` · ${sessionShort}` : ""}
          </span>
        </div>
        <div className="status-bar__right">
          <span className="status-cwd mono" title={cwd.trim() || undefined}>
            {cwdShort}
          </span>
          <button
            type="button"
            className="icon-btn"
            aria-label={changesOpen ? "Hide changes" : "Show changes"}
            aria-pressed={changesOpen}
            onClick={() => setChangesOpen((o) => !o)}
          >
            Changes
          </button>
          <button
            type="button"
            className="icon-btn status-bar__gear"
            aria-label="Settings"
            title="Settings (coming soon)"
            disabled
          >
            <span aria-hidden="true">⚙</span>
          </button>
        </div>
      </header>

      {/* Global banners — full-width under StatusBar */}
      {error ? (
        <div className="error-banner shell-banner" role="alert">
          {error}
        </div>
      ) : null}
      {reconnecting ? (
        <div className="reconnect-banner shell-banner" aria-live="polite">
          Reconnecting…
        </div>
      ) : null}

      <div className="app-body">
        {railOpen ? (
          <button
            type="button"
            className="rail-backdrop"
            aria-label="Close sessions"
            onClick={() => setRailOpen(false)}
          />
        ) : null}

        {/* Session rail — still in App (full extraction is PR-UI-3) */}
        <aside
          className="session-rail"
          data-open={railOpen ? "true" : "false"}
          aria-label="Sessions"
        >
          <section className="panel pair-panel">
            <h2>Pair</h2>
            <div className="form-grid">
              {paired ? (
                <>
                  <p className="hint pair-ok">
                    Paired with short-lived ticket (memory + HttpOnly cookie).
                    Master secret is not stored. Re-pair when the ticket expires
                    (~5 min).
                  </p>
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={busy || pairing}
                      onClick={() => void handleUnpair()}
                    >
                      Unpair / logout
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div className="field">
                    <label htmlFor="secret">
                      Server secret (paste once — GROK_AGENT_SECRET)
                    </label>
                    <input
                      id="secret"
                      type="password"
                      autoComplete="off"
                      value={serverKey}
                      onChange={(e) => setServerKey(e.target.value)}
                      placeholder="serve secret"
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handlePair();
                        }
                      }}
                    />
                  </div>
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={pairing || busy || !serverKey.trim()}
                      onClick={() => void handlePair()}
                    >
                      {pairing ? "Pairing…" : "Pair"}
                    </button>
                  </div>
                  <p className="hint">
                    Exchanges the master secret for a short-lived ticket via{" "}
                    <code>POST /api/pair</code> (Set-Cookie HttpOnly). SPA uses{" "}
                    <code>?ticket=</code> on WebSocket; automation may still use{" "}
                    <code>?server-key=</code> (KD21). Secret never goes to
                    localStorage.
                  </p>
                </>
              )}
            </div>
          </section>

          <section className="panel connect-panel">
            <h2>Connect</h2>
            <div className="form-grid">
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
                  disabled={busy || !hasAuth || connected || reconnecting}
                  onClick={() => void handleConnectOnly()}
                >
                  Connect
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy || !hasAuth || reconnecting}
                  onClick={() => void handleConnectNew()}
                  title="Connect (if needed) and session/new"
                >
                  New session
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
                Prefer <strong>Pair</strong> then Connect (ticket auth).
                Advanced: paste secret and Connect without pairing still works
                via master secret. Session list prefers ACP after connect; REST
                is boot fallback. Resume uses <code>session/load</code> with{" "}
                <code>info.id</code> + <code>info.cwd</code>. Host:{" "}
                <code>grok web</code> / <code>agent serve --ui</code>.
              </p>
            </div>
          </section>

          <section className="panel session-list-panel">
            <div className="session-list-header">
              <h2>Sessions</h2>
              <div className="row">
                <button
                  type="button"
                  className="btn"
                  disabled={listLoading || !hasAuth || busy}
                  onClick={() =>
                    void refreshSessionList(connected ? "acp" : "rest")
                  }
                >
                  {listLoading ? "Loading…" : "Refresh list"}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={
                    busy ||
                    listLoading ||
                    !selectedListId ||
                    !hasAuth ||
                    reconnecting
                  }
                  onClick={() => void handleResume()}
                >
                  Resume selected
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy || !hasAuth || reconnecting}
                  onClick={() => void handleNewSession()}
                >
                  New session
                </button>
              </div>
            </div>
            <p className="hint session-list-meta">
              Source:{" "}
              {listSource ? (
                <>
                  <code>{listSource}</code>
                  {listVia ? (
                    <>
                      {" "}
                      via <code>{listVia}</code>
                    </>
                  ) : null}
                </>
              ) : (
                <span className="muted">
                  not loaded (REST boot or connect first)
                </span>
              )}
              {" · "}
              id field: <code>info.id</code> (same as TUI Summary)
            </p>
            {listError ? (
              <div className="error-banner list-error" aria-live="polite">
                {listError}
              </div>
            ) : null}
            {sessions.length === 0 && !listLoading ? (
              <p className="muted session-list-empty">
                No sessions listed. Use Refresh (REST before connect, ACP after),
                or start a new session.
              </p>
            ) : (
              <ul
                className="session-list"
                role="listbox"
                aria-label="Session list"
              >
                {sessions.map((s) => {
                  const id = sessionIdOf(s);
                  const selected = id === selectedListId;
                  const active = id === sessionId;
                  return (
                    <li key={id}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className="session-row"
                        data-selected={selected ? "true" : "false"}
                        data-active={active ? "true" : "false"}
                        onClick={() => setSelectedListId(id)}
                        onDoubleClick={() => {
                          void handleResume(s);
                          setRailOpen(false);
                        }}
                      >
                        <div className="session-row-title">
                          {sessionTitleOf(s)}
                          {active ? (
                            <span className="session-badge">active</span>
                          ) : null}
                        </div>
                        <div className="session-row-meta">
                          <span className="mono" title={id}>
                            {id.slice(0, 12)}…
                          </span>
                          <span className="mono" title={sessionCwdOf(s)}>
                            {sessionCwdOf(s)}
                          </span>
                          <span>{sessionMessageCountOf(s)} msgs</span>
                          <span>{formatActivity(sessionActivityAtOf(s))}</span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </aside>

        {/* Main chat column */}
        <main className="main-column" aria-label="Chat">
          <div className="main-column__scroll messages">
            <Transcript
              items={messages}
              endRef={messagesEndRef}
              streaming={streaming}
              emptySlot={transcriptEmptySlot}
              onOpenChanges={handleOpenChanges}
            />
          </div>
          <div className="main-column__composer composer">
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
        </main>

        {/* Changes panel shell — full file list + diff is PR-UI-4c */}
        <aside
          className="changes-panel"
          data-open={changesOpen ? "true" : "false"}
          aria-label="Changes"
          aria-hidden={!changesOpen}
        >
          <div className="changes-panel__header">
            <h2>Changes</h2>
            <button
              type="button"
              className="icon-btn"
              aria-label="Collapse changes"
              onClick={() => setChangesOpen(false)}
            >
              <span aria-hidden="true">×</span>
            </button>
          </div>
          <div className="changes-panel__body">
            {changesSummary.files === 0 ? (
              <div className="changes-panel__empty">
                <p className="changes-panel__empty-title">No file changes yet</p>
                <p className="muted">
                  File edits from this session will appear here.
                </p>
              </div>
            ) : (
              <div className="changes-panel__summary">
                <p className="changes-panel__summary-line">
                  <span className="diff-add">+{changesSummary.added}</span>{" "}
                  <span className="diff-del">−{changesSummary.removed}</span>
                  <span className="muted">
                    {" "}
                    · {changesSummary.files} file
                    {changesSummary.files === 1 ? "" : "s"}
                  </span>
                </p>
                <ul className="changes-panel__file-list">
                  {[...sessionChanges.values()].map((c) => (
                    <li key={c.path} className="changes-panel__file-row">
                      <span className="changes-badge" data-status={c.status}>
                        {c.status}
                      </span>
                      <span className="mono changes-path" title={c.path}>
                        {c.path}
                      </span>
                      <span className="changes-stats">
                        <span className="diff-add">+{c.added}</span>{" "}
                        <span className="diff-del">−{c.removed}</span>
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="muted changes-panel__hint">
                  Full diff viewer ships in ChangesPanel (next).
                </p>
              </div>
            )}
          </div>
        </aside>
      </div>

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
