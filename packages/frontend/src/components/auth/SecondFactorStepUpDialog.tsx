import { startAuthentication } from "@simplewebauthn/browser";
import { Check, Fingerprint, Mail } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toastApiError } from "@/lib/api-error-toast";
import { api } from "@/services/api";
import { ApiRequestError } from "@/services/api-base";

/**
 * Whether the server refused a second-factor change until the person confirms it is them:
 * with a current second factor, or before the first one with the password or an emailed code.
 */
export function isStepUpRequired(error: unknown): boolean {
  return (
    error instanceof ApiRequestError &&
    (error.code === "MFA_STEP_UP_REQUIRED" || error.code === "ACCOUNT_PROOF_REQUIRED")
  );
}

/**
 * Asks for the proof a second-factor change needs. With a second factor configured that is an
 * authenticator/recovery code or a passkey; before the first one, the password again or a code
 * sent to the account's email. `onConfirmed` runs once the server accepted the proof.
 */
export function SecondFactorStepUpDialog({
  open,
  authMethod,
  totpConfigured,
  passkeyCount,
  onCancel,
  onConfirmed,
}: {
  open: boolean;
  authMethod?: string;
  totpConfigured: boolean;
  passkeyCount: number;
  onCancel: () => void;
  onConfirmed: () => void | Promise<void>;
}) {
  const [stepUpCode, setStepUpCode] = useState("");
  const [stepUpUseRecoveryCode, setStepUpUseRecoveryCode] = useState(false);
  // Before the first second factor: the password again, or an emailed code.
  const [proofPassword, setProofPassword] = useState("");
  const [proofChallengeId, setProofChallengeId] = useState<string | null>(null);
  const [proofCode, setProofCode] = useState("");
  // The step-up check in flight: an authenticator/recovery code, a passkey, the password or an emailed code.
  const [stepUpBusy, setStepUpBusy] = useState<
    "code" | "passkey" | "password" | "email-request" | "email" | null
  >(null);
  // Every request starts from empty fields.
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) {
      setStepUpCode("");
      setStepUpUseRecoveryCode(false);
      setProofPassword("");
      setProofChallengeId(null);
      setProofCode("");
    }
  }

  const hasSecondFactor = totpConfigured || passkeyCount > 0;

  const verifyStepUpCode = async () => {
    setStepUpBusy("code");
    try {
      await api.verifyCurrentUserStepUp(
        stepUpUseRecoveryCode ? { recoveryCode: stepUpCode.trim() } : { totpCode: stepUpCode }
      );
    } catch (error) {
      toastApiError(error, "Invalid authentication code");
      setStepUpBusy(null);
      return;
    }
    setStepUpBusy(null);
    await onConfirmed();
  };

  const verifyAccountPassword = async () => {
    setStepUpBusy("password");
    try {
      await api.verifyCurrentUserAccountPassword(proofPassword);
    } catch (error) {
      toastApiError(error, "Invalid password");
      setStepUpBusy(null);
      return;
    }
    setStepUpBusy(null);
    await onConfirmed();
  };

  const requestAccountEmailCode = async () => {
    setStepUpBusy("email-request");
    try {
      const { challengeId } = await api.requestCurrentUserAccountEmailCode();
      setProofChallengeId(challengeId);
      setProofCode("");
      toast.success("Code sent to your email");
    } catch (error) {
      toastApiError(error, "Failed to send the code");
    } finally {
      setStepUpBusy(null);
    }
  };

  const verifyAccountEmailCode = async () => {
    if (!proofChallengeId) return;
    setStepUpBusy("email");
    try {
      await api.verifyCurrentUserAccountEmailCode(proofChallengeId, proofCode);
    } catch (error) {
      toastApiError(error, "Invalid or expired code");
      setStepUpBusy(null);
      return;
    }
    setStepUpBusy(null);
    await onConfirmed();
  };

  const verifyStepUpPasskey = async () => {
    setStepUpBusy("passkey");
    try {
      const options = await api.beginCurrentUserStepUpPasskey();
      const response = await startAuthentication({ optionsJSON: options as never });
      await api.finishCurrentUserStepUpPasskey(options.challenge, response);
    } catch (error) {
      toastApiError(error, "Passkey verification failed");
      setStepUpBusy(null);
      return;
    }
    setStepUpBusy(null);
    await onConfirmed();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) return;
        onCancel();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Confirm It&apos;s You</DialogTitle>
        </DialogHeader>
        <DialogDescription>
          {hasSecondFactor
            ? "Changing passkeys or your authenticator app requires a current second factor."
            : authMethod === "password"
              ? "Enter your password to add your first passkey or authenticator app."
              : "Confirm with a code sent to your email to add your first passkey or authenticator app."}
        </DialogDescription>
        {!hasSecondFactor && authMethod === "password" && (
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void verifyAccountPassword();
            }}
          >
            <Input
              type="password"
              value={proofPassword}
              aria-label="Password"
              autoComplete="current-password"
              placeholder="Password"
              onChange={(event) => setProofPassword(event.target.value.slice(0, 72))}
            />
            <Button
              type="submit"
              className="shrink-0"
              pending={stepUpBusy === "password"}
              disabled={stepUpBusy !== null || proofPassword.length === 0}
            >
              <Check />
              Confirm
            </Button>
          </form>
        )}
        {!hasSecondFactor && authMethod !== "password" && (
          <div className="flex flex-col gap-2">
            {proofChallengeId && (
              <form
                className="flex gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void verifyAccountEmailCode();
                }}
              >
                <Input
                  value={proofCode}
                  aria-label="Email code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder="6-digit code"
                  onChange={(event) =>
                    setProofCode(event.target.value.replace(/\D/g, "").slice(0, 6))
                  }
                />
                <Button
                  type="submit"
                  className="shrink-0"
                  pending={stepUpBusy === "email"}
                  disabled={stepUpBusy !== null || proofCode.length !== 6}
                >
                  <Check />
                  Verify
                </Button>
              </form>
            )}
            <Button
              variant="outline"
              onClick={() => void requestAccountEmailCode()}
              pending={stepUpBusy === "email-request"}
              disabled={stepUpBusy !== null}
            >
              <Mail />
              {proofChallengeId ? "Send a new code" : "Email me a code"}
            </Button>
          </div>
        )}
        {totpConfigured && (
          <form
            className="flex flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void verifyStepUpCode();
            }}
          >
            <div className="flex gap-2">
              <Input
                value={stepUpCode}
                aria-label={stepUpUseRecoveryCode ? "Recovery code" : "Authentication code"}
                inputMode={stepUpUseRecoveryCode ? "text" : "numeric"}
                autoComplete="one-time-code"
                placeholder={stepUpUseRecoveryCode ? "Recovery code" : "6-digit code"}
                onChange={(event) =>
                  setStepUpCode(
                    stepUpUseRecoveryCode
                      ? event.target.value.slice(0, 64)
                      : event.target.value.replace(/\D/g, "").slice(0, 6)
                  )
                }
              />
              <Button
                type="submit"
                className="shrink-0"
                pending={stepUpBusy === "code"}
                disabled={
                  stepUpBusy !== null ||
                  (stepUpUseRecoveryCode ? stepUpCode.trim().length < 6 : stepUpCode.length !== 6)
                }
              >
                <Check />
                Verify
              </Button>
            </div>
            <Button
              type="button"
              variant="link"
              size="inline"
              className="self-start text-xs"
              onClick={() => {
                setStepUpUseRecoveryCode((current) => !current);
                setStepUpCode("");
              }}
            >
              {stepUpUseRecoveryCode ? "Use authenticator app code" : "Use a recovery code"}
            </Button>
          </form>
        )}
        {passkeyCount > 0 && (
          <Button
            variant="outline"
            onClick={() => void verifyStepUpPasskey()}
            pending={stepUpBusy === "passkey"}
            disabled={stepUpBusy !== null}
          >
            <Fingerprint />
            Use a passkey
          </Button>
        )}
      </DialogContent>
    </Dialog>
  );
}
