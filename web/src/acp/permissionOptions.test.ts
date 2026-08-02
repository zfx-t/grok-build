import { describe, expect, it } from "vitest";
import type { PermissionOption } from "./types";
import {
  normalizePermissionOptions,
  optionButtonClass,
  optionButtonVariant,
  optionLabel,
  permissionToolTitle,
} from "./permissionOptions";

/**
 * Fixtures mirror Generic-class option sets from
 * xai-grok-workspace prompter (GrokBuildWeb → Generic branch).
 * Labels are server-owned; tests assert we render them as-is.
 */

const genericBashOptions: PermissionOption[] = [
  {
    optionId: "always-allow",
    name: "Yes, and don't ask again for bash commands",
    kind: "allow_always",
  },
  { optionId: "allow-once", name: "Yes, proceed", kind: "allow_once" },
  { optionId: "reject-once", name: "No", kind: "reject_once" },
  {
    optionId: "reject-always",
    name: "No, and don't run bash commands",
    kind: "reject_always",
  },
];

const editOptions: PermissionOption[] = [
  {
    optionId: "allow-edits-session",
    name: "Yes, allow all edits during this session",
    kind: "allow_always",
  },
  { optionId: "allow-once", name: "Yes", kind: "allow_once" },
  { optionId: "reject-once", name: "No", kind: "reject_once" },
];

/** MCP / web_fetch share fallback Generic rows when no fancy access. */
const mcpFallbackOptions: PermissionOption[] = [
  { optionId: "always-allow", name: "always allow", kind: "allow_always" },
  { optionId: "allow-once", name: "allow once", kind: "allow_once" },
  { optionId: "reject-once", name: "reject once", kind: "reject_once" },
];

const webFetchOptions: PermissionOption[] = [
  { optionId: "always-allow", name: "always allow", kind: "allow_always" },
  { optionId: "allow-once", name: "allow once", kind: "allow_once" },
  { optionId: "reject-once", name: "reject once", kind: "reject_once" },
];

describe("optionLabel", () => {
  it("prefers label over name over optionId", () => {
    expect(
      optionLabel({
        optionId: "allow-once",
        name: "Yes, proceed",
        label: "Custom label",
        kind: "allow_once",
      }),
    ).toBe("Custom label");
    expect(
      optionLabel({
        optionId: "allow-once",
        name: "Yes, proceed",
        kind: "allow_once",
      }),
    ).toBe("Yes, proceed");
    expect(
      optionLabel({ optionId: "allow-once", name: "", kind: "allow_once" }),
    ).toBe("allow-once");
  });

  it("never invents hardcoded Allow/Always/Reject triad text", () => {
    const labels = genericBashOptions.map(optionLabel);
    expect(labels).toEqual([
      "Yes, and don't ask again for bash commands",
      "Yes, proceed",
      "No",
      "No, and don't run bash commands",
    ]);
    // Must not collapse to a fixed English triad.
    expect(labels).not.toEqual(["Allow", "Always", "Reject"]);
  });
});

describe("normalizePermissionOptions", () => {
  it("filters invalid entries and preserves order", () => {
    const mixed = [
      { optionId: "a", name: "A", kind: "allow_once" },
      { optionId: "", name: "bad", kind: "allow_once" },
      null,
      { name: "no-id", kind: "reject_once" },
      { optionId: "b", name: "B", kind: "reject_once" },
    ] as unknown as PermissionOption[];
    expect(normalizePermissionOptions(mixed).map((o) => o.optionId)).toEqual([
      "a",
      "b",
    ]);
    expect(normalizePermissionOptions(undefined)).toEqual([]);
    expect(normalizePermissionOptions(null)).toEqual([]);
  });
});

describe("optionButtonVariant / class", () => {
  it("maps kinds to allow/reject styling without changing labels", () => {
    expect(optionButtonVariant("allow_once")).toBe("allow");
    expect(optionButtonVariant("allow_always")).toBe("allow");
    expect(optionButtonVariant("reject_once")).toBe("reject");
    expect(optionButtonVariant("reject_always")).toBe("reject");
    expect(optionButtonVariant("mystery")).toBe("neutral");
    expect(optionButtonClass("allow_once")).toContain("btn-primary");
    expect(optionButtonClass("reject_once")).toContain("btn-danger");
  });
});

describe("server-provided option sets (Generic class / GrokBuildWeb)", () => {
  it("renders bash Generic options by optionId + server name", () => {
    const opts = normalizePermissionOptions(genericBashOptions);
    expect(opts).toHaveLength(4);
    expect(opts.map((o) => o.optionId)).toEqual([
      "always-allow",
      "allow-once",
      "reject-once",
      "reject-always",
    ]);
    for (const o of opts) {
      expect(optionLabel(o)).toBe(o.name);
      expect(optionLabel(o).length).toBeGreaterThan(0);
    }
  });

  it("renders edit options including session-wide allow", () => {
    const opts = normalizePermissionOptions(editOptions);
    expect(opts.map((o) => o.optionId)).toEqual([
      "allow-edits-session",
      "allow-once",
      "reject-once",
    ]);
    expect(optionLabel(opts[0])).toContain("allow all edits");
  });

  it("renders MCP fallback options without hardcoding", () => {
    const opts = normalizePermissionOptions(mcpFallbackOptions);
    expect(opts.map((o) => [o.optionId, optionLabel(o)])).toEqual([
      ["always-allow", "always allow"],
      ["allow-once", "allow once"],
      ["reject-once", "reject once"],
    ]);
  });

  it("renders web_fetch options dynamically (same Generic fallback shape)", () => {
    const opts = normalizePermissionOptions(webFetchOptions);
    expect(opts).toHaveLength(3);
    expect(opts.every((o) => typeof o.optionId === "string")).toBe(true);
    // Selecting always uses optionId from the wire, not a fixed enum index.
    expect(opts.find((o) => o.kind === "allow_once")?.optionId).toBe("allow-once");
  });
});

describe("permissionToolTitle", () => {
  it("prefers title → toolCallId → kind", () => {
    expect(
      permissionToolTitle({ toolCall: { title: "run tests", toolCallId: "tc1" } }),
    ).toBe("run tests");
    expect(permissionToolTitle({ toolCall: { toolCallId: "tc1" } })).toBe("tc1");
    expect(permissionToolTitle({ toolCall: { kind: "bash" } })).toBe("bash");
    expect(permissionToolTitle({})).toBe("tool");
  });
});
