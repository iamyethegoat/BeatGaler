// @vitest-environment jsdom
// Mixed Gallery in the page (owner's decisions, 19-dic-2026): only folders are shared. A folder shared with me sits next to mine
// with its owner's face and opens to its beats; in the plain Gallery (with folders) its beats never show loose. Searching, filtering by
// tags or the fixed green «Shared» tag (not removable, renamable or recolourable) show them among mine with MY own stars (owner's decision,
// 19-dic: everyone rates for themselves, right on the card) and the owner's face after them; their menu is Play, Download, Save a copy, Edit and Leave (with «Leave <name>?»); what they reach goes through the grant. Without
// Cowork the Gallery is the one of before. GET /beats is a double that mixes like cowork-gallery.js; the grant routes are historyCoworkFakeServer.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { CatalogBeatDto, CatalogListRequest } from "../../src/features/library/catalog/catalogApi";
import { createCatalogServices } from "../../src/features/library/catalog/catalogLibraryProvider";
import { CatalogAppShell } from "../../src/features/library/catalog/CatalogAppShell";
import { normalizeMixedItem, sharedItemKey } from "../../src/features/library/catalog/catalogSharedItems";
import { coworkGalleryLocation, openCoworkInGallery } from "../../src/features/social/cowork/coworkOpen";
import { filtersKey, withFolderScope } from "../../src/features/library/catalog/catalogQueryIdentity";
import { DEFAULT_FILTERS } from "../../src/features/library/catalog/catalogApi";
import { createCatalogFakeApi } from "../helpers/catalogFakeApi";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";
import { installDomPolyfills } from "../helpers/shellDomPolyfills";
import { readBlobAsArrayBuffer } from "../../src/features/audio/mp3Metadata";
import { grantId, historyCoworkServer, type FakeGrant } from "../helpers/historyCoworkFakeServer";
import { bringGalleryPieces } from "../helpers/galleryPieces";

beforeAll(bringGalleryPieces, 30_000);

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const BASE = "https://cloud.invalid/api";
const G1 = grantId(1), G2 = grantId(2);
const OWNER = { userId: "u-owner", handle: "maya", displayName: "Maya" };
const THEIR_G1 = sharedItemKey("u-owner", "g1"); // the same beatId as one of mine
const THEIR_S2 = sharedItemKey("u-owner", "s2");

let roots: Root[] = [];
beforeEach(() => { vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 }))); window.history.replaceState(null, "", "/gallery"); });
afterEach(() => { for (const r of roots) act(() => r.unmount()); roots = []; document.body.innerHTML = ""; vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const wait = async (ms: number) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); await flush(4); };
const press = (node: Element | null | undefined) => { expect(node).toBeTruthy(); act(() => (node as HTMLElement).click()); };
const menuLabels = () => [...document.querySelectorAll('.bg-card-menu [role="menuitem"]')].map((item) => item.textContent?.trim());
const menuItem = (label: string) => [...document.querySelectorAll<HTMLElement>('.bg-card-menu [role="menuitem"]')].find((item) => item.textContent?.trim() === label);

const grants = (): FakeGrant[] => [
  { grantId: G1, ownerId: "u-owner", guestId: "u1", state: "ACTIVE", version: 2, target: "BEAT", targetId: "g1", name: "Their g1", beatIds: ["g1"] },
  { grantId: G2, ownerId: "u-owner", guestId: "u1", state: "ACTIVE", version: 5, target: "FOLDER", targetId: "fo-1", name: "Night pack", beatIds: ["s2"] },
];
const wire = (beatId: string, g: FakeGrant, name: string): CatalogBeatDto => ({ id: beatId, version: "3", state: "ACTIVE", name, bpm: "90", key: "am", tags: ["odd"], rating: null as never,
  color: null, color2: null, artwork: { fileId: `art-${beatId}`, revision: "1" }, playback: { fileId: `f-own-${beatId}`, revision: "1" }, hasArtwork: true, hasWav: false, hasStems: true, hasProject: true, fileCount: 3,
  shared: false, copy: null, owner: OWNER, grant: { grantId: g.grantId, grantVersion: String(g.version), era: "era-u-owner", epoch: "1" } });

