// What a signed-in account asks Galer Cloud: its data, plan, beta, sessions, email, password, second factor and providers.
// Signing in and out, and what this browser keeps of the session, live in webSession.ts.
import { platform } from "../../platform";
import type {
  BeatGalerAccount, BeatGalerBetaLink, BeatGalerPlanDefinition, BeatGalerSessionInfo, OAuthProvider,
} from "./accountTypes";
import { waitForProvider } from "./oauthWait";
import {
  authRequest, clearLocalSessionState, fetchJson, getBeatGalerAuthToken, getBeatGalerInstallationId, publishAccountUpdate,
  resolveBeatGalerCloudApi,
} from "./webSession";

/** The one request of a signed-in account. Without a session here nothing is sent. */
async function signedRequest(path: string, body: Record<string, unknown> = {}, method: "POST" | "GET" = "POST"): Promise<any> {
  if (!getBeatGalerAuthToken()) throw new Error("Session expired. Sign in again.");
  if (method === "POST") return authRequest(path, body);
  return fetchJson(`${await resolveBeatGalerCloudApi()}${path}`, { credentials: "include" });
}

/** The server closed this session too: this browser ends its own, and the entry can say why. */
function endSessionHere(detail?: { notice: string; email?: string }): void {
  clearLocalSessionState();
  window.dispatchEvent(new CustomEvent("beatgaler:account-logged-out", { detail }));
}

// ---- The account ----

export async function getBeatGalerAccountInfo(): Promise<BeatGalerAccount> {
  return (await signedRequest("/auth/account")).user;
}

/** Whether the address of the app can be emailed to this account. */
export async function canEmailAppLink(): Promise<boolean> {
  const { email, email_verified, email_delivery_configured } = await getBeatGalerAccountInfo();
  return Boolean(email && email_verified && email_delivery_configured);
}

/** Emails the address of the app to the account's own email. */
export async function emailAppLink(): Promise<void> {
  await signedRequest("/auth/email/app-link");
}

export async function exportBeatGalerAccount(reauthToken: string): Promise<{ receipt_id: string; exported_at: string; export: unknown }> {
  const { receipt_id, exported_at, export: data } = await signedRequest("/auth/account/export", { reauthToken });
  return { receipt_id, exported_at, export: data };
}

/** The server closes every session of the account; this browser ends its own as after a sign-out. */
export async function deleteBeatGalerAccount(reauthToken: string): Promise<void> {
  await signedRequest("/auth/account/delete", { reauthToken });
  endSessionHere({ notice: "Your BeatGaler account was deleted." });
}

// ---- Plan, checkout and beta ----

/** The plans on sale. The Landing asks too: it needs no session. */
export async function getBeatGalerPlanCatalog(): Promise<BeatGalerPlanDefinition[]> {
  const result = await fetchJson(`${await resolveBeatGalerCloudApi()}/plans/catalog`);
  return Array.isArray(result?.plans) ? result.plans : [];
}

export async function getBeatGalerCurrentPlan(): Promise<NonNullable<BeatGalerAccount["plan"]>> {
  const result = await signedRequest("/plans/me", {}, "GET");
  if (!result?.plan?.effective_plan_id) throw new Error("Current plan is unavailable.");
  return result.plan;
}

/**
 * `amountMinor`: the price the buyer is shown. Galer Cloud charges nothing if it is not the price now
 * (code BILLING_OFFER_PRICE_CHANGED).
 */
export async function startBeatGalerCheckout(
  offerId: string, requestId: string, amountMinor?: number,
): Promise<{ url: string; recovered: boolean }> {
  const { checkout } = await signedRequest("/billing/checkout", { offerId, requestId, amountMinor }) ?? {};
  const url = String(checkout?.url || "");
  if (checkout?.state !== "OPEN" || new URL(url).protocol !== "https:") {
    throw new Error("Checkout could not be opened securely.");
  }
  return { url, recovered: Boolean(checkout.recovered) };
}

/** Redeems a personal beta link (beatgaler.com/beta/<code>) for this account. Asking again gives the same answer. */
export async function claimBeatGalerBeta(code: string): Promise<{ result: "ok" | "invalid" | "ended"; until: number }> {
  const beta = (await signedRequest("/billing/beta/claim", { code }))?.beta;
  if (!["ok", "invalid", "ended"].includes(beta?.result)) throw new Error("The beta is unavailable.");
  return { result: beta.result, until: Number(beta.until) };
}

/** The owner's beta links, newest first (asked only for the account whose plan says `beta_links`). */
export async function listBeatGalerBetaLinks(): Promise<BeatGalerBetaLink[]> {
  const result = await signedRequest("/billing/beta/links", {}, "GET");
  return Array.isArray(result?.links) ? result.links : [];
}

/** Creates one more personal beta link (the owner only). */
export async function createBeatGalerBetaLink(): Promise<BeatGalerBetaLink> {
  const link = (await signedRequest("/billing/beta/links"))?.link;
  if (typeof link?.code !== "string") throw new Error("The link could not be created.");
  return link;
}

