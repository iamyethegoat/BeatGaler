import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AuthExperienceGate from "../../src/features/auth/AuthExperienceGate";
import { captureOAuthReturn } from "../../src/features/auth/oauthReturn";

// What cuts a sign-up or a sign-in in half: the connection, a reload, a second try and a blocked provider window.
vi.mock("../../src/features/design/LANDING/LandingPage", () => ({ default: () => <i /> }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Answer = [number, unknown] | Error | "hung";
const USER = { id: "user-1", username: "nadie" };
const SIGNED_IN: Answer = [200, { ok: true, session_transport: "cookie", csrf_token: "csrf", user: USER }];
const PENDING: Answer = [200, { ok: true, pending: true }];
const RETURN_KEY = "beatgaler:oauth-return:v1";

let host: HTMLElement, root: Root;
let answers: Record<string, (body: any) => Answer>;
let asked: string[];
const title = () => host.querySelector("#beatgaler-auth-title")?.textContent;
const button = (label: string) => [...host.querySelectorAll("button")].find(node => node.textContent?.trim() === label)!;
const link = (label: string) => [...host.querySelectorAll("a")].find(node => node.textContent === label)!;
const field = (id: string) => host.querySelector<HTMLInputElement>(`#${id}`)!;
const inside = () => host.querySelector("[data-inside]") !== null;
const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const click = async (node: HTMLElement) => { await act(async () => node.click()); await wait(); };
const network = async (type: "online" | "offline") => { await act(async () => { window.dispatchEvent(new Event(type)); }); };
const type = (id: string, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(id), value);
  field(id).dispatchEvent(new Event("input", { bubbles: true }));
});
const submit = async () => {
  await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await wait();
};
async function open(phase: "login" | "register" = "login") {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => { root.render(<AuthExperienceGate initialPhase={phase}><i data-inside /></AuthExperienceGate>); });
  await wait();
}
async function leave() { await act(async () => root.unmount()); host.remove(); }
/** The link of the provider's last page, opened in a tab. */
const followLink = (flowId: string) => { window.history.replaceState(null, "", `/login#signin=${flowId}`); captureOAuthReturn(); };
const here = () => window.location.pathname + window.location.hash;
function fakeWindow() { const popup = { closed: false, close() { popup.closed = true; } }; return popup; }

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear(); sessionStorage.clear();
  window.history.replaceState(null, "", "/login");
  asked = []; answers = {};
  let flows = 0;
  answers["/auth/oauth/start"] = () => { flows += 1; return [200, { flow_id: `flow-${flows}`, authorization_url: `#provider-${flows}` }]; };
  answers["/auth/oauth/poll"] = () => PENDING;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), window.location.href).pathname.replace("/beatgaler-api", "");
    const body = JSON.parse(String(init?.body ?? "{}"));
    asked.push(body.flowId ? `${path} ${body.flowId}` : path);
    const answer = answers[path]?.(body) ?? [400, {}];
    if (answer instanceof Error) throw answer;
    if (answer === "hung") return new Promise<Response>((_done, fail) => init?.signal?.addEventListener("abort", () => fail(new DOMException("aborted", "AbortError"))));
    return new Response(JSON.stringify(answer[1]), { status: answer[0] });
  }));
});
afterEach(async () => { await leave(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("the connection drops in the middle of a step", () => {
  const lostAndBack = async (step: string, typed: Record<string, string>) => {
    const kept = () => { expect(title()).toBe(step); for (const [id, value] of Object.entries(typed)) expect(field(id).value).toBe(value); };
    for (const [id, value] of Object.entries(typed)) await type(id, value);
    await network("offline");
    kept(); expect(host.textContent).toContain("You're offline.");
    await network("online");
    kept(); expect(host.textContent).not.toContain("You're offline.");
  };

  it("keeps the emailed code and finishes the sign-up when it is back", async () => {
    answers["/auth/register"] = () => [202, { signup_pending: true, signup_id: "signup-1", status: "PENDING_VERIFICATION" }];
    let online = false;
    answers["/auth/signup/verify"] = body => online && body.code === "123-456" ? SIGNED_IN : new TypeError("network");
    await open("register");
    await click(button("Continue with email"));
    await type("auth-register-email", "nadie@example.test"); await submit();
    await type("auth-register-name", "goat"); await type("auth-register-password", "clave-larga-1"); await submit();
    await lostAndBack("Check your email", { "auth-signup-code": "123-456" });
    await submit(); // still failing: the step and the code stay
    expect(field("auth-signup-code").value).toBe("123-456");
    online = true;
    await submit();
    expect(inside()).toBe(true);
  });

  it("keeps the second factor", async () => {
    answers["/auth/login"] = body => body.mfaCode === "654321" ? SIGNED_IN : [401, { code: "MFA_REQUIRED", mfa_required: true }];
    await open();
    await click(button("Continue with email"));
    await type("auth-login-identifier", "nadie@example.test"); await submit();
    await type("auth-login-password", "clave-larga-1"); await submit();
    await lostAndBack("Two-step verification", { "auth-login-mfa": "654321" });
    await submit();
    expect(inside()).toBe(true);
  });

  it("keeps the new password", async () => {
    answers["/auth/password/reset/request"] = () => [200, { ok: true }];
    await open();
    await click(button("Continue with email")); await click(button("Forgot password?"));
    await type("auth-reset-email", "nadie@example.test"); await submit();
    await lostAndBack("Choose a new password", { "auth-reset-token": "123-456", "auth-reset-new-password": "clave-nueva-1", "auth-reset-confirm-password": "clave-nueva-1" });
  });
});

it("reloading the sign-up page while waiting for the code comes back to the code, with nothing typed kept in the browser", async () => {
  answers["/auth/signup/status"] = () => [200, { signup_pending: true, signup_id: "signup-1", status: "PENDING_VERIFICATION" }];
  await open("register");
  expect(title()).toBe("Check your email");
  await type("auth-signup-code", "123-456");
  expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }])).not.toContain("123-456");
});

