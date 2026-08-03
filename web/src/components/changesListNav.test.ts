import { describe, expect, it } from "vitest";
import {
  displayChangePath,
  displayChangeStatus,
  nextListIndex,
} from "./changesListNav";

describe("displayChangePath", () => {
  it("never returns empty for blank paths", () => {
    expect(displayChangePath("")).toBe("(unnamed path)");
    expect(displayChangePath("   ")).toBe("(unnamed path)");
  });

  it("shortens deep paths", () => {
    expect(displayChangePath("/a/b/c/server.rs")).toBe("…/c/server.rs");
  });

  it("keeps short paths", () => {
    expect(displayChangePath("App.tsx")).toBe("App.tsx");
    expect(displayChangePath("src/App.tsx")).toBe("src/App.tsx");
  });

  it("full mode returns the raw path", () => {
    expect(displayChangePath("/a/b/c/server.rs", true)).toBe(
      "/a/b/c/server.rs",
    );
  });
});

describe("displayChangeStatus", () => {
  it("passes M/A/D through", () => {
    expect(displayChangeStatus("M")).toBe("M");
    expect(displayChangeStatus("A")).toBe("A");
    expect(displayChangeStatus("D")).toBe("D");
  });

  it("never returns empty", () => {
    expect(displayChangeStatus("")).toBe("?");
    expect(displayChangeStatus(null)).toBe("?");
    expect(displayChangeStatus(undefined)).toBe("?");
  });
});

describe("nextListIndex", () => {
  it("moves with wrap-around", () => {
    expect(nextListIndex(0, "ArrowDown", 3)).toBe(1);
    expect(nextListIndex(2, "ArrowDown", 3)).toBe(0);
    expect(nextListIndex(0, "ArrowUp", 3)).toBe(2);
    expect(nextListIndex(1, "ArrowUp", 3)).toBe(0);
  });

  it("Home / End", () => {
    expect(nextListIndex(2, "Home", 4)).toBe(0);
    expect(nextListIndex(0, "End", 4)).toBe(3);
  });

  it("returns null for non-nav keys and empty lists", () => {
    expect(nextListIndex(0, "Enter", 3)).toBeNull();
    expect(nextListIndex(0, "ArrowDown", 0)).toBeNull();
  });
});
