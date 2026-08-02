# Web UI (browser client for a provisioned host)

Grok Build Web is a **browser UI for an agent that already runs on a host machine** — your laptop, workstation, or always-on box that has the repo, tools, and model credentials. It is not a phone-only installer: you provision the host once, then open the UI from a phone, tablet, or another browser.

The SPA talks **ACP over WebSocket** to the same `agent serve` stack as remote TUI and IDE clients. Tools always execute on the host; the browser only displays transcripts, permissions, and folder-trust prompts.

Related docs: [Authentication](02-authentication.md), [Agent mode](15-agent-mode.md), [Sessions](17-sessions.md), [Permissions and safety](22-permissions-and-safety.md).

---

## What this is (and is not)

| This is | This is not |
| ------- | ----------- |
| A remote UI for a **pre-provisioned** host agent | A full install/login/tunnel wizard on the phone |
| The same sessions and tools as the TUI | A second agent runtime or cloud-only product |
| Serve access control (secret / pair ticket) | A place to paste your xAI API key or OAuth |
| Default: loopback + TLS tunnel (Tailscale / Cloudflare) | A weak secret on `0.0.0.0` facing the public internet |

**Product framing:** Day-0 setup happens on the host (or any machine where you can install `grok` and complete login). After that, a phone browser is enough for ongoing chat, tool approval, and session resume.

---

## Day-0 checklist

Do these on the **host** (the machine with the code and credentials) before relying on a pocket device.

1. **Install Grok Build** on the host  
   See [Getting started](01-getting-started.md). Confirm with `grok --version`.

2. **Authenticate the host for the model**  
   One of:
   - `grok login` (browser or device-code on the host), or  
   - `export XAI_API_KEY="xai-..."`  
   Credentials live in `~/.grok/auth.json` (or the API key env). The Web UI does **not** collect model credentials.

3. **Start the web server in the project directory**

   ```bash
   cd /path/to/your/repo
   export GROK_AGENT_SECRET='your-long-random-serve-secret'   # see Dual secrets
   grok web --cwd .
   # equivalent: grok agent serve --ui --cwd .
   ```

   Default bind is `127.0.0.1:2419`. Open `http://127.0.0.1:2419/` on the host to smoke-test.

