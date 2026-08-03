import { describe, expect, it } from "vitest";
import type { ConnectionState } from "../../acp/client";
import {
  buildStatusLine,
  shortCwd,
  shortSessionId,
  visualConnection,
  visualConnectionLabel,
} from "./connectionVisual";

describe("visualConnection", () => {
  const cases: Array<{
    state: ConnectionState;
    reconnecting: boolean;
    want: ReturnType<typeof visualConnection>;
  }> = [
    { state: "disconnected", reconnecting: false, want: "disconnected" },
    { state: "connecting", reconnecting: false, want: "connecting" },
    { state: "open", reconnecting: false, want: "connecting" },
    { state: "initialized", reconnecting: false, want: "connecting" },
    { state: "ready", reconnecting: false, want: "ready" },
    { state: "error", reconnecting: false, want: "error" },
    // reconnecting flag wins over any raw state
    { state: "ready", reconnecting: true, want: "reconnecting" },
    { state: "error", reconnecting: true, want: "reconnecting" },
    { state: "disconnected", reconnecting: true, want: "reconnecting" },
  ];

  for (const c of cases) {
    it(`${c.state} + reconnecting=${c.reconnecting} → ${c.want}`, () => {
      expect(visualConnection(c.state, c.reconnecting)).toBe(c.want);
    });
  }
});

describe("visualConnectionLabel", () => {
  it("maps open/initialized to handshaking", () => {
    expect(visualConnectionLabel("connecting", "open")).toBe("handshaking");
    expect(visualConnectionLabel("connecting", "initialized")).toBe(
      "handshaking",
    );
    expect(visualConnectionLabel("connecting", "connecting")).toBe(
      "connecting",
    );
  });

  it("passes through ready / error / disconnected / reconnecting", () => {
    expect(visualConnectionLabel("ready", "ready")).toBe("ready");
    expect(visualConnectionLabel("error", "error")).toBe("error");
    expect(visualConnectionLabel("disconnected", "disconnected")).toBe(
      "disconnected",
    );
    expect(visualConnectionLabel("reconnecting", "disconnected")).toBe(
      "reconnecting",
    );
  });
});

describe("buildStatusLine", () => {
  it("joins ambient suffixes", () => {
    expect(
      buildStatusLine({
        visual: "ready",
        state: "ready",
        paired: true,
        sessionShort: "abcd1234…",
        streaming: true,
      }),
    ).toBe("ready · paired · abcd1234… · running");
  });

  it("omits running unless ready", () => {
    expect(
      buildStatusLine({
        visual: "connecting",
        state: "connecting",
        paired: false,
        sessionShort: null,
        streaming: true,
      }),
    ).toBe("connecting");
  });
});

describe("shortCwd / shortSessionId", () => {
  it("shortens deep paths", () => {
    expect(shortCwd("/home/u/proj/src")).toBe("…/proj/src");
    expect(shortCwd("/tmp")).toBe("/tmp");
    expect(shortCwd("")).toBe("—");
  });

  it("truncates session ids", () => {
    expect(shortSessionId("abcdefghijklmnop")).toBe("abcdefgh…");
    expect(shortSessionId("short")).toBe("short");
    expect(shortSessionId(null)).toBeNull();
  });
});
