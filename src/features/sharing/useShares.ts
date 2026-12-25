// What the owner has shared (packs, links and the beats they open), read from GET /shares: on mount, after each
// command (`refresh`), when the window takes the focus again and every 60 s. It never touches the gallery's own query.
import { useMemo } from "react";
import { useLiveRead } from "../../lib/useLiveRead";
import type { SharesApi } from "./sharesApi";

const SHARES_POLL_MS = 60_000;
const NONE: ReadonlySet<string> = new Set();

/** `api` null: sharing is off on this server, nothing is asked. */
export function useShares(api: SharesApi | null) {
  const read = useMemo(() => (api ? () => api.getShares() : null), [api]);
  /** `settled`: the Quick Packs row it will draw is known. */
  const { value: shares, refresh, settled } = useLiveRead(read, { everyMs: SHARES_POLL_MS });
  const sharedBeatIds = useMemo(() => (shares ? new Set(shares.sharedBeatIds) : NONE), [shares]);
  return { shares, sharedBeatIds, refresh, settled };
}
