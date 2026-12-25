// @vitest-environment jsdom
// Ola 6 · the stars of my own cards (owner's decision, 2026-12-19): clicking a star rates the beat right on its card, through the same
// PATCH /catalog/v1/beats/:id as Edit (expectedVersion of the version shown, an Idempotency-Key per click); clicking the current star
// clears it. The stars show at once and go back if saving fails; a 409 is never written over (the Gallery reloads and shows what is saved).
// A click never opens the card or plays it; while selecting, the stars only show and the click selects. The Gallery runs on the doubles.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCatalogServices } from "../../src/features/library/catalog/catalogLibraryProvider";
import { CatalogAppShell } from "../../src/features/library/catalog/CatalogAppShell";
import { CatalogBeatCard } from "../../src/features/library/catalog/CatalogBeatCards";
import type { Beat } from "../../src/types";
import { createCatalogFakeApi } from "../helpers/catalogFakeApi";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";
import { installDomPolyfills } from "../helpers/shellDomPolyfills";
import { bringGalleryPieces } from "../helpers/galleryPieces";

beforeAll(bringGalleryPieces, 30_000);

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const LIB = { era: "era-fake", epoch: "1" };

let roots: Root[] = [];
let teardown: (() => Promise<void>) | null = null;
beforeEach(() => {
  installDomPolyfills();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 }))); // nothing reaches a real service
  window.history.replaceState(null, "", "/gallery");
});
afterEach(async () => {
  for (const r of roots) act(() => r.unmount());
  roots = [];
  await teardown?.(); teardown = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
function mount(node: React.ReactNode) { const el = document.createElement("div"); document.body.appendChild(el); const root = createRoot(el); roots.push(root); act(() => root.render(node)); return el; }
const click = (node: Element | null | undefined) => { expect(node).toBeTruthy(); act(() => (node as HTMLElement).click()); };

/** The signed-in Gallery of u1 (beats g0…g3). GET /beats reads back what the catalog double holds (rating and version). */
async function mountGallery() {
  const catalog = createCatalogFakeCommands({ beats: fakeBeats(4) });
  const writes: Array<{ path: string; key: string | undefined; body: { expectedVersion: string; patch: Record<string, unknown> } }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (init?.method === "PATCH") writes.push({ path, key: (init.headers as Record<string, string>)["Idempotency-Key"], body: JSON.parse(String(init.body)) });
    return catalog.fetchImpl(input, init);
  };
  const api = createCatalogFakeApi({ n: 4, generate: (i) => ({ ...fakeBeats(4)[i], manualRank: i * 1000 }) as never });
  const list = api.listBeats;
  api.listBeats = async (req, signal) => {
    const page = await list(req, signal);
    return { ...page, items: page.items.map((item) => { const b = catalog.beats.get(item.id)!; return { ...item, rating: b.rating, version: String(b.version) }; }) };
  };
  const services = createCatalogServices({ api: api as never, accountId: "u1", fetchImpl, baseUrl: () => "https://cloud.invalid/api", token: () => "tok", csrf: () => "c",
    context: { authority_era: LIB.era, authority_epoch: LIB.epoch, capabilities: {} } });
  const el = mount(<div style={{ height: 800 }}><CatalogAppShell services={services} accountId="u1" context={{ authority_era: LIB.era, authority_epoch: LIB.epoch, revision: "1" }} viewportHeightFallback={800} /></div>);
  teardown = () => act(async () => { await services.teardown(); });
  await flush(10);
  const card = (id: string) => el.querySelector<HTMLElement>(`[data-beat-card-id="${id}"]`)!;
  const stars = (id: string) => card(id).querySelector<HTMLElement>(".bg-stars")!;
  const star = (id: string, label: string) => stars(id).querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  const played = () => Object.keys(catalog.counters).filter((k) => k.startsWith("POST /catalog/v1/playback")).length;
  return { el, catalog, writes, card, stars, star, played };
}

describe("the stars of my own card", () => {
  it("rate the beat through Edit's PATCH, at once on the card, without opening or playing it; the current star clears them", async () => {
    const g = await mountGallery();
    expect(g.stars("g1").getAttribute("aria-label")).toBe("Your rating: 1 of 5 stars");
    expect(g.stars("g1").querySelectorAll("button")).toHaveLength(5);
    click(g.star("g1", "Rate 4 of 5 stars"));
    expect(g.stars("g1").getAttribute("aria-label")).toBe("Your rating: 4 of 5 stars"); // at once
    await flush();
    expect(g.writes).toEqual([{ path: "/api/catalog/v1/beats/g1", key: expect.any(String), body: { expectedVersion: "1", patch: { rating: 4 } } }]);
    expect(g.catalog.beats.get("g1")!.rating).toBe(4);
    expect(g.stars("g1").getAttribute("aria-label")).toBe("Your rating: 4 of 5 stars"); // the Gallery read it back
    expect(g.stars("g1").querySelectorAll("svg:not([data-off])")).toHaveLength(4);
    // Never the card's own actions: no Edit/detail window, no playback, no selection.
    expect(document.querySelector("[data-beat-object]")).toBeNull();
    expect(g.played()).toBe(0);
    expect(g.card("g1").dataset.playing).toBeUndefined();
    expect(g.card("g1").dataset.selected).toBeUndefined();

    click(g.star("g1", "Clear your 4-star rating"));
    expect(g.stars("g1").getAttribute("aria-label")).toBe("Your rating: 0 of 5 stars");
    await flush();
    expect(g.writes.at(-1)!.body).toEqual({ expectedVersion: "2", patch: { rating: 0 } }); // on the version the first click saved
    expect(g.writes[0].key).not.toBe(g.writes[1].key);
    expect(g.catalog.beats.get("g1")!.rating).toBe(0);
    expect(g.stars("g1").getAttribute("aria-label")).toBe("Your rating: 0 of 5 stars");
  });

  it("a beat changed on another device is never written over: one PATCH, a 409, and the card shows what is saved", async () => {
    const g = await mountGallery();
    g.catalog.externalEdit("g1", { rating: 2 }); // the Gallery still shows 1 (version 1)
    click(g.star("g1", "Rate 5 of 5 stars"));
    expect(g.stars("g1").getAttribute("aria-label")).toBe("Your rating: 5 of 5 stars");
    await flush();
    expect(g.writes.map((w) => w.body)).toEqual([{ expectedVersion: "1", patch: { rating: 5 } }]); // no automatic retry
    expect(g.catalog.beats.get("g1")!.rating).toBe(2);
    expect(document.body.textContent).toContain("This beat changed on another device; its stars are as saved there.");
    expect(g.stars("g1").getAttribute("aria-label")).toBe("Your rating: 2 of 5 stars"); // reloaded
    // The next click goes on the version read again.
    click(g.star("g1", "Rate 3 of 5 stars"));
    await flush();
    expect(g.writes.at(-1)!.body).toEqual({ expectedVersion: "2", patch: { rating: 3 } });
    expect(g.catalog.beats.get("g1")!.rating).toBe(3);
  });

  it("two quick clicks both save, the second on the version the first saved (my own write is no conflict)", async () => {
    const g = await mountGallery();
    act(() => { g.star("g2", "Rate 3 of 5 stars")!.click(); g.star("g2", "Rate 5 of 5 stars")!.click(); });
    expect(g.stars("g2").getAttribute("aria-label")).toBe("Your rating: 5 of 5 stars");
    await flush();
    expect(g.writes.map((w) => w.body)).toEqual([{ expectedVersion: "1", patch: { rating: 3 } }, { expectedVersion: "2", patch: { rating: 5 } }]);
    expect(g.catalog.beats.get("g2")!.rating).toBe(5);
    expect(g.stars("g2").getAttribute("aria-label")).toBe("Your rating: 5 of 5 stars");
    expect(document.body.textContent).not.toContain("changed on another device");
  });

  it("if saving fails, the stars go back to what is saved and say so", async () => {
    const g = await mountGallery();
    g.catalog.setFailure({ route: /\/beats\/g1$/, status: 503, code: "UNAVAILABLE" });
    click(g.star("g1", "Rate 4 of 5 stars"));
    expect(g.stars("g1").getAttribute("aria-label")).toBe("Your rating: 4 of 5 stars");
    await flush();
    expect(g.stars("g1").getAttribute("aria-label")).toBe("Your rating: 1 of 5 stars");
    expect(document.body.textContent).toContain("Couldn't save the stars. Try again.");
    expect(g.catalog.beats.get("g1")!.rating).toBe(1);
  });

  it("are native buttons the keyboard reaches with Tab (Enter presses them; Space too, which the shortcuts leave to a focused control)", async () => {
    const g = await mountGallery();
    const four = g.star("g3", "Rate 4 of 5 stars")!;
    expect(four.tagName).toBe("BUTTON");
    expect(four.type).toBe("button");
    expect(four.tabIndex).toBe(0);
    act(() => four.focus());
    expect(document.activeElement).toBe(four);
    expect(g.star("g3", "Clear your 3-star rating")!.getAttribute("aria-pressed")).toBe("true");
    expect(four.getAttribute("aria-pressed")).toBe("false");
  });
});

describe("while selecting", () => {
  const beat = { id: "g1", name: "Beat g1", bpm: "120", key: "Cm", tags: [], rating: 3, path: "", added_at: 1 } as unknown as Beat;
  const noop = () => undefined;
  const render = (props: { selectMode: boolean; interactive?: boolean }) => {
    const onRate = vi.fn(); const onToggleSelect = vi.fn(); const onPlay = vi.fn(); const onEdit = vi.fn();
    const el = mount(<CatalogBeatCard beat={beat} playing={false} selected={false} selectedCount={0} {...props}
      onBulkEdit={noop} onBulkDelete={noop} onPlay={onPlay} onEdit={onEdit} onDelete={noop} onAddToQueue={noop} onCloudFiles={noop}
      onToggleSelect={onToggleSelect} onRate={onRate} />);
    return { el, onRate, onToggleSelect, onPlay, onEdit };
  };

  it("the stars only show, and a click on them selects the card instead of rating it", () => {
    const c = render({ selectMode: true });
    const stars = c.el.querySelector<HTMLElement>(".bg-stars")!;
    expect(stars.getAttribute("role")).toBe("img");
    expect(stars.querySelectorAll("button")).toHaveLength(0);
    act(() => { stars.querySelector("svg")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
    expect(c.onToggleSelect).toHaveBeenCalledOnce();
    expect(c.onRate).not.toHaveBeenCalled();
  });

  it("out of selection a star rates and nothing else runs; a card that isn't interactive yet only shows them", () => {
    const c = render({ selectMode: false });
    click(c.el.querySelector('button[aria-label="Rate 5 of 5 stars"]'));
    expect(c.onRate).toHaveBeenCalledWith(beat, 5);
    expect([c.onToggleSelect, c.onPlay, c.onEdit].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
    const inert = render({ selectMode: false, interactive: false });
    expect(inert.el.querySelectorAll(".bg-stars button")).toHaveLength(0);
  });
});
