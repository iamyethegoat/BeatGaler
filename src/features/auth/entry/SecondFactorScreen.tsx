// The second factor of a log in: the authenticator's code or a recovery code.
import { track } from "../../analytics/analytics";
import { playTrace } from "../../playback/playTrace";
import { loginBeatGalerAccount } from "../webSignIn";
import { AuthField, SubmitButton } from "./entryParts";
import type { ScreenProps } from "./useEntry";

export function SecondFactorScreen({ entry, enter }: ScreenProps) {
  const { form, fill, busy, go, setError } = entry;
  const recovery = form.withRecoveryCode;

  const logIn = entry.onSubmit(async () => {
    playTrace("AUTH_SESSION_START", { flow: "mfa" });
    const account = await loginBeatGalerAccount(form.identifier, form.password, form.mfaCode.trim());
    track("login_completed", { method: "email" });
    enter(account);
  }, { keepNotice: true });

  const switchKind = () => { fill({ withRecoveryCode: !recovery, mfaCode: "" }); setError(null); };

  return (
    <form className="bg-auth-form" onSubmit={logIn}>
      <AuthField
        id="auth-login-mfa"
        label={recovery ? "Recovery code" : "Authenticator code"}
        autoFocus
        value={form.mfaCode}
        onChange={value => fill({ mfaCode: recovery ? value.trim() : value.replace(/\D/g, "").slice(0, 6) })}
        inputMode={recovery ? "text" : "numeric"}
        autoComplete="one-time-code"
        maxLength={recovery ? 40 : 6}
        required
      />
      <SubmitButton variant="primary" size={48} busy={busy}>Continue</SubmitButton>
      <small className="bg-auth-links">
        <span><button type="button" onClick={switchKind}>{recovery ? "Use authenticator code" : "Use a recovery code"}</button></span>
        <span><button type="button" onClick={() => go("login")}>Cancel</button></span>
      </small>
    </form>
  );
}
