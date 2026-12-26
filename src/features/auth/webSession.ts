import { platform } from "../../platform";
import { playTrace } from "../playback/playTrace";
import { getWebAccountGeneration, setActiveWebAccountId } from "./activeWebAccount";
import { installWebFetchBoundary } from "./webFetchBoundary";
import { adoptWebClientId, rotateWebClientId } from "../../lib/webClientId";
import { WEB_SESSION_ENDED, WEB_SESSION_MARKER_KEY, hasPossibleWebSession } from "./webSessionBootstrap";
import { WEB_CSRF_SESSION_KEY as CSRF_KEY } from "../../lib/webCsrfToken";

const TOKEN_KEY = "beatgaler:account-session:v1";
const BROWSER_SESSION_SENTINEL = "browser-cookie-session";
export function getBeatGalerAuthToken(): string | null {
  return localStorage.getItem(WEB_SESSION_MARKER_KEY) === "1" ? BROWSER_SESSION_SENTINEL : null;
}
const API_KEY = "beatgaler:cloud-api:v1";

function sameOriginProxyApi(): string | null {
  if (typeof window === "undefined") return null;
  return `${window.location.origin}/beatgaler-api`;
}

function currentWebCsrfToken(): string {
  if (typeof sessionStorage === "undefined") return "";
  return sessionStorage.getItem(CSRF_KEY) || "";
}

// El parche del fetch global vive en webFetchBoundary (único). Se instala al importar para que ninguna petición de
// arranque escape de él; main.tsx lo invoca de nuevo (no-op).
installWebFetchBoundary();

export type OAuthProvider = "google" | "x";
export type BeatGalerPlanId = "free" | "paid_entry" | "highest_paid";
export type BeatGalerBillingInterval = "month" | "year";
export interface BeatGalerPlanPrice {
  amount_minor: number; currency: string; interval: BeatGalerBillingInterval | null; offer_id: string | null;
  /** A discounted price: the full price in Polar, and whether the discount is only for the first year. */
  list_amount_minor?: number; discount_first_year?: boolean;
  /** What a beta tester pays inside the beta discount window, and (once that price is the one shown) when the window closes. */
  beta_amount_minor?: number; discount_until?: number;
}
export interface BeatGalerPlanDefinition {
  id: BeatGalerPlanId;
  label: string;
  checkout_available?: boolean;
  /** The monthly price (or a free plan's $0). */
  price?: BeatGalerPlanPrice;
  /** Every interval the plan can be bought with, monthly first; a yearly price only where Galer Cloud sells it. */
  prices?: BeatGalerPlanPrice[];
  entitlements: { upload_project: boolean; early_access: boolean };
  quotas: {
    max_beats: number | null;
    max_project_zip_bytes: number | null;
    max_quick_packs?: number | null;
    youtube_uploads_per_month?: number | null;
    max_active_devices?: number | null;
    max_simultaneous_sessions?: number | null;
  };
}
export interface BeatGalerAccount {
  id: string;
  username: string;
  username_source?: "beatgaler" | "x";
  official_username?: boolean;
  email?: string | null;
  email_verified?: boolean;
  /** The Cloud can send email. */
  email_delivery_configured?: boolean;
  storage_ready: boolean;
  has_password?: boolean;
  mfa_enabled?: boolean;
  plan?: {
    base_plan_id: BeatGalerPlanId;
    effective_plan_id: BeatGalerPlanId;
    initial_checkout_allowed?: boolean;
    label: string;
    effective_until?: number | null;
    access_source?: string;
    entitlements: { upload_project: boolean; bulk_youtube_upload: "none" | "limited" | "full"; early_access: boolean };
    quotas: {
      max_beats: number | null;
      max_project_zip_bytes: number | null;
      youtube_uploads_per_day: number | null;
      youtube_uploads_per_month: number | null;
      max_active_devices?: number | null;
      max_simultaneous_sessions?: number | null;
    };
    referral?: { rewarded_referrals_per_month: number; reward_plan_id: string; reward_days: number };
    /** Only for a beta tester (now or once): the beta's dates. The discount window is [discount_from, discount_until). */
    beta?: { ends_at: number; notice_from: number; discount_from: number; discount_until: number };
    /** Only for BeatGaler's owner: Settings shows the row that creates beta links. */
    beta_links?: boolean;
    access?: {
      commercialPlanId: BeatGalerPlanId;
      commercialAccessPlanId?: BeatGalerPlanId | null;
      commercialAccessState: string;
      effectivePlanId: BeatGalerPlanId;
      capabilities: BeatGalerPlanDefinition["entitlements"];
      quotas: BeatGalerPlanDefinition["quotas"];
      accessSources: Array<{ type: string; mode: string; planId: BeatGalerPlanId; validUntil: number | null }>;
      nextRecalculationAt: number | null;
      billing: {
        paidThrough: number | null; graceUntil: number | null; cancelAtPeriodEnd: boolean; nextPlanId: BeatGalerPlanId | null; nextPlanEffectiveAt: number | null;
        providerStatus?: string | null; endedAt?: number | null;
        /** How the subscription is billed now, and how it will be from `nextPlanEffectiveAt`. */
        interval?: BeatGalerBillingInterval | null; nextInterval?: BeatGalerBillingInterval | null;
      };
    };
  };
  providers?: {
    google?: { connected: boolean; email?: string | null; name?: string | null };
    x?: { connected: boolean; username?: string | null; name?: string | null };
  };
}