it("a wrong address in the code step starts again from the email; Confirm also retries a setup that is not finished", async () => {
  answers["/auth/signup/status"] = () => [200, { signup_pending: true, signup_id: "signup-1", status: "CODE_SENT" }];
  answers["/auth/register"] = () => [202, { signup_pending: true, signup_id: "signup-2", status: "PENDING_VERIFICATION" }];
  let ready = false;
  answers["/auth/signup/verify"] = body => body.signup_id !== "signup-2" ? [400, {}] : ready ? SIGNED_IN : [202, { signup_pending: true, status: "ACTIVATING" }];
  await open("register");
  await type("auth-signup-code", "111-111");
  expect([...host.querySelectorAll(".bg-auth-links button")].map(node => node.textContent)).toEqual(["Use another email", "Back to log in"]);
  await click(button("Use another email"));
  expect(title()).toBe("Create account");
  await type("auth-register-email", "otra@example.test"); await submit();
  await type("auth-register-name", "goat"); await type("auth-register-password", "clave-larga-1"); await submit();
  expect(title()).toBe("Check your email");
  expect(field("auth-signup-code").value).toBe("");
  await type("auth-signup-code", "123-456"); await submit();
  expect(host.textContent).toContain("still being set up");
  ready = true;
  await submit();
  expect(inside()).toBe(true);
});

