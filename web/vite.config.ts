/// <reference types="vitest/config" />
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

// Build output lands in web/dist so GROK_WEB_DIST=web/dist and the PR4
// ServeDir / embed path (web/dist/index.html) keep working.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const proxyTarget = env.GROK_WEB_DEV_PROXY || "http://127.0.0.1:2419";

  return {
    plugins: [react()],
    server: {
      port: 5173,
      // When developing against a local `grok web` / `agent serve --ui`, proxy
      // API + WS so the SPA can talk same-origin without CORS issues.
      proxy: {
        "/api": {
          target: proxyTarget,
          changeOrigin: true,
        },
        "/ws": {
          target: proxyTarget,
          ws: true,
          changeOrigin: true,
        },
      },
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
      sourcemap: false,
    },
    test: {
      environment: "node",
      include: ["src/**/*.test.ts"],
    },
  };
});
