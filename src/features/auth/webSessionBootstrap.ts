export const WEB_SESSION_MARKER_KEY = "beatgaler:web-session-present:v1";
/** Marker value of a session that ended in this browser (sign-out, expiry, revocation). "1" is a live one. */
export const WEB_SESSION_ENDED = "0";
export const WEB_CSRF_SESSION_KEY = "beatgaler:web-csrf:v1";
export const WEB_CSRF_COOKIE_NAME = "__Host-beatgaler_csrf";

/**
 * Whether to ask the server for a session. The marker says so; without one (a browser that lost its local storage)
 * the readable CSRF cookie, which the server sets and clears with the session cookie, still does. A session that ended
 * here leaves the marker at WEB_SESSION_ENDED, so a cookie the server could not clear (a sign-out while offline) does
 * not bring it back. Only the server decides whether the session lives.
 */
export function hasPossibleWebSession(): boolean {
  if (typeof window === "undefined") return false;
  let marker: string | null = null;
  try { marker = window.localStorage.getItem(WEB_SESSION_MARKER_KEY); } catch { /* no storage: the cookie decides */ }
  return marker === "1" || (marker === null && readWebCsrfCookieToken() !== "");
}

export function readWebCookieValue(cookieHeader: string, name: string): string {
  const target = `${name}=`;
  for (const raw of String(cookieHeader || "").split(";")) {
    const item = raw.trim();
    if (!item.startsWith(target)) continue;
    const value = item.slice(target.length);
    try { return decodeURIComponent(value); }
    catch { return value; }
  }
  return "";
}

function readWebCsrfCookieToken(): string {
  if (typeof document === "undefined") return "";
  try {
    return readWebCookieValue(document.cookie, WEB_CSRF_COOKIE_NAME);
  } catch {
    return "";
  }
}

export function readWebCsrfToken(): string {
  // The cookie is what the browser actually presents to session-security, so it
  // is the authoritative CSRF value whenever it is readable. sessionStorage is
  // only a fallback for deployments where the API cookie is not visible to this
  // origin. This avoids selecting a stale cached token during parallel restore.
  const cookieToken = readWebCsrfCookieToken();
  if (cookieToken) return cookieToken;
  if (typeof window !== "undefined") {
    try {
      return window.sessionStorage.getItem(WEB_CSRF_SESSION_KEY) || "";
    } catch {
      return "";
    }
  }
  return "";
}
