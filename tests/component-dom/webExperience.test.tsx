// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebExperience, { WEB_ROUTES } from "../../src/app/WebExperience";

const renders = vi.hoisted(() => ({ auth: vi.fn(), landing: vi.fn() }));
vi.mock("../../src/features/design/LANDING/LandingPage", () => ({ default: () => { renders.landing(); return <main data-landing>Public landing</main>; } }));
vi.mock("../../src/features/guest/GuestGallery", () => ({ default: () => <main data-guest>Guest gallery</main> }));
vi.mock("../../src/app/WebGalleryEntry", () => ({ default: (props: {initialPhase:string}) => { renders.auth(props); return <main data-auth={props.initialPhase}>Auth gate</main>; } }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
async function open(url: string) {
  window.history.replaceState(null, "", url);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root.render(<WebExperience />); await new Promise(resolve => setTimeout(resolve, 0)); });
}
const rememberSession = () => window.localStorage.setItem("beatgaler:web-session-present:v1", "1");
afterEach(async () => { if (root) await act(async () => root.unmount()); host?.remove(); renders.auth.mockClear(); renders.landing.mockClear(); window.localStorage.clear(); });
describe("public and authenticated entry routes", () => {
  it("renders the public root without mounting authentication", async () => {
    await open("/"); expect(host.querySelector("[data-landing]")).not.toBeNull(); expect(renders.auth).not.toHaveBeenCalled();
  });
  it("opens /gallery directly through the session gate and retains pagination", async () => {
    await open("/gallery?bgPage=160"); expect(host.querySelector("[data-auth]")?.getAttribute("data-auth")).toBe("login");
    expect(window.location.search).toBe("?bgPage=160"); expect(host.querySelector("[data-landing]")).toBeNull();
  });
  it("opens registration directly from the Landing CTA destination", async () => {
    await open("/signup"); expect(host.querySelector("[data-auth]")?.getAttribute("data-auth")).toBe("register");
  });
  it("preserves old root library bookmarks", async () => {
    await open("/?bgPage=80"); expect(window.location.pathname).toBe("/gallery"); expect(window.location.search).toBe("?bgPage=80");
    expect(renders.landing).not.toHaveBeenCalled();
  });
  it("opens the guest gallery at /create without the session gate; with a remembered session it goes to the Gallery", async () => {
    await open("/create"); expect(host.querySelector("[data-guest]")).not.toBeNull(); expect(renders.auth).not.toHaveBeenCalled();
    await act(async () => root.unmount()); host.remove();
    rememberSession();
    await open("/create"); expect(host.querySelector("[data-guest]")).toBeNull(); expect(host.querySelector("[data-auth]")).not.toBeNull(); expect(window.location.pathname).toBe("/gallery");
  });
  it("takes a remembered session from the root straight to the Gallery without painting the Landing", async () => {
    rememberSession(); const entries = window.history.length;
    await open("/?utm_source=instagram");
    expect(host.querySelector("[data-auth]")?.getAttribute("data-auth")).toBe("login"); expect(renders.landing).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/gallery"); expect(window.location.search).toBe("?utm_source=instagram");
    // replaceState: Back leaves the site instead of returning to the Landing.
    expect(window.history.length).toBe(entries);
  });
  it("keeps a remembered session out of the Landing on back navigation and on a page-cache restore", async () => {
    rememberSession(); await open("/gallery");
    await act(async () => { window.history.replaceState(null, "", "/"); window.dispatchEvent(new PopStateEvent("popstate")); });
    expect(window.location.pathname).toBe("/gallery"); expect(host.querySelector("[data-landing]")).toBeNull();
    await act(async () => { window.history.replaceState(null, "", "/"); window.dispatchEvent(new Event("pageshow")); });
    expect(window.location.pathname).toBe("/gallery"); expect(host.querySelector("[data-landing]")).toBeNull();
  });
  it("leaves the legal pages alone for a remembered session", async () => {
    rememberSession(); await open("/privacy");
    expect(window.location.pathname).toBe("/privacy"); expect(renders.auth).not.toHaveBeenCalled();
  });
  it("handles browser back navigation to the public Landing", async () => {
    await open("/gallery");
    await act(async () => { window.history.replaceState(null, "", "/"); window.dispatchEvent(new PopStateEvent("popstate")); });
    expect(host.querySelector("[data-landing]")).not.toBeNull();
  });
  it.each([["/privacy", "Privacy Policy", ["Polar", "PostHog"]], ["/terms", "Terms of Service", ["Polar"]]] as const)("renders %s without authentication and names the providers it relies on", async (path, title, providers) => {
    // LegalPage is the real lazy module (not mocked): its import resolves after more than one tick.
    await open(path);
    for (let i = 0; i < 200 && !host.querySelector("h1"); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    expect(host.querySelector("h1")?.textContent).toBe(title);
    for (const provider of providers) expect(host.textContent).toContain(provider);
    expect(host.textContent).not.toMatch(/third-party (payment )?providers/i);
    expect(host.querySelector('a[href="mailto:support@beatgaler.com"]')).not.toBeNull();
    expect(host.querySelector('a[href="/licenses/mp3-encoder.txt"]')?.textContent ?? null).toBe(path === "/terms" ? "Open-source licenses" : null);
    expect(renders.auth).not.toHaveBeenCalled();
  });
  it("/copyright is always there, whole: every title, list and contact, and nothing left to fill in", async () => {
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    try {
      await open("/copyright");
      for (let i = 0; i < 200 && !host.querySelector("h1"); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
      expect(host.querySelector("h1")?.textContent).toBe("Copyright Policy");
      expect([...host.querySelectorAll("h2")].map(title => title.textContent)).toEqual(["Report an infringement", "What we do", "If your material was removed by mistake", "Repeat infringers"]);
      expect(host.querySelectorAll("ol > li").length).toBe(13);
      expect(host.textContent).toContain("support@beatgaler.com");
      expect(host.textContent).not.toMatch(/[{}#]|\*\*|<!--|pending/);
      expect(fetch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });
  it.each([[404, "This page isn't available"], [400, "BeatGaler Store Terms"]])("/store-terms exists only where the store is on (%i: %s)", async (status, title) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ code: status === 404 ? "NOT_FOUND" : "INPUT_INVALID" }, { status })));
    try {
      await open("/store-terms");
      for (let i = 0; i < 200 && !host.querySelector("h1"); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
      expect(host.querySelector("h1")?.textContent).toBe(title);
      expect(host.textContent).not.toMatch(/\{\{|Texts for the screens|<!--/); // the notes of the draft and the lines of other screens stay out
      if (status === 400) expect(host.textContent).toContain("Last updated: December 24, 2026");
    } finally { vi.unstubAllGlobals(); }
  });
  it("retires the old report URL without taking visitors to login", async () => {
    await open("/report#door=opaque-visitor-token-1&beat=001");
    for (let i = 0; i < 200 && !host.querySelector('[data-public-page-ready="true"]'); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    expect(host.querySelector('[data-public-page-ready="true"]')).not.toBeNull();
    expect(renders.auth).not.toHaveBeenCalled(); expect(renders.landing).not.toHaveBeenCalled();
  });
  it("shows a usable missing-page result", async () => {
    // A handle-shaped path now asks the public catalog whether it exists.
    const fetch = vi.fn(async () => Response.json({ code: "NOT_FOUND" }, { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    try {
      await import("../../src/features/profile/PublicProfilePage");
      await open("/missing");
      expect(host.querySelector('[data-public-page-ready="true"]')).not.toBeNull();
      expect(fetch).toHaveBeenCalledWith("/beatgaler-api/catalog/v1/public/profiles/missing", expect.any(Object));
      expect(host.querySelector("h1")?.textContent).toBe("This page isn't available");
      expect(host.querySelector('a[href="/"]')).not.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  // Ola 4: a public profile lives at /<handle>. No profile may take the first word of a route of the Web as its @: the Cloud keeps them reserved.
  it("keeps every route of the Web out of reach of a profile handle", async () => {
    const rules = await import("../../cloud-server/catalog/handle-rules.js" as string) as { normalizeHandle: (raw: string) => string | null; isReserved: (handle: string) => boolean };
    const words = Object.keys(WEB_ROUTES).map(path => path.split("/")[1]).filter(Boolean);
    expect(words).toEqual(expect.arrayContaining(["gallery", "login", "signup", "create", "privacy", "terms"]));
    const takeable = words.filter(word => { const handle = rules.normalizeHandle(word); return handle !== null && !rules.isReserved(handle); });
    expect(takeable).toEqual([]);
    // What is not in the table is not a route of the Web: a handle-shaped path does not open any of its pages.
    await open("/purp4821");
    expect(rules.isReserved("purp4821")).toBe(false);
    expect(host.querySelector("[data-landing], [data-auth], [data-guest]")).toBeNull();
  });
});
