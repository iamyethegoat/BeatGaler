// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebExperience from "../../src/app/WebExperience";
import PublicProfilePage from "../../src/features/profile/PublicProfilePage";
import { createPublicProfileApi, type PublicBeat } from "../../src/features/profile/publicProfileApi";

const folderId = "fo-00000000-0000-4000-8000-000000000001";
const profile = { handle: "mika", line: "Producer · Tokyo", colors: ["#765483"], image: null, xVerified: false, publicBeats: 3, publicFolders: 1 };
const folder = { folderId, name: "Late nights", beatCount: 1, coverBeatIds: ["inside"] };
const beat = (beatId: string, name: string): PublicBeat => ({
  beatId, name, bpm: 120, key: "A minor", tags: ["Dark"], color: null, color2: null, artwork: null,
  publishedOn: "2026-12-16", price: null, owner: { handle: "mika" },
});
const loose = beat("loose", "City lights");
const inside = beat("inside", "Moonlight");
const second = beat("next", "Drift");

function server() {
  const json = (data: unknown, status = 200) => Response.json(data, { status });
  return vi.fn(async (input: RequestInfo | URL) => {
    const { pathname, searchParams } = new URL(String(input), "https://beatgaler.invalid");
    const prefix = "/beatgaler-api/catalog/v1/public/profiles/mika";
    if (pathname === prefix) return json({ profile, viewer: { isOwner: false } });
    if (pathname === prefix + "/folders") return json({ items: [folder], nextCursor: null });
    if (pathname === prefix + "/tags") return json({ tags: [{ label: "Dark", count: 3 }] });
    if (pathname === prefix + "/beats") {
      if (searchParams.get("tag") === "Dark") return json({ items: [loose, inside, second], nextCursor: null });
      if (searchParams.get("cursor") === "loose-next") return json({ items: [loose, second], nextCursor: null });
      return json({ items: [loose], nextCursor: "loose-next" });
    }
    if (pathname === prefix + "/folders/" + folderId) return json({ folder });
    if (pathname === prefix + "/folders/" + folderId + "/beats") return json({ items: [inside], nextCursor: null });
    if (pathname === prefix + "/beats/inside") return json({ beat: inside });
    return json({ code: "NOT_FOUND" }, 404);
  });
}

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("scrollTo", vi.fn());
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const named = (name: string) => [...host.querySelectorAll<HTMLElement>("button, a")].find(el =>
  (el.getAttribute("aria-label") ?? el.textContent) === name);
async function click(name: string) {
  const target = named(name);
  expect(target, name).toBeDefined();
  await act(async () => target!.click());
}
async function open(path: string) {
  history.replaceState(null, "", path);
  await act(async () => root.render(<WebExperience />));
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(host.querySelector("h1")).not.toBeNull();
  });
}

describe("public profile", () => {
  it("canonicalizes the handle, puts piles first, opens the folder and returns via history", async () => {
    vi.stubGlobal("fetch", server());
    await open("/@MIKA");
    expect(location.pathname).toBe("/mika");
    expect([...host.querySelectorAll(".bg-card-name")].map(el => el.textContent)).toEqual(["Late nights", "City lights···"]);
    await click("Open Late nights");
    expect(location.pathname).toBe("/mika/f/" + folderId);
    expect(host.textContent).toContain("@mika · 1 beats");
    expect(named("Play Moonlight")).toBeDefined();
    expect(named("Play City lights")).toBeUndefined();
    await act(async () => {
      await new Promise<void>(resolve => {
        window.addEventListener("popstate", () => resolve(), { once: true });
        history.back();
      });
    });
    await vi.waitFor(() => expect(host.querySelector("h1")?.textContent).toBe("@mika"));
  });

  it("uses cursor pages without duplicate cards and finds folder beats by tag", async () => {
    const fetch = server();
    vi.stubGlobal("fetch", fetch);
    await open("/mika");
    await click("Load more");
    expect(host.querySelectorAll('[aria-label="Play City lights"]')).toHaveLength(1);
    expect(named("Play Drift")).toBeDefined();
    expect(fetch.mock.calls.some(([url]) => String(url).includes("cursor=loose-next"))).toBe(true);
    await click("Dark");
    expect(named("Open Late nights")).toBeUndefined();
    expect(named("Play Moonlight")).toBeDefined();
  });

  it.each(["/unknown", "/profile", "/mika/f/fo-00000000-0000-4000-8000-000000000002", "/mika/b/withdrawn"])(
    "shows the same neutral screen for %s", async path => {
      vi.stubGlobal("fetch", server());
      await open(path);
      expect(host.querySelector("h1")?.textContent).toBe("This page isn't available");
      expect(host.textContent).not.toContain("@mika");
    },
  );

  it("opens a beat by link and shows only the public author handle", async () => {
    vi.stubGlobal("fetch", server());
    await open("/mika/b/inside");
    const object = host.querySelector('[role="dialog"]');
    expect(object?.querySelector("#public-beat-heading")?.textContent).toBe("Moonlight");
    expect(object?.textContent).toContain("@mika");
    expect(host.textContent).not.toContain("usr_");
  });

  it("offers an actual login link to anonymous visitors and gates both actions", async () => {
    const onDownload = vi.fn(async () => {});
    const onSaveCopy = vi.fn(async () => {});
    const api = createPublicProfileApi(server());
    const render = async (signedIn: boolean, allowed: boolean) => {
      await act(async () => root.render(<PublicProfilePage api={api} route={{ handle: "mika" }} onNavigate={vi.fn()}
        actions={{ signedIn, onDownload, canDownload: () => allowed, onSaveCopy, canSaveCopy: () => allowed }} />));
      await click("More options for City lights");
    };
    await render(false, false);
    expect(named("Log in")?.getAttribute("href")).toBe("/login");
    expect(named("Save a copy")).toBeUndefined();
    expect(named("Download")).toBeUndefined();
    await click("More options for City lights");
    await render(false, true);
    expect(named("Save a copy")).toBeUndefined();
    expect(named("Download")).toBeDefined();
    await click("More options for City lights");
    await render(true, true);
    expect(named("Log in")).toBeUndefined();
    await click("Save a copy");
    expect(onSaveCopy).toHaveBeenCalledExactlyOnceWith(loose);
    await click("More options for City lights");
    await click("Download");
    expect(onDownload).toHaveBeenCalledExactlyOnceWith(loose);
  });
});
