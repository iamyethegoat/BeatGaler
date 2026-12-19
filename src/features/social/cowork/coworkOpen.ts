// Ola 6 · Cowork — "Open" an accepted invitation: the shared beat or folder is in the Gallery (owner's decision, 19-dic: no separate
// "Shared with me" place). Two ways in, one hook:
//  - from the Inbox (same page): `openCoworkInGallery(request)` sends a window event;
//  - from the /collab page (another page): it goes to `coworkGalleryLocation(grantId)` and the Gallery reads `#cowork=<grantId>` once.
// The Gallery subscribes with `useCoworkOpen(handler)` and brings the item into view; the handler gets what is known (from the link page,
// only the grant).
import { useEffect, useRef } from "react";

export interface CoworkOpenRequest {
  grantId: string;
  /** What the grant covers and, once known, its id in the owner's library (a beat id or a folder id). */
  target: "BEAT" | "FOLDER" | null;
  targetId: string | null;
  name: string | null;
}

const EVENT = "beatgaler:cowork-open";
const HASH = /^#cowork=([^&]+)$/;

export function openCoworkInGallery(request: CoworkOpenRequest) {
  window.dispatchEvent(new CustomEvent<CoworkOpenRequest>(EVENT, { detail: request }));
}

/** Where the /collab page sends the guest once the link is accepted. */
export const coworkGalleryLocation = (grantId: string) => `/gallery#cowork=${encodeURIComponent(grantId)}`;

/** The Gallery's side: `handler` runs for each Open, and once for a `#cowork=` the page arrived with (the hash is then removed). */
export function useCoworkOpen(handler: (request: CoworkOpenRequest) => void) {
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => {
    const arrived = HASH.exec(window.location.hash);
    if (arrived) {
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
      latest.current({ grantId: decodeURIComponent(arrived[1]), target: null, targetId: null, name: null });
    }
    const listen = (event: Event) => latest.current((event as CustomEvent<CoworkOpenRequest>).detail);
    window.addEventListener(EVENT, listen);
    return () => window.removeEventListener(EVENT, listen);
  }, []);
}