export interface BeatGalerSessionInfo {
  id: string;
  current: boolean;
  created_at: string;
  expires_at: string;
  last_seen_at?: string | null;
  client_name?: string | null;
}

type AuthResponse = { ok: boolean; token?: string; csrf_token?: string; session_transport?: "cookie"; session_rotated?: boolean; user: BeatGalerAccount; linked?: boolean; pending?: boolean };

type RequestFailureKind = "http" | "offline" | "timeout" | "network";
type BeatGalerRequestError = Error & { status?: number; code?: string; kind?: RequestFailureKind; mfa_required?: boolean };

function taggedRequestError(message: string, fields: Partial<BeatGalerRequestError>): BeatGalerRequestError {
  return Object.assign(new Error(message), fields);
}

function networkFailure(error: unknown): BeatGalerRequestError {
  const value = error as { name?: string; message?: string } | null;
  if (value?.name === "AbortError") return taggedRequestError("BeatGaler Cloud request timed out. Your saved session was kept.", { code: "CLOUD_TIMEOUT", kind: "timeout" });
  if (typeof navigator !== "undefined" && navigator.onLine === false) return taggedRequestError("BeatGaler Cloud is offline. Your saved session was kept.", { code: "CLOUD_OFFLINE", kind: "offline" });
  return taggedRequestError(value?.message || "Could not reach BeatGaler Cloud. Your saved session was kept.", { code: "CLOUD_UNREACHABLE", kind: "network" });
}

export function isBeatGalerSessionExpiryError(error: unknown): boolean {
  const value = error as BeatGalerRequestError | null;
  return Number(value?.status || 0) === 401 || ["SESSION_EXPIRED", "SESSION_REVOKED", "SESSION_ROTATED", "SESSION_ROTATION_EXPIRED", "SESSION_INVALID"].includes(String(value?.code || ""));
}

export async function fetchJson(url: string, init?: RequestInit, timeoutMs = 10000): Promise<any> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal: controller.signal });
    } catch (error) {
      throw networkFailure(error);
    }
    const text = await response.text();
    let body: any = {};
    try { body = text ? JSON.parse(text) : {}; } catch { body = { error: text || `HTTP ${response.status}` }; }
    if (!response.ok) {
      const error: BeatGalerRequestError = taggedRequestError(body?.error || `BeatGaler Cloud HTTP ${response.status}`, {
        status: response.status,
        code: body?.code || `HTTP_${response.status}`,
        kind: "http",
      });
      Object.assign(error, body || {});
      throw error;
    }
    return body;
  } finally { window.clearTimeout(timeout); }
}

