// A forgotten password: asking for the code, and choosing a new password with it.
import type { FormEvent } from "react";
import { AuthField, CODE_FIELD, EMAIL_FIELD, SubmitButton } from "./entryParts";
import { completePasswordReset, requestPasswordReset } from "./entryApi";
import { formatVerificationCode } from "./verificationCode";
import type { Entry } from "./useEntry";

export function ResetRequestScreen({ entry }: { entry: Entry }) {
  const { form, fill, busy, go, setPhase, setNotice } = entry;
  const request = entry.onSubmit(async () => {
    setNotice(await requestPasswordReset(form.email));
    setPhase("reset-complete");
  });
  return (
    <form className="bg-auth-form" onSubmit={request}>
      <AuthField {...EMAIL_FIELD} id="auth-reset-email" autoFocus value={form.email} onChange={email => fill({ email })} />
      <SubmitButton variant="primary" size={48} busy={busy}>Send reset instructions</SubmitButton>
      <small className="bg-auth-links"><button type="button" onClick={() => go("login")}>Back to log in</button></small>
    </form>
  );
}

export function NewPasswordScreen({ entry }: { entry: Entry }) {
  const { form, fill, busy, go, run, setPhase, setError, setNotice } = entry;
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (form.newPassword !== form.confirmNewPassword) { setError("Passwords do not match."); return; }
    void run(async () => {
      await completePasswordReset(form.email.trim(), form.resetToken.trim(), form.newPassword);
      fill({ password: "", newPassword: "", confirmNewPassword: "" });
      setNotice("Password reset. Existing sessions were revoked. Log in with your new password.");
      setPhase("login");
    });
  };
  return (
    <form className="bg-auth-form" onSubmit={save}>
      <AuthField {...EMAIL_FIELD} id="auth-reset-email-confirm" value={form.email} onChange={email => fill({ email })} />
      <AuthField {...CODE_FIELD} id="auth-reset-token" label="Reset code" placeholder="Reset code · 123-123" autoFocus
        value={form.resetToken} onChange={value => fill({ resetToken: formatVerificationCode(value) })} />
      <AuthField id="auth-reset-new-password" label="New password" type="password" value={form.newPassword}
        onChange={newPassword => fill({ newPassword })} autoComplete="new-password" minLength={8} required />
      <AuthField id="auth-reset-confirm-password" label="Confirm new password" type="password" value={form.confirmNewPassword}
        onChange={confirmNewPassword => fill({ confirmNewPassword })} autoComplete="new-password" minLength={8} required />
      <SubmitButton variant="primary" size={48} busy={busy}>Reset password</SubmitButton>
      <small className="bg-auth-links"><button type="button" onClick={() => go("reset-request")}>Send a new reset code</button></small>
    </form>
  );
}
