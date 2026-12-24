// The way back from a provider sign-in (Google or X). Its last page links to /login#signin=<attempt>, and the tab that opens the link asks the
// Cloud for that attempt. The attempt's id opens nothing by itself: the Cloud only answers the browser that started it (its HttpOnly cookie).
// Kept per tab (`sessionStorage`): two tabs with their own attempts do not mix, and no other tab signs in on its own.

/** How long a provider sign-in lasts, here and in the Cloud. */
export const OAUTH_WAIT_MS = 10 * 60 * 1000;
/** One attempt. A tab that only opened the link knows its id; the tab that left for the provider also knows `from`, the page it left. */
export type OAuthFlow = { flowId: string; startedAt: number; provider?: "google" | "x"; signingUp?: boolean; from?: string };

const KEY = "beatgaler:oauth-return:v1";
const MARK = "#signin=";

function keep(flow: OAuthFlow) {
  try { sessionStorage.setItem(KEY, JSON.stringify(flow)); } catch { /* no storage: sign in again */ }
}

/** The attempt this tab has to ask about, if any. */
export function returnedOAuth(): OAuthFlow | null {
  try {
    const flow: OAuthFlow | null = JSON.parse(sessionStorage.getItem(KEY) ?? "null");
    return flow && Date.now() - flow.startedAt < OAUTH_WAIT_MS ? flow : null;
  } catch { return null; }
}

/** This tab is leaving for the provider. */
export function rememberOAuthReturn({ flowId, startedAt, provider, signingUp }: OAuthFlow) {
  const { pathname, search, hash } = window.location;
  keep({ flowId, startedAt, provider, signingUp, from: pathname + search + hash });
}

export function forgetOAuthReturn() {
  try { sessionStorage.removeItem(KEY); } catch { /* nothing was kept */ }
}

/** On the provider's link back: the tab that left goes on where it was (an invitation, a beat to save); another one stays at log in. */
export function captureOAuthReturn() {
  const { pathname, hash } = window.location;
  if (pathname !== "/login" || !hash.startsWith(MARK)) return;
  const flowId = hash.slice(MARK.length);
  const own = returnedOAuth();
  if (own?.flowId !== flowId) keep({ flowId, startedAt: Date.now() });
  window.history.replaceState(null, "", own?.flowId === flowId && own.from ? own.from : "/login");
}