export async function resolveBeatGalerCloudApi(): Promise<string> {
  const remembered = localStorage.getItem(API_KEY);
  const sameOriginProxy = sameOriginProxyApi();
  if (!sameOriginProxy) throw new Error("Could not resolve BeatGaler Cloud API.");
  if (remembered && remembered !== sameOriginProxy) localStorage.removeItem(API_KEY);
  localStorage.setItem(API_KEY, sameOriginProxy);
  return sameOriginProxy;
}

export function getResolvedCloudApiBase(): string {
  return sameOriginProxyApi() || "";
}

export async function getBeatGalerInstallationId(): Promise<string> {
  return platform.account.getInstallationId();
}

// The session of this browser ended (sign-out, revoked, expired or replaced). The server keeps the installation bound
// to the old account, and only a live session of that account may use it; the next sign-in, with any account, starts
// on a new installation, as it would after clearing the browser data.
function clearLocalSessionState(): void {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.setItem(WEB_SESSION_MARKER_KEY, WEB_SESSION_ENDED);
  try { sessionStorage.removeItem(CSRF_KEY); } catch {}
  rotateWebClientId();
}

async function authRequest(path: string, body: Record<string, unknown> = {}, token?: string, onDispatched?: () => void): Promise<any> {
  let base: string;
  try { base = await resolveBeatGalerCloudApi(); }
  catch (error) { throw networkFailure(error); }
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  headers["X-BeatGaler-Client"] = "web";
  const csrf = currentWebCsrfToken();
  if (csrf) headers["X-BeatGaler-CSRF"] = csrf;
  if (token && token !== BROWSER_SESSION_SENTINEL) headers.Authorization = `Bearer ${token}`;
  const pending = fetchJson(`${base}${path}`, {
    method: "POST",
    headers,
    credentials: "include",
    body: JSON.stringify(body),
  }, path === "/auth/register" ? 45000 : 20000);
  onDispatched?.();
  const result = await pending;
  if (result?.csrf_token) sessionStorage.setItem(CSRF_KEY, String(result.csrf_token));
  return result;
}

type WebSessionConfirmationFlow = "account" | "restore" | "oauth";

function prepareWebSessionConfirmation(result: AuthResponse, flow: WebSessionConfirmationFlow) {
  const user = flow === "oauth" ? result?.user : result.user;
  if (!user?.id) throw new Error("Cloud did not confirm an account identity.");
  if (flow !== "oauth") playTrace("AUTH_SESSION_CONFIRMED");
  setActiveWebAccountId(user.id);
  const confirmedGeneration = getWebAccountGeneration();
  localStorage.removeItem(TOKEN_KEY);
  localStorage.setItem(WEB_SESSION_MARKER_KEY, "1");
  if (flow !== "restore" && result.csrf_token) {
    sessionStorage.setItem(CSRF_KEY, flow === "oauth" ? String(result.csrf_token) : result.csrf_token);
  }
  return {
    user,
    finish() {
      if (confirmedGeneration !== getWebAccountGeneration()) {
        if (flow === "restore") return false;
        throw new Error("Sign-in was cancelled by an account change.");
      }
      if (flow !== "restore") publishAccountUpdate(user);
      return true;
    },
  };
}

function publishAccountUpdate(user: BeatGalerAccount): void {
  window.dispatchEvent(new CustomEvent("beatgaler:account-updated", { detail: user }));
}

export async function storeWebCookieSession(result: AuthResponse): Promise<BeatGalerAccount> {
  const confirmation = prepareWebSessionConfirmation(result, "oauth");
  confirmation.finish();
  return confirmation.user;
}

async function storeSession(result: AuthResponse): Promise<BeatGalerAccount> {
  const confirmation = prepareWebSessionConfirmation(result, "account");
  confirmation.finish();
  return result.user;
}

