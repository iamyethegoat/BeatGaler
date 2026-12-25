import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as accountApi from "../../src/features/auth/accountApi";
import { WEB_SESSION_MARKER_KEY } from "../../src/lib/sessionMarker";

// The requests of a signed-in account: one way to ask, one wait for Google and X, and what this browser says when its session ends.
type Answer = [number, unknown] | Error;
const API = "/beatgaler-api";
const USER = { id: "user-1", username: "nadie", storage_ready: true, providers: { x: { connected: true } } };
let answers: Record<string, () => Answer>;
let asked: Array<{ route: string; method: string; body: any; headers: Headers; credentials?: string }>;
let events: Array<[string, unknown]>;
const record = (event: Event) => events.push([event.type, (event as CustomEvent).detail]);
const NAMES = ["beatgaler:account-updated", "beatgaler:account-logged-out", "beatgaler:x-username-unlocked"];

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear(); sessionStorage.clear();
  localStorage.setItem(WEB_SESSION_MARKER_KEY, "1");
  asked = []; events = []; answers = {};
  for (const name of NAMES) window.addEventListener(name, record);
  vi.spyOn(window, "open").mockReturnValue(null);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const route = new URL(String(input), window.location.href).pathname.replace(API, "");
    asked.push({
      route, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : null,
      headers: new Headers(init.headers), credentials: init.credentials,
    });
    const answer = answers[route]?.() ?? [400, {}];
    if (answer instanceof Error) throw answer;
    return Response.json(answer[1], { status: answer[0] });
  }));
});
afterEach(() => {
  for (const name of NAMES) window.removeEventListener(name, record);
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

it("without a session in this browser every request says so and nothing is sent; only the plans on sale can be read", async () => {
  localStorage.setItem(WEB_SESSION_MARKER_KEY, "0");
  const { getBeatGalerPlanCatalog, oauthBeatGalerAccount, ...rest } = accountApi;
  const calls = [...Object.values(rest).map(ask => () => (ask as (...args: string[]) => Promise<unknown>)("a", "b")),
    () => oauthBeatGalerAccount("x", true)];
  expect(calls.length).toBeGreaterThan(20);
  for (const call of calls) await expect(call()).rejects.toThrow("Session expired. Sign in again.");
  expect(asked).toEqual([]);

  answers["/plans/catalog"] = () => [200, { plans: [{ id: "free" }] }];
  expect(await getBeatGalerPlanCatalog()).toEqual([{ id: "free" }]);
});

it("reads with GET and writes with POST, always with the cookie and never with a token", async () => {
  answers["/plans/me"] = () => [200, { plan: { effective_plan_id: "free" } }];
  answers["/billing/beta/links"] = () => [200, { links: [], link: { code: "abc" } }];
  answers["/billing/checkout"] = () => [200, { checkout: { url: "https://polar.sh/x", state: "OPEN" } }];
  await accountApi.getBeatGalerCurrentPlan();
  await accountApi.listBeatGalerBetaLinks();
  await accountApi.createBeatGalerBetaLink();
  await accountApi.startBeatGalerCheckout("offer", "request");
  expect(asked.map(({ route, method, body }) => [method, route, body])).toEqual([
    ["GET", "/plans/me", null], ["GET", "/billing/beta/links", null], ["POST", "/billing/beta/links", {}],
    ["POST", "/billing/checkout", { offerId: "offer", requestId: "request" }],
  ]);
  for (const { headers, credentials } of asked) {
    expect(credentials).toBe("include");
    expect(headers.get("Authorization")).toBeNull();
  }
});

describe("Google and X from Settings", () => {
  beforeEach(() => { answers["/auth/oauth/start"] = () => [200, { flow_id: "flow-1", authorization_url: "https://provider.example.test/" }]; });
  const polls = () => asked.filter(({ route }) => route === "/auth/oauth/poll").length;

  it("connecting survives a passing failure and tells the app about the account once", async () => {
    const turns: Answer[] = [[200, { pending: true }], new TypeError("network"), [502, {}], [200, { user: USER, linked: true }]];
    answers["/auth/oauth/poll"] = () => turns.shift()!;
    const connected = accountApi.oauthBeatGalerAccount("x", true, "permit");
    await vi.advanceTimersByTimeAsync(4 * 900);
    expect(await connected).toEqual(USER);
    expect(events).toEqual([["beatgaler:account-updated", USER]]);
    expect(asked[0].body).toMatchObject({ provider: "x", reauthToken: "permit", beatgalerUserId: expect.stringMatching(/^beatgaler-web-/) });
    // Nothing else is asked: no reading of the account before.
    expect(new Set(asked.map(({ route }) => route))).toEqual(new Set(["/auth/oauth/start", "/auth/oauth/poll"]));
  });

  it("an answer that says it failed ends the wait; so does its time limit", async () => {
    answers["/auth/oauth/poll"] = () => [400, { error: "OAuth sign-in request expired. Start again." }];
    const refused = expect(accountApi.reauthenticateBeatGalerProvider("x")).rejects.toThrow("expired");
    await vi.advanceTimersByTimeAsync(900);
    await refused;
    expect(polls()).toBe(1);

    answers["/auth/oauth/poll"] = () => [200, { pending: true }];
    const late = expect(accountApi.reauthenticateBeatGalerProvider("x")).rejects.toThrow("Provider reauthentication timed out. Try again.");
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 900);
    await late;
  });

  it("stops asking when the session ends meanwhile", async () => {
    answers["/auth/oauth/poll"] = () => [200, { pending: true }];
    const waiting = expect(accountApi.oauthBeatGalerAccount("x", true)).rejects.toThrow("Session expired. Sign in again.");
    await vi.advanceTimersByTimeAsync(900);
    localStorage.setItem(WEB_SESSION_MARKER_KEY, "0");
    await vi.advanceTimersByTimeAsync(900);
    await waiting;
    expect(polls()).toBe(1);
  });

  it("disconnecting sends no notice without an account: nobody could use it", async () => {
    answers["/auth/oauth/disconnect"] = () => [200, { ok: true }];
    await accountApi.disconnectOAuthProvider("x", "permit");
    expect(asked.map(({ body }) => body)).toEqual([{ provider: "x", reauthToken: "permit" }]);
    expect(events).toEqual([]);
  });
});

it("ends the session here when the server closed it, and only then; a new email says why and which one", async () => {
  answers["/auth/sessions/revoke"] = () => [200, { current_revoked: asked.length > 1 }];
  expect(await accountApi.revokeBeatGalerSession("other")).toEqual({ current_revoked: false });
  expect([events, localStorage.getItem(WEB_SESSION_MARKER_KEY)]).toEqual([[], "1"]);
  expect(await accountApi.revokeBeatGalerSession("this")).toEqual({ current_revoked: true });
  expect([events, localStorage.getItem(WEB_SESSION_MARKER_KEY)]).toEqual([[["beatgaler:account-logged-out", null]], "0"]);

  localStorage.setItem(WEB_SESSION_MARKER_KEY, "1");
  answers["/auth/email/change/confirm"] = () => [200, { ok: true, email: "new@example.test" }];
  await accountApi.confirmBeatGalerEmailChange("123456");
  expect(events[1]).toEqual(["beatgaler:account-logged-out", {
    email: "new@example.test",
    notice: "Your sign-in email is now new@example.test. For your security every session was signed out, this one too. "
      + "Sign in with the new email.",
  }]);
  expect(localStorage.getItem(WEB_SESSION_MARKER_KEY)).toBe("0");
});
