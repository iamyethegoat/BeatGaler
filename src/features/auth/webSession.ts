// The session of this browser: signing up, in and out, restoring it, and what is kept of it here. The session itself is the
// server's HttpOnly cookie; this module never sees it. What a signed-in account asks for is in accountApi.ts.
import { platform } from "../../platform";
import { playTrace } from "../playback/playTrace";
import type { AuthResponse, BeatGalerAccount, PendingBeatGalerSignup } from "./accountTypes";
import { getWebAccountGeneration, setActiveWebAccountId } from "./activeWebAccount";
import { installWebFetchBoundary } from "./webFetchBoundary";
import { adoptWebClientId, rotateWebClientId } from "../../lib/webClientId";
import { WEB_SESSION_ENDED, WEB_SESSION_MARKER_KEY, hasPossibleWebSession } from "../../lib/sessionMarker";
import { WEB_CSRF_SESSION_KEY as CSRF_KEY } from "../../lib/webCsrfToken";

/** Where old versions kept the session token. It is offered once, to restore that session as a cookie, and removed. */
const LEGACY_TOKEN_KEY = "beatgaler:account-session:v1";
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

function isBeatGalerSessionExpiryError(error: unknown): boolean {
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
export function clearLocalSessionState(): void {
  localStorage.removeItem(LEGACY_TOKEN_KEY);
  localStorage.setItem(WEB_SESSION_MARKER_KEY, WEB_SESSION_ENDED);
  try { sessionStorage.removeItem(CSRF_KEY); } catch {}
  rotateWebClientId();
}

/** `legacyToken`: only to restore a session of an old version; every other request is known by its cookie. */
export async function authRequest(
  path: string,
  body: Record<string, unknown> = {},
  { legacyToken, onDispatched }: { legacyToken?: string | null; onDispatched?: () => void } = {},
): Promise<any> {
  let base: string;
  try { base = await resolveBeatGalerCloudApi(); }
  catch (error) { throw networkFailure(error); }
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  headers["X-BeatGaler-Client"] = "web";
  const csrf = currentWebCsrfToken();
  if (csrf) headers["X-BeatGaler-CSRF"] = csrf;
  if (legacyToken) headers.Authorization = `Bearer ${legacyToken}`;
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
  localStorage.removeItem(LEGACY_TOKEN_KEY);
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

export function publishAccountUpdate(user: BeatGalerAccount): void {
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

/** What a new account's name starts with; Galer Cloud adds its 4 numbers. Its owner chooses another in My profile. */
const NEW_ACCOUNT_NAME = "producer";

export async function registerBeatGalerAccount(email: string, password: string): Promise<BeatGalerAccount | PendingBeatGalerSignup> {
  await settleBeatGalerLogout();
  const result = await authRequest("/auth/register", { usernameBase: NEW_ACCOUNT_NAME, email, password, beatgalerUserId: await getBeatGalerInstallationId() });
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
  const beatgalerUserId = await getBeatGalerInstallationId();
  const result = await authRequest("/auth/login", { email, password, mfaCode, beatgalerUserId }, { onDispatched });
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
    const legacyToken = localStorage.getItem(LEGACY_TOKEN_KEY);
    if (!legacyToken && !hasPossibleWebSession()) return null;
    // Only the cookie shows the session: this browser lost its local storage, and its installation id with it. It asks
    // for the installation the session holds instead of adding a new one to the account.
    const adoptInstallation = !legacyToken && localStorage.getItem(WEB_SESSION_MARKER_KEY) !== "1";
    try {
      const result = await authRequest("/auth/session", {
        beatgalerUserId: await getBeatGalerInstallationId(), ...(adoptInstallation ? { adoptInstallation: true } : {}),
      }, { legacyToken });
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

let logoutBeatGalerAccountInFlight: Promise<void> | null = null;

// A sign-in that starts while the sign-out is still ending would carry the old session cookie and installation
// ("Session invalid"); every entry waits for it, as password sign-in already did.
export async function settleBeatGalerLogout(): Promise<void> {
  if (logoutBeatGalerAccountInFlight) await logoutBeatGalerAccountInFlight;
}

export function logoutBeatGalerAccount(): Promise<void> {
  if (logoutBeatGalerAccountInFlight) return logoutBeatGalerAccountInFlight;
  const signedIn = getBeatGalerAuthToken() !== null;
  // Hide and invalidate the old account before the logout round trip begins.
  setActiveWebAccountId(null);
  window.dispatchEvent(new Event("beatgaler:account-logged-out"));
  localStorage.removeItem(LEGACY_TOKEN_KEY);
  localStorage.setItem(WEB_SESSION_MARKER_KEY, WEB_SESSION_ENDED);
  const pending = (async () => {
    const remote = (async () => {
      try { if (signedIn) await authRequest("/auth/logout", { beatgalerUserId: await getBeatGalerInstallationId() }); } catch {}
    })();
    const disconnect = platform.cloudData.disconnect().catch(() => {});
    await Promise.all([remote, disconnect, discardSignInPrewarm()?.catch(() => {})]);
    clearLocalSessionState();
  })();
  logoutBeatGalerAccountInFlight = pending;
  void pending.finally(() => { if (logoutBeatGalerAccountInFlight === pending) logoutBeatGalerAccountInFlight = null; });
  return pending;
}