4. **Expose the UI over a secure tunnel (remote use)**  
   Prefer Tailscale Serve / MagicDNS or Cloudflare Tunnel (with Access) terminating TLS to `127.0.0.1:2419`. See [Remote access](#remote-access).

5. **Hand off access with pair / ticket (not SMS of the master secret)**  
   On the phone, open the tunnel URL → **Pair** with the master serve secret once → the UI receives a short-lived ticket (and optional HttpOnly cookie). Prefer this over pasting a long-lived `?server-key=` URL into chat or SMS.

6. **Use the UI**  
   Session list → new or resume → chat → approve tools / folder trust when prompted.

If host model auth expires later, re-run `grok login` (or refresh `XAI_API_KEY`) **on the host**. The Web UI only gates who can connect to your serve process.

---

## Dual secrets: serve access vs model credentials

Keep these two credential classes separate in your head, your docs, and your password manager.

| Credential | What it controls | Where it lives | Who enters it |
| ---------- | ---------------- | -------------- | ------------- |
| **Serve secret** (master) / **pair ticket** | Who may open `/ws` and authenticated `/api/*` on *your* `grok web` process | Host env / CLI (`GROK_AGENT_SECRET` / `--secret`); tickets are process memory only | Operator pairs once in the SPA; automation may use the master secret |
| **Model / xAI credentials** | Calls to the model API and product auth | Host `~/.grok/auth.json`, `XAI_API_KEY`, or host-side OIDC — same as the TUI | **Host only.** Web never collects or stores these |

**Enterprise / compliance narrative:** host authentication is sufficient. Web is an access control front for the local agent, not a second IdP. There is no Web-layer OAuth for model access in the MVP path.

### Serve secret strength and bind policy

| Bind | Minimum secret length | Notes |
| ---- | --------------------- | ----- |
| Loopback (`127.0.0.1`, `::1`) | **12** characters | Fine for local-only + tunnel to loopback |
| Non-loopback (`0.0.0.0`, LAN IP, …) | **32** characters **and** `--allow-non-loopback` | Still prefer a TLS tunnel; bare public bind is discouraged |

- Env / flags: `GROK_AGENT_SECRET` / `--secret`, optional `--min-secret-len` (can only **raise** the floor).
- Auto-generated secrets use the same floors (12 loopback / 32 non-loopback) and are printed **once** at startup (they cannot be recovered later).
- User-supplied secrets are **redacted** in the startup banner unless you pass `--show-secret`.
- Prefer not to put long-lived secrets in query strings that land in browser history, reverse-proxy logs, or chat.

---

## Pair / ticket vs master secret

| Mechanism | Lifetime | Typical client | Notes |
| --------- | -------- | -------------- | ----- |
| **Master serve secret** | Until you rotate env/CLI | Automation, remote TUI, scripts | `Authorization: Bearer …` or `?server-key=` |
| **Pair ticket** | Default **5 minutes** (in-process store) | Browser SPA after Pair | `POST /api/pair` with master secret → ticket + `Set-Cookie: grok_web_session` |

**Auth invariant:** `/ws` and authenticated REST accept **master secret OR an unexpired ticket**. Pair **adds** a credential type; it does not remove master-secret clients. Restarting the serve process wipes tickets — re-pair is required.

### Browser flow (recommended)

1. Open the UI (loopback or tunnel HTTPS URL).
2. Paste the **serve** secret into Pair (not your xAI API key).
3. SPA calls `POST /api/pair` → short-lived ticket; master secret is cleared from the input and is **not** written to `localStorage`.
4. Connect over WebSocket with the ticket (browsers typically use `?ticket=`; cookie may apply for same-origin REST).
5. **Unpair / logout** revokes that ticket and clears the cookie; it does **not** revoke the master secret.

### Automation / old clients

Continue to use the master secret:

```bash
# Example: raw ACP WebSocket with master secret
# ws://127.0.0.1:2419/ws?server-key=$GROK_AGENT_SECRET
# or Authorization: Bearer $GROK_AGENT_SECRET
```

Do not make “master secret forever in the URL bar” the normal SPA path on a shared or logged device.

---

## Starting the Web UI

### Convenience entry

```bash
# From the project you want as the default workspace
grok web --cwd /path/to/repo

# Explicit secret (recommended for stable remote handoff)
export GROK_AGENT_SECRET="$(openssl rand -hex 32)"
grok web --cwd /path/to/repo --show-secret   # print once if you need the raw value
```

`grok web` is equivalent to `grok agent serve --ui` (UI on by default; use `--no-ui` to force ACP-only).

### Long form and flag placement

Agent-level flags go **before** the mode; serve flags go **after**:

```bash
grok agent --always-approve serve --ui --bind 127.0.0.1:2419
grok web --always-approve --bind 127.0.0.1:2419
```

| Flag / env | Purpose |
| ---------- | ------- |
| `--ui` / `GROK_WEB_UI` | Host browser UI at `/` (default on for `grok web`, off for bare `agent serve`) |
| `--no-ui` | Disable UI hosting |
| `--bind <ADDR>` | Listen address (default `127.0.0.1:2419`) |
| `--secret` / `GROK_AGENT_SECRET` | Master serve secret |
| `--show-secret` | Print full secret and `?server-key=` URL once |
| `--allow-non-loopback` / `GROK_AGENT_ALLOW_NON_LOOPBACK` | Permit non-loopback bind (still enforces strong secret) |
| `--min-secret-len` / `GROK_AGENT_MIN_SECRET_LEN` | Raise minimum secret length |
| `--cwd <DIR>` | Working directory for this serve process |
| `--always-approve` / `--yolo` | Agent-level: skip interactive tool permission prompts (prefer **ask** mode for real dogfood) |
| `GROK_WEB_DIST` | Optional path to built SPA assets (dev / custom dist) |

### What you get at runtime

| Surface | Role |
| ------- | ---- |
| `GET /` | SPA (or placeholder if assets are missing) |
| `GET /ws` | ACP over WebSocket (control plane: prompts, permissions, session load) |
| `GET /api/health` | Unauthenticated liveness JSON |
| `GET /api/sessions` | Optional boot list (same Summary fields as ACP list; requires secret or ticket) |
| `POST /api/pair` | Exchange master secret → short-lived ticket + cookie |
| `POST /api/logout` | Revoke ticket / clear cookie |

Prompt, cancel, permission responses, and folder trust are **WebSocket/ACP only** — not REST.

### Permissions and reconnect (behavioral notes)

- Default interactive mode is **ask**: the UI renders **server-provided** permission options (not a hard-coded three-button set).
- Folder trust prompts appear when the host needs workspace trust; Trust / Don’t trust close the loop so project-scoped tools can proceed.
- If the phone drops mid-prompt, reconnect and re-initialize; allow-listed reverse RPCs (permission + folder trust) are queued for a bounded time so ask mode stays usable.
- Only one interactive WebSocket owner per secret: a new tab supersedes the previous connection.
- Sessions are the same on-disk store as the TUI (`~/.grok/sessions/…`); resume uses `session/load` with `info.id` / `info.cwd` from the shared Summary shape. See [Sessions](17-sessions.md).

---

## Remote access

### Prefer tunnels, not a weak public bind

Recommended order:

1. **Tailscale Serve / MagicDNS (tailnet only)** — first choice for personal/team dogfood  
2. **Cloudflare Tunnel + Access** — public hostname with identity gate in front of loopback  
3. **SSH local forward** — workable from another computer; awkward from a phone browser  
4. **`--bind 0.0.0.0 --allow-non-loopback`** — last resort; requires a **≥32 character** secret and still wants TLS termination in front

**Do not** expose a 12-character auto-generated loopback secret through a reverse proxy without understanding that non-loopback policy exists to stop exactly that class of mistake. If the process itself binds a public interface, Grok enforces the stronger floor.

### Example: Tailscale (conceptual)

On the host, keep Grok on loopback and let Tailscale publish HTTPS:

```bash
export GROK_AGENT_SECRET='…at-least-12-chars-for-loopback…'
grok web --cwd ~/proj --bind 127.0.0.1:2419
# Then configure Tailscale Serve / Funnel policy to https → http://127.0.0.1:2419
```

Open the MagicDNS / Serve URL on your phone → Pair → Connect.

### Example: Cloudflare Tunnel (conceptual)

Point a tunnel origin at `http://127.0.0.1:2419`, enable Access in front of the hostname, and use HTTPS in the browser. The SPA treats `X-Forwarded-Proto: https` as secure for the session cookie `Secure` flag.

### Anti-patterns

- Binding `0.0.0.0` with a short secret “just for a minute”
- Texting the master secret into SMS/Slack as the only remote bootstrap (prefer pair on a trusted channel, then use tickets)
- Putting model API keys into the browser or into serve query parameters
- Relying on `--always-approve` as the only remote path so you never exercise permission UI

---

## Using the UI after Day-0

Typical mobile / desktop browser flow:

1. Open the UI URL (local or tunnel).
2. **Pair** with the serve secret (or connect with master secret for advanced/automation paths).
3. Set or confirm an **absolute** workspace path known to the host (`cwd`).
4. **Connect** → initialize as client identity `grok-build-web`.
5. Pick a session from the list or start a new one.
6. Chat; approve tool runs and folder trust when sheets appear; **Stop** cancels the in-flight turn.
7. If the tab reconnects, the client reloads the active session and can receive queued permission/trust prompts.

If tools fail after connect, check: host still running, host model auth still valid (`grok login`), pending permission/trust not expired, and that you are still the interactive owner (another tab may have superseded you).

---

## Troubleshooting

| Symptom | Likely cause | What to do |
| ------- | ------------ | ---------- |
| Serve refuses to start on LAN IP | Non-loopback without allow | Add `--allow-non-loopback` and a ≥32-char secret, or bind loopback + tunnel |
| “Secret too short” | Below policy floor | Lengthen `GROK_AGENT_SECRET` |
| Pair works, then WS 401 after a few minutes | Ticket TTL (~5 min) or process restart | Re-pair; tickets are memory-only |
| UI loads but tools cannot call the model | Host auth expired / missing | On host: `grok login` or set `XAI_API_KEY` |
| Permission prompt vanished after reconnect wait | Pending RPC TTL / fail-closed | Retry the action; approve promptly when prompted |
| Other tab “took over” | Single interactive owner | Use one interactive client; previous gets superseded |
| Placeholder page instead of SPA | Dist not found | Set `GROK_WEB_DIST` to a built `web/dist`, or use a build with `web-ui` embed |

Health check (no secret required):

```bash
curl -sS "http://127.0.0.1:2419/api/health"
```

---

## Security summary

- **Default bind:** loopback. Remote users should reach the host through **TLS-terminated tunnels**, not a casually open public port.
- **Two secrets:** serve secret/ticket controls *access to your agent*; model credentials stay on the host.
- **Pair for browsers;** master secret for automation; constant-time compare on the server; no master secret in SPA `localStorage`.
- **CSP and framing protections** are applied on HTTP responses; treat XSS against the SPA as high severity because a stolen ticket still means host tool execution.
- **Unauthorized access ≈ remote code execution** on the host workspace — treat the serve secret like a shell password for that machine.

---

## See also

- [Getting started](01-getting-started.md) — install
- [Authentication](02-authentication.md) — host model credentials
- [Agent mode (ACP)](15-agent-mode.md) — `agent serve` / stdio without UI
- [Sessions](17-sessions.md) — on-disk session layout and resume
- [Permissions and safety](22-permissions-and-safety.md) — ask / auto / always-approve
- Repository `web/README.md` — SPA dev, identity constants, and mapping table (`web/MAPPING.md`)
