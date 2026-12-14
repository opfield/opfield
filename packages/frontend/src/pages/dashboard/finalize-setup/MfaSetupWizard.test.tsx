import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@/services/api-base";
import { useAuthStore } from "@/stores/auth";
import type { User } from "@/types";
import { MfaSetupWizard } from "./MfaSetupWizard";

const api = vi.hoisted(() => ({
  beginCurrentUserTotpSetup: vi.fn(),
  confirmCurrentUserTotpSetup: vi.fn(),
  beginCurrentUserPasskeyRegistration: vi.fn(),
  finishCurrentUserPasskeyRegistration: vi.fn(),
  getCurrentUserMfaStatus: vi.fn(),
  verifyCurrentUserStepUp: vi.fn(),
  verifyCurrentUserAccountPassword: vi.fn(),
  requestCurrentUserAccountEmailCode: vi.fn(),
  verifyCurrentUserAccountEmailCode: vi.fn(),
  beginCurrentUserStepUpPasskey: vi.fn(),
  finishCurrentUserStepUpPasskey: vi.fn(),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

vi.mock("@/services/api", () => ({ api }));
vi.mock("sonner", () => ({ toast }));

function accountProofRequired() {
  return new ApiRequestError(
    "Confirm your password or an email code before adding a second factor",
    {
      status: 403,
      code: "ACCOUNT_PROOF_REQUIRED",
    }
  );
}

function signIn(authMethod: User["authMethod"]) {
  useAuthStore.setState({
    user: { id: "user-1", email: "admin@example.test", scopes: [], authMethod } as unknown as User,
    isAuthenticated: true,
    isLoading: false,
  });
}

function renderWizard() {
  render(
    <MfaSetupWizard
      open
      mode="standalone"
      onBack={vi.fn()}
      onConfigured={vi.fn(async () => undefined)}
    />
  );
}

describe("MfaSetupWizard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getCurrentUserMfaStatus.mockResolvedValue({
      totpConfigured: false,
      passkeyCount: 0,
      recoveryCodeCount: 0,
      required: false,
    });
    api.beginCurrentUserTotpSetup
      .mockRejectedValueOnce(accountProofRequired())
      .mockResolvedValueOnce({ secret: "JBSWY3DPEHPK3PXP", uri: "otpauth://totp/Opfield" });
  });

  it("asks for the password before the first authenticator app, then starts the setup again", async () => {
    signIn("password");
    api.verifyCurrentUserAccountPassword.mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderWizard();

    await user.click(screen.getByRole("button", { name: /Authenticator app/ }));

    expect(await screen.findByText("Confirm It's You")).toBeInTheDocument();
    expect(
      screen.getByText("Enter your password to add your first passkey or authenticator app.")
    ).toBeInTheDocument();
    expect(api.beginCurrentUserTotpSetup).toHaveBeenCalledTimes(1);

    await user.type(screen.getByLabelText("Password"), "correct horse");
    await user.click(screen.getByRole("button", { name: "Confirm" }));

    expect(api.verifyCurrentUserAccountPassword).toHaveBeenCalledWith("correct horse");
    await waitFor(() => expect(api.beginCurrentUserTotpSetup).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Manual setup key")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Confirm It's You")).not.toBeInTheDocument());
  });

  it("confirms an account without a password by an emailed code, then starts the setup again", async () => {
    signIn("oidc");
    api.requestCurrentUserAccountEmailCode.mockResolvedValue({ challengeId: "challenge-1" });
    api.verifyCurrentUserAccountEmailCode.mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderWizard();

    await user.click(screen.getByRole("button", { name: /Authenticator app/ }));

    expect(await screen.findByText("Confirm It's You")).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Email me a code" }));
    await user.type(await screen.findByLabelText("Email code"), "123456");
    await user.click(screen.getByRole("button", { name: "Verify" }));

    expect(api.verifyCurrentUserAccountEmailCode).toHaveBeenCalledWith("challenge-1", "123456");
    await waitFor(() => expect(api.beginCurrentUserTotpSetup).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Manual setup key")).toBeInTheDocument();
  });

  it("does not retry when the confirmation is cancelled", async () => {
    signIn("password");
    const user = userEvent.setup();
    renderWizard();

    await user.click(screen.getByRole("button", { name: /Authenticator app/ }));
    expect(await screen.findByText("Confirm It's You")).toBeInTheDocument();
    await user.keyboard("{Escape}");

    await waitFor(() => expect(screen.queryByText("Confirm It's You")).not.toBeInTheDocument());
    expect(api.beginCurrentUserTotpSetup).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Manual setup key")).not.toBeInTheDocument();
  });
});