export type PendingBeatGalerSignup = {
  signup_pending: boolean;
  signup_id?: string;
  recovered?: boolean;
  continuation_secret?: string;
  status: string;
  expires_at?: string;
};

/** What a new account's name can hold: its @ is this name and the 4 numbers BeatGaler gives it (20 characters in all). */
const NAME_MAX = 16;
export const accountNameOf = (typed: string) => typed.toLowerCase().replace(/[^a-z0-9._]/g, "").slice(0, NAME_MAX);

export async function registerBeatGalerAccount(name: string, email: string, password: string): Promise<BeatGalerAccount | PendingBeatGalerSignup> {
  await settleBeatGalerLogout();
  const result = await authRequest("/auth/register", { usernameBase: name, email, password, beatgalerUserId: await getBeatGalerInstallationId() });
  if (result?.signup_pending) return result as PendingBeatGalerSignup;
  return await storeSession(result);
}

export async function verifyBeatGalerSignup(signupId: string, code: string, continuationSecret = ""): Promise<BeatGalerAccount | PendingBeatGalerSignup> {
  const result = await authRequest("/auth/signup/verify", { signup_id: signupId, continuation_secret: continuationSecret, code });
  if (result?.user) return await storeSession(result);
  return result as PendingBeatGalerSignup;
}

export async function resendBeatGalerSignup(signupId: string, continuationSecret = ""): Promise<void> {
  await authRequest("/auth/signup/resend", { signup_id: signupId, continuation_secret: continuationSecret });
}

export async function resumeBeatGalerSignup(signupId = "", continuationSecret = ""): Promise<PendingBeatGalerSignup | BeatGalerAccount> {
  const result = await authRequest("/auth/signup/status", { signup_id: signupId, continuation_secret: continuationSecret });
  if (result?.user) return await storeSession(result);
  return result as PendingBeatGalerSignup;
}

let signInPrewarm: { accountId: string | null } | null = null;
let discardDirectPrewarm: (() => Promise<void>) | undefined;

function discardSignInPrewarm(): Promise<void> | undefined {
  signInPrewarm = null;
  const discard = discardDirectPrewarm;
  discardDirectPrewarm = undefined;
  return discard?.();
}

type SignInPrewarm = {
  load: () => Promise<{
    prewarmDirectRuntime: (owner: { accountId: string | null }) => void;
    discardPrewarmedDirectRuntime: () => Promise<void>;
  }>;
};

export async function loginBeatGalerAccount(
  email: string,
  password: string,
  mfaCode = "",
  signInPrewarmOptions?: SignInPrewarm,
): Promise<BeatGalerAccount> {
  await settleBeatGalerLogout();
  const prewarm = signInPrewarmOptions && typeof window !== "undefined"
    && (typeof navigator === "undefined" || navigator.onLine !== false)
    ? signInPrewarmOptions : null;
  const owner: { accountId: string | null } | null = prewarm ? { accountId: null } : null;
  if (owner) signInPrewarm = owner;
  // Start loading in parallel, but don't construct the Worker until login has been dispatched.
  const directPort = prewarm?.load().catch(() => null);
  const onDispatched = owner && directPort ? () => {
    void directPort.then(module => {
      if (!module || signInPrewarm !== owner) return;
      playTrace("DIRECT_SIGN_IN_PRECONNECT_BEGIN");
      module.prewarmDirectRuntime(owner);
      discardDirectPrewarm = module.discardPrewarmedDirectRuntime;
    }).catch(() => {});
  } : undefined;
  const generation = getWebAccountGeneration();
  const result = await authRequest("/auth/login", { email, password, mfaCode, beatgalerUserId: await getBeatGalerInstallationId() }, undefined, onDispatched);
  if (generation !== getWebAccountGeneration()) throw new Error("Sign-in was cancelled by an account change.");
  if (owner && typeof result.user?.id === "string") owner.accountId = result.user.id.trim() || null;
  return await storeSession(result);
}

let restoreBeatGalerSessionInFlight: Promise<BeatGalerAccount | null> | null = null;

