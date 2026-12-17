// Ola 5 · W1 — the /social/v1 client and the Inbox summary poll (§2.8), against the manifest's double.
import { describe, expect, it } from "vitest";
import { CatalogApiError } from "../../src/features/library/catalog/catalogHttp";
import { createSummaryPoller, INBOX_OPEN_MS, MAX_BACKOFF_MS, VISIBLE_MS } from "../../src/features/social/inboxSummary";
import { actionKeys, retryAfterMs } from "../../src/features/social/socialApi";
import { createSocialFake } from "../helpers/socialFakeApi";

describe("socialApi", () => {
  it("sends CSRF on writes and Idempotency-Key where the manifest asks; GET carries neither", async () => {
    const fake = createSocialFake();
    await fake.api.people("friends", "mi");
    await fake.api.requestFriend("u-mika", "key-1");
    await fake.api.markRead(4);
    const [people] = fake.callsTo("GET", "/people");
    expect(people.query.get("filter")).toBe("friends");
    expect(people.query.get("q")).toBe("mi");
    expect(people.headers["x-beatgaler-csrf"]).toBeUndefined();
    const [request] = fake.callsTo("POST", "/friends/requests");
    expect(request.headers["idempotency-key"]).toBe("key-1");
    expect(request.body).toEqual({ userId: "u-mika" });
    expect(fake.callsTo("POST", "/inbox/read")[0].body).toEqual({ throughSeq: 4 });
  });

  it("an empty search is not sent; a 304 is 'unchanged'", async () => {
    const fake = createSocialFake();
    await fake.api.people("everyone", "");
    expect(fake.callsTo("GET", "/people")[0].query.has("q")).toBe(false);
    const first = await fake.api.summary(null);
    expect(first.kind).toBe("fresh");
    const etag = first.kind === "fresh" ? first.etag : null;
    expect(etag).toBe('W/"v1.0.0"');
    expect(await fake.api.summary(etag)).toEqual({ kind: "unchanged" });
    expect(fake.callsTo("GET", "/inbox/summary")[1].headers["if-none-match"]).toBe(etag);
  });

  it("a 429 keeps Retry-After as detail.retryAfterMs", async () => {
    const fake = createSocialFake();
    fake.state.fail.set("POST /friends/requests", { status: 429, code: "RATE_LIMITED", headers: { "Retry-After": "30" } });
    const error = await fake.api.requestFriend("u-x", "k").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CatalogApiError);
    expect((error as CatalogApiError).code).toBe("RATE_LIMITED");
    expect(retryAfterMs(error)).toBe(30_000);
  });

  it("an action keeps its key until it succeeds", () => {
    let n = 0;
    const keys = actionKeys(() => `k${++n}`);
    expect(keys.key("add:u1")).toBe("k1");
    expect(keys.key("add:u1")).toBe("k1");
    keys.done("add:u1");
    expect(keys.key("add:u1")).toBe("k2");
  });
});

