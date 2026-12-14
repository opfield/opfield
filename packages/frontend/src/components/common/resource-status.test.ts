import { describe, expect, it } from "vitest";
import { databaseHealthTone, databaseShownStatus } from "./resource-status";

describe("databaseShownStatus", () => {
  it("shows a paused managed database as paused in the neutral colour", () => {
    const status = databaseShownStatus({ healthStatus: "unknown", managed: { status: "paused" } });
    expect(status).toBe("paused");
    expect(databaseHealthTone(status)).toBe("secondary");
  });

  it("shows a running database by its health, offline in red", () => {
    const status = databaseShownStatus({ healthStatus: "offline", managed: { status: "ready" } });
    expect(status).toBe("offline");
    expect(databaseHealthTone(status)).toBe("destructive");
    expect(databaseShownStatus({ healthStatus: null })).toBe("unknown");
  });
});
