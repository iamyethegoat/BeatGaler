// What the owner has shared (packs, links and the beats they open), read from GET /shares: on mount, after each
// command (`refresh`), when the window takes the focus again and every 60 s. It never touches the gallery's own query.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Shares, SharesApi } from "./sharesApi";

const SHARES_POLL_MS = 60_000;
const NONE: ReadonlySet<string> = new Set();

/** `api` null: sharing is off on this server, nothing is asked. */
export function useShares(api: SharesApi | null) {
  const [shares, setShares] = useState<Shares | null>(null);
  const [tried, setTried] = useState(false);
  const latest = useRef(0);
  const refresh = useCallback(() => {
    if (!api) return;
    const ticket = ++latest.current;
    // A failed read keeps what was known; the next refresh tries again.
    api.getShares().then((next) => { if (ticket === latest.current) setShares(next); }, () => {}).finally(() => setTried(true));
  }, [api]);
  useEffect(() => {
    if (!api) return;
    refresh();
    const timer = window.setInterval(refresh, SHARES_POLL_MS);
    window.addEventListener("focus", refresh);
    return () => { latest.current++; window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [api, refresh]);
  const sharedBeatIds = useMemo(() => (shares ? new Set(shares.sharedBeatIds) : NONE), [shares]);
  /** The first read came back (or failed), or sharing is off: the Quick Packs row it will draw is known. */
  const settled = !api || shares !== null || tried;
  return { shares, sharedBeatIds, refresh, settled };
}
