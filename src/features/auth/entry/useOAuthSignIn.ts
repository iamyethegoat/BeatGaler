// Signing in with Google or X from the entry: the provider's window, the wait for it, and its cancel.
import { useRef, useState } from "react";
import { failureReason, track } from "../../analytics/analytics";
import type { OAuthProvider } from "../accountTypes";
import { forgetOAuthReturn } from "../oauthReturn";
import { waitForProvider } from "../oauthWait";
import { humanError, pollOAuth, startOAuth, type StartedOAuth } from "./entryApi";
import type { ScreenProps } from "./useEntry";

type OAuthState = "idle" | "opening" | "polling" | "blocked" | "cancelled" | "error";
const WINDOW_FEATURES = "popup,width=540,height=720,resizable=yes,scrollbars=yes";

export function useOAuthSignIn({ entry, enter }: ScreenProps) {
  const { busy, setBusy, setError, setNotice, phase } = entry;
  const [state, setState] = useState<OAuthState>("idle");
  const [provider, setProvider] = useState<OAuthProvider | null>(null);
  /** The attempt whose window was blocked: its page can still be opened by hand. */
  const [blockedFlow, setBlockedFlow] = useState<StartedOAuth | null>(null);
  // Only the newest attempt may change what is shown: starting another one or cancelling leaves the earlier ones behind.
  const newest = useRef(0);
  const popup = useRef<Window | null>(null);

  /** Signs in with a provider in its own window. `opened`: a link of the blocked notice is opening that page, so only its end is awaited. */
  const begin = async (chosen: OAuthProvider, opened?: StartedOAuth) => {
    if (busy) return;
    const attempt = ++newest.current;
    const isReplaced = () => attempt !== newest.current;
    setBusy(true); setError(null); setNotice(null); setProvider(chosen); setState("opening");
    // Medición: con un proveedor externo, registro o inicio de sesión se distinguen por la pantalla desde la que se pulsó.
    const signingUp = opened ? opened.signingUp : phase === "register";
    if (signingUp && !opened) track("signup_started", { method: chosen });
    const failed = (reason: string) => { if (signingUp) track("signup_failed", { method: chosen, step: "provider", reason }); };
    try {
      const flow = opened ?? await startOAuth(chosen, signingUp);
      if (isReplaced()) return failed("CANCELLED");
      const ownWindow = opened ? null : window.open(flow.authorizationUrl, "beatgaler-oauth", WINDOW_FEATURES);
      popup.current = ownWindow;
      if (!ownWindow && !opened) {
        failed("POPUP_BLOCKED");
        setBlockedFlow(flow);
        setState("blocked");
        return;
      }
      setState("polling");
      const ended = await waitForProvider({
        startedAt: flow.startedAt,
        ask: () => pollOAuth(flow),
        isStopped: isReplaced,
        isWindowClosed: () => ownWindow?.closed === true,
      });
      if (ended.end === "done") {
        popup.current?.close();
        setState("idle");
        enter(ended.value);
      } else if (ended.end === "stopped") {
        failed("CANCELLED");
      } else if (ended.end === "timeout") {
        failed("TIMEOUT");
        setState("error");
        setError("Provider sign-in timed out. Retry to start a fresh sign-in.");
      } else {
        failed("POPUP_CLOSED");
        setState("cancelled");
        setNotice("Provider window closed before sign-in finished. Retry to continue.");
      }
    } catch (failure) {
      failed(failureReason(failure));
      if (isReplaced()) return;
      setState("error");
      setError(humanError(failure));
    } finally {
      if (!isReplaced()) setBusy(false);
    }
  };

  const cancel = () => {
    newest.current += 1;
    popup.current?.close();
    popup.current = null;
    forgetOAuthReturn();
    setState("cancelled");
    setBusy(false);
    setNotice("Provider sign-in cancelled. You can retry whenever you are ready.");
  };

  return { state, provider, blockedFlow, isWaiting: state === "opening" || state === "polling", begin, cancel };
}

export type OAuthSignIn = ReturnType<typeof useOAuthSignIn>;
