import { describe, expect, it } from "vitest";
import { isRelayPoolCatchUp, relayPoolCatchUpSummary } from "./relay-pool-update";

describe("isRelayPoolCatchUp", () => {
  it("reads an update to the release the pool runs as bringing the relays behind to it", () => {
    expect(isRelayPoolCatchUp({ currentVersion: "v2.13.11", latestVersion: "v2.13.11" })).toBe(
      true
    );
    expect(isRelayPoolCatchUp({ currentVersion: "2.13.11", latestVersion: "v2.13.11" })).toBe(true);
  });

  it("reads a newer relay release, or none, as an ordinary Relay Pool update", () => {
    expect(isRelayPoolCatchUp({ currentVersion: "v2.13.11", latestVersion: "v2.13.12" })).toBe(
      false
    );
    expect(isRelayPoolCatchUp({ currentVersion: "v2.13.11", latestVersion: null })).toBe(false);
  });

  it("names the update by the relays behind the pool, not by a version change", () => {
    expect(relayPoolCatchUpSummary("v2.13.11")).toBe(
      "Relays behind the Relay Pool can be updated to v2.13.11"
    );
  });
});
