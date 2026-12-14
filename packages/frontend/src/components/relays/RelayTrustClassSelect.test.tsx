import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { DashboardRelayInstance } from "@/types";
import { RelayTrustClassSelect } from "./RelayTrustClassSelect";

vi.mock("@/services/api", () => ({ api: { setRelayTrustClass: vi.fn() } }));

function relay(overrides: Partial<DashboardRelayInstance>): DashboardRelayInstance {
  return {
    id: "relay-1",
    displayName: "edge-relay",
    kind: "remote",
    trustClass: "own",
    ...overrides,
  } as DashboardRelayInstance;
}

describe("relay trust class select", () => {
  it("shows who runs a remote relay and lets an admin change it", () => {
    render(
      <RelayTrustClassSelect
        instance={relay({ trustClass: "third_party" })}
        canEdit
        onChanged={() => undefined}
      />
    );
    const trigger = screen.getByRole("combobox", { name: "Who runs edge-relay" });
    expect(trigger).toHaveTextContent("Third party");
    expect(trigger).toBeEnabled();
  });

  it("keeps the local relay own", () => {
    render(
      <RelayTrustClassSelect
        instance={relay({ kind: "local", displayName: "local" })}
        canEdit
        onChanged={() => undefined}
      />
    );
    expect(screen.getByRole("combobox", { name: "Who runs local" })).toBeDisabled();
  });

  it("is read-only without edit rights or on a backend that does not report the class", () => {
    const { rerender } = render(
      <RelayTrustClassSelect instance={relay({})} canEdit={false} onChanged={() => undefined} />
    );
    expect(screen.getByRole("combobox")).toBeDisabled();
    rerender(
      <RelayTrustClassSelect
        instance={relay({ trustClass: undefined })}
        canEdit
        onChanged={() => undefined}
      />
    );
    const trigger = screen.getByRole("combobox");
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveTextContent("Own");
  });
});
