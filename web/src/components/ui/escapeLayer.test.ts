import { describe, expect, it } from "vitest";
import { topEscapeLayer, topFocusTrapLayer } from "./escapeLayer";

describe("topEscapeLayer", () => {
  it("returns null when nothing is open", () => {
    expect(
      topEscapeLayer({
        permissionOpen: false,
        settingsOpen: false,
        changesDrawerOpen: false,
        railDrawerOpen: false,
      }),
    ).toBeNull();
  });

  it("permission wins over all other layers (does not dismiss)", () => {
    expect(
      topEscapeLayer({
        permissionOpen: true,
        settingsOpen: true,
        changesDrawerOpen: true,
        railDrawerOpen: true,
      }),
    ).toBe("permission");
  });

  it("settings wins over changes and rail", () => {
    expect(
      topEscapeLayer({
        permissionOpen: false,
        settingsOpen: true,
        changesDrawerOpen: true,
        railDrawerOpen: true,
      }),
    ).toBe("settings");
  });

  it("changes drawer wins over rail drawer", () => {
    expect(
      topEscapeLayer({
        permissionOpen: false,
        settingsOpen: false,
        changesDrawerOpen: true,
        railDrawerOpen: true,
      }),
    ).toBe("changes");
  });

  it("rail drawer when only rail is open", () => {
    expect(
      topEscapeLayer({
        permissionOpen: false,
        settingsOpen: false,
        changesDrawerOpen: false,
        railDrawerOpen: true,
      }),
    ).toBe("rail");
  });
});

describe("topFocusTrapLayer", () => {
  it("matches Escape priority so a single trap is active", () => {
    expect(
      topFocusTrapLayer({
        permissionOpen: true,
        settingsOpen: true,
        changesDrawerOpen: true,
        railDrawerOpen: true,
      }),
    ).toBe("permission");
    expect(
      topFocusTrapLayer({
        permissionOpen: false,
        settingsOpen: false,
        changesDrawerOpen: true,
        railDrawerOpen: true,
      }),
    ).toBe("changes");
  });
});