describe("a provider sign-in", () => {
  it("cancelled and tried again at once is not cancelled by the first try", async () => {
    const windows = [fakeWindow(), fakeWindow()];
    vi.spyOn(window, "open").mockImplementation(() => windows.shift() as unknown as Window);
    const [, second] = windows;
    await open();
    await click(button("Continue with X"));
    await click(button("Cancel"));
    await click(button("Retry provider sign-in"));
    await wait(2000);
    expect(host.textContent).toContain("Finish sign-in in the provider window.");
    expect(host.textContent).not.toContain("closed before sign-in finished");
    expect(second.closed).toBe(false);
    answers["/auth/oauth/poll"] = body => body.flowId === "flow-2" ? SIGNED_IN : PENDING;
    await wait(1000);
    expect(inside()).toBe(true);
    expect(second.closed).toBe(true);
    expect(asked).not.toContain("/auth/oauth/poll flow-1");
  });

  it("survives a passing failure of the network or the Cloud, but not an answer that says it is over", async () => {
    vi.spyOn(window, "open").mockReturnValue(fakeWindow() as unknown as Window);
    const failures: Answer[] = [new TypeError("network"), [502, "bad gateway"], [429, { code: "AUTH_RATE_LIMITED" }]];
    answers["/auth/oauth/poll"] = () => failures.shift() ?? SIGNED_IN;
    await open();
    await click(button("Continue with X"));
    await wait(2800);
    expect(failures).toHaveLength(0);
    expect(host.textContent).toContain("Finish sign-in in the provider window.");
    await wait(1000);
    expect(inside()).toBe(true);

    await leave(); localStorage.clear();
    answers["/auth/oauth/poll"] = () => [400, { error: "OAuth sign-in request expired. Start again." }];
    await open();
    await click(button("Continue with X"));
    await wait(1000);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("expired");
  });

  it("stops at its time limit when the network never comes back", async () => {
    vi.spyOn(window, "open").mockReturnValue(fakeWindow() as unknown as Window);
    answers["/auth/oauth/poll"] = () => new TypeError("network");
    await open();
    await click(button("Continue with X"));
    await wait(10 * 60 * 1000 + 1000);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("timed out");
    const before = asked.length;
    await wait(5000);
    expect(asked).toHaveLength(before);
  });

  it("signs in whoever finished and closed the window at once; closing it unfinished is a cancel", async () => {
    const popup = fakeWindow();
    vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    await open();
    await click(button("Continue with X"));
    popup.closed = true;
    await wait(1000);
    expect(host.textContent).toContain("Provider window closed before sign-in finished.");
    popup.closed = false;
    answers["/auth/oauth/poll"] = () => SIGNED_IN;
    await click(button("Retry provider sign-in"));
    popup.closed = true;
    await wait(1000);
    expect(inside()).toBe(true);
  });

  it("with its window closed, waits only a moment for a Cloud that does not answer", async () => {
    const popup = fakeWindow();
    vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    answers["/auth/oauth/poll"] = () => [429, { code: "AUTH_RATE_LIMITED" }];
    await open();
    await click(button("Continue with X"));
    await wait(60_000);
    expect(host.textContent).toContain("Finish sign-in in the provider window.");
    popup.closed = true;
    await wait(15_000);
    expect(host.textContent).toContain("Finish sign-in in the provider window.");
    await wait(32_000);
    expect(host.textContent).toContain("Provider window closed before sign-in finished.");
    expect(button("Continue with X").disabled).toBe(false);
  });

  it("a request that hangs is given up and asked again", async () => {
    vi.spyOn(window, "open").mockReturnValue(fakeWindow() as unknown as Window);
    const hung: Answer[] = ["hung"];
    answers["/auth/oauth/poll"] = () => hung.shift() ?? SIGNED_IN;
    await open();
    await click(button("Continue with X"));
    await wait(15_000);
    expect(inside()).toBe(false);
    await wait(8_000);
    expect(inside()).toBe(true);
  });
});