export function restoreBeatGalerSession(): Promise<BeatGalerAccount | null> {
  // Share concurrent restore requests so startup does not duplicate /auth/session round trips.
  if (restoreBeatGalerSessionInFlight) return restoreBeatGalerSessionInFlight;

  const pending = (async (): Promise<BeatGalerAccount | null> => {
    const generation = getWebAccountGeneration();
    const legacyToken = localStorage.getItem(TOKEN_KEY);
    const token = legacyToken || (hasPossibleWebSession() ? BROWSER_SESSION_SENTINEL : null);
    if (!token) return null;
    // Only the cookie shows the session: this browser lost its local storage, and its installation id with it. It asks
    // for the installation the session holds instead of adding a new one to the account.
    const adoptInstallation = !legacyToken && localStorage.getItem(WEB_SESSION_MARKER_KEY) !== "1";
    try {
      const result = await authRequest("/auth/session", {
        beatgalerUserId: await getBeatGalerInstallationId(), ...(adoptInstallation ? { adoptInstallation: true } : {}),
      }, token);
      if (generation !== getWebAccountGeneration()) return null;
      if (adoptInstallation && typeof result?.installation_id === "string" && result.installation_id) {
        adoptWebClientId(result.installation_id);
      }
      const confirmation = prepareWebSessionConfirmation(result, "restore");
      if (!confirmation.finish()) return null;
      return result.user;
    } catch (error) {
      if (generation !== getWebAccountGeneration()) return null;
      if (!isBeatGalerSessionExpiryError(error)) throw error;
      clearLocalSessionState();
      setActiveWebAccountId(null);
      void discardSignInPrewarm()?.catch(() => {});
      void platform.cloudData.disconnect().catch(() => {});
      return null;
    }
  })();

  restoreBeatGalerSessionInFlight = pending;
  const clear = () => {
    if (restoreBeatGalerSessionInFlight === pending) restoreBeatGalerSessionInFlight = null;
  };
  pending.then(clear, clear);
  return pending;
}

export async function getBeatGalerAccountInfo(): Promise<BeatGalerAccount> {
  const token = getBeatGalerAuthToken();
  if (!token) throw new Error("Session expired. Sign in again.");
  return (await authRequest("/auth/account", {}, token)).user;
}

/** Whether the address of the app can be emailed to this account. */
export async function canEmailAppLink(): Promise<boolean> {
  const { email, email_verified, email_delivery_configured } = await getBeatGalerAccountInfo();
  return Boolean(email && email_verified && email_delivery_configured);
}

/** Emails the address of the app to the account's own email. */
export async function emailAppLink(): Promise<void> {
  const token = getBeatGalerAuthToken();
  if (!token) throw new Error("Session expired. Sign in again.");
  await authRequest("/auth/email/app-link", {}, token);
}

export async function getBeatGalerCurrentPlan(): Promise<NonNullable<BeatGalerAccount["plan"]>> {
  const token = getBeatGalerAuthToken();
  if (!token) throw new Error("Session expired. Sign in again.");
  const base = await resolveBeatGalerCloudApi();
  const headers: Record<string, string> = {};
  if (!(token === BROWSER_SESSION_SENTINEL)) headers.Authorization = `Bearer ${token}`;
  const result = await fetchJson(`${base}/plans/me`, { headers, credentials: "include" });
  if (!result?.plan?.effective_plan_id) throw new Error("Current plan is unavailable.");
  return result.plan;
}

/** Redeems a personal beta link (beatgaler.com/beta/<code>) for this account. Asking again gives the same answer. */
export async function claimBeatGalerBeta(code: string): Promise<{ result: "ok" | "invalid" | "ended"; until: number }> {
  const token = getBeatGalerAuthToken();
  if (!token) throw new Error("Session expired. Sign in again.");
  const beta = (await authRequest("/billing/beta/claim", { code }, token))?.beta;
  if (!["ok", "invalid", "ended"].includes(beta?.result)) throw new Error("The beta is unavailable.");
  return { result: beta.result, until: Number(beta.until) };
}

