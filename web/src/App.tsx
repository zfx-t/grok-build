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
  sessionCwdOf,
  sessionIdOf,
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
import { ChangesPanel } from "./components/ChangesPanel";
import { Composer } from "./components/shell/Composer";
import { visualConnection } from "./components/shell/connectionVisual";
import { ErrorBanner } from "./components/shell/ErrorBanner";
import { ReconnectBanner } from "./components/shell/ReconnectBanner";
import { SessionRail } from "./components/shell/SessionRail";
import { SettingsDrawer } from "./components/shell/SettingsDrawer";
import { StatusBar } from "./components/shell/StatusBar";
import { Transcript } from "./components/Transcript";
import {
  topEscapeLayer,
  topFocusTrapLayer,
} from "./components/ui/escapeLayer";
import { useFocusTrap } from "./components/ui/useFocusTrap";
import { useOverlayMode } from "./components/ui/useOverlayMode";
import { loadUiPrefs, saveUiPrefs } from "./uiPrefs";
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

function preferDesktopChangesOpen(): boolean {
  if (typeof window === "undefined") return true;
  return window.matchMedia("(min-width: 1280px)").matches;
}

export default function App() {
  const prefs = useMemo(() => loadPrefs(), []);
  const uiPrefs = useMemo(() => loadUiPrefs(), []);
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
  /** Scheduled reconnect wait (ms) — banner primary surface (KD-UI-18). */
  const [reconnectDelayMs, setReconnectDelayMs] = useState<number | null>(null);
  const [pairing, setPairing] = useState(false);

  // Session list (ACP preferred; REST boot fallback)
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [listSource, setListSource] = useState<SessionListSource | null>(null);
  const [listVia, setListVia] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedListId, setSelectedListId] = useState<string | null>(null);

  // Shell chrome: rail drawer, Changes column, Settings drawer.
  const [railOpen, setRailOpen] = useState(false);
  const [changesOpen, setChangesOpen] = useState(
    () => uiPrefs.changesOpen ?? preferDesktopChangesOpen(),
  );
  /** Deep-link path for ChangesPanel (from "open in Changes" on edit tools). */
  const [changesFocusPath, setChangesFocusPath] = useState<string | null>(null);
  /** Ephemeral — not persisted (permission mutual exclusion). */
  const [settingsOpen, setSettingsOpen] = useState(false);

  /**
   * P0 session-scoped file changes from tool content `type:diff`
   * (Map<path, FileChange>). Feeds ChangesPanel (PR-UI-4c).
   */
  const [sessionChanges, setSessionChanges] =
    useState<SessionChangesMap>(emptySessionChanges);

  const clientRef = useRef<AcpClient | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  /** visualViewport target — outermost app shell root. */
  const appRef = useRef<HTMLDivElement | null>(null);
  /** Permission / trust bottom sheet — focus trap root. */
  const permissionSheetRef = useRef<HTMLDivElement | null>(null);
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

  /** Settings vs permission mutual exclusion (KD-UI-22). */
  useEffect(() => {
    if (promptQueue.length > 0 && settingsOpen) {
      setSettingsOpen(false);
    }
  }, [promptQueue.length, settingsOpen]);

  useEffect(() => {
    return () => {
      intentionalDisconnectRef.current = true;
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      listAbortRef.current?.abort();
      clientRef.current?.disconnect();
    };
  }, []);

  /** Mobile/tablet: SessionRail + Changes use fixed drawers. */
  const overlayMode = useOverlayMode();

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
    // Prefer ReconnectBanner + reconnectDelayMs over system-transcript spam.
    setReconnecting(true);
    setReconnectDelayMs(delay);

    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null;
      setReconnectDelayMs(null);
      void (async () => {
        if (intentionalDisconnectRef.current) {
          setReconnecting(false);
          setReconnectDelayMs(null);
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
          setReconnectDelayMs(null);
          setError(null);
          // Single success line is fine; countdown lives on the banner only.
          pushMsg({ role: "system", text: "Reconnected." });
          void refreshSessionList("acp");
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
          setReconnecting(false);
          setReconnectDelayMs(null);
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
    setReconnectDelayMs(null);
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
      setReconnectDelayMs(null);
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
      setReconnectDelayMs(null);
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
      setReconnectDelayMs(null);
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
    setReconnectDelayMs(null);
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

  const setChangesOpenPersist = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      setChangesOpen((prev) => {
        const value = typeof next === "function" ? next(prev) : next;
        saveUiPrefs({ changesOpen: value });
        return value;
      });
    },
    [],
  );

  const handleWsUrlChange = useCallback((v: string) => {
    setWsUrl(v);
    savePrefs(cwdRef.current, v);
  }, []);

  const handleOpenChanges = useCallback((path?: string) => {
    setChangesOpen(true);
    saveUiPrefs({ changesOpen: true });
    if (path) setChangesFocusPath(path);
  }, []);

  const handleChangesFocusConsumed = useCallback(() => {
    setChangesFocusPath(null);
  }, []);

  const connected = state === "ready" || state === "initialized" || state === "open";
  const canChat = Boolean(sessionId) && state === "ready";
  const activePrompt = promptQueue[0] ?? null;
  const queueDepth = promptQueue.length;
  const permissionOpen = activePrompt !== null;
  const paired = Boolean(ticket?.trim());
  const hasAuth = paired || Boolean(serverKey.trim());
  const visual = visualConnection(state, reconnecting);
  const settingsAllowed = promptQueue.length === 0;

  const escapeState = useMemo(
    () => ({
      permissionOpen,
      settingsOpen,
      changesDrawerOpen: changesOpen && overlayMode,
      railDrawerOpen: railOpen && overlayMode,
    }),
    [permissionOpen, settingsOpen, changesOpen, railOpen, overlayMode],
  );
  const focusTrapLayer = topFocusTrapLayer(escapeState);

  /** Permission / Settings: whole `.app-body` inert. Drawer: sibling columns only. */
  const bodyInert = permissionOpen || settingsOpen;
  const mainInert =
    bodyInert ||
    (overlayMode && railOpen) ||
    (overlayMode && changesOpen);
  const railInert =
    bodyInert ||
    (overlayMode && changesOpen && focusTrapLayer === "changes");
  const changesInert =
    bodyInert || (overlayMode && railOpen && focusTrapLayer === "rail");

  useFocusTrap(focusTrapLayer === "permission", permissionSheetRef);

  /**
   * Escape matrix (capture): permission first (swallows, does not close) →
   * settings → changes drawer → rail drawer.
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const layer = topEscapeLayer({
        permissionOpen: promptQueue.length > 0,
        settingsOpen,
        changesDrawerOpen: changesOpen && overlayMode,
        railDrawerOpen: railOpen && overlayMode,
      });
      if (!layer) return;
      e.preventDefault();
      e.stopPropagation();
      if (layer === "permission") return;
      if (layer === "settings") {
        setSettingsOpen(false);
        return;
      }
      if (layer === "changes") {
        setChangesOpenPersist(false);
        return;
      }
      if (layer === "rail") {
        setRailOpen(false);
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [
    promptQueue.length,
    settingsOpen,
    changesOpen,
    railOpen,
    overlayMode,
    setChangesOpenPersist,
  ]);

  /** Soft lock document scroll while a modal/drawer overlay is open. */
  useEffect(() => {
    const lock =
      permissionOpen ||
      settingsOpen ||
      (overlayMode && (railOpen || changesOpen));
    if (!lock) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [permissionOpen, settingsOpen, overlayMode, railOpen, changesOpen]);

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

  /** React 19 supports boolean `inert`; cast keeps older @types happy. */
  const inertProp = (on: boolean): { inert?: boolean } =>
    on ? { inert: true } : {};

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
      data-settings={settingsOpen ? "open" : "closed"}
      data-permission={permissionOpen ? "open" : "closed"}
      data-overlay={overlayMode ? "true" : "false"}
    >
      <StatusBar
        state={state}
        reconnecting={reconnecting}
        paired={paired}
        sessionId={sessionId}
        cwd={cwd}
        streaming={streaming}
        actionRequired={queueDepth > 0}
        railOpen={railOpen}
        changesOpen={changesOpen}
        settingsOpen={settingsOpen}
        settingsAllowed={settingsAllowed}
        error={error}
        onToggleRail={() => setRailOpen((o) => !o)}
        onToggleChanges={() => setChangesOpenPersist((o) => !o)}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      {/* Global banners — full-width under StatusBar (listError stays in rail) */}
      <ErrorBanner error={error} />
      <ReconnectBanner
        reconnecting={reconnecting}
        reconnectDelayMs={reconnectDelayMs}
      />

      <div className="app-body" {...inertProp(bodyInert)}>
        {railOpen && overlayMode ? (
          <button
            type="button"
            className="rail-backdrop"
            aria-label="Close sessions"
            onClick={() => setRailOpen(false)}
          />
        ) : null}

        {changesOpen && overlayMode ? (
          <button
            type="button"
            className="changes-backdrop"
            aria-label="Close changes"
            onClick={() => setChangesOpenPersist(false)}
          />
        ) : null}

        {/* SessionRail — presentational; ACP handlers stay in App */}
        <SessionRail
          sessions={sessions}
          selectedListId={selectedListId}
          activeSessionId={sessionId}
          listLoading={listLoading}
          listError={listError}
          listSource={listSource}
          listVia={listVia}
          cwd={cwd}
          hasAuth={hasAuth}
          paired={paired}
          connected={connected}
          busy={busy}
          reconnecting={reconnecting}
          pairing={pairing}
          serverKey={serverKey}
          open={railOpen}
          focusTrap={focusTrapLayer === "rail"}
          inert={!bodyInert && railInert}
          onOpenChange={setRailOpen}
          onCwdChange={setCwd}
          onServerKeyChange={setServerKey}
          onSelect={setSelectedListId}
          onResume={(row) => void handleResume(row)}
          onRefresh={() =>
            void refreshSessionList(connected ? "acp" : "rest")
          }
          onNewSession={() => void handleNewSession()}
          onConnect={() => void handleConnectOnly()}
          onConnectNew={() => void handleConnectNew()}
          onDisconnect={handleDisconnect}
          onPair={() => void handlePair()}
        />

        {/* Main chat column */}
        <main
          className="main-column"
          aria-label="Chat"
          {...inertProp(!bodyInert && mainInert)}
        >
          <div className="main-column__scroll messages">
            <Transcript
              items={messages}
              endRef={messagesEndRef}
              streaming={streaming}
              emptySlot={transcriptEmptySlot}
              onOpenChanges={handleOpenChanges}
            />
          </div>
          <Composer
            value={prompt}
            canChat={canChat}
            busy={busy}
            streaming={streaming}
            reconnecting={reconnecting}
            sessionId={sessionId}
            cwd={cwd}
            onChange={setPrompt}
            onSend={() => void handleSend()}
            onStop={handleCancel}
          />
        </main>

        <ChangesPanel
          changes={sessionChanges}
          open={changesOpen}
          onClose={() => setChangesOpenPersist(false)}
          focusTrap={focusTrapLayer === "changes"}
          inert={!bodyInert && changesInert}
          focusPath={changesFocusPath}
          onFocusPathConsumed={handleChangesFocusConsumed}
        />
      </div>

      <SettingsDrawer
        open={settingsOpen}
        focusTrap={focusTrapLayer === "settings"}
        onOpenChange={setSettingsOpen}
        paired={paired}
        wsUrl={wsUrl}
        onWsUrlChange={handleWsUrlChange}
        onUnpair={() => void handleUnpair()}
        serverKey={serverKey}
        onServerKeyChange={setServerKey}
        sessionId={sessionId}
        cwd={cwd}
        busy={busy}
        pairing={pairing}
      />

      {activePrompt ? (
        <div className="sheet-backdrop" role="presentation">
          <div
            ref={permissionSheetRef}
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
                    activePrompt.options.map((opt, idx) => (
                      <button
                        key={opt.optionId}
                        type="button"
                        className={optionButtonClass(opt.kind)}
                        data-option-id={opt.optionId}
                        data-option-kind={opt.kind}
                        data-autofocus={idx === 0 ? true : undefined}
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
                    data-autofocus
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
