import { describe, expect, it } from "vitest";
import {
  SLASH_TOKEN_RE,
  STUB_SLASH_COMMANDS,
  clampIndex,
  filterSlashCommands,
  formatSlashInsert,
  isSlashToken,
  moveIndex,
  slashQuery,
} from "./slashCommands";

describe("SLASH_TOKEN_RE / isSlashToken", () => {
  it("matches bare slash and partial names", () => {
    expect(isSlashToken("/")).toBe(true);
    expect(isSlashToken("/h")).toBe(true);
    expect(isSlashToken("/help")).toBe(true);
    expect(isSlashToken("/execute-plan")).toBe(true);
    expect(isSlashToken("/deep_research")).toBe(true); // \w includes _
    expect(SLASH_TOKEN_RE.test("/foo-bar_baz")).toBe(true);
  });

  it("rejects spaces, args, empty, and non-slash text", () => {
    expect(isSlashToken("")).toBe(false);
    expect(isSlashToken("help")).toBe(false);
    expect(isSlashToken("/help ")).toBe(false);
    expect(isSlashToken("/help me")).toBe(false);
    expect(isSlashToken(" /help")).toBe(false);
    expect(isSlashToken("/help!")).toBe(false);
  });
});

describe("slashQuery", () => {
  it("strips leading slash", () => {
    expect(slashQuery("/")).toBe("");
    expect(slashQuery("/help")).toBe("help");
    expect(slashQuery("/Ex")).toBe("Ex");
  });
});

describe("filterSlashCommands", () => {
  it("returns full catalog for empty query", () => {
    const all = filterSlashCommands(STUB_SLASH_COMMANDS, "");
    expect(all).toHaveLength(STUB_SLASH_COMMANDS.length);
    expect(all[0]?.name).toBe("help");
  });

  it("prefix-filters case-insensitively", () => {
    const hits = filterSlashCommands(STUB_SLASH_COMMANDS, "re");
    expect(hits.map((c) => c.name)).toEqual(["review", "resume"]);
    expect(filterSlashCommands(STUB_SLASH_COMMANDS, "HELP").map((c) => c.name)).toEqual([
      "help",
    ]);
  });

  it("matches multi-segment skill names", () => {
    const hits = filterSlashCommands(STUB_SLASH_COMMANDS, "execute");
    expect(hits.map((c) => c.name)).toEqual(["execute-plan"]);
    expect(filterSlashCommands(STUB_SLASH_COMMANDS, "design")[0]?.name).toBe("design");
  });

  it("returns empty when nothing matches", () => {
    expect(filterSlashCommands(STUB_SLASH_COMMANDS, "zzzz")).toEqual([]);
  });
});

describe("formatSlashInsert", () => {
  it("inserts /name with trailing space", () => {
    expect(formatSlashInsert("help")).toBe("/help ");
    expect(formatSlashInsert("execute-plan")).toBe("/execute-plan ");
    expect(formatSlashInsert("/review")).toBe("/review ");
  });
});

describe("clampIndex / moveIndex", () => {
  it("clamps into range", () => {
    expect(clampIndex(-1, 3)).toBe(0);
    expect(clampIndex(5, 3)).toBe(2);
    expect(clampIndex(1, 0)).toBe(0);
  });

  it("wraps with moveIndex", () => {
    expect(moveIndex(0, -1, 3)).toBe(2);
    expect(moveIndex(2, 1, 3)).toBe(0);
    expect(moveIndex(1, 1, 3)).toBe(2);
    expect(moveIndex(0, 1, 0)).toBe(0);
  });
});
