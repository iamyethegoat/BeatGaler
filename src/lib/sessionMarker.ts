import { readWebCsrfCookieToken } from "./webCsrfToken";

// Señal local de sesión, sin red: la usan la entrada de la Web y las páginas públicas (perfil, enlace compartido), que no cargan la sesión.
export const WEB_SESSION_MARKER_KEY = "beatgaler:web-session-present:v1";
/** Marker value of a session that ended in this browser (sign-out, expiry, revocation). "1" is a live one. */
export const WEB_SESSION_ENDED = "0";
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