// ---- Sessions ----

export async function listBeatGalerSessions(): Promise<BeatGalerSessionInfo[]> {
  const result = await signedRequest("/auth/sessions");
  return Array.isArray(result?.sessions) ? result.sessions : [];
}

export async function revokeBeatGalerSession(sessionId: string): Promise<{ current_revoked: boolean }> {
  const result = await signedRequest("/auth/sessions/revoke", { session_id: sessionId });
  if (result?.current_revoked) endSessionHere();
  return { current_revoked: result?.current_revoked === true };
}

export async function revokeAllBeatGalerSessions(): Promise<number> {
  const result = await signedRequest("/auth/sessions/revoke-all");
  endSessionHere();
  return Number(result?.revoked_count || 0);
}

// ---- Email and password ----

/** A one-use permit for the actions that ask for `reauthToken`. */
export async function reauthenticateBeatGalerPassword(password: string, mfaCode = ""): Promise<string> {
  return String((await signedRequest("/auth/reauth", { password, mfaCode })).reauth_token || "");
}

export async function startBeatGalerEmailChange(email: string, reauthToken: string): Promise<void> {
  await signedRequest("/auth/email/change/start", { email, reauthToken });
}

export async function resendBeatGalerEmailChange(): Promise<void> {
  await signedRequest("/auth/email/change/resend");
}

/** `password`: the first password of an account that had none (it signed in with a provider), set with its first email. */
export async function confirmBeatGalerEmailChange(code: string, password = ""): Promise<void> {
  const result = await signedRequest("/auth/email/change/confirm", password ? { code, password } : { code });
  // Confirming closes every session of the account, this one included: the sign-in page says so.
  const email = typeof result?.email === "string" ? result.email : "";
  endSessionHere({
    email,
    notice: `Your sign-in email is now ${email || "the new address"}. `
      + "For your security every session was signed out, this one too. Sign in with the new email.",
  });
}

export async function changeBeatGalerPassword(currentPassword: string, newPassword: string, reauthToken = ""): Promise<void> {
  await signedRequest("/auth/password/change", { currentPassword, newPassword, reauthToken });
}

// ---- Second factor. Recovery codes are shown once by the caller and never stored. ----

function recoveryCodesOf(result: any): string[] {
  const codes: unknown = result?.recovery_codes;
  return Array.isArray(codes) ? codes.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

export async function beginMfaSetup(): Promise<{ secret: string; otpauth_url: string }> {
  return signedRequest("/auth/mfa/setup");
}

/** Returns the recovery codes issued on enable. */
export async function enableMfa(code: string): Promise<string[]> {
  return recoveryCodesOf(await signedRequest("/auth/mfa/enable", { code }));
}

/** Replaces every recovery code. */
export async function regenerateMfaRecoveryCodes(reauthToken: string): Promise<string[]> {
  return recoveryCodesOf(await signedRequest("/auth/mfa/recovery/regenerate", { reauthToken }));
}

export async function disableMfa(code: string): Promise<void> {
  await signedRequest("/auth/mfa/disable", { code });
}

// ---- Google and X ----

/** Opens the provider's page in a new tab and waits for what comes out of it; null when its time is over. */
async function askProvider(start: Record<string, unknown>, poll: Record<string, unknown> = {}): Promise<any> {
  const started = await signedRequest("/auth/oauth/start", start);
  await platform.external.openUrl(started.authorization_url);
  const ended = await waitForProvider({
    startedAt: Date.now(),
    ask: async () => {
      const result = await signedRequest("/auth/oauth/poll", { ...poll, flowId: started.flow_id });
      return result.pending ? null : result;
    },
  });
  return ended.end === "done" ? ended.value : null;
}

/** The permit of an account without a password: signing in again with its provider. */
export async function reauthenticateBeatGalerProvider(provider: OAuthProvider): Promise<string> {
  const result = await askProvider({ provider, purpose: "reauth" });
  if (!result) throw new Error("Provider reauthentication timed out. Try again.");
  if (!result.reauth_token) throw new Error("Provider reauthentication did not complete.");
  return String(result.reauth_token);
}

/** Connects a provider to this account. */
export async function oauthBeatGalerAccount(provider: OAuthProvider, _linkExisting: true, reauthToken = ""): Promise<BeatGalerAccount> {
  const beatgalerUserId = await getBeatGalerInstallationId();
  const result = await askProvider({ provider, beatgalerUserId, reauthToken }, { beatgalerUserId });
  if (!result) throw new Error("Sign-in timed out. Try again.");
  publishAccountUpdate(result.user);
  return result.user;
}

export async function disconnectOAuthProvider(provider: OAuthProvider, reauthToken = ""): Promise<void> {
  await signedRequest("/auth/oauth/disconnect", { provider, reauthToken });
}
