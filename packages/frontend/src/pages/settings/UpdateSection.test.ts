import { describe, expect, it, vi } from "vitest";

vi.mock("@/services/api", () => ({ api: {} }));

const { isRelayPoolCatchUp } = await import("./UpdateSection");

describe("isRelayPoolCatchUp", () => {
  it("reads an update to the release the pool runs as bringing the relays behind to it", () => {
    expect(isRelayPoolCatchUp({ currentVersion: "v2.13.11", latestVersion: "v2.13.11" })).toBe(true);
    expect(isRelayPoolCatchUp({ currentVersion: "2.13.11", latestVersion: "v2.13.11" })).toBe(true);
  });

  it("reads a newer relay release, or none, as an ordinary Relay Pool update", () => {
    expect(isRelayPoolCatchUp({ currentVersion: "v2.13.11", latestVersion: "v2.13.12" })).toBe(false);
    expect(isRelayPoolCatchUp({ currentVersion: "v2.13.11", latestVersion: null })).toBe(false);
  });
});
