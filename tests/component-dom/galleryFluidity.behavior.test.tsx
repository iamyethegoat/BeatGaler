// @vitest-environment jsdom
// The Gallery stays fluid: a Quick Pack's pile keeps each cover on its own <img> while the others arrive, the header's veil follows the
// scroll without restyling the page under it, and a scroll that changes the visible rows draws no card that was already there.
import React, { act, memo, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { PacksRow } from "../../src/features/sharing/PacksRow";
import { GalleryHeader } from "../../src/features/design/GALLERY/GalleryChrome";
import { CatalogVirtualGallery } from "../../src/features/library/catalog/CatalogVirtualGallery";
import { createCatalogQueryStore } from "../../src/features/library/catalog/catalogQueryStore";
import type { CatalogBeatDto } from "../../src/features/library/catalog/catalogApi";
import { createCatalogFakeApi } from "../helpers/catalogFakeApi";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let roots: Root[] = [];
afterEach(() => { for (const r of roots) act(() => r.unmount()); roots = []; document.body.innerHTML = ""; });
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
function render(node: React.ReactNode) {
  const host = document.createElement("div"); document.body.appendChild(host);
  const root = createRoot(host); roots.push(root);
  act(() => root.render(node));
  return { host, rerender: (next: React.ReactNode) => act(() => root.render(next)) };
}
const setScroll = (scroller: HTMLElement, top: number) => { Object.defineProperty(scroller, "scrollTop", { configurable: true, value: top, writable: true }); scroller.dispatchEvent(new Event("scroll")); };

describe("Quick Pack pile", () => {
  const pack = { packId: "p", title: "Pack", state: "ON" as const, beatCount: 3, coverBeatIds: ["a", "b", "c"], expiresAt: null, plays: 0, downloads: 0, saves: 0, version: "1", path: "/p/t" };
  it("a cover that arrives later joins the pile: the <img> already showing another beat keeps its picture (it is not reused for the new one)", () => {
    const covers: Record<string, string> = { a: "blob:a" };
    const row = (known: Record<string, string>) => <PacksRow packs={[pack]} coverOf={(id) => known[id] ?? null} onOpen={() => {}} onMenu={() => {}} />;
    const view = render(row(covers));
    const pile = () => [...view.host.querySelectorAll(".bg-pile > img")] as HTMLImageElement[];
    const first = pile()[0];
    expect(first.getAttribute("src")).toBe("blob:a");
    view.rerender(row({ ...covers, b: "blob:b" }));
    expect(pile().map((img) => img.getAttribute("src"))).toEqual(["blob:b", "blob:a"]); // the first beat stays on top (last)
    expect(pile()[1]).toBe(first);
    expect(first.getAttribute("src")).toBe("blob:a");
  });
});

describe("header veil", () => {
  it("follows the scroll on the veil itself; the page (and so the whole Gallery under it) gets no variable per scroll step", () => {
    function Page() {
      return <div className="bgs-page"><GalleryHeader><span>controls</span></GalleryHeader><div data-library-scroll="true" /></div>;
    }
    const view = render(<Page />);
    const page = view.host.querySelector<HTMLElement>(".bgs-page")!;
    const veil = view.host.querySelector<HTMLElement>(".bgs-veil")!;
    const scroller = view.host.querySelector<HTMLElement>("[data-library-scroll]")!;
    expect(veil.style.opacity).toBe("0");
    act(() => setScroll(scroller, 23));
    expect(veil.style.opacity).toBe("0.5");
    act(() => setScroll(scroller, 400));
    expect(veil.style.opacity).toBe("1");
    expect(page.style.getPropertyValue("--bgs-veil")).toBe("");
  });
});

describe("virtual Gallery scroll", () => {
  it("a scroll that changes the visible rows mounts the new cards and draws none of the cards that were already on screen", async () => {
    const G = { columns: 6, rowHeight: 223, rowGap: 16, padTop: 34 };
    const P = G.rowHeight + G.rowGap;
    const draws = new Map<string, number>();
    // Like the real BeatCard: memo, and its props (the DTO from the store) keep their identity while they don't change.
    const Card = memo(function Card({ item }: { item: CatalogBeatDto }) { draws.set(item.id, (draws.get(item.id) ?? 0) + 1); return <div data-card={item.id} />; });
    const api = createCatalogFakeApi({ n: 1000 });
    const store = createCatalogQueryStore({ api, accountId: "A" });
    await store.resolve(); await store.loadFirst();
    function Fixture() {
      const scrollerRef = useRef<HTMLDivElement | null>(null);
      return <div ref={scrollerRef} data-library-scroll="true">
        <CatalogVirtualGallery store={store} scrollerRef={scrollerRef} tenantKey="A" geometryOverride={G} viewportHeightFallback={800}
          renderCard={(item) => <Card item={item} />} measure={() => ({ columns: G.columns, rowHeight: G.rowHeight, rowGap: G.rowGap, padTop: G.padTop, viewportHeight: 800, viewportWidth: 1440 })} />
      </div>;
    }
    const view = render(<Fixture />);
    await flush();
    const scroller = view.host.querySelector<HTMLElement>("[data-library-scroll]")!;
    const shown = () => new Set([...view.host.querySelectorAll("[data-card]")].map((node) => node.getAttribute("data-card")!));
    for (const row of [1, 2, 3, 4]) {
      const before = shown();
      const drawnBefore = new Map(draws);
      await act(async () => { setScroll(scroller, G.padTop + row * P); await new Promise((r) => setTimeout(r, 20)); });
      await flush();
      const after = shown();
      expect([...after].some((id) => !before.has(id))).toBe(true); // the visible rows changed
      for (const id of after) if (before.has(id)) expect(draws.get(id)).toBe(drawnBefore.get(id));
    }
  });
});
