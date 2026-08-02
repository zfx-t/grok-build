import { describe, expect, it } from "vitest";
import { CLIENT_IDENTIFIER } from "./identity";
import { buildInitializeParams } from "./initialize";

describe("buildInitializeParams", () => {
  it("locks client identity to grok-build-web (never grok-web)", () => {
    const params = buildInitializeParams();
    expect(CLIENT_IDENTIFIER).toBe("grok-build-web");
    expect(params.clientInfo?.name).toBe("grok-build-web");
    expect(params._meta?.clientIdentifier).toBe("grok-build-web");

    const wire = JSON.stringify(params);
    expect(wire).toContain("grok-build-web");
    expect(wire).not.toContain('"grok-web"');
    expect(params._meta?.clientIdentifier).not.toBe("grok-web");
  });

  it("places folder trust under clientCapabilities._meta (not top-level interactiveTrust)", () => {
    const params = buildInitializeParams();
    expect(
      params.clientCapabilities?._meta?.["x.ai/folderTrust"]?.interactive,
    ).toBe(true);

    // Forbidden placement (host ignores top-level interactiveTrust).
    expect(params._meta).not.toHaveProperty("interactiveTrust");
    const caps = params.clientCapabilities as Record<string, unknown> | undefined;
    expect(caps).not.toHaveProperty("meta"); // wire key is _meta, not meta
    expect(caps?._meta).toBeDefined();
  });

  it("uses numeric protocolVersion 1", () => {
    const params = buildInitializeParams();
    expect(params.protocolVersion).toBe(1);
    expect(typeof params.protocolVersion).toBe("number");
  });
});
