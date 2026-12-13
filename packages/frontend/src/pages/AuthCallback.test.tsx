import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { AuthCallback } from "./AuthCallback";

function renderCallback(search: string) {
  return render(
    <MemoryRouter initialEntries={[`/callback${search}`]}>
      <Routes>
        <Route path="/callback" element={<AuthCallback onAuthenticated={vi.fn()} />} />
      </Routes>
    </MemoryRouter>
  );
}

describe("AuthCallback sign-in errors", () => {
  it("explains a sign-in refused for a missing second factor", async () => {
    renderCallback("?error=second_factor_required");

    expect(await screen.findByText("Second factor required")).toBeInTheDocument();
    expect(screen.getByText(/requires a second factor/)).toBeInTheDocument();
    expect(screen.queryByText("second_factor_required")).not.toBeInTheDocument();
  });

  it("shows any other provider error as it came", async () => {
    renderCallback("?error=access_denied");

    expect(await screen.findByText("Authentication Failed")).toBeInTheDocument();
    expect(screen.getByText("access_denied")).toBeInTheDocument();
  });
});
