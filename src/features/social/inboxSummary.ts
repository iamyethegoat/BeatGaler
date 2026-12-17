// Ola 5 · W1 — the Inbox summary, by conditional polling (§2.8): every 60 s while the tab is visible, every 20 s with the Inbox
// open, at once when the tab comes back (visible, focus, network), never while it is hidden. ±10 % jitter. A 304 repaints nothing.
// After an error it waits ×2 each time (up to 5 min) and never less than the Retry-After Galer Cloud asked for.
// 404 NOT_FOUND means friends are off in this Galer Cloud: polling stops and the features stay "Coming soon".
import { useEffect, useSyncExternalStore } from "react";
import { CatalogApiError } from "../library/catalog/catalogHttp";
import { retryAfterMs, socialApi } from "./socialApi";
import type { SummaryFetch } from "./socialApi";

/** unknown: no answer yet; on: friends work here; off: this Galer Cloud does not have them. */
export type SocialStatus = "unknown" | "on" | "off";
export interface SummarySnapshot { readonly status: SocialStatus; readonly unread: number; readonly pendingRequests: number }

export const VISIBLE_MS = 60_000;
export const INBOX_OPEN_MS = 20_000;
export const MAX_BACKOFF_MS = 300_000;

type Listen = Pick<EventTarget, "addEventListener" | "removeEventListener">;
export interface SummaryPollerDeps {
  fetchSummary: (etag: string | null) => Promise<SummaryFetch>;
  doc?: Listen & { readonly hidden: boolean };
  win?: Listen;
  now?: () => number;
  random?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}
export interface SummaryPoller {
  get(): SummarySnapshot;
  subscribe(listener: () => void): () => void;
  start(): void;
  stop(): void;
  /** Ask now (after an action that changes the counts). Waits for a running request and for Retry-After. */
  refresh(): void;
  /** The Inbox is open: poll every 20 s instead of 60 s. */
  setInboxOpen(open: boolean): void;
}

const INITIAL: SummarySnapshot = Object.freeze({ status: "unknown", unread: 0, pendingRequests: 0 });

export function createSummaryPoller(deps: SummaryPollerDeps): SummaryPoller {
  const doc = deps.doc ?? document;
  const win = deps.win ?? window;
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const setTimer = deps.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const listeners = new Set<() => void>();
  let snapshot = INITIAL;
  let etag: string | null = null;
  let running = false, inFlight = false, again = false, inboxOpen = false;
  let failures = 0, notBefore = 0, generation = 0;
  let timer: unknown = null;

  const set = (next: SummarySnapshot) => {
    if (next.status === snapshot.status && next.unread === snapshot.unread && next.pendingRequests === snapshot.pendingRequests) return;
    snapshot = Object.freeze(next);
    for (const listener of listeners) listener();
  };
  const period = () => (inboxOpen ? INBOX_OPEN_MS : VISIBLE_MS);
  const schedule = (ms: number) => {
    if (timer !== null) clearTimer(timer);
    timer = running && snapshot.status !== "off" ? setTimer(() => { timer = null; void poll(); }, ms) : null;
  };

  async function poll(): Promise<void> {
    if (!running || snapshot.status === "off" || doc.hidden) return;
    if (inFlight) { again = true; return; }
    const wait = notBefore - now();
    if (wait > 0) { schedule(wait); return; }
    inFlight = true;
    const mine = generation;
    try {
      const result = await deps.fetchSummary(etag);
      if (mine !== generation) return;
      failures = 0;
      if (result.kind === "fresh") {
        etag = result.etag;
        set({ status: "on", unread: result.summary.unread, pendingRequests: result.summary.pendingRequests });
      }
      schedule(Math.round(period() * (0.9 + 0.2 * random())));
    } catch (error) {
      if (mine !== generation) return;
      if (error instanceof CatalogApiError && error.status === 404) { set({ status: "off", unread: 0, pendingRequests: 0 }); schedule(0); return; }
      failures += 1;
      const delay = Math.max(Math.min(MAX_BACKOFF_MS, period() * 2 ** failures), retryAfterMs(error));
      notBefore = now() + delay;
      schedule(delay);
    } finally {
      if (mine === generation) {
        inFlight = false;
        if (again) { again = false; void poll(); }
      }
    }
  }
  const wake = () => { void poll(); };

  return {
    get: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    start() {
      if (running) return;
      running = true;
      // A page that starts again (a new sign-in) asks again whether friends are on.
      if (snapshot.status === "off") set(INITIAL);
      doc.addEventListener("visibilitychange", wake);
      win.addEventListener("focus", wake);
      win.addEventListener("online", wake);
      wake();
    },
    stop() {
      if (!running) return;
      running = false; generation += 1; inFlight = false; again = false;
      schedule(0);
      doc.removeEventListener("visibilitychange", wake);
      win.removeEventListener("focus", wake);
      win.removeEventListener("online", wake);
    },
    refresh: wake,
    setInboxOpen(open) {
      if (open === inboxOpen) return;
      inboxOpen = open;
      if (running && !inFlight && notBefore <= now()) schedule(Math.round(period() * (0.9 + 0.2 * random())));
    },
  };
}

// One poller for the signed-in page: it runs while something shows the summary.
let shared: SummaryPoller | null = null;
let users = 0;
export const inboxSummary = (): SummaryPoller => (shared ??= createSummaryPoller({ fetchSummary: (etag) => socialApi().summary(etag) }));

export function useInboxSummary(): SummarySnapshot {
  const poller = inboxSummary();
  useEffect(() => {
    if (users++ === 0) poller.start();
    return () => { if (--users === 0) poller.stop(); };
  }, [poller]);
  return useSyncExternalStore(poller.subscribe, poller.get, poller.get);
}