describe("the browser blocks the provider window", () => {
  beforeEach(() => { vi.spyOn(window, "open").mockReturnValue(null); });

  it("«Open new tab» waits for the sign-in of that tab", async () => {
    await open();
    await click(button("Continue with X"));
    await click(link("Open new tab"));
    expect(host.textContent).toContain("Finish sign-in in the provider window.");
    answers["/auth/oauth/poll"] = () => SIGNED_IN;
    await wait(1000);
    expect(inside()).toBe(true);
  });

  const leaveInThisTab = async (from: string) => {
    window.history.replaceState(null, "", from);
    await open();
    await click(button("Continue with X"));
    await click(button("Continue in this tab"));
    expect(window.location.hash).toBe("#provider-1");
    await leave();
    // What stays in the tab names the sign-in and nothing that opens it.
    expect(Object.keys(JSON.parse(sessionStorage.getItem(RETURN_KEY)!)).sort()).toEqual(["flowId", "from", "provider", "signingUp", "startedAt"]);
  };

  it("«Continue in this tab» is signed in on the way back, on the page it left from", async () => {
    await leaveInThisTab("/collab#invite");
    answers["/auth/oauth/poll"] = body => body.flowId === "flow-1" ? SIGNED_IN : PENDING;
    followLink("flow-1");
    expect(here()).toBe("/collab#invite");
    await open();
    expect(inside()).toBe(true);
    expect(sessionStorage.getItem(RETURN_KEY)).toBeNull();
  });

  it("coming back without finishing shows the entry; a cut on the way back can be retried", async () => {
    await leaveInThisTab("/login");
    await open();
    expect(title()).toBe("Welcome back");
    expect(button("Continue with X").disabled).toBe(false);
    await leave();

    answers["/auth/oauth/poll"] = () => new TypeError("network");
    await open();
    expect(title()).toBe("BeatGaler Cloud is unavailable");
    answers["/auth/oauth/poll"] = () => SIGNED_IN;
    await click(button("Retry connection"));
    expect(inside()).toBe(true);
  });

  it("on the way back, a Cloud that does not answer ends in a screen with a way on", async () => {
    await leaveInThisTab("/login");
    answers["/auth/oauth/poll"] = () => "hung";
    await open();
    expect(host.textContent).toContain("Loading your account");
    await wait(20_000);
    expect(button("Retry connection")).toBeTruthy();
  });

  it("a sign-in that failed is said once, on the page it left from, and forgotten", async () => {
    await leaveInThisTab("/save#copy");
    followLink("flow-1");
    expect(here()).toBe("/save#copy");
    answers["/auth/oauth/poll"] = () => [400, { error: "OAuth sign-in request expired. Start again." }];
    await open();
    expect(title()).toBe("Welcome back");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("expired");
    expect(sessionStorage.getItem(RETURN_KEY)).toBeNull();
  });

  it("the link opened in another tab signs that tab in; the first one follows, and a tab nobody asked stays out", async () => {
    answers["/auth/oauth/poll"] = body => body.flowId === "flow-1" ? SIGNED_IN : PENDING;
    await open(); // an unrelated tab: nothing to ask about
    expect(title()).toBe("Welcome back");
    expect(asked.filter(path => path.includes("poll"))).toEqual([]);
    await leave();

    followLink("flow-1");
    expect(here()).toBe("/login");
    await open();
    expect(inside()).toBe(true);
    await leave();

    // The tab that was waiting: the Cloud delivered to the other one, and this browser has the session.
    localStorage.clear();
    answers["/auth/oauth/poll"] = () => PENDING;
    answers["/auth/session"] = () => SIGNED_IN;
    await open();
    await click(button("Continue with X"));
    await click(link("Open new tab"));
    await wait(1000);
    expect(inside()).toBe(false);
    localStorage.setItem("beatgaler:web-session-present:v1", "1");
    await wait(1000);
    expect(inside()).toBe(true);
  });

  it("two tabs with their own attempts do not mix", async () => {
    await leaveInThisTab("/collab#invite");
    // This tab opens the link of another tab's attempt: it asks for that one, and does not go to its own page.
    answers["/auth/oauth/poll"] = body => body.flowId === "flow-9" ? SIGNED_IN : PENDING;
    followLink("flow-9");
    expect(here()).toBe("/login");
    await open();
    expect(inside()).toBe(true);
    expect(asked.filter(path => path.includes("poll"))).toEqual(["/auth/oauth/poll flow-9"]);
  });
});