export interface BeatGalerBetaLink { code: string; created_at: number; used: boolean; used_by: string | null }

/** The owner's beta links, newest first (asked only for the account whose plan says `beta_links`). */
export async function listBeatGalerBetaLinks(): Promise<BeatGalerBetaLink[]> {
  const token = getBeatGalerAuthToken();
  if (!token) throw new Error("Session expired. Sign in again.");
  const headers: Record<string, string> = {};
  if (token !== BROWSER_SESSION_SENTINEL) headers.Authorization = `Bearer ${token}`;
  const result = await fetchJson(`${await resolveBeatGalerCloudApi()}/billing/beta/links`, { headers, credentials: "include" });
  return Array.isArray(result?.links) ? result.links : [];
}

/** Creates one more personal beta link (the owner only). */
export async function createBeatGalerBetaLink(): Promise<BeatGalerBetaLink> {
  const token = getBeatGalerAuthToken();
  if (!token) throw new Error("Session expired. Sign in again.");
  const link = (await authRequest("/billing/beta/links", {}, token))?.link;
  if (typeof link?.code !== "string") throw new Error("The link could not be created.");
  return link;
}

export async function listBeatGalerSessions(): Promise<BeatGalerSessionInfo[]> {
  const token = getBeatGalerAuthToken();
  if (!token) throw new Error("Session expired. Sign in again.");
  const result = await authRequest("/auth/sessions", {}, token);
  return Array.isArray(result?.sessions) ? result.sessions : [];
}

export async function revokeBeatGalerSession(sessionId: string): Promise<{ current_revoked: boolean }> {
  const token = getBeatGalerAuthToken();
  if (!token) throw new Error("Session expired. Sign in again.");
  const result = await authRequest("/auth/sessions/revoke", { session_id: sessionId }, token);
  if (result?.current_revoked) {
    clearLocalSessionState();
    window.dispatchEvent(new Event("beatgaler:account-logged-out"));
  }
  return { current_revoked: result?.current_revoked === true };
}

export async function revokeAllBeatGalerSessions(): Promise<number> {
  const token = getBeatGalerAuthToken();
  if (!token) throw new Error("Session expired. Sign in again.");
  const result = await authRequest("/auth/sessions/revoke-all", {}, token);
  clearLocalSessionState();
  window.dispatchEvent(new Event("beatgaler:account-logged-out"));
  return Number(result?.revoked_count || 0);
}

export async function getBeatGalerPlanCatalog(): Promise<BeatGalerPlanDefinition[]> {
  const base = await resolveBeatGalerCloudApi();
  const result = await fetchJson(`${base}/plans/catalog`);
  return Array.isArray(result?.plans) ? result.plans : [];
}

/** `amountMinor`: the price the buyer is shown. Galer Cloud charges nothing if it is not the price now (code BILLING_OFFER_PRICE_CHANGED). */
export async function startBeatGalerCheckout(offerId: string, requestId: string, amountMinor?: number): Promise<{ url: string; recovered: boolean }> {
  const token = getBeatGalerAuthToken();
  if (!token) throw new Error("Session expired. Sign in again.");
  const result = await authRequest("/billing/checkout", amountMinor === undefined ? { offerId, requestId } : { offerId, requestId, amountMinor }, token);
  const url = String(result?.checkout?.url || "");
  if (result?.checkout?.state !== "OPEN" || new URL(url).protocol !== "https:") {
    throw new Error("Checkout could not be opened securely.");
  }
  return { url, recovered: Boolean(result.checkout.recovered) };
}

export async function reauthenticateBeatGalerPassword(password: string, mfaCode = ""): Promise<string> {
  const token = getBeatGalerAuthToken();
  if (!token) throw new Error("Session expired. Sign in again.");
  const result = await authRequest("/auth/reauth", { password, mfaCode }, token);
  return String(result.reauth_token || "");
}

