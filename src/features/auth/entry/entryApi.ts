// What the entry asks Galer Cloud while there is no account yet: the provider sign-in, the forgotten password and the saved session.
import { track } from "../../analytics/analytics";
import { hasPossibleWebSession } from "../../../lib/sessionMarker";
import { sanitizeUserVisibleText } from "../../../lib/userVisibleError";
import type { BeatGalerAccount, OAuthProvider } from "../accountTypes";
import { forgetOAuthReturn, returnedOAuth, type OAuthFlow } from "../oauthReturn";
import { isPassingFailure } from "../oauthWait";
import {
  fetchJson, getBeatGalerInstallationId, resolveBeatGalerCloudApi, restoreBeatGalerSession, settleBeatGalerLogout,
  storeWebCookieSession,
} from "../webSession";

/** The words of an error, fit to be shown. */
export function humanError(error: unknown): string {
  return sanitizeUserVisibleText((error as { message?: string } | null)?.message || "Something went wrong. Try again.");
}

async function publicAuthRequest(path: string, body: Record<string, unknown>) {
  const base = await resolveBeatGalerCloudApi();
  try {
    return await fetchJson(`${base}${path}`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", "X-BeatGaler-Client": "web" },
      body: JSON.stringify(body),
    }, 20_000);
  } catch (error) {
    if ((error as { status?: number }).status) throw error;
    const offline = typeof navigator !== "undefined" && navigator.onLine === false;
    throw offline
      ? Object.assign(new Error("BeatGaler Cloud is offline. Check your connection and try again."), { code: "CLOUD_OFFLINE" })
      : Object.assign(new Error("Could not reach BeatGaler Cloud. Try again."), { code: "CLOUD_UNREACHABLE" });
  }
}

/** Sends the reset code; the answer is the same whether the account exists or not. */
export async function requestPasswordReset(email: string): Promise<string> {
  const result = await publicAuthRequest("/auth/password/reset/request", { email });
  return String(result?.message || "If that email belongs to an account, a reset message was sent.");
}

export async function completePasswordReset(email: string, code: string, newPassword: string): Promise<void> {
  await publicAuthRequest("/auth/password/reset/complete", { email, code, newPassword });
}

export type StartedOAuth = OAuthFlow & { provider: OAuthProvider; signingUp: boolean; authorizationUrl: string };

export async function startOAuth(provider: OAuthProvider, signingUp: boolean): Promise<StartedOAuth> {
  await settleBeatGalerLogout();
  const beatgalerUserId = await getBeatGalerInstallationId();
  // Said explicitly: without it, a session cookie this browser still holds turns the sign-in into "connect provider".
  const started = await publicAuthRequest("/auth/oauth/start", { provider, beatgalerUserId, purpose: "login" });
  if (!started.authorization_url || !started.flow_id) throw new Error("Could not start provider sign-in. Try again.");
  return {
    provider, signingUp, flowId: String(started.flow_id), authorizationUrl: String(started.authorization_url), startedAt: Date.now(),
  };
}

/** The account, once the provider sign-in is finished; null until then. */
export async function pollOAuth(flow: OAuthFlow): Promise<BeatGalerAccount | null> {
  const beatgalerUserId = await getBeatGalerInstallationId();
  const result = await publicAuthRequest("/auth/oauth/poll", { flowId: flow.flowId, beatgalerUserId });
  // The tab with the provider's last page may have collected it first: then this browser already has the session.
  const user = !result?.pending ? await storeWebCookieSession(result) : hasPossibleWebSession() ? await restoreBeatGalerSession() : null;
  if (!user) return null;
  forgetOAuthReturn();
  if (flow.provider) track(flow.signingUp ? "signup_completed" : "login_completed", { method: flow.provider });
  return user;
}

/** The saved session or, back from the provider, the one just earned there. */
export async function restoreAccount(): Promise<BeatGalerAccount | null> {
  const restored = await restoreBeatGalerSession();
  const flow = restored ? null : returnedOAuth();
  if (!flow) return restored;
  try { return await pollOAuth(flow); }
  catch (error) {
    if (!isPassingFailure(error)) forgetOAuthReturn();
    throw error;
  }
}
