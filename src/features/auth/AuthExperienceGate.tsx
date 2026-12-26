// The session gate. Without an account it shows the entry: the system's glass object floating over the Landing, one screen per phase.
// The screens and the state they share are in entry/; the session itself, in webSession.ts.
import React, { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { later } from "../../components/later";
import { GlassObject, Overlay } from "../../design-system/components";
import "../../design-system/tokens.css";
import "../../design-system/system.css";
import { forgetAccount, identifyAccount, track } from "../analytics/analytics";
import { playTrace, playTraceSpan } from "../playback/playTrace";
import type { BeatGalerAccount } from "./accountTypes";
import { setActiveWebAccountId } from "./activeWebAccount";
import { CodeScreen } from "./entry/CodeScreen";
import { EmailScreen } from "./entry/EmailScreen";
import { humanError, restoreAccount } from "./entry/entryApi";
import { AuthNote, AuthSpinner } from "./entry/entryParts";
import { OfflineScreen } from "./entry/OfflineScreen";
import { NewPasswordScreen, ResetRequestScreen } from "./entry/PasswordResetScreens";
import { SecondFactorScreen } from "./entry/SecondFactorScreen";
import { useEntry, type Phase } from "./entry/useEntry";
import { useOAuthSignIn } from "./entry/useOAuthSignIn";
import { resumeBeatGalerSignup } from "./webSession";

// The Landing behind the object. Its code is asked for only when the gate has something to show, never while a session is being restored.
const LandingBackdrop = later(() => import("../design/LANDING/LandingPage").then((page) => page.default), { decorative: true });
const stay = () => {};

const HEADINGS: Record<Phase, { title: string; subtitle: string }> = {
  login: { title: "Welcome back", subtitle: "Log in to your account." },
  register: { title: "Create account", subtitle: "A private place for your beats." },
  "signup-verify": { title: "Check your email", subtitle: "If this email can be used, a 6-digit code is on its way." },
  mfa: { title: "Two-step verification", subtitle: "Use your authenticator or one unused recovery code." },
  "reset-request": {
    title: "Reset your password",
    subtitle: "We will send reset instructions without revealing whether an account exists.",
  },
  "reset-complete": { title: "Choose a new password", subtitle: "Enter the 6-digit code from the email and set a new password." },
  offline: { title: "BeatGaler Cloud is unavailable", subtitle: "Your saved session was kept. Retry when your connection is back." },
};

/** `onClose` is where closing the object (X, Escape, a click outside) leads; without it the object cannot be closed. */
export default function AuthExperienceGate({ children, initialPhase = "login", onAuthenticated, onClose }: {
  children: React.ReactNode; initialPhase?: "login" | "register"; onAuthenticated?: () => void; onClose?: () => void;
}) {
  const [account, setAccount] = useState<BeatGalerAccount | null>(null);
  const [checking, setChecking] = useState(true);
  const [entered, setEntered] = useState(false);
  const entry = useEntry(initialPhase);
  const oauth = useOAuthSignIn({ entry, enter: setAccount });
  const { phase, setPhase, setError, setNotice, fill, restart } = entry;
  /** A sign-out or a newer account leaves the restore that was under way without effect. */
  const restoreRun = useRef(0);
  const signupResumeChecked = useRef(false);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let cancelled = false;
    const run = ++restoreRun.current;
    const isStale = () => cancelled || run !== restoreRun.current;
    playTrace("AUTH_SESSION_START");
    const endRestore = playTraceSpan("AUTH_RESTORE");
    void restoreAccount()
      .then(value => {
        endRestore("done", { auth_session: value ? "restored" : "signed_out", cancelled });
        if (!isStale()) setAccount(value);
      })
      .catch(failure => {
        endRestore("error", { auth_session: "unknown", cancelled });
        if (isStale()) return;
        const code = String((failure as { code?: string })?.code || "");
        if (["CLOUD_OFFLINE", "CLOUD_UNREACHABLE", "CLOUD_TIMEOUT"].includes(code)) setPhase("offline");
        setError(humanError(failure));
      })
      .finally(() => { if (!isStale()) setChecking(false); });
    return () => { cancelled = true; };
  }, []);

  // A sign-up left halfway (a reload while waiting for the code) goes on where it was.
  useEffect(() => {
    if (checking || account || (phase !== "login" && phase !== "register") || signupResumeChecked.current) return;
    signupResumeChecked.current = true;
    void resumeBeatGalerSignup().then(result => {
      if (!("signup_pending" in result)) {
        track("signup_completed", { method: "email" });
        setAccount(result);
      } else if (result.status === "ACTIVE") {
        setPhase("login");
        setNotice("Your account is ready. Log in with your email.");
      } else if (result.signup_id) {
        fill({ signupId: result.signup_id });
        setPhase("signup-verify");
      }
    }).catch(() => {});
  }, [checking, account, phase]);

  useEffect(() => {
    const handleLoggedOut = (event: Event) => {
      // A sign-out the account caused itself (e.g. email change) explains why and keeps the address to sign in with.
      const reason = (event as CustomEvent<{ notice?: string; email?: string } | null>).detail;
      restoreRun.current += 1;
      setActiveWebAccountId(null);
      forgetAccount();
      flushSync(() => setAccount(null));
      setChecking(false);
      restart(reason);
    };
    const handleUpdated = (event: Event) => {
      const user = (event as CustomEvent<BeatGalerAccount>).detail;
      if (!user?.id) return;
      restoreRun.current += 1;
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

  useEffect(() => { headingRef.current?.focus(); }, [phase]);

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
  if (checking) return <main className="bg-auth-shell bg-root bg-dark" aria-busy="true">
    <div className="bg-auth-card--loading"><AuthSpinner label="Loading account"/><span>Loading your account…</span></div>
  </main>;

  // Closing leaves the entry. Offline there is nowhere better to go: the saved session is kept and only retrying helps.
  const close = onClose && phase !== "offline" ? () => {
    if (oauth.isWaiting) oauth.cancel();
    onClose();
  } : undefined;
  const screen = { entry, enter: setAccount };

  return <div className="bg-auth-entry" data-open={entered ? "" : undefined}>
    <LandingBackdrop behind />
    <main className="bg-auth-shell bg-root bg-dark" aria-labelledby="beatgaler-auth-title">
      <Overlay onClose={close ?? stay}>
        <GlassObject size="small" labelledBy="beatgaler-auth-title" onClose={close}>
          <div className="bg-auth-body">
            <h1 ref={headingRef} tabIndex={-1} id="beatgaler-auth-title" className="bg-auth-title">{HEADINGS[phase].title}</h1>
            <p className="bg-auth-subtitle">{HEADINGS[phase].subtitle}</p>
            <div className="bg-auth-live" aria-live="polite" aria-atomic="true">
              {entry.notice && <AuthNote tone="notice">{entry.notice}</AuthNote>}
              {entry.offline ? <AuthNote tone="notice">You're offline. Nothing here is lost.</AuthNote>
                : entry.error && <AuthNote tone="error">{entry.error}</AuthNote>}
            </div>
            {(phase === "login" || phase === "register") && <EmailScreen {...screen} oauth={oauth} />}
            {phase === "signup-verify" && <CodeScreen {...screen} />}
            {phase === "mfa" && <SecondFactorScreen {...screen} />}
            {phase === "reset-request" && <ResetRequestScreen entry={entry} />}
            {phase === "reset-complete" && <NewPasswordScreen entry={entry} />}
            {phase === "offline" && <OfflineScreen {...screen} />}
          </div>
        </GlassObject>
      </Overlay>
    </main>
  </div>;
}
