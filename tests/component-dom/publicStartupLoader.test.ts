// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { WEB_SESSION_MARKER_KEY } from "../../src/features/auth/webSessionBootstrap";
import WebExperience from "../../src/app/WebExperience";

const renderAuth = vi.hoisted(() => vi.fn(() => null));
vi.mock("../../src/app/WebGalleryEntry", () => ({ default: renderAuth }));

vi.mock("../../src/features/auth/AuthExperienceGate", () => ({
  default: ({ children }: { children: ReactNode }) => children,
}));

describe("public startup overlay", () => {
  const cover = `blob:${location.origin}/public-cover`;
  it.each([
    { route: "/", heading: "BeatGaler", load: () => import("../../src/features/design/LANDING/LandingPage") },
    { route: "/report#door=door1&beat=beat1", heading: "Log in to report", load: () => import("../../src/features/moderation/ReportPage") },
    { route: `/report#door=door1&beat=beat1&title=Night%20Shift&by=producer&cover=${encodeURIComponent(cover)}`, heading: "Report", signedIn: true, load: () => import("../../src/features/moderation/ReportPage") },
    { route: "/save#door=door1&owner=owner1&beat=beat1", heading: "Save a copy", signedIn: true, load: () => import("../../src/features/profile/SavePage") },
  ])("dismisses when $route paints", async ({ route, heading, signedIn, load }) => {
    const html = readFileSync("index.html", "utf8");
    const page = new DOMParser().parseFromString(html, "text/html");
    const loader = page.getElementById("beatgaler-startup-loader")!;
    const host = page.getElementById("root")!;
    const startupScript = page.querySelector("body script:not([src])")!;
    const originalUrl = window.location.href;
    document.body.append(loader, host);
    window.history.replaceState(null, "", route);
    if (signedIn) localStorage.setItem(WEB_SESSION_MARKER_KEY, "1");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });
    const canvasContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const root = createRoot(host);
    try {
      new Function(startupScript.textContent!)();
      host.append(document.createElement("main"));
      await Promise.resolve();
      expect(document.getElementById(loader.id)).toBe(loader);
      host.replaceChildren();

      await act(async () => {
        await load();
        root.render(createElement(WebExperience));
      });

      expect(host.querySelector("h1, h2")?.textContent).toBe(heading);
      if (heading === "Report") {
        expect(host.querySelector(".bg-row b")?.textContent).toBe("Night Shift");
        expect(host.querySelector(".bg-row small")?.textContent).toBe("producer");
        expect(host.querySelector(".bg-row img")?.getAttribute("src")).toBe(cover);
      }
      expect(renderAuth).not.toHaveBeenCalled();
      expect(document.getElementById(loader.id)).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      loader.remove();
      window.history.replaceState(null, "", originalUrl);
      localStorage.removeItem(WEB_SESSION_MARKER_KEY);
      canvasContext.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