export async function reauthenticateBeatGalerProvider(provider: OAuthProvider): Promise<string> {
  const token = getBeatGalerAuthToken();
  if (!token) throw new Error("Session expired. Sign in again.");
  const started = await authRequest("/auth/oauth/start", { provider, purpose: "reauth" }, token);
  await platform.external.openUrl(started.authorization_url);
  const startedAt = Date.now();
  while (Date.now() - startedAt < 10 * 60 * 1000) {
    await new Promise(resolve => window.setTimeout(resolve, 900));
    const result = await authRequest("/auth/oauth/poll", { flowId: started.flow_id }, token);
    if (result.pending) continue;
    if (!result.reauth_token) throw new Error("Provider reauthentication did not complete.");
    return String(result.reauth_token);
  }
  throw new Error("Provider reauthentication timed out. Try again.");
}

export async function startBeatGalerEmailChange(email: string, reauthToken: string): Promise<void> {
  const token = getBeatGalerAuthToken();
  if (!token) throw new Error("Session expired. Sign in again.");
  await authRequest("/auth/email/change/start", { email, reauthToken }, token);
}

export async function resendBeatGalerEmailChange(): Promise<void> {
  const token = getBeatGalerAuthToken();
  if (!token) throw new Error("Session expired. Sign in again.");
  await authRequest("/auth/email/change/resend", {}, token);
}

/** `password`: the first password of an account that had none (it signed in with a provider), set with its first email. */
export async function confirmBeatGalerEmailChange(code: string, password = ""): Promise<void> {
  const token = getBeatGalerAuthToken();
  if (!token) throw new Error("Session expired. Sign in again.");
  const result = await authRequest("/auth/email/change/confirm", password ? { code, password } : { code }, token);
  clearLocalSessionState();
  // E3: the contract (E5 §2, confirm) closes every session of the account, this one included. Say so on the sign-in page.
  const email = typeof result?.email === "string" ? result.email : "";
  window.dispatchEvent(new CustomEvent("beatgaler:account-logged-out", { detail: {
    email,
    notice: `Your sign-in email is now ${email || "the new address"}. For your security every session was signed out, this one too. Sign in with the new email.`,
  } }));
}

export async function changeBeatGalerPassword(currentPassword: string, newPassword: string, reauthToken = ""): Promise<void> {
  const token = getBeatGalerAuthToken();
  if (!token) throw new Error("Session expired. Sign in again.");
  await authRequest("/auth/password/change", { currentPassword, newPassword, reauthToken }, token);
}

export async function beginMfaSetup(): Promise<{ secret: string; otpauth_url: string }> {
  const token = getBeatGalerAuthToken();
  if (!token) throw new Error("Session expired. Sign in again.");
  return authRequest("/auth/mfa/setup", {}, token);
}
// Returns the one-time recovery codes issued on enable; the caller shows them once and never stores them.
export async function enableMfa(code: string): Promise<string[]> {
  const token = getBeatGalerAuthToken(); if (!token) throw new Error("Session expired. Sign in again.");
  return recoveryCodesOf(await authRequest("/auth/mfa/enable", { code }, token));
}
function recoveryCodesOf(result: any): string[] {
  const codes: unknown = result?.recovery_codes;
  return Array.isArray(codes) ? codes.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}
// Actions that spend a one-use permit from /auth/reauth (body `reauthToken`).
async function permitRequest(path: string, reauthToken: string): Promise<any> {
  const token = getBeatGalerAuthToken(); if (!token) throw new Error("Session expired. Sign in again.");
  return authRequest(path, { reauthToken }, token);
}
// Replaces every recovery code; the caller shows the new ones once and never stores them.
export async function regenerateMfaRecoveryCodes(reauthToken: string): Promise<string[]> {
  return recoveryCodesOf(await permitRequest("/auth/mfa/recovery/regenerate", reauthToken));
}
export async function exportBeatGalerAccount(reauthToken: string): Promise<{ receipt_id: string; exported_at: string; export: unknown }> {
  const { receipt_id, exported_at, export: data } = await permitRequest("/auth/account/export", reauthToken);
  return { receipt_id, exported_at, export: data };
}
// The server closes every session of the account; this browser ends its own as after a sign-out.
export async function deleteBeatGalerAccount(reauthToken: string): Promise<void> {
  await permitRequest("/auth/account/delete", reauthToken);
  clearLocalSessionState();
  window.dispatchEvent(new CustomEvent("beatgaler:account-logged-out", { detail: { notice: "Your BeatGaler account was deleted." } }));
}
export async function disableMfa(code: string): Promise<void> {
  const token = getBeatGalerAuthToken(); if (!token) throw new Error("Session expired. Sign in again.");
  await authRequest("/auth/mfa/disable", { code }, token);
}

