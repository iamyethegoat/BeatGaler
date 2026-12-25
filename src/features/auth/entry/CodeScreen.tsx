// The code emailed to a new account.
import type { FormEvent } from "react";
import { Button } from "../../../design-system/components";
import { failureReason, track } from "../../analytics/analytics";
import { resendBeatGalerSignup, verifyBeatGalerSignup } from "../webSession";
import { AuthField, CODE_FIELD, SubmitButton } from "./entryParts";
import { formatVerificationCode } from "./verificationCode";
import type { ScreenProps } from "./useEntry";

export function CodeScreen({ entry, enter }: ScreenProps) {
  const { form, fill, busy, go, run, setPhase, setEmailStep, setError, setNotice } = entry;

  const confirm = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    // Read from the field itself: a paste or the browser's autofill may not have reached the state.
    const field = event.currentTarget.elements.namedItem("code") as HTMLInputElement | null;
    const code = formatVerificationCode(field?.value || "");
    if (!/^[0-9]{3}-[0-9]{3}$/.test(code)) {
      setError("Enter the six-digit code from the newest email.");
      return;
    }
    fill({ signupCode: code });
    void run(async () => {
      try {
        const result = await verifyBeatGalerSignup(form.signupId, code);
        if (!("signup_pending" in result)) {
          track("signup_completed", { method: "email" });
          enter(result);
        } else if (result.status === "ACTIVE") {
          track("signup_completed", { method: "email" });
          setPhase("login");
          setNotice("Your account is ready. Log in with your email.");
        } else {
          setNotice("Your account is still being set up. Press Confirm again in a moment.");
        }
      } catch (failure) {
        track("signup_failed", { method: "email", step: "code", reason: failureReason(failure) });
        throw failure;
      }
    });
  };

  const resend = () => run(async () => {
    await resendBeatGalerSignup(form.signupId);
    fill({ signupCode: "" });
    setNotice("A new code will arrive shortly. Enter the code from the newest email.");
  });

  return (
    <form className="bg-auth-form" onSubmit={confirm}>
      <AuthField {...CODE_FIELD} id="auth-signup-code" label="Verification code" placeholder="123-123" autoFocus
        value={form.signupCode} onChange={value => fill({ signupCode: formatVerificationCode(value) })} />
      <SubmitButton variant="primary" size={48} busy={busy}>Confirm</SubmitButton>
      <Button size={48} disabled={busy} onClick={() => void resend()}>Resend code</Button>
      <small className="bg-auth-links">
        <span><button type="button" onClick={() => { go("register"); setEmailStep("typing"); }}>Use another email</button></span>
        <span><button type="button" onClick={() => go("login")}>Back to log in</button></span>
      </small>
    </form>
  );
}
