// @vitest-environment jsdom
// The funnel's steps (features/analytics): how far a signup gets, what an account does in its Gallery and how a checkout ends. Each step
// carries counts and known codes only: nothing the person typed, no beat's name.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ events: [] as [string, unknown?][], openCheckout: vi.fn() }));
vi.mock("../../src/features/analytics/analytics", async (original) => ({
  ...(await original<object>()), track: (event: string, props?: unknown) => { seen.events.push(props === undefined ? [event] : [event, props]); }, identifyAccount: () => {}, forgetAccount: () => {},
}));
vi.mock("../../src/features/design/LANDING/LandingPage", () => ({ default: () => null }));
vi.mock("../../src/features/billing/checkout", async (original) => ({ ...(await original<object>()), openCheckout: seen.openCheckout }));

import AuthExperienceGate from "../../src/features/auth/AuthExperienceGate";
import { usePlans, type Plans } from "../../src/features/billing/usePlans";
import { useGalleryFunnel } from "../../src/features/library/catalog/useGalleryFunnel";
import { useGalleryPlans } from "../../src/features/library/catalog/useGalleryPlans";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root; let host: HTMLElement;
beforeEach(() => {
  seen.events.length = 0; seen.openCheckout.mockReset();
  localStorage.clear(); sessionStorage.clear();
  localStorage.setItem("beatgaler:cloud-api:v1", `${window.location.origin}/beatgaler-api`);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const flush = () => act(async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
const named = (name: string) => seen.events.filter(([event]) => event === name);
const button = (text: string) => [...host.querySelectorAll("button")].find((node) => node.textContent?.trim() === text)!;
const type = (id: string, value: string) => act(async () => {
  const input = host.querySelector<HTMLInputElement>(id)!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const submit = async () => { await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); }); await flush(); };

describe("signup steps", () => {
  const answers: Record<string, [number, unknown]> = {};
  beforeEach(() => {
    for (const key of Object.keys(answers)) delete answers[key];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const [status, body] = Object.entries(answers).find(([path]) => String(input).endsWith(path))?.[1] ?? [400, {}];
      return new Response(JSON.stringify(body), { status });
    }));
  });
  const openForm = async () => {
    await act(async () => { root.render(<AuthExperienceGate initialPhase="register"><i /></AuthExperienceGate>); });
    await flush();
    await act(async () => { button("Continue with email").click(); });
    await type("#auth-register-email", "nadie@example.com"); await submit();
    await type("#auth-register-username", "nadie"); await type("#auth-register-password", "clave-larga-1"); await type("#auth-register-confirm", "clave-larga-1");
  };

  it("counts the form seen, sent, the code screen and a wrong code, without anything that was typed", async () => {
    answers["/auth/register"] = [202, { signup_pending: true, signup_id: "signup-1", status: "PENDING_VERIFICATION" }];
    answers["/auth/signup/verify"] = [400, { error: "nadie@example.com: wrong code", code: "SIGNUP_CODE_INVALID" }];
    await openForm();
    expect(seen.events).toEqual([["signup_viewed"]]);
    await submit();
    expect(seen.events).toEqual([["signup_viewed"], ["signup_started", { method: "email" }], ["signup_code_shown"]]);
    await type("#auth-signup-code", "123123"); await submit();
    expect(named("signup_failed")).toEqual([["signup_failed", { method: "email", step: "code", reason: "SIGNUP_CODE_INVALID" }]]);
    expect(JSON.stringify(seen.events)).not.toMatch(/nadie|clave|123/);
  });

  it("a form that is refused says where; a popup the browser blocks too", async () => {
    answers["/auth/register"] = [409, { error: "taken", code: "EMAIL_TAKEN" }];
    answers["/auth/oauth/start"] = [200, { authorization_url: "https://x.example/auth", flow_id: "flow-1" }];
    vi.spyOn(window, "open").mockReturnValue(null);
    await openForm(); await submit();
    expect(named("signup_failed")).toEqual([["signup_failed", { method: "email", step: "form", reason: "EMAIL_TAKEN" }]]);
    await act(async () => { button("Continue with X").click(); }); await flush();
    expect(named("signup_failed").at(-1)).toEqual(["signup_failed", { method: "x", step: "provider", reason: "POPUP_BLOCKED" }]);
  });
});