export async function oauthBeatGalerAccount(provider: OAuthProvider, linkExisting: boolean, reauthToken = ""): Promise<BeatGalerAccount> {
  const beatgalerUserId = await getBeatGalerInstallationId();
  const token = linkExisting ? getBeatGalerAuthToken() || undefined : undefined;
  const before = linkExisting ? await getBeatGalerAccountInfo().catch(() => null) : null;
  const started = await authRequest("/auth/oauth/start", { provider, beatgalerUserId, reauthToken }, token);
  await platform.external.openUrl(started.authorization_url);
  const startedAt = Date.now();
  while (Date.now() - startedAt < 10 * 60 * 1000) {
    await new Promise(resolve => window.setTimeout(resolve, 900));
    const result = await authRequest("/auth/oauth/poll", { flowId: started.flow_id, beatgalerUserId }, token);
    if (result.pending) continue;
    const user: BeatGalerAccount = linkExisting ? result.user : await storeSession(result);
    if (provider === "x") {
      const previousUsername = before?.username || null;
      window.dispatchEvent(new CustomEvent("beatgaler:x-username-unlocked", { detail: { username: user.username, previousUsername } }));
    }
    if (linkExisting) window.dispatchEvent(new CustomEvent("beatgaler:account-updated", { detail: user }));
    return user;
  }
  throw new Error("Sign-in timed out. Try again.");
}

export async function disconnectOAuthProvider(provider: OAuthProvider, reauthToken = ""): Promise<void> {
  const token = getBeatGalerAuthToken(); if (!token) throw new Error("Session expired. Sign in again.");
  await authRequest("/auth/oauth/disconnect", { provider, reauthToken }, token);
  window.dispatchEvent(new Event("beatgaler:account-updated"));
}

let logoutBeatGalerAccountInFlight: Promise<void> | null = null;

// A sign-in that starts while the sign-out is still ending would carry the old session cookie and installation
// ("Session invalid"); every entry waits for it, as password sign-in already did.
export async function settleBeatGalerLogout(): Promise<void> {
  if (logoutBeatGalerAccountInFlight) await logoutBeatGalerAccountInFlight;
}

export function logoutBeatGalerAccount(): Promise<void> {
  if (logoutBeatGalerAccountInFlight) return logoutBeatGalerAccountInFlight;
  const token = getBeatGalerAuthToken();
  // Hide and invalidate the old account before the logout round trip begins.
  setActiveWebAccountId(null);
  window.dispatchEvent(new Event("beatgaler:account-logged-out"));
  localStorage.removeItem(TOKEN_KEY);
  localStorage.setItem(WEB_SESSION_MARKER_KEY, WEB_SESSION_ENDED);
  const pending = (async () => {
    const remote = (async () => {
      try { if (token) await authRequest("/auth/logout", { beatgalerUserId: await getBeatGalerInstallationId() }, token); } catch {}
    })();
    const disconnect = platform.cloudData.disconnect().catch(() => {});
    await Promise.all([remote, disconnect, discardSignInPrewarm()?.catch(() => {})]);
    clearLocalSessionState();
  })();
  logoutBeatGalerAccountInFlight = pending;
  void pending.finally(() => { if (logoutBeatGalerAccountInFlight === pending) logoutBeatGalerAccountInFlight = null; });
  return pending;
}
