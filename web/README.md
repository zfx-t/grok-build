# Grok Build Web UI (static assets)

Hosting infrastructure for `grok web` / `agent serve --ui`. The full React SPA
lands in a later PR; this directory holds the embed policy and a minimal
`dist/` placeholder so `--features web-ui` builds succeed.

## Runtime resolution (when UI is enabled)

Order is fixed; first match wins:

1. **`ServerConfig.static_dir`** — if set to an existing directory (tests /
   future CLI flags), serve it with `ServeDir` + SPA fallback.
2. **`GROK_WEB_DIST`** — if set to an existing directory, same as above.
   Ideal for local Vite/dev builds without recompiling.
3. **Cargo feature `web-ui`** — if enabled at compile time, serve the
   embedded `web/dist` assets (currently a minimal `index.html`).
4. **Built-in placeholder HTML** — if none of the above apply, serve the
   in-binary placeholder from PR3.

If a chosen static directory has no `index.html`, the server still uses it
(for assets) but logs a warning that SPA fallback will 404 until one is added.

UI is off by default for bare `agent serve`. Enable with `--ui`,
`GROK_WEB_UI=1`, or the `grok web` entrypoint (unless `--no-ui`).

## Middleware / route order

```text
GET /ws                 — authenticated ACP WebSocket
GET /ws/{*rest}         — 404 (not SPA)
nest /api
  GET /health           — liveness JSON
  fallback              — 404 JSON for unregistered /api/*
fallback ServeDir / SPA index   — client routes only
```

Reserved prefixes **`/api`** and **`/ws`** never fall through to SPA
`index.html`. Unregistered paths under those prefixes return **404** (JSON),
including e.g. `GET /api/sessions` before that route exists.

## Local development (no embed)

```bash
# After a real SPA build writes hashed assets here:
export GROK_WEB_DIST="$PWD/web/dist"
cargo run -p xai-grok-pager-bin -- web --bind 127.0.0.1:0
# or: grok web
```

## CI / release embed

```bash
# 1) Build the SPA into web/dist (package/tooling lands with the SPA PR):
#    pnpm --dir web install && pnpm --dir web build

# 2) Compile the binary with embed (requires web/dist/index.html at least):
cargo build -p xai-grok-pager-bin --release --features web-ui
```

Feature wiring:

| Crate | Feature |
|-------|---------|
| `xai-grok-shell` | `web-ui` embeds `web/dist` via `include_str!` |
| `xai-grok-pager-bin` | `web-ui` → `xai-grok-shell/web-ui` |

Without `web-ui`, crates.io / offline builds still get API + WS + the
lightweight placeholder when `--ui` is set.

## SPA fallback policy

- Existing files under the static root are served as-is (hashed JS/CSS).
- Unknown **non-reserved** paths return `index.html` with **200** (client router).
- `/api/*` and `/ws` / `/ws/*` are **never** SPA-fallback targets.
