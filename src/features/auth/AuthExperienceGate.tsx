import { playTrace, playTraceSpan } from "../playback/playTrace";
import React, { lazy, Suspense, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  getBeatGalerInstallationId,
  registerBeatGalerAccount,
  verifyBeatGalerSignup,
  resendBeatGalerSignup,
  resumeBeatGalerSignup,
  resolveBeatGalerCloudApi,
  restoreBeatGalerSession,
  settleBeatGalerLogout,
  storeWebCookieSession,
  type BeatGalerAccount,
  type OAuthProvider,
} from "./webSession";
import { loginBeatGalerAccount } from "./webSignIn";
import { Button, GlassObject, Overlay } from "../../design-system/components";
import "../../design-system/tokens.css";
import "../../design-system/system.css";
import { AuthField, AuthNote, AuthSpinner, SubmitButton } from "./authEntryParts";
import { sanitizeUserVisibleText } from "../../lib/userVisibleError";
import { setActiveWebAccountId } from "./activeWebAccount";
import { formatSignupVerificationCode } from "./signupVerificationCode";
import { failureReason, forgetAccount, identifyAccount, track } from "../analytics/analytics";

type Phase = "login" | "register" | "signup-verify" | "mfa" | "reset-request" | "reset-complete" | "offline";
/** Log in and create account start with two buttons; "Continue with email" becomes the field, and continuing reveals the rest of the form. */
type EmailStep = "start" | "typing" | "rest";
type OAuthState = "idle" | "opening" | "polling" | "blocked" | "cancelled" | "error";

// The Landing behind the object. Its code is asked for only when the gate has something to show, never while a session is being restored.
const LandingBackdrop = lazy(() => import("../design/LANDING/LandingPage"));
const stay = () => {};

type PublicAuthError = Error & { status?: number; code?: string; mfa_required?: boolean };

function humanError(error: unknown): string {
  const value = error as { message?: string; code?: string } | null;
  const fallback = value?.message || "Something went wrong. Try again.";
  return sanitizeUserVisibleText(fallback);
}

async function publicAuthRequest(path: string, body: Record<string, unknown>) {
  const base = await resolveBeatGalerCloudApi();
  let response: Response;
  let text: string;
  try {
    response = await fetch(`${base}${path}`, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "X-BeatGaler-Client": "web",
      },
      body: JSON.stringify(body),
    });
    text = await response.text();
  } catch (error) {
    const offline = typeof navigator !== "undefined" && navigator.onLine === false;
    throw Object.assign(new Error(offline ? "BeatGaler Cloud is offline. Check your connection and try again." : "Could not reach BeatGaler Cloud. Try again."), {
      code: offline ? "CLOUD_OFFLINE" : "CLOUD_UNREACHABLE",
    });
  }
  let payload: any = {};
  try { payload = text ? JSON.parse(text) : {}; } catch { payload = { error: text }; }
  if (!response.ok) {
    throw Object.assign(new Error(payload?.error || `BeatGaler Cloud HTTP ${response.status}`), {
      status: response.status,
      code: payload?.code || `HTTP_${response.status}`,
      ...payload,
    }) as PublicAuthError;
  }
  return payload;
}

/** How long a provider sign-in lasts, here and in the Cloud. */
const OAUTH_WAIT_MS = 10 * 60 * 1000;
const OAUTH_RETURN_KEY = "beatgaler:oauth-return:v1";
/** A sign-in started at a provider. `from`: the page to go back to, when this same tab left for the provider. */
type OAuthFlow = { provider: OAuthProvider; signingUp: boolean; flowId: string; startedAt: number; from?: string };
type StartedOAuth = OAuthFlow & { authorizationUrl: string };

