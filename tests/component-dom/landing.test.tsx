// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const analytics = vi.hoisted(() => ({ track: vi.fn() }));
vi.mock("../../src/features/analytics/analytics", async (original) => ({ ...(await original<object>()), track: analytics.track }));
const cloud = vi.hoisted(() => ({ plans: vi.fn() }));
vi.mock("../../src/features/auth/accountApi", async (original) => ({ ...(await original<object>()), getBeatGalerPlanCatalog: cloud.plans }));

import LandingPage from "../../src/features/design/LANDING/LandingPage";

type Watched = { callback: (entries: Array<Partial<IntersectionObserverEntry>>) => void; element?: Element };
let watched: Watched[] = [];
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  watched = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class {
    entry: Watched;
    constructor(callback: Watched["callback"]) { this.entry = { callback }; watched.push(this.entry); }
    observe(element: Element) { this.entry.element = element; }
    disconnect() {}
  });
  window.history.replaceState(null, "", "/?utm_source=instagram&utm_campaign=reel");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.clearAllMocks(); window.history.replaceState(null, "", "/"); });

const links = (href: string) => [...host.querySelectorAll<HTMLAnchorElement>(`a[href="${href}"]`)];
const see = (selector: string, entry: Partial<IntersectionObserverEntry>) =>
  act(async () => watched.filter(item => item.element?.matches(selector)).forEach(item => item.callback([entry])));

describe("the Landing", () => {
  it("counts one visit with its campaign, and every button says where it was pressed without reloading the page", () => {
    act(() => root.render(<LandingPage />));
    expect(analytics.track.mock.calls).toEqual([["landing_viewed", { utm_source: "instagram", utm_campaign: "reel" }]]);
    for (const [from, link] of [["header", links("/create")[0]], ["hero", links("/create")[1]], ["end", links("/create")[2]]] as const) {
      analytics.track.mockClear();
      act(() => link.click());
      expect(analytics.track.mock.calls).toEqual([["create_gallery_clicked", { from }]]);
      expect(window.location.pathname).toBe("/create");
    }
    analytics.track.mockClear();
    act(() => links("/gallery")[0].click());
    expect(analytics.track.mock.calls).toEqual([["login_clicked", { from: "header" }]]);
    expect(window.location.pathname).toBe("/gallery");
  });

  it("offers the button in the header only once the first one is out of sight above", async () => {
    act(() => root.render(<LandingPage />));
    const button = links("/create")[0];
    expect(button.getAttribute("aria-hidden")).toBe("true");
    await see(".lab-landing-cta", { isIntersecting: false, boundingClientRect: { top: -80 } as DOMRectReadOnly });
    expect(button.getAttribute("aria-hidden")).toBeNull();
    await see(".lab-landing-cta", { isIntersecting: true, boundingClientRect: { top: 300 } as DOMRectReadOnly });
    expect(button.getAttribute("aria-hidden")).toBe("true");
  });

  it("loads the screens below the first one only when they are near", () => {
    act(() => root.render(<LandingPage />));
    const below = [...host.querySelectorAll<HTMLImageElement>(".lab-feature img")];
    expect(below.length).toBeGreaterThan(0);
    for (const image of below) {
      expect(image.getAttribute("loading")).toBe("lazy");
      expect(image.getAttribute("src")).toBeTruthy();
      expect(image.width && image.height).toBeTruthy();
    }
  });

  it("asks for the prices when the visitor gets near them and shows what the server sells; without an answer it shows none", async () => {
    cloud.plans.mockResolvedValue([
      { id: "free", label: "Free", price: { currency: "usd", amount_minor: 0 }, quotas: { max_beats: 20 }, entitlements: { upload_project: false } },
      { id: "highest_paid", label: "Studio", prices: [{ currency: "usd", amount_minor: 1234, interval: "month" }], quotas: { max_beats: null }, entitlements: { upload_project: true } },
    ]);
    act(() => root.render(<LandingPage />));
    expect(cloud.plans).not.toHaveBeenCalled();
    await see(".lab-plan-lines", { isIntersecting: true });
    expect([...host.querySelectorAll(".lab-plan-lines li")].map(line => [...line.children].map(cell => cell.textContent))).toEqual([
      ["Free", "20 beats", "$0"], ["Studio", "Unlimited beats, with their projects", "USD 12.34 / month"]]);
    act(() => root.unmount());
    root = createRoot(host);
    cloud.plans.mockRejectedValue(new Error("offline"));
    act(() => root.render(<LandingPage />));
    await see(".lab-plan-lines", { isIntersecting: true });
    expect(host.querySelectorAll(".lab-plan-lines li").length).toBe(0);
  });

  it("keeps what Google's review of YouTube reads: what the app is for, the state of publishing and the privacy policy", () => {
    act(() => root.render(<LandingPage />));
    const about = host.querySelector("#about")!;
    expect(about.textContent).toContain("BeatGaler is a cloud-based gallery for music producers to store, organize, play and share their beats.");
    expect(about.textContent).toContain("We are developing optional YouTube publishing so producers can authorize access to their channel and publish beats as videos.");
    expect(about.textContent).toContain("The YouTube publishing feature is not yet publicly available. It will require your permission. Read our Privacy Policy for how Google and YouTube data is used.");
    expect(links("/privacy").length).toBe(2);
    expect(links("/terms").length).toBe(1);
  });

  it("behind the entry object it is only the ring: no visit, no sections, no screens to download", () => {
    act(() => root.render(<LandingPage behind />));
    expect(analytics.track).not.toHaveBeenCalled();
    expect(host.querySelector("[inert] .lab-landing-orbit")).not.toBeNull();
    expect(host.querySelector("main, .lab-landing-device, .lab-feature")).toBeNull();
  });
});
