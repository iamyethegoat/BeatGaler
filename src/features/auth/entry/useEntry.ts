// The state every screen of the entry shares: which one is shown, what was typed, and what the last request said.
// What was typed is kept when moving between screens, and when the connection drops.
import { useEffect, useState, type FormEvent } from "react";
import type { BeatGalerAccount } from "../accountTypes";
import { humanError } from "./entryApi";

export type Phase = "login" | "register" | "signup-verify" | "mfa" | "reset-request" | "reset-complete" | "offline";
/**
 * Log in and create account start with two buttons; "Continue with email" becomes the field, and continuing reveals the
 * rest of the form.
 */
export type EmailStep = "start" | "typing" | "rest";

const EMPTY_FORM = {
  /** The email to log in with; `email` is the one of a sign-up or a password reset. */
  identifier: "", email: "", name: "", password: "", passwordShown: false,
  mfaCode: "", withRecoveryCode: false,
  signupId: "", signupCode: "",
  resetToken: "", newPassword: "", confirmNewPassword: "",
};
export type EntryForm = typeof EMPTY_FORM;

const opensOnEmail = () => typeof window !== "undefined" && new URLSearchParams(window.location.search).get("method") === "email";

export function useEntry(initialPhase: "login" | "register") {
  const [phase, setPhase] = useState<Phase>(initialPhase);
  const [emailStep, setEmailStep] = useState<EmailStep>(() => (initialPhase === "login" && opensOnEmail() ? "typing" : "start"));
  const [form, setForm] = useState<EntryForm>(EMPTY_FORM);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);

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

  const fill = (values: Partial<EntryForm>) => setForm(now => ({ ...now, ...values }));

  /** Another screen, because the person asked for it: it starts without messages. */
  const go = (next: Phase) => {
    setPhase(next);
    // Back at log in with an address already typed, its form is shown whole.
    setEmailStep(next === "login" && form.identifier ? "rest" : "start");
    setError(null);
    setNotice(null);
    setBusy(false);
  };

  /** Back to log in after a sign-out, with its explanation and the address to sign in with when there are any. */
  const restart = (reason: { notice?: string; email?: string } | null) => {
    const identifier = typeof reason?.email === "string" ? reason.email : "";
    setPhase("login");
    setEmailStep(identifier ? "rest" : "start");
    setBusy(false);
    setError(null);
    setNotice(typeof reason?.notice === "string" ? reason.notice : null);
    fill({ identifier, password: "", mfaCode: "", withRecoveryCode: false });
  };

  /** Runs a request of a screen: one at a time, busy while it lasts, and what went wrong shown. */
  const run = async (action: () => Promise<void>, { keepNotice = false } = {}) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    if (!keepNotice) setNotice(null);
    try { await action(); }
    catch (failure) { setError(humanError(failure)); }
    finally { setBusy(false); }
  };

  /** `run`, as the submit of a form. */
  const onSubmit = (action: () => Promise<void>, options?: { keepNotice?: boolean }) => (event: FormEvent) => {
    event.preventDefault();
    void run(action, options);
  };

  return {
    phase, setPhase, emailStep, setEmailStep, form, fill, busy, setBusy, error, setError, notice, setNotice, offline,
    go, restart, run, onSubmit,
  };
}

export type Entry = ReturnType<typeof useEntry>;
/** `enter`: there is an account; the entry gives way to the app. */
export interface ScreenProps { entry: Entry; enter: (account: BeatGalerAccount) => void }