async function startWebOAuth(provider: OAuthProvider, signingUp: boolean): Promise<StartedOAuth> {
  await settleBeatGalerLogout();
  const beatgalerUserId = await getBeatGalerInstallationId();
  // Said explicitly: without it, a session cookie this browser still holds turns the sign-in into "connect provider".
  const started = await publicAuthRequest("/auth/oauth/start", { provider, beatgalerUserId, purpose: "login" });
  if (!started.authorization_url || !started.flow_id) throw new Error("Could not start provider sign-in. Try again.");
  return { provider, signingUp, flowId: String(started.flow_id), authorizationUrl: String(started.authorization_url), startedAt: Date.now() };
}

/** The account, once the provider sign-in is finished; null until then. The Cloud only answers the browser that started it (its HttpOnly cookie). */
async function pollOAuth(flow: OAuthFlow): Promise<BeatGalerAccount | null> {
  const result = await publicAuthRequest("/auth/oauth/poll", { flowId: flow.flowId, beatgalerUserId: await getBeatGalerInstallationId() });
  if (result?.pending) return null;
  forgetOAuthReturn();
  if (flow.from) {
    window.history.replaceState(null, "", flow.from);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }
  const user = await storeWebCookieSession(result);
  track(flow.signingUp ? "signup_completed" : "login_completed", { method: flow.provider });
  return user;
}

/** The network or the Cloud failed for a moment: the sign-in itself is still good. */
function isPassingFailure(error: unknown): boolean {
  const { code, status = 0 } = error as PublicAuthError;
  return code === "CLOUD_OFFLINE" || code === "CLOUD_UNREACHABLE" || status === 429 || status > 500;
}

// This tab leaves for the provider: it keeps which sign-in to ask about when it is back. The flow id alone opens nothing.
function rememberOAuthReturn({ provider, signingUp, flowId, startedAt }: OAuthFlow) {
  const { pathname, search, hash } = window.location;
  try { sessionStorage.setItem(OAUTH_RETURN_KEY, JSON.stringify({ provider, signingUp, flowId, startedAt, from: pathname + search + hash } satisfies OAuthFlow)); } catch { /* no storage: sign in again */ }
}
function forgetOAuthReturn() {
  try { sessionStorage.removeItem(OAUTH_RETURN_KEY); } catch { /* nothing was kept */ }
}

/** The saved session or, back from the provider in this same tab, the one just earned there. */
async function restoreAccount(): Promise<BeatGalerAccount | null> {
  const restored = await restoreBeatGalerSession();
  if (restored) return restored;
  let flow: OAuthFlow | null = null;
  try { flow = JSON.parse(sessionStorage.getItem(OAUTH_RETURN_KEY) ?? "null"); } catch { /* no storage */ }
  if (!flow || Date.now() - flow.startedAt >= OAUTH_WAIT_MS) return null;
  try { return await pollOAuth(flow); }
  catch (error) {
    if (!isPassingFailure(error)) forgetOAuthReturn();
    throw error;
  }
}

/**
 * The session gate. Without an account it shows the entry: the system's glass object floating over the Landing, one state per phase.
 * `onClose` is where closing the object (X, Escape, a click outside) leads; without it the object cannot be closed.
 */