async function mountGallery({ cowork = true, sharedBeats = true, folders = false } = {}) {
  installDomPolyfills();
  const ownCalls: string[] = [];
  const catalog = createCatalogFakeCommands({ beats: fakeBeats(4) });
  const inner: typeof fetch = async (input, init) => {
    const pathname = new URL(String(input)).pathname;
    ownCalls.push(`${init?.method ?? "GET"} ${pathname}`);
    // One folder of mine, for the piles.
    if (pathname.endsWith("/catalog/v1/folders") && (init?.method ?? "GET") === "GET") return new Response(JSON.stringify({ items: [
      { folderId: "fo-mine", name: "Late nights", visibility: "PRIVATE", version: "1", beatCount: 1, covers: [{ beatId: "g3", artwork: null }], createdAt: "2026-12-01T00:00:00.000Z" }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    return catalog.fetchImpl(input, init);
  };
  const server = historyCoworkServer(inner, { viewerId: "u1", grants: sharedBeats ? grants() : [], ownerBeats: [
    { ownerId: "u-owner", beatId: "g1", version: 3, metadata: { name: "Their g1" }, slots: [{ slotKey: "ARTWORK", role: "ARTWORK", filename: "cover.png" }, { slotKey: "MASTER", role: "MASTER", filename: "their.mp3" }, { slotKey: "PROJECT", role: "PROJECT", filename: "their.zip" }] },
    { ownerId: "u-owner", beatId: "s2", version: 3, metadata: { name: "Night" }, slots: [{ slotKey: "ARTWORK", role: "ARTWORK", filename: "night.png" }, { slotKey: "MASTER", role: "MASTER", filename: "night.mp3" }] },
  ] });
  const api = createCatalogFakeApi({ n: 4, generate: (i) => ({ name: `Beat ${i}` }) });
  const list = api.listBeats; const facets = api.facets;
  const requests: CatalogListRequest[] = [];
  // GET /beats as cowork-gallery.js answers it: with Cowork, mine (owner:null) and what my ACTIVE grants reach, mixed; shared=only → only those.
  const myStars = (id: string) => (server.state.ownerBeats.find((b) => b.beatId === id)?.myRating ?? null) as never; // my personal rating, as the server sends it
  const theirs = (grant?: string) => server.state.grants.filter((g) => g.state === "ACTIVE" && (!grant || g.grantId === grant)).flatMap((g) => g.beatIds.map((id) => ({ ...wire(id, g, id === "g1" ? "Their g1" : "Night"), rating: myStars(id) })));
  api.listBeats = async (req, signal) => {
    requests.push(req);
    const { shared, grant, ...rest } = req;
    const page = await list(rest, signal);
    if (!cowork) return page;
    const mix = req.state !== "TRASH" && !req.folder && !req.loose; // loose (the plain Gallery with folders) is only mine
    const items = [...(shared ? [] : page.items.map((item) => ({ ...item, owner: null, grant: null }))), ...(mix ? theirs(shared ? grant : undefined) : [])];
    return { ...page, items, totalMatched: items.length, totalShared: mix ? theirs(shared ? grant : undefined).length : 0, nextCursor: null };
  };
  api.facets = async (params, signal) => {
    const page = await facets(params, signal);
    return cowork ? { ...page, sharedFacet: { key: "SHARED" as const, label: "Shared", count: theirs().length, fixed: true as const } } : page;
  };
  const services = createCatalogServices({ api: api as never, accountId: "u1", fetchImpl: server.fetchImpl, baseUrl: () => BASE, token: () => "tok", csrf: () => "c",
    context: { authority_era: "e1", authority_epoch: "1", capabilities: { ...(cowork ? { cowork: true, history: true } : {}), ...(folders ? { folders: true } : {}) } } });
  const el = document.createElement("div"); document.body.appendChild(el);
  const root = createRoot(el); roots.push(root);
  act(() => root.render(<div style={{ height: 800 }}><CatalogAppShell services={services} accountId="u1" context={{ authority_era: "e1", authority_epoch: "1", revision: "1" }} viewportHeightFallback={800} /></div>));
  await flush(12);
  const cards = () => [...el.querySelectorAll<HTMLElement>("[data-beat-card-id]")].map((card) => card.dataset.beatCardId!);
  const card = (id: string) => [...el.querySelectorAll<HTMLElement>("[data-beat-card-id]")].find((node) => node.dataset.beatCardId === id) ?? null;
  const sharedTag = () => el.querySelector<HTMLButtonElement>('.bgs-tag[data-fixed]');
  const sharedPile = (grant: string) => el.querySelector<HTMLElement>(`[data-shared-folder="${grant}"]`);
  return { el, services, server, ownCalls, requests, cards, card, sharedTag, sharedPile, teardown: () => act(async () => { await services.teardown(); }) };
}

it("a shared item takes its key once (mine never change); the «Shared» query never carries a folder and keeps its own key", () => {
  const theirs = wire("g1", grants()[0], "Their g1");
  const once = normalizeMixedItem(theirs);
  expect(once).toMatchObject({ id: THEIR_G1, ownerBeatId: "g1", rating: 0 }); // an older server's null: no stars
  expect(normalizeMixedItem({ ...theirs, rating: 4 })).toMatchObject({ rating: 4 }); // my personal stars stay (never the owner's)
  expect(normalizeMixedItem(once)).toBe(once);
  const mine = { ...theirs, owner: null, grant: null };
  expect(normalizeMixedItem(mine)).toBe(mine);
  expect(filtersKey(DEFAULT_FILTERS, "rating")).toBe(filtersKey({ ...DEFAULT_FILTERS, shared: undefined }, "rating"));
  expect(filtersKey({ ...DEFAULT_FILTERS, shared: "only" }, "rating")).not.toBe(filtersKey(DEFAULT_FILTERS, "rating"));
  expect(withFolderScope(DEFAULT_FILTERS, true)).toMatchObject({ loose: true });
  expect(withFolderScope({ ...DEFAULT_FILTERS, shared: "only", folder: "fo-1" }, true)).toEqual({ ...DEFAULT_FILTERS, shared: "only" });
  // An open shared folder is «Shared» narrowed to its grant; a grant never travels without «Shared».
  expect(withFolderScope({ ...DEFAULT_FILTERS, shared: "only", grant: G2 }, true)).toEqual({ ...DEFAULT_FILTERS, shared: "only", grant: G2 });
  expect(withFolderScope({ ...DEFAULT_FILTERS, grant: G2 }, true)).toEqual({ ...DEFAULT_FILTERS, loose: true });
  expect(filtersKey({ ...DEFAULT_FILTERS, shared: "only", grant: G2 }, "rating")).not.toBe(filtersKey({ ...DEFAULT_FILTERS, shared: "only" }, "rating"));
});

it("a friend's beat with the same id as one of mine gets its own card: the Gallery keys it by owner and beat", async () => {
  const g = await mountGallery();
  expect(g.services.store.getSnapshot().status).toBe("ready"); // no DUPLICATE_ID: mine and theirs never share a key
  expect(g.cards()).toEqual(expect.arrayContaining(["g1", THEIR_G1, THEIR_S2]));
  expect(g.card("g1")!.textContent).toContain("Beat 1");
  expect(g.card(THEIR_G1)!.textContent).toContain("Their g1");
  // Selecting mine never marks theirs (my selection is only mine) and theirs can't be selected.
  await act(async () => { await g.services.interaction.selectAll({ filters: g.services.store.getSnapshot().filters, sort: "rating", revision: "1" }); });
  expect(g.services.interaction.isSelected("g1")).toBe(true);
  expect(g.services.interaction.isSelected(THEIR_G1)).toBe(false);
  await g.teardown();
});

it("a shared card shows MY stars like my own cards, then its owner's face, small, on the same line; only the shared card has a face", async () => {
  const g = await mountGallery();
  const line = g.card(THEIR_G1)!.querySelector<HTMLElement>(".bg-card-line")!;
  const face = line.querySelector<HTMLImageElement>(".bg-card-owner");
  expect(face?.getAttribute("alt")).toBe("Shared by Maya");
  expect(face?.getAttribute("title")).toBe("Shared by @maya");
  const stars = line.querySelector<HTMLElement>(".bg-stars")!;
  expect(stars.getAttribute("aria-label")).toBe("Your rating: 0 of 5 stars");
  expect([...line.children].indexOf(stars)).toBeLessThan([...line.children].indexOf(face!)); // stars first, then the face
  expect(stars.querySelectorAll("svg")).toHaveLength(5);
  for (const id of ["g0", "g1", "g2"]) {
    expect(g.card(id)!.querySelector(".bg-card-owner")).toBeNull();
    // Mine: the same stars, clickable too (owner's decision, 2026-12-19: they rate my beat; galleryOwnStars.behavior.test.tsx).
    expect(g.card(id)!.querySelector(".bg-stars")!.getAttribute("role")).toBe("group");
    expect(g.card(id)!.querySelectorAll(".bg-stars button")).toHaveLength(5);
  }
  await g.teardown();
});

it("clicking a shared card's stars rates it for me only, through its grant; clicking the same star again clears them", async () => {
  const g = await mountGallery();
  const stars = () => g.card(THEIR_G1)!.querySelector<HTMLElement>(".bg-stars")!;
  press(stars().querySelector('button[aria-label="Rate 4 of 5 stars"]'));
  expect(stars().getAttribute("aria-label")).toBe("Your rating: 4 of 5 stars"); // at once
  await wait(50);
  const rated = g.server.calls.filter((c) => c.path.endsWith("/rating"));
  expect(rated).toEqual([expect.objectContaining({ method: "PATCH", path: `/cowork/${G1}/beats/g1/rating`, body: { rating: 4 } })]);
  expect(g.server.state.ownerBeats.find((b) => b.beatId === "g1")!.metadata).toEqual({ name: "Their g1" }); // nothing of the owner's
  expect(g.ownCalls.some((c) => c.startsWith("PATCH"))).toBe(false); // never my library
  expect(stars().getAttribute("aria-label")).toBe("Your rating: 4 of 5 stars"); // the Gallery read it back
  expect(stars().querySelectorAll("svg:not([data-off])")).toHaveLength(4);
  expect(g.card(THEIR_G1)!.dataset.selected).toBeUndefined();
  press(stars().querySelector('button[aria-label="Clear your 4-star rating"]'));
  await wait(50);
  expect(g.server.calls.filter((c) => c.path.endsWith("/rating")).at(-1)!.body).toEqual({ rating: 0 });
  expect(stars().getAttribute("aria-label")).toBe("Your rating: 0 of 5 stars");
  await g.teardown();
});

it("the «Shared» tag is fixed and green, counts the shared beats and shows only them; All shows everything again", async () => {
  const g = await mountGallery();
  await flush(6);
  const tag = g.sharedTag()!;
  expect(tag.textContent).toBe("Shared");
  expect(tag.dataset.count).toBe("2");
  expect(tag.style.getPropertyValue("--tint")).toBe("var(--bg-green)");
  expect(tag.getAttribute("aria-pressed")).toBe("false");
  // Right click: no colour, no rename (the other tags' menu never opens for it).
  const right = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  act(() => { tag.dispatchEvent(right); });
  expect(right.defaultPrevented).toBe(true);
  expect(document.querySelector(".bgs-tag-menu")).toBeNull();
  press(tag); await flush(10);
  expect(g.requests.at(-1)).toMatchObject({ shared: "only" });
  expect(g.requests.at(-1)?.loose).toBeUndefined();
  expect(g.cards().sort()).toEqual([THEIR_G1, THEIR_S2].sort());
  expect(g.sharedTag()!.getAttribute("aria-pressed")).toBe("true");
  expect(g.el.querySelector('.bgs-tag[data-label="All"]')!.getAttribute("aria-pressed")).toBe("false");
  press(g.el.querySelector('.bgs-tag[data-label="All"]')); await wait(300);
  expect(g.requests.at(-1)?.shared).toBeUndefined();
  expect(g.cards()).toEqual(expect.arrayContaining(["g0", "g1", THEIR_G1]));
  expect(g.sharedTag()).not.toBeNull(); // All never takes it away
  await g.teardown();
});

it("a shared card's menu is Edit, Play, Download, Save a copy and Leave; mine keeps its own", async () => {
  const g = await mountGallery();
  press(g.card(THEIR_G1)!.querySelector(".bg-card-more"));
  expect(menuLabels()).toEqual(["Edit", "Play", "Download", "Save a copy", "Leave"]);
  act(() => { window.dispatchEvent(new Event("beatcard:close-menus")); });
  press(g.card("g1")!.querySelector(".bg-card-more"));
  const own = menuLabels();
  expect(own).toEqual(expect.arrayContaining(["Download", "Edit", "Add to queue", "Remove from library"]));
  expect(own[0]).toBe("Edit");
  expect(own).not.toContain("Leave");
  expect(own).not.toContain("Save a copy");
  await g.teardown();
});

it("Leave asks «Leave <name>?» with Cancel and a red Leave, leaves the grant with the owner's era and removes its beats", async () => {
  const g = await mountGallery();
  expect(g.sharedTag()!.dataset.count).toBe("2");
  const leave = async () => { press(g.card(THEIR_S2)!.querySelector(".bg-card-more")); press(menuItem("Leave")); await flush(6); };
  await leave();
  const dialog = () => document.querySelector<HTMLElement>("[data-beatgaler-dialog]");
  expect(dialog()!.querySelector(".bg-object-title")!.textContent).toBe("Leave Night pack?"); // a folder grant: the folder's name
  const button = (label: string) => [...dialog()!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label);
  expect(button("Cancel")).toBeTruthy();
  expect(button("Leave")!.dataset.variant).toBe("confirm");
  press(button("Cancel")); await flush(4);
  expect(g.server.calls.some((c) => c.path.endsWith("/leave"))).toBe(false);
  expect(g.cards()).toContain(THEIR_S2);
  await leave();
  press(button("Leave")); await flush(14);
  const call = g.server.calls.find((c) => c.path === `/cowork/${G2}/leave`)!;
  expect(call.headers["if-match"]).toBe('"5"');
  expect(call.headers["x-catalog-era"]).toBe("era-u-owner");
  expect(g.server.state.grants.find((x) => x.grantId === G2)!.state).toBe("CLOSED");
  expect(g.cards()).not.toContain(THEIR_S2);
  expect(g.cards()).toEqual(expect.arrayContaining(["g1", THEIR_G1]));
  expect(g.sharedTag()!.dataset.count).toBe("1"); // the «Shared» count is asked for again (my library's revision didn't move)
  await g.teardown();
});

it("a shared beat plays and shows its cover through its grant, never through my library's files", async () => {
  const g = await mountGallery();
  press(g.card(THEIR_G1)!.querySelector(".bg-card-cover")); await flush(10);
  const reads = g.server.calls.filter((c) => c.path.startsWith("/shared/u-owner/beats/g1/files/"));
  expect(reads.map((c) => c.path)).toEqual(expect.arrayContaining(["/shared/u-owner/beats/g1/files/MASTER/access", "/shared/u-owner/beats/g1/files/ARTWORK/access"]));
  expect(reads.every((c) => c.body?.grantId === G1)).toBe(true);
  expect(g.ownCalls.some((c) => c.includes("f-own-") || c.includes("art-") || c.includes(encodeURIComponent(THEIR_G1)) || c.includes("/beats/g1"))).toBe(false);
  await g.teardown();
});

it("Edit on a friend's beat is the same Edit (owner's decision, 19-dic): MY stars, the history through its grant, no price; saved through it, conflict window B", async () => {
  const g = await mountGallery();
  g.server.state.ownerBeats.find((b) => b.beatId === "g1")!.metadata.name = "Their g1 (renamed)"; // newer than the card
  g.server.state.ownerBeats.find((b) => b.beatId === "g1")!.myRating = 3; // my own stars on it, read with it
  press(g.card(THEIR_G1)!.querySelector(".bg-card-more")); press(menuItem("Edit")); await flush(8);
  expect(g.server.calls.some((c) => c.method === "GET" && c.path === `/cowork/${G1}/beats/g1`)).toBe(true);
  const name = document.querySelector<HTMLInputElement>('input[aria-label="Beat name"]')!;
  expect(name.value).toBe("Their g1 (renamed)"); // what Edit saves on is what it shows
  const object = document.querySelector("[data-beat-object]")!;
  expect(object.querySelector('[aria-label="Rating"]')).not.toBeNull(); // my own stars (personal: never the owner's)
  expect(object.querySelectorAll('[aria-label="Rating"] button[aria-pressed="true"]')).toHaveLength(3); // mine, as the grant's read gives them
  expect(object.querySelector('input[placeholder="Set price"]')).toBeNull(); // only the owner sells
  expect(object.textContent).not.toContain("Cloud MASTER");
  expect(object.textContent).toContain("Master audio"); // the MP3 is there, named as the Download window names it
  expect(document.querySelector('section[aria-label="Version history"]')).not.toBeNull(); // the same row, read through the grant
  expect(g.server.calls.filter((c) => c.path.includes("/history")).map((c) => c.path)).toEqual([`/cowork/${G1}/beats/g1/history`]);
  const type = (value: string) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, value); act(() => { name.dispatchEvent(new Event("input", { bubbles: true })); }); };
  const save = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => /^(Save changes|Save)$/.test(b.textContent?.trim() ?? ""));
  // The owner saves first: conflict window B, nothing sent again by itself.
  g.server.state.ownerBeats.find((b) => b.beatId === "g1")!.version = 4;
  type("Their g1 (v2)");
  await act(async () => { save()!.click(); }); await flush(12);
  const clash = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Someone saved first"]');
  expect(clash).not.toBeNull();
  const patches = () => g.server.calls.filter((c) => c.method === "PATCH" && !c.path.endsWith("/rating"));
  expect(patches()).toHaveLength(1);
  expect(patches()[0].headers["if-match"]).toBe('"3"');
  // «Save mine»: my change on top of the version as it is now, through the grant; never a rating; nothing of mine changes.
  await act(async () => { [...clash!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Save mine")!.click(); }); await flush(12);
  expect(patches()).toHaveLength(2);
  expect(patches()[1].path).toBe(`/cowork/${G1}/beats/g1`);
  expect(patches()[1].headers).toMatchObject({ "if-match": '"4"', "x-catalog-era": "era-u-owner" });
  expect(patches()[1].body).toEqual({ grantVersion: "2", patch: { name: "Their g1 (v2)" } });
  expect(g.ownCalls.some((c) => c.startsWith("PATCH"))).toBe(false);
  expect(g.server.state.ownerBeats.find((b) => b.beatId === "g1")!.metadata.name).toBe("Their g1 (v2)");
  // Mine keep their stars in Edit.
  press(g.card("g1")!.querySelector(".bg-card-more")); press(menuItem("Edit")); await flush(8);
  expect(document.querySelector('[data-beat-object] [aria-label="Rating"]')).not.toBeNull();
  expect(document.querySelector('[data-beat-object] input[placeholder="Set price"]')).not.toBeNull();
  await g.teardown();
});

it("Download saves every file of a shared beat, read through its grant: the MP3 tagged with its owner, the project, never the cover alone", async () => {
  const g = await mountGallery();
  const read: string[] = []; const saved: Array<{ name: string; blob: Blob }> = [];
  const files = g.services.sharedItems!.files;
  vi.spyOn(g.services.sharedItems!, "files").mockImplementation(async (key) => {
    const real = await files(key); // the grant's own read of the beat (its slots)
    return { ...real, fileOf: async (slotKey: string) => { read.push(slotKey); return { blob: new Blob([slotKey === "ARTWORK" ? "png" : "bytes"], { type: slotKey === "ARTWORK" ? "image/png" : "" }), mime: null }; } };
  });
  const blobs = new Map<string, Blob>();
  URL.createObjectURL = vi.fn((blob: Blob) => { const url = `blob:${blobs.size}`; blobs.set(url, blob); return url; });
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { saved.push({ name: this.download, blob: blobs.get(this.href)! }); });
  press(g.card(THEIR_G1)!.querySelector(".bg-card-more")); press(menuItem("Download")); await flush(16);
  expect(g.server.calls.some((c) => c.method === "GET" && c.path === `/cowork/${G1}/beats/g1`)).toBe(true);
  expect(saved.map((s) => s.name)).toEqual(["their.mp3", "their.zip"]);
  expect(read).toEqual(expect.arrayContaining(["MASTER", "PROJECT", "ARTWORK"])); // the cover goes inside the MP3
  const mp3 = new Uint8Array(await readBlobAsArrayBuffer(saved[0].blob));
  expect(new TextDecoder().decode(mp3.slice(0, 3))).toBe("ID3");
  // The author (TPE1, UTF-16) is the owner: read the tag at both byte alignments.
  expect([0, 1].some((offset) => new TextDecoder("utf-16le").decode(mp3.slice(offset)).includes("Maya"))).toBe(true);
  await g.teardown();
});

it("«Open» of an accepted invite (Inbox) opens its shared folder; an older grant on one beat turns «Shared» on with that beat in view", async () => {
  const g = await mountGallery({ folders: true });
  const scrolled = vi.fn();
  Element.prototype.scrollIntoView = scrolled;
  act(() => openCoworkInGallery({ grantId: G2, target: "FOLDER", targetId: "fo-1", name: "Night pack" }));
  await wait(320);
  expect(g.requests.at(-1)).toMatchObject({ shared: "only", grant: G2 });
  expect(g.el.querySelector(`[data-shared-folder-head="${G2}"]`)!.textContent).toContain("Night pack");
  expect(g.cards()).toEqual([THEIR_S2]);
  expect(g.sharedTag()).toBeNull(); // inside a folder, no «Shared» tag
  act(() => openCoworkInGallery({ grantId: G1, target: "BEAT", targetId: "g1", name: "Their g1" }));
  await wait(320);
  expect(g.requests.at(-1)).toMatchObject({ shared: "only" });
  expect(g.requests.at(-1)?.grant).toBeUndefined();
  expect(scrolled.mock.contexts.at(-1)).toBe(g.card(THEIR_G1)); // never my own g1, the same beatId
  await g.teardown();
});

it("the /collab page's #cowork= link opens that grant's shared folder (its target read first; the hash is then removed)", async () => {
  window.history.replaceState(null, "", coworkGalleryLocation(G2));
  const g = await mountGallery({ folders: true });
  await wait(320);
  expect(window.location.hash).toBe("");
  expect(g.server.calls.some((c) => c.path === "/cowork" && c.query.includes(`grantId=${G2}`))).toBe(true);
  expect(g.requests.at(-1)).toMatchObject({ shared: "only", grant: G2 });
  expect(g.cards()).toEqual([THEIR_S2]);
  await g.teardown();
});

it("with folders, the plain Gallery never shows shared beats loose: a shared folder sits next to mine with its owner's face", async () => {
  const g = await mountGallery({ folders: true });
  expect(g.requests[0]).toMatchObject({ loose: true });
  expect(g.requests[0].shared).toBeUndefined();
  expect(g.cards()).toEqual(expect.arrayContaining(["g0", "g1"]));
  expect(g.cards()).not.toContain(THEIR_G1);
  expect(g.cards()).not.toContain(THEIR_S2);
  const pile = g.sharedPile(G2)!;
  expect(pile).not.toBeNull();
  // Next to mine, after them, in the same pile card.
  const piles = [...g.el.querySelectorAll<HTMLElement>(".bg-pile")].map((node) => node.getAttribute("aria-label"));
  expect(piles).toEqual(["Open Late nights", "Open Night pack"]);
  expect(pile.textContent).toContain("Night pack");
  expect(pile.querySelector(".bg-card-sub")!.textContent).toBe("@owner · 1 beat");
  const face = pile.querySelector<HTMLImageElement>(".bg-card-owner")!;
  expect(face.getAttribute("alt")).toBe("Shared by Owner");
  expect(face.getAttribute("src")).toMatch(/^data:image\/svg\+xml/); // no profile picture is served yet: the initial
  expect(g.sharedPile(G1)).toBeNull(); // an older grant on one beat is no folder
  // Its cover is read through the folder's grant, never through my library.
  await flush(6);
  const read = g.server.calls.filter((c) => c.path === "/shared/u-owner/beats/s2/files/ARTWORK/access");
  expect(read.length).toBeGreaterThan(0);
  expect(read.every((c) => c.body?.grantId === G2)).toBe(true);
  expect(g.ownCalls.some((c) => c.includes("art-s2") || c.includes("/beats/s2"))).toBe(false);
  await g.teardown();
});

it("opening a shared folder shows its beats through its grant under its head; Back returns to my Gallery", async () => {
  const g = await mountGallery({ folders: true });
  press(g.sharedPile(G2)!.querySelector(".bg-pile")); await flush(10);
  expect(g.requests.at(-1)).toMatchObject({ shared: "only", grant: G2 });
  expect(g.requests.at(-1)?.loose).toBeUndefined();
  expect(g.cards()).toEqual([THEIR_S2]);
  const head = g.el.querySelector<HTMLElement>(`[data-shared-folder-head="${G2}"]`)!;
  expect(head.querySelector("h1")!.textContent).toBe("Night pack");
  expect(head.querySelector(".bg-card-owner")).not.toBeNull();
  expect(head.querySelector("input")).toBeNull(); // not mine to rename
  expect(g.sharedPile(G2)).toBeNull(); // the piles step aside inside a folder, mine too
  expect(g.el.querySelector('.bg-pile')).toBeNull();
  expect(g.sharedTag()).toBeNull();
  press(g.el.querySelector('[aria-label="Back"]')); await flush(10);
  expect(g.requests.at(-1)).toMatchObject({ loose: true });
  expect(g.requests.at(-1)?.grant).toBeUndefined();
  expect(g.sharedPile(G2)).not.toBeNull();
  await g.teardown();
});

it("a search shows the shared beats mixed with mine (the query drops loose) and the piles step aside", async () => {
  const g = await mountGallery({ folders: true });
  press(g.el.querySelector('button[aria-label="Search beats"]')); await flush(2);
  const search = g.el.querySelector<HTMLInputElement>(".bgs-search input")!;
  expect(search).toBeTruthy();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "e");
  act(() => { search.dispatchEvent(new Event("input", { bubbles: true })); });
  await wait(400);
  expect(g.requests.at(-1)?.loose).toBeUndefined();
  expect(g.requests.at(-1)?.shared).toBeUndefined();
  expect(g.cards()).toEqual(expect.arrayContaining(["g0", THEIR_G1, THEIR_S2]));
  expect(g.sharedPile(G2)).toBeNull();
  await g.teardown();
});

it("Leave from a shared folder's menu asks «Leave <name>?», leaves its grant and the pile goes away", async () => {
  const g = await mountGallery({ folders: true });
  const pile = g.sharedPile(G2)!.querySelector("article")!;
  act(() => { pile.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })); });
  await flush(2);
  const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  expect(items().map((i) => i.textContent?.trim())).toEqual(["Open", "Leave"]); // nothing that is the owner's
  press(items().find((i) => i.textContent?.trim() === "Leave")); await flush(6);
  const dialog = document.querySelector<HTMLElement>("[data-beatgaler-dialog]")!;
  expect(dialog.querySelector(".bg-object-title")!.textContent).toBe("Leave Night pack?");
  press([...dialog.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Leave")); await flush(14);
  const call = g.server.calls.find((c) => c.path === `/cowork/${G2}/leave`)!;
  expect(call.headers["if-match"]).toBe('"5"');
  expect(call.headers["x-catalog-era"]).toBe("era-u-owner");
  expect(g.sharedPile(G2)).toBeNull();
  await g.teardown();
});

it("without Cowork the Gallery is the one of before; with Cowork and nothing shared, only the «Shared» tag (0) is added", async () => {
  const off = await mountGallery({ cowork: false });
  expect(off.sharedTag()).toBeNull();
  expect(off.el.querySelector(".bg-card-owner")).toBeNull();
  expect(off.requests.every((r) => r.shared === undefined)).toBe(true);
  const cards = (el: HTMLElement) => [...el.querySelectorAll("[data-beat-card-id]")].map((c) => c.outerHTML);
  const tags = (el: HTMLElement) => [...el.querySelectorAll(".bgs-tags .bgs-tag:not([data-fixed])")].map((t) => t.outerHTML);
  const before = { cards: cards(off.el), tags: tags(off.el) };
  await off.teardown();
  for (const r of roots) act(() => r.unmount()); roots = []; document.body.innerHTML = "";
  // Owner's decision (2026-12-19): the tag is always there with Cowork, so the place exists before anyone shares; it says 0.
  const none = await mountGallery({ cowork: true, sharedBeats: false });
  expect(none.sharedTag()!.getAttribute("data-count")).toBe("0");
  expect({ cards: cards(none.el), tags: tags(none.el) }).toEqual(before);
  press(none.sharedTag());
  await vi.waitFor(async () => { await flush(2); expect(none.el.querySelector('[data-catalog-state="no-results"]')?.textContent).toContain("Nothing shared with you yet"); });
  await none.teardown();
});
