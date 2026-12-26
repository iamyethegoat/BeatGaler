// Log in and create account: X or email. The email opens in steps: the field first, then the password.
import type { FormEvent } from "react";
import { Button } from "../../../design-system/components";
import { failureReason, track } from "../../analytics/analytics";
import { playTrace } from "../../playback/playTrace";
import { accountNameOf, registerBeatGalerAccount } from "../webSession";
import { loginBeatGalerAccount } from "../webSignIn";
import { AuthField, EMAIL_FIELD, SubmitButton } from "./entryParts";
import { ProviderStatus } from "./ProviderStatus";
import type { ScreenProps } from "./useEntry";
import type { OAuthSignIn } from "./useOAuthSignIn";

export function EmailScreen({ entry, enter, oauth }: ScreenProps & { oauth: OAuthSignIn }) {
  const { phase, emailStep, setEmailStep, form, fill, busy, go, setPhase, setNotice } = entry;
  const registering = phase === "register";

  const continueWithEmail = (event: FormEvent) => {
    event.preventDefault();
    if ((registering ? form.email : form.identifier).trim()) setEmailStep("rest");
  };

  const logIn = entry.onSubmit(async () => {
    playTrace("AUTH_SESSION_START", { flow: "login" });
    try {
      const account = await loginBeatGalerAccount(form.identifier, form.password, "");
      track("login_completed", { method: "email" });
      enter(account);
    } catch (failure) {
      if (!(failure as { mfa_required?: boolean })?.mfa_required) throw failure;
      setPhase("mfa");
      setNotice("Enter your authenticator code or a recovery code to continue.");
    }
  });

  const createAccount = entry.onSubmit(async () => {
    track("signup_started", { method: "email" });
    try {
      const result = await registerBeatGalerAccount(form.name, form.email, form.password);
      if (!("signup_pending" in result)) {
        track("signup_completed", { method: "email" });
        enter(result);
        return;
      }
      fill({ password: "" });
      if (!result.signup_id) {
        setPhase("login");
        setNotice("If this address is eligible, verification instructions will arrive shortly.");
        return;
      }
      fill({ signupId: result.signup_id, signupCode: "" });
      setPhase("signup-verify");
      if (result.recovered) {
        setNotice("Your signup is ready to continue. Enter the code from your email, or select Resend code for a new one.");
      }
    } catch (failure) {
      track("signup_failed", { method: "email", step: "form", reason: failureReason(failure) });
      throw failure;
    }
  });

  const askingEmail = emailStep === "typing";
  const continueArrow = askingEmail && <SubmitButton variant="primary" size={36} icon="back" label="Continue" />;
  return (
    <form className="bg-auth-form" onSubmit={emailStep !== "rest" ? continueWithEmail : registering ? createAccount : logIn}>
      <Button variant={emailStep === "rest" ? "normal" : "primary"} size={48} disabled={busy} onClick={() => void oauth.begin("x")}>Continue with X</Button>
      <ProviderStatus oauth={oauth} />
      {emailStep === "start"
        ? <Button size={48} onClick={() => setEmailStep("typing")}>Continue with email</Button>
        : registering
          ? <AuthField {...EMAIL_FIELD} id="auth-register-email" autoFocus={askingEmail}
              value={form.email} onChange={email => fill({ email })} end={continueArrow} />
          : <AuthField {...EMAIL_FIELD} id="auth-login-identifier" autoFocus={askingEmail} spellCheck={false}
              value={form.identifier} onChange={identifier => fill({ identifier })} end={continueArrow} />}
      {emailStep === "rest" && (registering ? <>
        {/* The name is asked once, here: its owner can change it later in My profile. */}
        <AuthField id="auth-register-name" label="Name" placeholder="yourname" autoFocus
          value={form.name} onChange={typed => fill({ name: accountNameOf(typed) })}
          autoComplete="nickname" autoCapitalize="none" autoCorrect="off" spellCheck={false} minLength={3} required
          pattern=".*[a-z._]" title="A name can't end in a number."
          hint="Your @ is this name and your number." />
        {/* Typed once: it can be seen. */}
        <AuthField id="auth-register-password" label="Password" type={form.passwordShown ? "text" : "password"}
          value={form.password} onChange={password => fill({ password })}
          autoComplete="new-password" autoCapitalize="none" autoCorrect="off" spellCheck={false} minLength={8} required
          hint="At least 8 characters."
          end={<Button variant="bare" size={36} aria-pressed={form.passwordShown} aria-label="Show password"
            onClick={() => fill({ passwordShown: !form.passwordShown })}>{form.passwordShown ? "Hide" : "Show"}</Button>} />
        <SubmitButton variant="primary" size={48} busy={busy}>Create account</SubmitButton>
      </> : <>
        <AuthField id="auth-login-password" label="Password" type="password" autoFocus
          value={form.password} onChange={password => fill({ password })} autoComplete="current-password" required />
        <SubmitButton variant="primary" size={48} busy={busy}>Log in</SubmitButton>
      </>)}
      {registering
        ? <small className="bg-auth-links"><span>Already have an account? <button type="button" onClick={() => go("login")}>Log in</button></span></small>
        : <small className="bg-auth-links">
            {emailStep !== "start" && <span><button type="button" onClick={() => go("reset-request")}>Forgot password?</button></span>}
            <span>New here? <button type="button" onClick={() => go("register")}>Sign up</button></span>
          </small>}
    </form>
  );
}
