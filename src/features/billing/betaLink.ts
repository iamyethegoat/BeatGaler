// Beta testers (owner, 23-dic): a personal link, beatgaler.com/beta/<code>, good for one account. Whoever opens one is
// remembered on this device, like an invite link (looks/inviteLink.ts); once there is an account, the link is redeemed.
// Galer Cloud decides: a place, a link that is not valid (unknown or used by someone else), or a beta that has ended.
import { infoNotice, successNotice, type Notice } from "../../lib/notice";

const KEY = "beatgaler.beta.v1";
const MAX_AGE_MS = 14 * 24 * 3_600_000;
const CODE = /^[a-z0-9]{10}$/;

export type BetaClaim = { result: "ok" | "invalid" | "ended"; until: number };

export const betaAddress = (code: string) => `beatgaler.com/beta/${code}`;

/** On a beta link: keep its code and go on to the app's start, as if the person had opened beatgaler.com. */
export function captureBetaLink(location: Pick<Location, "pathname">, history: Pick<History, "replaceState">, storage: Pick<Storage, "setItem"> | null = safeStorage()): boolean {
  const code = /^\/beta\/([^/?#]+)\/?$/i.exec(location.pathname)?.[1].toLowerCase();
  if (!code || !CODE.test(code)) return false;
  try { storage?.setItem(KEY, JSON.stringify({ code, at: Date.now() })); } catch { /* private mode: the link is lost, nothing else */ }
  history.replaceState(null, "", "/");
  return true;
}

/** Redeems the link kept on this device, once. An answer (a place, not valid, ended) or a refusal that will not change
 *  forgets the link; a failure that may pass keeps it for the next visit. Null: nothing was pending, or nothing could be asked. */
export async function claimPendingBeta(claim: (code: string) => Promise<BetaClaim>, storage: Pick<Storage, "getItem" | "removeItem"> | null = safeStorage(), now = Date.now()): Promise<BetaClaim | null> {
  let code: string;
  try {
    const raw = storage?.getItem(KEY);
    if (!raw) return null;
    const kept = JSON.parse(raw) as { code?: unknown; at?: unknown };
    if (typeof kept.code !== "string" || !CODE.test(kept.code) || typeof kept.at !== "number" || now - kept.at >= MAX_AGE_MS) { storage?.removeItem(KEY); return null; }
    code = kept.code;
  } catch { return null; }
  try {
    const answer = await claim(code);
    storage?.removeItem(KEY);
    return answer;
  } catch (error) {
    const status = Number((error as { status?: unknown } | null)?.status);
    if (status >= 400 && status < 500 && status !== 401 && status !== 429) storage?.removeItem(KEY);
    return null;
  }
}

/** A date of the beta, the same day for everyone (the beta's dates are UTC). `year: false`: «Apr 14». */
export const betaDate = (at: number, year = true) => new Date(at).toLocaleDateString("en-US", { ...(year ? { year: "numeric" } : {}), month: "short", day: "numeric", timeZone: "UTC" });

/** What the person is told after opening a beta link. */
export function betaClaimNotice(claim: BetaClaim): Notice {
  if (claim.result === "ok") return successNotice(`You're a beta tester. Producer is free until ${betaDate(claim.until)}.`);
  return infoNotice(claim.result === "invalid" ? "This beta link was already used or isn't valid." : "The beta has ended.");
}

function safeStorage(): Storage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}
