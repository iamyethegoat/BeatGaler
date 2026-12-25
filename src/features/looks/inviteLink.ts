// Ola 8: invite links (owner, 19-dic): beatgaler.com/i/<@>. Whoever opens one is remembered on this device; once that person has an
// account the invite is claimed (it counts as soon as the account exists). The server decides whether it counts (a new account,
// one invite per account, never yourself); a claim that cannot count is forgotten.

const KEY = "beatgaler.invite.v1";
const MAX_AGE_MS = 14 * 24 * 3_600_000;
const HANDLE = /^[a-z0-9_][a-z0-9._]{1,18}[a-z0-9_]$/;

export const inviteAddress = (handle: string) => `beatgaler.com/i/${handle}`;
/** The link itself, as it is copied and shared. */
export const inviteUrl = (handle: string) => `https://${inviteAddress(handle)}`;

/** The @ in /i/<@>, if this is an invite link. */
export function inviteHandleOf(pathname: string): string | null {
  const match = /^\/i\/@?([^/?#]+)\/?$/.exec(pathname);
  const handle = match ? decodeURIComponent(match[1]).toLowerCase() : null;
  return handle && HANDLE.test(handle) && !handle.includes("..") ? handle : null;
}

/** On an invite link: keep its @ and go on to the app's start, as if the person had opened beatgaler.com. */
export function captureInviteLink(location: Pick<Location, "pathname">, history: Pick<History, "replaceState">, storage: Pick<Storage, "setItem"> | null = safeStorage()): boolean {
  const handle = inviteHandleOf(location.pathname);
  if (!handle) return false;
  try { storage?.setItem(KEY, JSON.stringify({ handle, at: Date.now() })); } catch { /* private mode: the invite is lost, nothing else */ }
  history.replaceState(null, "", "/");
  return true;
}

export function pendingInvite(storage: Pick<Storage, "getItem" | "removeItem"> | null = safeStorage(), now = Date.now()): string | null {
  try {
    const raw = storage?.getItem(KEY);
    if (!raw) return null;
    const { handle, at } = JSON.parse(raw) as { handle?: unknown; at?: unknown };
    if (typeof handle === "string" && HANDLE.test(handle) && typeof at === "number" && now - at < MAX_AGE_MS) return handle;
    storage?.removeItem(KEY);
  } catch { /* unreadable: nothing pending */ }
  return null;
}

/** Claims the invite kept on this device, once; a refusal that will not change (not found, not valid) forgets it, a network error keeps it. */
export async function claimPendingInvite(claim: (handle: string) => Promise<unknown>, storage: Pick<Storage, "getItem" | "removeItem"> | null = safeStorage()): Promise<"claimed" | "dropped" | "kept" | "none"> {
  const handle = pendingInvite(storage);
  if (!handle) return "none";
  try {
    await claim(handle);
    storage?.removeItem(KEY);
    return "claimed";
  } catch (error) {
    const { status } = error as { status?: unknown }; // of the server's refusal; a network error has none
    if (typeof status === "number" && status >= 400 && status < 500 && status !== 429) { storage?.removeItem(KEY); return "dropped"; }
    return "kept";
  }
}

function safeStorage(): Storage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}