describe("the account's Gallery", () => {
  type Seen = Parameters<typeof useGalleryFunnel>[0];
  const idle: Seen["folder"]["state"] = { phase: "idle", beats: [], used: 0, added: 0, remaining: [], full: false, error: null };
  const limits = { maxBeats: 20, projects: false, maxProjectBytes: null };
  const still: Seen = { beats: null, adding: false, reviewId: null, playing: false, folder: { state: idle, limits } };
  function Probe(props: Seen) { useGalleryFunnel(props); return null; }
  const show = (props: Partial<Seen>) => act(async () => { root.render(<Probe {...still} {...props} />); });

  it("is counted once per load, when its size is known, and so is the first beat played", async () => {
    await show({}); expect(seen.events).toEqual([]);
    await show({ beats: 1 }); await show({ beats: 2, playing: true }); await show({ beats: 2 }); await show({ beats: 2, playing: true });
    expect(seen.events).toEqual([["gallery_opened", { beats: "1" }], ["beat_played", { place: "gallery" }]]);
  });

  it("tells a folder that does not fit from one that went in", async () => {
    const beats = Array.from({ length: 30 }, (_, id) => ({ id: String(id), name: "Secreto" })) as unknown as Seen["folder"]["state"]["beats"];
    const folder = (state: Partial<Seen["folder"]["state"]>) => show({ folder: { state: { ...idle, ...state }, limits } });
    await folder({ phase: "reading" });
    await folder({ phase: "ready", beats });
    await folder({ phase: "uploading", beats });
    await folder({ phase: "done", beats, added: 28, remaining: beats.slice(0, 2) });
    expect(seen.events).toEqual([["folder_read", { found: "21-100", fits: false }], ["folder_finished", { added: "21-100", missing: "2", full: false }]]);
  });

  it("each beat added says where it came from and how many there are now", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 400 })));
    let library: number | null = 1;
    let events!: ReturnType<typeof useGalleryPlans>["importEvents"];
    function Plans() { events = useGalleryPlans("account", { ready: false, importBeat: vi.fn(), refresh: () => {}, notify: () => {}, libraryBeats: () => library }).importEvents; return null; }
    await act(async () => { root.render(<Plans />); }); await flush();
    events.onImported(); events.onFolderImported(); library = null; events.onImported();
    expect(seen.events).toEqual([["beat_added", { source: "single", beats: "2" }], ["beat_added", { source: "folder" }], ["beat_added", { source: "single" }]]);
  });
});

describe("checkout", () => {
  it.each([["closed", "closed", { outcome: "closed" }], ["fails", Object.assign(new Error("x"), { code: "BILLING_CHECKOUT_FAILED" }), { outcome: "failed", reason: "BILLING_CHECKOUT_FAILED" }]])("says how it ended when it %s", async (_case, ending, expected) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 400 })));
    if (typeof ending === "string") seen.openCheckout.mockResolvedValue(ending); else seen.openCheckout.mockRejectedValue(ending);
    let plans!: Plans;
    function Probe() { plans = usePlans("account"); return null; }
    await act(async () => { root.render(<Probe />); }); await flush();
    const price = { offer_id: "offer", currency: "usd", interval: "month", amount_minor: 699 };
    await act(async () => { await plans.buy({ id: "paid_entry", label: "Producer", price } as unknown as Parameters<Plans["buy"]>[0]); });
    expect(seen.events).toEqual([["checkout_started", { plan: "paid_entry", interval: "month" }], ["checkout_ended", { plan: "paid_entry", interval: "month", ...expected }]]);
  });
});
