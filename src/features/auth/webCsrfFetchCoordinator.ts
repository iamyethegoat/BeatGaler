import { WEB_CSRF_COOKIE_NAME, WEB_CSRF_SESSION_KEY, readWebCookieValue } from "../../lib/webCsrfToken";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function requestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) return String(init.method).toUpperCase();
  if (typeof Request !== "undefined" && input instanceof Request) return String(input.method || "GET").toUpperCase();
  return "GET";
}

function parsedRequestUrl(input: RequestInfo | URL): URL | null {
  if (typeof window === "undefined") return null;
  try {
    return new URL(requestUrl(input), window.location.href);
  } catch {
    return null;
  }
}

export function isBeatGalerWebApiRequest(input: RequestInfo | URL): boolean {
  const url = parsedRequestUrl(input);
  if (!url || typeof window === "undefined") return false;
  if (url.origin === window.location.origin && url.pathname.startsWith("/beatgaler-api/")) return true;
  return url.protocol === "http:" && url.hostname === "127.0.0.1";
}

export function syncWebCsrfSessionFromCookie(): string {
  if (typeof document === "undefined" || typeof window === "undefined") return "";
  let cookieToken = "";
  try {
    cookieToken = readWebCookieValue(document.cookie, WEB_CSRF_COOKIE_NAME);
  } catch {
    return "";
  }
  if (!cookieToken) return "";
  try {
    window.sessionStorage.setItem(WEB_CSRF_SESSION_KEY, cookieToken);
  } catch {}
  return cookieToken;
}

function requestWithCurrentCsrf(
  input: RequestInfo | URL,
  init?: RequestInit,
): RequestInit | undefined {
  const csrf = syncWebCsrfSessionFromCookie();
  if (!csrf) return init;
  const requestInput = typeof Request !== "undefined" && input instanceof Request ? input : null;
  const headers = new Headers(init?.headers || requestInput?.headers);
  headers.set("X-BeatGaler-CSRF", csrf);
  return { ...init, headers };
}

async function responseCode(response: Response): Promise<string> {
  try {
    const payload = await response.clone().json();
    return String(payload?.code || "");
  } catch {
    return "";
  }
}

function requestCanBeReplayed(input: RequestInfo | URL, init?: RequestInit): boolean {
  if (typeof Request !== "undefined" && input instanceof Request) return false;
  const body = init?.body;
  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) return false;
  return true;
}

export function createWebCsrfCoordinatedFetch(delegate: typeof window.fetch): typeof window.fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const unsafe = isBeatGalerWebApiRequest(input) && !SAFE_METHODS.has(requestMethod(input, init));
    if (!unsafe) return delegate(input, init);

    const response = await delegate(input, requestWithCurrentCsrf(input, init));
    if (response.status !== 403 || !requestCanBeReplayed(input, init)) return response;
    if (await responseCode(response) !== "CSRF_REQUIRED") return response;

    // CSRF_REQUIRED is rejected by session-security before route execution, so
    // one replay is safe: no application mutation was admitted by the failed
    // request. Re-read the browser cookie and rebuild the outgoing header so
    // the retried request is coherent even when /auth/session rotated CSRF
    // concurrently after another wrapper had already captured the old token.
    return delegate(input, requestWithCurrentCsrf(input, init));
  }) as typeof window.fetch;
}