export default function AuthExperienceGate({ children, initialPhase = "login", onAuthenticated, onClose }: {
  children: React.ReactNode; initialPhase?: "login" | "register"; onAuthenticated?: () => void; onClose?: () => void;
}) {
  const [account, setAccount] = useState<BeatGalerAccount | null>(null);
  const authRunRef = useRef(0);
  const [checking, setChecking] = useState(true);
  const [phase, setPhase] = useState<Phase>(initialPhase);
  const [emailStep, setEmailStep] = useState<EmailStep>(() => (
    initialPhase === "login" && typeof window !== "undefined" && new URLSearchParams(window.location.search).get("method") === "email"
      ? "typing" : "start"
  ));
  const [entered, setEntered] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [identifier, setIdentifier] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [passwordShown, setPasswordShown] = useState(false);
  const [mfaCode, setMfaCode] = useState("");
  const [useRecoveryCode, setUseRecoveryCode] = useState(false);
  const [signupId, setSignupId] = useState("");
  const [signupCode, setSignupCode] = useState("");
  const signupResumeChecked = useRef(false);
  const [resetToken, setResetToken] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [oauthState, setOauthState] = useState<OAuthState>("idle");
  const [oauthProvider, setOauthProvider] = useState<OAuthProvider | null>(null);
  const [oauthFlow, setOauthFlow] = useState<StartedOAuth | null>(null);
  // Only the newest attempt may change what is shown: starting another one or cancelling leaves the earlier ones behind.
  const oauthAttempt = useRef(0);
  const oauthPopup = useRef<Window | null>(null);
  const [offline, setOffline] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let cancelled = false;
    const run = ++authRunRef.current;
    playTrace("AUTH_SESSION_START");
    const endRestore = playTraceSpan("AUTH_RESTORE");
    void restoreAccount()
      .then(value => {
        endRestore("done", { auth_session: value ? "restored" : "signed_out", cancelled });
        if (!cancelled && run === authRunRef.current) {
          setAccount(value);
        }
      })
      .catch(errorValue => {
        endRestore("error", { auth_session: "unknown", cancelled });
        if (cancelled || run !== authRunRef.current) return;
        const code = String((errorValue as { code?: string })?.code || "");
        if (["CLOUD_OFFLINE", "CLOUD_UNREACHABLE", "CLOUD_TIMEOUT"].includes(code)) {
          setPhase("offline");
          setError(humanError(errorValue));
        } else {
          setError(humanError(errorValue));
        }
      })
      .finally(() => { if (!cancelled && run === authRunRef.current) setChecking(false); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (checking || account || (phase !== "login" && phase !== "register") || signupResumeChecked.current) return;
    signupResumeChecked.current = true;
    void resumeBeatGalerSignup().then(result => {
      if ('signup_pending' in result) {
        if (result.status === "ACTIVE") { setPhase("login"); setNotice("Your account is ready. Log in with your email."); }
        else if (result.signup_id) {
          setSignupId(result.signup_id);
          setPhase("signup-verify");
        }
      } else { track("signup_completed", { method: "email" }); setAccount(result); }
    }).catch(() => {});
  }, [checking, account, phase]);

  useEffect(() => {
    const handleLoggedOut = (event: Event) => {
      // E3: a sign-out the account caused itself (e.g. email change) explains why and keeps the address to sign in with.
      const detail = (event as CustomEvent<{ notice?: string; email?: string } | null>).detail;
      authRunRef.current += 1;
      setActiveWebAccountId(null);
      forgetAccount();
      flushSync(() => setAccount(null));
      setChecking(false);
      setPhase("login");
      setBusy(false);
      setError(null);
      setNotice(typeof detail?.notice === "string" ? detail.notice : null);
      setIdentifier(typeof detail?.email === "string" ? detail.email : "");
      setEmailStep(typeof detail?.email === "string" && detail.email ? "rest" : "start");
      setPassword("");
      setMfaCode("");
      setUseRecoveryCode(false);
    };
    const handleUpdated = (event: Event) => {
      const user = (event as CustomEvent<BeatGalerAccount>).detail;
      if (!user?.id) return;
      authRunRef.current += 1;
      setActiveWebAccountId(user.id);
      setAccount(user);
      setChecking(false);
    };
    window.addEventListener("beatgaler:account-logged-out", handleLoggedOut);
    window.addEventListener("beatgaler:account-updated", handleUpdated);
    return () => {
      window.removeEventListener("beatgaler:account-logged-out", handleLoggedOut);
      window.removeEventListener("beatgaler:account-updated", handleUpdated);
    };
  }, []);

  useEffect(() => {
    headingRef.current?.focus();
  }, [phase]);

  useEffect(() => {
    const online = () => {
      setOffline(false);
      setError(null);
      if (phase === "offline") setNotice("Connection restored. You can retry now.");
    };
    // The step and what was typed stay: going to the mail app for the code often cuts the connection for a moment.
    const lost = () => setOffline(true);
    window.addEventListener("online", online);
    window.addEventListener("offline", lost);
    return () => {
      window.removeEventListener("online", online);
      window.removeEventListener("offline", lost);
    };
  }, [phase]);

  // The ring goes soft one frame after the entry appears, so it is seen happening when coming from the Landing.
  const entryShown = !checking && !account?.id;
  useEffect(() => {
    if (!entryShown) { setEntered(false); return; }
    const frame = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(frame);
  }, [entryShown]);

  // Medición: hasta dónde llega quien se registra.
  useEffect(() => {
    if (entryShown && phase === "register") track("signup_viewed");
    else if (entryShown && phase === "signup-verify") track("signup_code_shown");
  }, [entryShown, phase]);

  useEffect(() => { if (account?.id) onAuthenticated?.(); }, [account?.id, onAuthenticated]);
  // Medición: solo viaja el identificador de la cuenta. Enlaza lo que el visitante hizo antes de entrar en esta misma carga de página.
  useEffect(() => { if (account?.id) identifyAccount(account.id); }, [account?.id]);

  if (account?.id) return <React.Fragment key={account.id}>{children}</React.Fragment>;
  if (checking) return <main className="bg-auth-shell bg-root bg-dark" aria-busy="true"><div className="bg-auth-card--loading"><AuthSpinner label="Loading account"/><span>Loading your account…</span></div></main>;

  const go = (next: Phase) => {
    setPhase(next);
    // Back at log in with an address already typed, its form is shown whole.
    setEmailStep(next === "login" && identifier ? "rest" : "start");
    setError(null);
    setNotice(null);
    setBusy(false);
  };

  const continueWithEmail = (event: React.FormEvent) => {
    event.preventDefault();
    if ((phase === "register" ? email : identifier).trim()) setEmailStep("rest");
  };

  const handleLogin = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    playTrace("AUTH_SESSION_START", { flow: "login" });
    setBusy(true); setError(null); setNotice(null);
    try {
      const user = await loginBeatGalerAccount(identifier, password, "");
      track("login_completed", { method: "email" });
      setAccount(user);
    } catch (errorValue: any) {
      if (errorValue?.mfa_required) {
        setPhase("mfa");
        setError(null);
        setNotice("Enter your authenticator code or a recovery code to continue.");
      } else {
        setError(humanError(errorValue));
      }
    } finally { setBusy(false); }
  };

  const handleMfa = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    playTrace("AUTH_SESSION_START", { flow: "mfa" });
    setBusy(true); setError(null);
    try {
      const user = await loginBeatGalerAccount(identifier, password, mfaCode.trim());
      track("login_completed", { method: "email" });
      setAccount(user);
    } catch (errorValue) {
      setError(humanError(errorValue));
    } finally { setBusy(false); }
  };

  const handleRegister = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError(null); setNotice(null);
    track("signup_started", { method: "email" });
    try {
      const result = await registerBeatGalerAccount(email, password);
      if ('signup_pending' in result) {
        setPassword("");
        if (result.signup_id) {
          setSignupId(result.signup_id);
          setSignupCode("");
          setPhase("signup-verify");
          if (result.recovered) setNotice("Your signup is ready to continue. Enter the code from your email, or select Resend code for a new one.");
        } else {
          setPhase("login");
          setNotice("If this address is eligible, verification instructions will arrive shortly.");
        }
      } else { track("signup_completed", { method: "email" }); setAccount(result); }
    } catch (errorValue) {
      track("signup_failed", { method: "email", step: "form", reason: failureReason(errorValue) });
      setError(humanError(errorValue));
    } finally { setBusy(false); }
  };

  const confirmSignup = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const codeInput = event.currentTarget instanceof HTMLFormElement
      ? event.currentTarget.elements.namedItem("code") as HTMLInputElement | null
      : null;
    const submittedCode = formatSignupVerificationCode(codeInput?.value || "");
    if (!/^[0-9]{3}-[0-9]{3}$/.test(submittedCode)) {
      setError("Enter the six-digit code from the newest email.");
      return;
    }
    setSignupCode(submittedCode);
    setBusy(true); setError(null); setNotice(null);
    try {
      const result = await verifyBeatGalerSignup(signupId, submittedCode);
      if ('signup_pending' in result) {
        if (result.status === "ACTIVE") { track("signup_completed", { method: "email" }); setPhase("login"); setNotice("Your account is ready. Log in with your email."); }
        else setNotice("Account setup is still in progress. Retry status shortly.");
      }
      else { track("signup_completed", { method: "email" }); setAccount(result); }
    } catch (errorValue) {
      track("signup_failed", { method: "email", step: "code", reason: failureReason(errorValue) });
      setError(humanError(errorValue));
    }
    finally { setBusy(false); }
  };

  const resendSignup = async () => {
    if (busy) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      await resendBeatGalerSignup(signupId);
      setSignupCode("");
      setNotice("A new code will arrive shortly. Enter the code from the newest email.");
    }
    catch (errorValue) { setError(humanError(errorValue)); }
    finally { setBusy(false); }
  };

  const retrySignup = async () => {
    if (busy) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      const result = await resumeBeatGalerSignup(signupId);
      if ('signup_pending' in result) {
        if (result.status === "ACTIVE") { track("signup_completed", { method: "email" }); setPhase("login"); setNotice("Your account is ready. Log in with your email."); }
        else setNotice("Account setup is still in progress.");
      }
      else { track("signup_completed", { method: "email" }); setAccount(result); }
    } catch (errorValue) { setError(humanError(errorValue)); }
    finally { setBusy(false); }
  };

  const requestReset = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      const result = await publicAuthRequest("/auth/password/reset/request", { email });
      setNotice(String(result?.message || "If that email belongs to an account, a reset message was sent."));
      setPhase("reset-complete");
    } catch (errorValue) {
      setError(humanError(errorValue));
    } finally { setBusy(false); }
  };

  const completeReset = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (newPassword !== confirmNewPassword) { setError("Passwords do not match."); return; }
    setBusy(true); setError(null); setNotice(null);
    try {
      await publicAuthRequest("/auth/password/reset/complete", { email: email.trim(), code: resetToken.trim(), newPassword });
      setPassword("");
      setNewPassword("");
      setConfirmNewPassword("");
      setNotice("Password reset. Existing sessions were revoked. Log in with your new password.");
      setPhase("login");
    } catch (errorValue) {
      setError(humanError(errorValue));
    } finally { setBusy(false); }
  };

  /** Signs in with a provider in its own window. `opened`: a link of the blocked notice is opening that page, so only its end is awaited. */
  const beginOAuth = async (provider: OAuthProvider, opened?: StartedOAuth) => {
    if (busy) return;
    const attempt = ++oauthAttempt.current;
    const replaced = () => attempt !== oauthAttempt.current;
    setBusy(true); setError(null); setNotice(null); setOauthProvider(provider); setOauthState("opening");
    // Medición: con un proveedor externo, registro o inicio de sesión se distinguen por la pantalla desde la que se pulsó.
    const signingUp = opened ? opened.signingUp : phase === "register";
    if (signingUp && !opened) track("signup_started", { method: provider });
    const failed = (reason: string) => { if (signingUp) track("signup_failed", { method: provider, step: "provider", reason }); };
    try {
      const flow = opened ?? await startWebOAuth(provider, signingUp);
      if (replaced()) { failed("CANCELLED"); return; }
      const popup = opened ? null : window.open(flow.authorizationUrl, "beatgaler-oauth", "popup,width=540,height=720,resizable=yes,scrollbars=yes");
      oauthPopup.current = popup;
      if (!popup && !opened) {
        failed("POPUP_BLOCKED");
        setOauthFlow(flow);
        setOauthState("blocked");
        return;
      }
      setOauthState("polling");
      for (;;) {
        await new Promise(resolve => window.setTimeout(resolve, 900));
        if (replaced()) { failed("CANCELLED"); return; }
        if (Date.now() - flow.startedAt >= OAUTH_WAIT_MS) {
          failed("TIMEOUT");
          setOauthState("error");
          setError("Provider sign-in timed out. Retry to start a fresh sign-in.");
          return;
        }
        // Looked at before asking: whoever finishes and closes the window at once is signed in all the same.
        const closed = popup?.closed;
        const user = await pollOAuth(flow).catch(errorValue => {
          if (!isPassingFailure(errorValue)) throw errorValue;
          return undefined;
        });
        if (user) {
          oauthPopup.current?.close();
          setOauthState("idle");
          setAccount(user);
          return;
        }
        if (closed && user === null && !replaced()) {
          failed("POPUP_CLOSED");
          setOauthState("cancelled");
          setNotice("Provider window closed before sign-in finished. Retry to continue.");
          return;
        }
      }
    } catch (errorValue) {
      failed(failureReason(errorValue));
      if (replaced()) return;
      setOauthState("error");
      setError(humanError(errorValue));
    } finally {
      if (!replaced()) setBusy(false);
    }
  };

  const cancelOAuth = () => {
    oauthAttempt.current += 1;
    oauthPopup.current?.close();
    oauthPopup.current = null;
    forgetOAuthReturn();
    setOauthState("cancelled");
    setBusy(false);
    setNotice("Provider sign-in cancelled. You can retry whenever you are ready.");
  };

  const retryRestore = async () => {
    if (busy) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      const restored = await restoreAccount();
      if (restored) setAccount(restored);
      else {
        setPhase("login");
      }
    } catch (errorValue) {
      setError(humanError(errorValue));
    } finally { setBusy(false); }
  };


  const registering = phase === "register";
  const title = registering ? "Create account"
    : phase === "signup-verify" ? "Check your email"
    : phase === "mfa" ? "Two-step verification"
      : phase === "reset-request" ? "Reset your password"
          : phase === "reset-complete" ? "Choose a new password"
            : phase === "offline" ? "BeatGaler Cloud is unavailable"
              : "Welcome back";

  // Closing leaves the entry. Offline there is nowhere better to go: the saved session is kept and only retrying helps.
  const close = onClose && phase !== "offline" ? () => {
    if (oauthState === "opening" || oauthState === "polling") cancelOAuth();
    onClose();
  } : undefined;

  const waitingForProvider = oauthState === "polling" || oauthState === "opening";
  const providerStatus = <>
    {waitingForProvider && <div className="bg-auth-oauth" role="status">
      <span><AuthSpinner label="Waiting for provider sign-in"/>Finish sign-in in the provider window.</span>
      <div><Button size={36} onClick={cancelOAuth}>Cancel</Button></div>
    </div>}
    {oauthState === "blocked" && <div className="bg-auth-oauth">
      <span><strong>Popup blocked.</strong> Allow popups and retry, open the provider in a new tab, or continue in this tab.</span>
      <div>
        <Button size={36} onClick={() => oauthProvider && void beginOAuth(oauthProvider)}>Retry popup</Button>
        {oauthFlow && <a className="bg-btn" data-size="36" href={oauthFlow.authorizationUrl} target="_blank" rel="noreferrer" onClick={() => void beginOAuth(oauthFlow.provider, oauthFlow)}>Open new tab</a>}
        {oauthFlow && <Button size={36} onClick={() => {
          rememberOAuthReturn(oauthFlow);
          // Awaited here too: Back may bring this very page again instead of loading a new one.
          void beginOAuth(oauthFlow.provider, oauthFlow);
          window.location.assign(oauthFlow.authorizationUrl);
        }}>Continue in this tab</Button>}
      </div>
    </div>}
    {oauthState === "cancelled" && oauthProvider && <Button size={36} onClick={() => void beginOAuth(oauthProvider)}>Retry provider sign-in</Button>}
  </>;

  return <div className="bg-auth-entry" data-open={entered ? "" : undefined}>
    <Suspense fallback={null}><LandingBackdrop behind /></Suspense>
    <main className="bg-auth-shell bg-root bg-dark" aria-labelledby="beatgaler-auth-title">
      <Overlay onClose={close ?? stay}>
        <GlassObject size="small" labelledBy="beatgaler-auth-title" onClose={close}>
          <div className="bg-auth-body">
            <h1 ref={headingRef} tabIndex={-1} id="beatgaler-auth-title" className="bg-auth-title">{title}</h1>
            <p className="bg-auth-subtitle">
              {registering ? "A private place for your beats."
                : phase === "signup-verify" ? "If this email can be used, a 6-digit code is on its way."
                : phase === "mfa" ? "Use your authenticator or one unused recovery code."
                  : phase === "reset-request" ? "We will send reset instructions without revealing whether an account exists."
                      : phase === "reset-complete" ? "Enter the 6-digit code from the email and set a new password."
                        : phase === "offline" ? "Your saved session was kept. Retry when your connection is back."
                          : "Log in to your account."}
            </p>

            <div className="bg-auth-live" aria-live="polite" aria-atomic="true">
              {notice && <AuthNote tone="notice">{notice}</AuthNote>}
              {offline ? <AuthNote tone="notice">You're offline. Nothing here is lost.</AuthNote>
                : error && <AuthNote tone="error">{error}</AuthNote>}
            </div>

            {(phase === "login" || registering) && <form className="bg-auth-form" onSubmit={emailStep !== "rest" ? continueWithEmail : registering ? handleRegister : handleLogin}>
              <Button variant={emailStep === "rest" ? "normal" : "primary"} size={48} disabled={busy} onClick={() => void beginOAuth("x")}>Continue with X</Button>
              {providerStatus}
              {emailStep === "start"
                ? <Button size={48} onClick={() => setEmailStep("typing")}>Continue with email</Button>
                : registering
                  ? <AuthField id="auth-register-email" label="Email" placeholder="you@email.com" type="email" autoFocus={emailStep === "typing"} value={email} onChange={setEmail} autoComplete="email" autoCapitalize="none" autoCorrect="off" required
                      end={emailStep === "typing" && <SubmitButton variant="primary" size={36} icon="back" label="Continue" />} />
                  : <AuthField id="auth-login-identifier" label="Email" placeholder="you@email.com" type="email" autoFocus={emailStep === "typing"} value={identifier} onChange={setIdentifier} autoComplete="email" autoCapitalize="none" autoCorrect="off" spellCheck={false} required
                      end={emailStep === "typing" && <SubmitButton variant="primary" size={36} icon="back" label="Continue" />} />}
              {emailStep === "rest" && (registering ? <>
                {/* Typed once: it can be seen. The name is given (its owner changes it in My profile). */}
                <AuthField id="auth-register-password" label="Password" type={passwordShown ? "text" : "password"} autoFocus value={password} onChange={setPassword} autoComplete="new-password" autoCapitalize="none" autoCorrect="off" spellCheck={false} minLength={8} required hint="At least 8 characters."
                  end={<Button variant="bare" size={36} aria-pressed={passwordShown} aria-label="Show password" onClick={() => setPasswordShown(shown => !shown)}>{passwordShown ? "Hide" : "Show"}</Button>} />
                <SubmitButton variant="primary" size={48} busy={busy}>Create account</SubmitButton>
              </> : <>
                <AuthField id="auth-login-password" label="Password" type="password" autoFocus value={password} onChange={setPassword} autoComplete="current-password" required />
                <SubmitButton variant="primary" size={48} busy={busy}>Log in</SubmitButton>
              </>)}
              {registering
                ? <small className="bg-auth-links"><span>Already have an account? <button type="button" onClick={() => go("login")}>Log in</button></span></small>
                : <small className="bg-auth-links">
                    {emailStep !== "start" && <span><button type="button" onClick={() => go("reset-request")}>Forgot password?</button></span>}
                    <span>New here? <button type="button" onClick={() => go("register")}>Sign up</button></span>
                  </small>}
            </form>}

            {phase === "signup-verify" && <form className="bg-auth-form" onSubmit={confirmSignup}>
              <AuthField id="auth-signup-code" name="code" label="Verification code" autoFocus value={signupCode} onChange={value => setSignupCode(formatSignupVerificationCode(value))} inputMode="numeric" autoComplete="one-time-code" maxLength={7} pattern="[0-9]{3}-[0-9]{3}" placeholder="123-123" required />
              <SubmitButton variant="primary" size={48} busy={busy}>Confirm</SubmitButton>
              <Button size={48} disabled={busy} onClick={() => void resendSignup()}>Resend code</Button>
              <small className="bg-auth-links">
                <span><button type="button" disabled={busy} onClick={() => void retrySignup()}>Check setup status</button></span>
                <span><button type="button" onClick={() => go("login")}>Back to log in</button></span>
              </small>
            </form>}

            {phase === "mfa" && <form className="bg-auth-form" onSubmit={handleMfa}>
              <AuthField
                id="auth-login-mfa"
                label={useRecoveryCode ? "Recovery code" : "Authenticator code"}
                autoFocus
                value={mfaCode}
                onChange={value => setMfaCode(useRecoveryCode ? value.trim() : value.replace(/\D/g, "").slice(0, 6))}
                inputMode={useRecoveryCode ? "text" : "numeric"}
                autoComplete="one-time-code"
                maxLength={useRecoveryCode ? 40 : 6}
                required
              />
              <SubmitButton variant="primary" size={48} busy={busy}>Continue</SubmitButton>
              <small className="bg-auth-links">
                <span><button type="button" onClick={() => { setUseRecoveryCode(value => !value); setMfaCode(""); setError(null); }}>{useRecoveryCode ? "Use authenticator code" : "Use a recovery code"}</button></span>
                <span><button type="button" onClick={() => go("login")}>Cancel</button></span>
              </small>
            </form>}

            {phase === "reset-request" && <form className="bg-auth-form" onSubmit={requestReset}>
              <AuthField id="auth-reset-email" label="Email" placeholder="you@email.com" type="email" autoFocus value={email} onChange={setEmail} autoComplete="email" autoCapitalize="none" autoCorrect="off" required />
              <SubmitButton variant="primary" size={48} busy={busy}>Send reset instructions</SubmitButton>
              <small className="bg-auth-links"><button type="button" onClick={() => go("login")}>Back to log in</button></small>
            </form>}

            {phase === "reset-complete" && <form className="bg-auth-form" onSubmit={completeReset}>
              <AuthField id="auth-reset-email-confirm" label="Email" placeholder="you@email.com" type="email" value={email} onChange={setEmail} autoComplete="email" autoCapitalize="none" autoCorrect="off" required />
              <AuthField id="auth-reset-token" name="code" label="Reset code" autoFocus value={resetToken} onChange={value => setResetToken(formatSignupVerificationCode(value))} inputMode="numeric" autoComplete="one-time-code" maxLength={7} pattern="[0-9]{3}-[0-9]{3}" placeholder="Reset code · 123-123" required />
              <AuthField id="auth-reset-new-password" label="New password" type="password" value={newPassword} onChange={setNewPassword} autoComplete="new-password" minLength={8} required />
              <AuthField id="auth-reset-confirm-password" label="Confirm new password" type="password" value={confirmNewPassword} onChange={setConfirmNewPassword} autoComplete="new-password" minLength={8} required />
              <SubmitButton variant="primary" size={48} busy={busy}>Reset password</SubmitButton>
              <small className="bg-auth-links"><button type="button" onClick={() => go("reset-request")}>Send a new reset code</button></small>
            </form>}

            {phase === "offline" && <div className="bg-auth-form">
              <Button variant="primary" size={48} disabled={busy} aria-busy={busy || undefined} onClick={() => void retryRestore()}>{busy && <AuthSpinner />}Retry connection</Button>
              <small className="bg-auth-links"><button type="button" onClick={() => go("login")}>Use another account</button></small>
            </div>}
          </div>
        </GlassObject>
      </Overlay>
    </main>
  </div>;
}
