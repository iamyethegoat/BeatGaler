// Something read from the server that stays fresh while it is on screen: on mount, when the window takes the focus again,
// after a command (`refresh`) and, if asked, when the library's revision moves or every so often. A failed read keeps what
// was known, and an answer that arrives after a newer question is dropped.
import { useCallback, useEffect, useRef, useState } from "react";

/** `read` null: there is nothing to ask. It must keep its identity between renders (each new one is asked again). */
export function useLiveRead<T>(read: (() => Promise<T>) | null, { revision, againAfterMs = 0, everyMs }: {
  /** Read again when it moves. */ revision?: string | null; /** Wait before those later reads: several changes in a row are one. */ againAfterMs?: number;
  /** And on its own, this often. */ everyMs?: number;
} = {}) {
  const [value, setValue] = useState<T | null>(null);
  const [tried, setTried] = useState(false);
  const latest = useRef(0);
  const known = useRef(false);
  /** An answer still on its way is out of date. */
  const discard = useCallback(() => { latest.current++; }, []);
  const refresh = useCallback(() => {
    if (!read) return;
    const ticket = ++latest.current;
    read().then((next) => { if (ticket === latest.current) { known.current = true; setValue(next); } }, () => {}).finally(() => setTried(true));
  }, [read]);
  useEffect(() => {
    if (!known.current || !againAfterMs) { refresh(); return; }
    const timer = window.setTimeout(refresh, againAfterMs);
    return () => window.clearTimeout(timer);
  }, [refresh, revision, againAfterMs]);
  useEffect(() => {
    if (!read) return;
    const timer = everyMs ? window.setInterval(refresh, everyMs) : undefined;
    window.addEventListener("focus", refresh);
    return () => { discard(); window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [read, refresh, discard, everyMs]);
  /** `settled`: the first read came back (or failed), or there is nothing to ask: what it will draw is known. */
  return { value, setValue, refresh, discard, settled: !read || value !== null || tried };
}
