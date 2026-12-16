const WEB_CLIENT_ID_KEY = "beatgaler:web-client-id:v1";

function createClientId(): string {
  const suffix = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `beatgaler-web-${suffix}`;
}

let fallbackClientId: string | null = null;

/** Browser installation identity without requiring the full Web adapter. Stable while a session lives in this browser. */
export function getWebClientId(): string {
  if (typeof window === "undefined") {
    fallbackClientId ||= createClientId();
    return fallbackClientId;
  }

  try {
    const existing = window.localStorage.getItem(WEB_CLIENT_ID_KEY);
    if (existing) return existing;
    const created = createClientId();
    window.localStorage.setItem(WEB_CLIENT_ID_KEY, created);
    return created;
  } catch {
    fallbackClientId ||= createClientId();
    return fallbackClientId;
  }
}

/**
 * Starts a new browser installation identity, as clearing the browser data would. Called when this browser's session
 * ends (sign-out, revoked or expired session): the server keeps the old installation bound to its previous account, so
 * the next sign-in, with any account, starts on a free installation instead of reusing one another account owns.
 */
export function rotateWebClientId(): string {
  return keepClientId(createClientId());
}

/**
 * Takes back the installation that this browser's live session holds on the server, after the browser lost its local
 * storage and with it its id: the account keeps one installation per browser instead of gaining one at each loss.
 */
export function adoptWebClientId(id: string): void {
  keepClientId(id);
}

function keepClientId(id: string): string {
  fallbackClientId = id;
  if (typeof window !== "undefined") {
    try { window.localStorage.setItem(WEB_CLIENT_ID_KEY, id); } catch { /* fallbackClientId keeps it */ }
  }
  return id;
}
