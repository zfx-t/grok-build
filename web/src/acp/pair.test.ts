import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { pairWithSecret, logoutTicket } from "./pair";

describe("pairWithSecret", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = vi.fn();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("POSTs secret and returns ticket + expires_in", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: "abc123ticket", expires_in: 300 }),
      text: async () => "",
    });

    const result = await pairWithSecret({ secret: "my-master-secret" });
    expect(result.ticket).toBe("abc123ticket");
    expect(result.expiresIn).toBe(300);

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = (globalThis.fetch as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, RequestInit];
    expect(String(url)).toContain("/api/pair");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer my-master-secret",
    );
    expect(JSON.parse(String(init.body))).toEqual({
      secret: "my-master-secret",
    });
  });

  it("throws on non-ok response", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      text: async () => "Invalid or missing authorization token",
      json: async () => ({}),
    });
    await expect(pairWithSecret({ secret: "bad" })).rejects.toThrow(/401/);
  });

  it("rejects empty secret", async () => {
    await expect(pairWithSecret({ secret: "  " })).rejects.toThrow(/required/);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe("logoutTicket", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("POSTs ticket to /api/logout", async () => {
    await logoutTicket({ ticket: "tix" });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = (globalThis.fetch as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, RequestInit];
    expect(String(url)).toContain("/api/logout");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ ticket: "tix" });
  });
});
