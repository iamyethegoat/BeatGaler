// The wait for a provider sign-in (Google or X) that goes on in another window: one loop for the entry and for Settings.
import { OAUTH_WAIT_MS } from "./oauthReturn";

const ASK_EVERY_MS = 900;
/** How long a sign-in whose window is already closed waits for a Cloud that does not answer. */
const CLOSED_WINDOW_WAIT_MS = 45_000;
const PASSING_CODES = ["CLOUD_OFFLINE", "CLOUD_UNREACHABLE", "CLOUD_TIMEOUT"];

/** The network or the Cloud failed for a moment: the sign-in itself is still good. */
export function isPassingFailure(error: unknown): boolean {
  const { code = "", status = 0 } = error as { code?: string; status?: number };
  return PASSING_CODES.includes(code) || status === 429 || status > 500;
}

export type OAuthEnd<T> = { end: "done"; value: T } | { end: "stopped" | "timeout" | "closed" };

/** Asks until the sign-in is finished, abandoned or out of time. An answer that says it failed is thrown. */
export async function waitForProvider<T extends object>({ startedAt, ask, isStopped, isWindowClosed }: {
  startedAt: number;
  /** Its result, or null while it is not finished. */
  ask: () => Promise<T | null>;
  /** It was cancelled, or a newer attempt took its place. */
  isStopped?: () => boolean;
  isWindowClosed?: () => boolean;
}): Promise<OAuthEnd<T>> {
  let closedAt = 0;
  for (;;) {
    await new Promise(resolve => window.setTimeout(resolve, ASK_EVERY_MS));
    if (isStopped?.()) return { end: "stopped" };
    if (Date.now() - startedAt >= OAUTH_WAIT_MS) return { end: "timeout" };
    // Looked at before asking: whoever finishes and closes the window at once is signed in all the same.
    if (isWindowClosed?.()) closedAt ||= Date.now();
    const value = await ask().catch(error => {
      if (!isPassingFailure(error)) throw error;
      return undefined;
    });
    if (value) return { end: "done", value };
    if (isStopped?.()) return { end: "stopped" };
    if (closedAt && (value === null || Date.now() - closedAt >= CLOSED_WINDOW_WAIT_MS)) return { end: "closed" };
  }
}