/** A poller over the double with a hand clock, its own document and window. */
function harness() {
  const fake = createSocialFake();
  let clock = 0;
  const timers: { at: number; run: () => void; id: number }[] = [];
  let ids = 0;
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const win = new EventTarget();
  const poller = createSummaryPoller({
    fetchSummary: (etag) => fake.api.summary(etag), doc, win, now: () => clock, random: () => 0.5,
    setTimer: (run, ms) => { const id = ++ids; timers.push({ at: clock + ms, run, id }); return id; },
    clearTimer: (id) => { const at = timers.findIndex((timer) => timer.id === id); if (at >= 0) timers.splice(at, 1); },
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  /** Moves the clock to the next timer and runs it. */
  const next = async () => {
    timers.sort((a, b) => a.at - b.at);
    const timer = timers.shift();
    if (!timer) throw new Error("no timer");
    clock = timer.at; timer.run(); await settle();
    return timer.at;
  };
  const summaryCalls = () => fake.callsTo("GET", "/inbox/summary").length;
  return { fake, poller, doc, win, timers, next, settle, summaryCalls, now: () => clock };
}

describe("Inbox summary poll", () => {
  it("a hidden tab does not ask; becoming visible asks at once", async () => {
    const h = harness();
    h.doc.hidden = true;
    h.poller.start();
    await h.settle();
    expect(h.summaryCalls()).toBe(0);
    h.doc.hidden = false;
    h.doc.dispatchEvent(new Event("visibilitychange"));
    await h.settle();
    expect(h.summaryCalls()).toBe(1);
    expect(h.poller.get()).toEqual({ status: "on", unread: 0, pendingRequests: 0 });
    h.poller.stop();
  });

  it("asks every 60 s while visible (20 s with the Inbox open); a timer that fires while hidden asks nothing", async () => {
    const h = harness();
    h.poller.start();
    await h.settle();
    expect(await h.next()).toBe(VISIBLE_MS);
    expect(h.summaryCalls()).toBe(2);
    h.poller.setInboxOpen(true);
    expect(await h.next()).toBe(VISIBLE_MS + INBOX_OPEN_MS);
    h.doc.hidden = true;
    await h.next();
    expect(h.summaryCalls()).toBe(3);
    expect(h.timers).toHaveLength(0);
    h.poller.stop();
  });

  it("a 304 repaints nothing; a change notifies once", async () => {
    const h = harness();
    let paints = 0;
    h.poller.subscribe(() => { paints += 1; });
    h.poller.start();
    await h.settle();
    expect(paints).toBe(1);
    await h.next();
    expect(h.fake.calls.at(-1)?.headers["if-none-match"]).toBe('W/"v1.0.0"');
    expect(paints).toBe(1);
    h.fake.state.summary = { unread: 3, pendingRequests: 1, version: 2 };
    h.win.dispatchEvent(new Event("focus"));
    await h.settle();
    expect(paints).toBe(2);
    expect(h.poller.get()).toEqual({ status: "on", unread: 3, pendingRequests: 1 });
    h.poller.stop();
  });

  it("after errors it waits ×2 up to 5 min, and never less than Retry-After; focus does not skip the wait", async () => {
    const h = harness();
    h.fake.state.fail.set("GET /inbox/summary", { status: 503, code: "UNAVAILABLE" });
    h.poller.start();
    await h.settle();
    expect(h.timers[0].at).toBe(2 * VISIBLE_MS);
    h.win.dispatchEvent(new Event("focus"));
    await h.settle();
    expect(h.summaryCalls()).toBe(1);
    h.fake.state.fail.set("GET /inbox/summary", { status: 503, code: "UNAVAILABLE" });
    await h.next();
    expect(h.timers[0].at - h.now()).toBe(4 * VISIBLE_MS);
    h.fake.state.fail.set("GET /inbox/summary", { status: 503, code: "UNAVAILABLE" });
    await h.next();
    expect(h.timers[0].at - h.now()).toBe(MAX_BACKOFF_MS);
    h.fake.state.fail.set("GET /inbox/summary", { status: 429, code: "RATE_LIMITED", headers: { "Retry-After": "900" } });
    await h.next();
    expect(h.timers[0].at - h.now()).toBe(900_000);
    await h.next();
    expect(h.poller.get().status).toBe("on");
    expect(h.timers[0].at - h.now()).toBe(VISIBLE_MS);
    h.poller.stop();
  });

  it("404 NOT_FOUND: friends are off here, and polling stops", async () => {
    const h = harness();
    h.fake.state.off = true;
    h.poller.start();
    await h.settle();
    expect(h.poller.get().status).toBe("off");
    expect(h.timers).toHaveLength(0);
    h.win.dispatchEvent(new Event("online"));
    await h.settle();
    expect(h.summaryCalls()).toBe(1);
    h.poller.stop();
  });
});
