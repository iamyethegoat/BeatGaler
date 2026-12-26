// @vitest-environment jsdom
// Folders in the Gallery: the piles first in the grid and
// the loose beats after them, an open folder as the same Gallery, «Add to folder» with one tap, and the one confirmation
// before a folder (and all its beats) becomes public. Nothing is drawn and nothing is asked unless the server announces
// capabilities.folders. The owner's folder and profile routes are a double that follows the contract.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCatalogApi } from "../../src/features/library/catalog/catalogApi";
import { createCatalogServices } from "../../src/features/library/catalog/catalogLibraryProvider";
import { CatalogAppShell } from "../../src/features/library/catalog/CatalogAppShell";
import { filtersKey, querySetQueryOf, withFolderScope } from "../../src/features/library/catalog/catalogQueryIdentity";
import { buildGalleryUrl, readNavigationState } from "../../src/features/library/catalog/catalogNavigation";
import { DEFAULT_FILTERS } from "../../src/features/library/catalog/catalogApi";
import { createCatalogFakeApi } from "../helpers/catalogFakeApi";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";
import { installDomPolyfills } from "../helpers/shellDomPolyfills";
import { dragBeat } from "../helpers/beatDrag";
import { folderId, json, foldersProfileServer, profileOf, type FakeFolder } from "../helpers/foldersProfileFakeServer";
import { bringGalleryPieces } from "../helpers/galleryPieces";

beforeAll(bringGalleryPieces, 30_000);

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const BASE = "https://cloud.invalid/api";
const F1 = folderId(1), F2 = folderId(2);
const twoFolders = (): FakeFolder[] => [
  { folderId: F1, name: "Late nights", visibility: "PRIVATE", version: 1, beatIds: ["g1", "g2"] },
  { folderId: F2, name: "Best of", visibility: "PUBLIC", version: 4, beatIds: ["g3"] },
];

let roots: Root[] = [];
let clipboard: ReturnType<typeof vi.fn>;
beforeEach(() => {
  clipboard = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText: clipboard }, configurable: true });
  // Nothing here may reach a real service: whatever is not the catalog's doubles is refused.
  vi.stubGlobal("fetch", vi.fn(async () => json(503, {})));
  window.history.replaceState(null, "", "/gallery");
});
afterEach(() => { for (const r of roots) act(() => r.unmount()); roots = []; document.body.innerHTML = ""; vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const wait = async (ms: number) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); await flush(4); };
function mount(node: React.ReactNode) { const el = document.createElement("div"); document.body.appendChild(el); const root = createRoot(el); roots.push(root); act(() => root.render(node)); return el; }
const buttons = (scope: ParentNode = document) => [...scope.querySelectorAll("button")];
const byText = (text: string, scope: ParentNode = document) => buttons(scope).find((b) => b.textContent?.trim() === text);
const menuItem = (label: string) => buttons().find((b) => b.getAttribute("role") === "menuitem" && b.textContent?.startsWith(label));
const press = (node: Element | null | undefined) => { expect(node).toBeTruthy(); act(() => (node as HTMLElement).click()); };
const dialog = (label: string) => document.querySelector<HTMLElement>(`[role="dialog"][aria-label="${label}"]`);
const row = (title: string, scope: ParentNode = document) => [...scope.querySelectorAll<HTMLElement>(".bg-row")].find((r) => r.querySelector("b")?.textContent === title);
const notice = () => document.querySelector('[role="status"].bg-notice, .bg-notice, [data-notice]')?.textContent ?? document.body.textContent ?? "";
function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  act(() => { input.dispatchEvent(new Event("input", { bubbles: true })); });
}

async function mountGallery({ folders = true, profile = true as boolean, visibility = true, beats = 6, server = {} as Parameters<typeof foldersProfileServer>[1] } = {}) {
  installDomPolyfills();
  const catalog = createCatalogFakeCommands({ beats: fakeBeats(beats) });
  const changes: Array<{ path: string; body: Record<string, unknown>; ifMatch: string | null }> = [];
  const published = new Set(["g3"]);
  const fetchVisibility: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const match = path.match(/\/beats\/(g\d+)$/);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (match && init?.method === "PATCH" && body?.sharing) {
      const id = match[1];
      changes.push({ path, body, ifMatch: new Headers(init?.headers).get("If-Match") });
      if (twoFolders().some((folder) => folder.beatIds.includes(id))) return json(409, { code: "FOLDER_CONTROLS_VISIBILITY" });
      if (body.sharing.privacy === "PUBLIC") published.add(id); else published.delete(id);
      return json(200, { beat: null, revision: "11", noop: false, operationId: "op-visibility", replay: false });
    }
    if (path.endsWith("/operations") && body?.kind === "BULK_PATCH" && body.sharing) {
      changes.push({ path, body, ifMatch: null });
      return json(202, { operationId: "op-visibility", kind: "BULK_PATCH", status: "QUEUED", progress: { total: 2, confirmed: 0, notExecuted: 0 } });
    }
    if (path.endsWith("/operations/op-visibility")) {
      return json(200, { operationId: "op-visibility", kind: "BULK_PATCH", status: "PARTIAL", progress: { total: 2, confirmed: 1, notExecuted: 1 } });
    }
    return catalog.fetchImpl(input, init);
  };
  const fakeServer = foldersProfileServer(fetchVisibility, { folders: twoFolders(), profile: profileOf(), ...server });
  const { api, lists } = fakeServer.withFolders(createCatalogFakeApi({ n: beats, generate: (i) => ({ name: `Beat ${i}` }) }));
  const list = api.listBeats;
  api.listBeats = async (...args) => {
    const page = await list(...args);
    return { ...page, items: page.items.map((item) => ({ ...item, visibility: published.has(item.id) ? "PUBLIC" : "PRIVATE", shared: item.id === "g5" })) };
  };
  const services = createCatalogServices({ api: api as never, accountId: "u1", fetchImpl: fakeServer.fetchImpl, baseUrl: () => BASE, token: () => "tok", csrf: () => "c",
    context: { authority_era: "e1", authority_epoch: "1", capabilities: { ...(folders ? { folders: true } : {}), ...(profile ? { profile: true } : {}), ...(visibility ? { visibility: true } : {}) } } });
  const el = mount(<div style={{ height: 800 }}><CatalogAppShell services={services} accountId="u1" context={{ authority_era: "e1", authority_epoch: "1", revision: "1" }} viewportHeightFallback={800} /></div>);
  await flush(10);
  const select = async (id: string) => {
    const { filters, sort } = services.store.getSnapshot();
    await act(async () => { await services.interaction.toggle(id, { shiftKey: false, ordinal: Number(id.slice(1)), query: { filters, sort, revision: catalog.revision() } }); });
    await flush(4);
  };
  const cards = () => [...el.querySelectorAll<HTMLElement>("[data-beat-card-id]")].map((card) => card.dataset.beatCardId);
  const piles = () => [...el.querySelectorAll<HTMLElement>("[data-folder-card]")];
  const openCardMenu = (id: string) => press(el.querySelector(`[data-beat-card-id="${id}"] .bg-card-more`));
  const openFolder = async (name: string) => { press(el.querySelector(`button[aria-label="Open ${name}"]`)); await flush(8); };
  return { el, services, fakeServer, lists, catalog, changes, hold: api.fake.hold, release: api.fake.release, select, cards, piles, openCardMenu, openFolder, teardown: () => act(async () => { await services.teardown(); }) };
}

it("a right click on a folder opens the same actions as the «···» of its header", async () => {
  const g = await mountGallery();
  const card = g.piles()[0];
  const right = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 110, clientY: 110 });
  act(() => card.querySelector(".bg-pile")!.dispatchEvent(right));
  expect(right.defaultPrevented).toBe(true);
  const labels = () => [...document.querySelectorAll('[aria-label="Folder options"] [role="menuitem"]')].map(item => item.textContent);
  const fromContext = labels();
  expect(fromContext).toContain("Rename");
  expect(fromContext).toContain("Delete folder");
  expect(fromContext.some(label => label === "Make public" || label === "Make private")).toBe(true);
  // Every entry carries its icon, Make public/private and Copy link included, as the beat card's menu does.
  expect([...document.querySelectorAll('[aria-label="Folder options"] [role="menuitem"]')].every(item => item.querySelector("svg.bg-icon"))).toBe(true);
  press(menuItem("Rename"));
  await flush(8);
  expect(g.el.querySelector('[aria-label="Folder name"]')).not.toBeNull();
  press(g.el.querySelector('.bgf-head button[aria-label="More options"]'));
  expect(labels()).toEqual(fromContext);
  await g.teardown();
});

describe("the query of a Gallery with folders", () => {
  it("without folders on the server a query never carries them and keeps the key it always had", () => {
    const plain = filtersKey(DEFAULT_FILTERS, "rating");
    expect(withFolderScope({ ...DEFAULT_FILTERS, folder: F1, loose: true }, false)).toEqual(DEFAULT_FILTERS);
    expect(filtersKey(withFolderScope(DEFAULT_FILTERS, false), "rating")).toBe(plain);
    expect(plain).not.toContain("loose");
  });
  it("with folders: loose without a search or a tag, the whole library with one, and the folder's own beats when one is open", () => {
    expect(withFolderScope(DEFAULT_FILTERS, true)).toEqual({ ...DEFAULT_FILTERS, loose: true });
    expect(withFolderScope({ ...DEFAULT_FILTERS, q: "dark" }, true)).toEqual({ ...DEFAULT_FILTERS, q: "dark" });
    expect(withFolderScope({ ...DEFAULT_FILTERS, includeTags: ["trap"], loose: true }, true)).toEqual({ ...DEFAULT_FILTERS, includeTags: ["trap"] });
    expect(withFolderScope({ ...DEFAULT_FILTERS, q: "dark", folder: F1, loose: true }, true)).toEqual({ ...DEFAULT_FILTERS, q: "dark", folder: F1 });
    const keys = new Set([filtersKey(DEFAULT_FILTERS, "rating"), filtersKey({ ...DEFAULT_FILTERS, loose: true }, "rating"), filtersKey({ ...DEFAULT_FILTERS, folder: F1 }, "rating"), filtersKey({ ...DEFAULT_FILTERS, folder: F2 }, "rating")]);
    expect(keys.size).toBe(4);
  });
  it("GET /beats sends folder=, loose=true and visibility= only when asked", async () => {
    const urls: string[] = [];
    const api = createCatalogApi({ baseUrl: () => BASE, token: () => "tok", csrf: () => "c", fetchImpl: (async (input: RequestInfo | URL) => { urls.push(String(input)); return json(200, { items: [] }); }) as typeof fetch });
    await api.listBeats({ ...DEFAULT_FILTERS });
    await api.listBeats({ ...DEFAULT_FILTERS, folder: F1 });
    await api.listBeats({ ...DEFAULT_FILTERS, loose: true, visibility: "PUBLIC" });
    const params = urls.map((url) => new URL(url).searchParams);
    expect([params[0].has("folder"), params[0].has("loose"), params[0].has("visibility")]).toEqual([false, false, false]);
    expect(params[1].get("folder")).toBe(F1);
    expect([params[2].get("loose"), params[2].get("visibility")]).toEqual(["true", "PUBLIC"]);
  });
  it("a selection or a playback set takes the same folder scope, with `loose` as the list's own text", () => {
    expect(querySetQueryOf({ ...DEFAULT_FILTERS, loose: true }, "rating")).toMatchObject({ loose: "true" });
    expect(querySetQueryOf({ ...DEFAULT_FILTERS, folder: F1 }, "name")).toMatchObject({ folder: F1, sort: "name" });
    expect(querySetQueryOf(DEFAULT_FILTERS, "rating")).toEqual({ state: "ACTIVE", q: "", includeTags: [], excludeTags: [], includeMode: "any", sort: "rating" });
  });
  it("the open folder lives in the address (bgFolder) and a malformed one is ignored", () => {
    const url = buildGalleryUrl("https://beatgaler.com/gallery", { filters: { ...DEFAULT_FILTERS, folder: F1, loose: undefined }, sort: "rating", order: "asc", anchor: null });
    expect(new URL(url).searchParams.get("bgFolder")).toBe(F1);
    expect(readNavigationState(new URL(url).search).filters.folder).toBe(F1);
    expect(readNavigationState("?bgFolder=usr_1").filters.folder).toBeUndefined();
    expect(new URL(buildGalleryUrl(url, { filters: DEFAULT_FILTERS, sort: "rating", order: "asc", anchor: null })).search).toBe("");
  });
});

describe("folders follow the server's capability", () => {
  it("off: neither Add to folder nor piles are drawn, nothing is asked and the Gallery lists every beat", async () => {
    const g = await mountGallery({ folders: false, profile: false });
    expect(g.piles()).toEqual([]);
    expect(g.cards().length).toBe(6);
    expect(g.lists.every((req) => !req.folder && !req.loose)).toBe(true);
    await g.select("g0");
    const dock = g.el.querySelector('[role="toolbar"][aria-label="Selection"]')!;
    expect(byText("Add to folder", dock)).toBeUndefined();
    g.openCardMenu("g1");
    expect(menuItem("Add to folder")).toBeUndefined();
    expect(g.fakeServer.calls).toEqual([]);
    await g.teardown();
  });

  it("on: the piles come first in the grid, with their note and the dot of a public one; the grid after them holds only the loose beats", async () => {
    const g = await mountGallery();
    expect(g.fakeServer.of("GET", "/folders").length).toBeGreaterThan(0);
    expect(g.lists[0]).toMatchObject({ loose: true });
    const piles = g.piles();
    expect(piles.map((pile) => pile.dataset.folderCard)).toEqual([F1, F2]);
    expect(piles[0].textContent).toContain("Late nights");
    expect(piles[0].textContent).toContain("Private · 2 beats");
    expect(piles[0].querySelector(".bg-dot")).toBeNull();
    expect(piles[1].textContent).toContain("Public · 1 beat");
    expect(piles[1].querySelector('.bg-dot[data-tone="public"]')).not.toBeNull();
    expect(g.cards().sort()).toEqual(["g0", "g4", "g5"]);
    // The piles are the first cells of the first row, before every beat.
    const cells = [...g.el.querySelectorAll('[data-catalog-row="0"] > *')];
    expect(cells.slice(0, 2).every((cell) => cell.hasAttribute("data-folder-card"))).toBe(true);
    await g.teardown();
  });

  it("with every beat in a folder the piles are the Gallery, not «No beats found»; an open folder without beats says so and has no filters to clear", async () => {
    const g = await mountGallery({ server: { folders: [{ ...twoFolders()[0], beatIds: ["g0", "g1", "g2", "g3", "g4", "g5"] }, { ...twoFolders()[1], beatIds: [] }] } });
    expect(g.cards()).toEqual([]);
    expect(g.piles()).toHaveLength(2);
    expect(g.el.querySelector("[data-catalog-state]")).toBeNull();
    await g.openFolder("Best of");
    expect(g.el.querySelector("[data-catalog-state]")!.textContent).toBe("Empty folder");
    await g.teardown();
  });
  it("a search looks in the whole library and the piles step aside; clearing it brings them back", async () => {
    const g = await mountGallery();
    press(g.el.querySelector('button[aria-label="Search beats"]'));
    const search = g.el.querySelector<HTMLInputElement>('input[aria-label="Search beats"]')!;
    type(search, "beat");
    await wait(320);
    expect(g.piles()).toEqual([]);
    const last = g.lists[g.lists.length - 1];
    expect(last.q).toBe("beat");
    expect(last.loose).toBeUndefined();
    type(search, "");
    await wait(320);
    expect(g.lists[g.lists.length - 1]).toMatchObject({ q: "", loose: true });
    expect(g.piles().length).toBe(2);
    await g.teardown();
  });
});

describe("an open folder", () => {
  it("is the same Gallery with its beats, under its head; Back returns to the loose beats", async () => {
    const g = await mountGallery();
    await g.openFolder("Late nights");
    expect(g.lists[g.lists.length - 1]).toMatchObject({ folder: F1 });
    expect(g.lists[g.lists.length - 1].loose).toBeUndefined();
    expect(g.cards().sort()).toEqual(["g1", "g2"]);
    expect(g.piles()).toEqual([]);
    const head = g.el.querySelector<HTMLElement>(`.bgf-head[data-folder="${F1}"]`)!;
    expect(head.querySelector("h1")!.textContent).toBe("Late nights");
    expect(head.querySelector("p")!.textContent).toBe("Private · 2 beats");
    expect(new URLSearchParams(window.location.search).get("bgFolder")).toBe(F1);
    expect(g.el.querySelector('button[aria-label="Places"]')).toBeNull();
    press(g.el.querySelector('button[aria-label="Back"]'));
    await flush(8);
    expect(g.lists[g.lists.length - 1]).toMatchObject({ loose: true });
    expect(g.piles().length).toBe(2);
    expect(g.el.querySelector('button[aria-label="Places"]')).not.toBeNull();
    await g.teardown();
  });

  // Owner, 2026-12-22: «cuando estoy en una carpeta y regreso, los beats de la carpeta aparecen hasta arriba y luego desaparecen y aparece
  // toda la galería». While the other side loads, everything on screen is still one place: never a folder's beats next to the piles.
  it("going out (and in) changes the head, the piles and the beats at once, never one place's beats under the other's head", async () => {
    const g = await mountGallery();
    const head = () => g.el.querySelector(".bgf-head");
    const seen = () => ({ head: Boolean(head()), piles: g.piles().length, cards: g.cards().sort(), back: Boolean(g.el.querySelector('button[aria-label="Back"]')) });
    const gallery = seen();
    expect(gallery).toMatchObject({ head: false, piles: 2, back: false });
    g.hold();
    await g.openFolder("Late nights");
    expect(g.lists[g.lists.length - 1]).toMatchObject({ folder: F1 });
    expect(seen()).toEqual(gallery);
    g.release(); await flush(8);
    const folder = seen();
    expect(folder).toEqual({ head: true, piles: 0, cards: ["g1", "g2"], back: true });
    g.hold();
    press(g.el.querySelector('button[aria-label="Back"]'));
    await flush(8);
    expect(g.lists[g.lists.length - 1]).toMatchObject({ loose: true });
    expect(seen()).toEqual(folder);
    g.release(); await flush(8);
    expect(seen()).toEqual(gallery);
    await g.teardown();
  });
  it("deleting the open folder goes back to the Gallery without saying it no longer exists", async () => {
    const g = await mountGallery();
    await g.openFolder("Late nights");
    press(g.el.querySelector('.bgf-head button[aria-label="More options"]'));
    press(menuItem("Delete folder"));
    // The folders are read again (without it) before the Gallery's beats arrive.
    g.hold();
    press(byText("Delete folder", document.querySelector<HTMLElement>('[role="alertdialog"]')!));
    await flush(10); await wait(450);
    expect(g.fakeServer.of("POST", `/folders/${F1}/delete`).length).toBe(1);
    expect(document.body.textContent).not.toContain("This folder no longer exists.");
    g.release(); await flush(8);
    expect(g.el.querySelector(".bgf-head")).toBeNull();
    expect(document.body.textContent).not.toContain("This folder no longer exists.");
    await g.teardown();
  });
  it("its menu takes a beat out of it", async () => {
    const g = await mountGallery();
    g.openCardMenu("g0");
    expect(menuItem("Remove from folder")).toBeUndefined();
    act(() => window.dispatchEvent(new Event("beatcard:close-menus")));
    await g.openFolder("Late nights");
    g.openCardMenu("g1");
    press(menuItem("Remove from folder"));
    await flush(8);
    const [call] = g.fakeServer.of("POST", `/folders/${F1}/items/remove`);
    expect(call.body).toEqual({ beatIds: ["g1"] });
    expect(call.headers["If-Match"]).toBeUndefined();
    expect(g.cards()).toEqual(["g2"]);
    await g.teardown();
  });

  it("renames with a click on its name and deletes after a confirmation, both with the folder's version", async () => {
    const g = await mountGallery();
    await g.openFolder("Late nights");
    press(g.el.querySelector(".bgf-head h1 button"));
    const input = g.el.querySelector<HTMLInputElement>('input[aria-label="Folder name"]')!;
    type(input, "After hours");
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush(8);
    const [rename] = g.fakeServer.of("PATCH", `/folders/${F1}`);
    expect(rename.body).toEqual({ name: "After hours" });
    expect(rename.headers["If-Match"]).toBe('W/"f-1"');
    expect(g.el.querySelector(".bgf-head h1")!.textContent).toBe("After hours");

    press(g.el.querySelector('.bgf-head button[aria-label="More options"]'));
    press(menuItem("Delete folder"));
    expect(g.fakeServer.of("POST", `/folders/${F1}/delete`)).toEqual([]);
    const confirm = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(confirm.textContent).toContain("Delete After hours?");
    press(byText("Delete folder", confirm));
    await flush(10);
    const [removed] = g.fakeServer.of("POST", `/folders/${F1}/delete`);
    expect(removed.headers["If-Match"]).toBe('W/"f-2"');
    // Back in the Gallery: the folder is gone and its beats are loose again.
    expect(g.piles().map((pile) => pile.dataset.folderCard)).toEqual([F2]);
    expect(g.cards().sort()).toEqual(["g0", "g1", "g2", "g4", "g5"]);
    await g.teardown();
  });
});

describe("Add to folder", () => {
  it("from a card menu: one tap on a folder puts the beat there, with the write headers and no If-Match", async () => {
    const g = await mountGallery();
    g.openCardMenu("g0");
    press(menuItem("Add to folder"));
    const picker = dialog("Add to folder")!;
    expect(row("Beat 0", picker)).toBeDefined();
    expect(row("New folder", picker)).toBeDefined();
    expect(row("Late nights", picker)!.textContent).toContain("Private · 2 beats");
    expect(row("Best of", picker)!.querySelector('.bg-dot[data-tone="public"]')).not.toBeNull();
    expect(g.fakeServer.calls.filter((call) => call.method !== "GET")).toEqual([]);
    press(row("Late nights", picker));
    await flush(8);
    const [call] = g.fakeServer.of("POST", `/folders/${F1}/items`);
    expect(call.body).toEqual({ beatIds: ["g0"] });
    expect(call.headers).toMatchObject({ "X-Catalog-Era": "e1", "X-Catalog-Epoch": "1", "X-BeatGaler-CSRF": "c" });
    expect(call.headers["Idempotency-Key"]).toBeTruthy();
    expect(call.headers["If-Match"]).toBeUndefined();
    expect(dialog("Add to folder")).toBeNull();
    expect(notice()).toContain("Added to Late nights");
    // The beat left the loose grid and the pile counts it.
    expect(g.cards().sort()).toEqual(["g4", "g5"]);
    expect(g.piles()[0].textContent).toContain("Private · 3 beats");
    await g.teardown();
  });

  it("inside a folder the picker marks where the beat is, and that folder cannot be tapped", async () => {
    const g = await mountGallery();
    await g.openFolder("Late nights");
    g.openCardMenu("g1");
    press(menuItem("Add to folder"));
    const picker = dialog("Add to folder")!;
    expect(row("Late nights", picker)!.textContent).toContain("Beat 1 is here");
    press(row("Late nights", picker));
    await flush(4);
    expect(g.fakeServer.of("POST", `/folders/${F1}/items`)).toEqual([]);
    // Another folder takes it: a beat lives in one folder.
    press(row("Best of", picker));
    await flush(8);
    expect(g.fakeServer.of("POST", `/folders/${F2}/items`)[0].body).toEqual({ beatIds: ["g1"] });
    expect(g.fakeServer.state.folders.find((f) => f.folderId === F1)!.beatIds).toEqual(["g2"]);
    expect(g.cards()).toEqual(["g2"]);
    await g.teardown();
  });

  it("New folder: a name and Create make the folder with the beats in it; a name already used is said", async () => {
    const g = await mountGallery();
    await g.select("g0"); await g.select("g4");
    const dock = g.el.querySelector('[role="toolbar"][aria-label="Selection"]')!;
    expect(byText("Add to folder", dock)!.closest(".bgs-soon")).toBeNull();
    press(byText("Add to folder", dock));
    let picker = dialog("Add to folder")!;
    expect(row("2 beats", picker)).toBeDefined();
    press(row("New folder", picker));
    const name = picker.querySelector<HTMLInputElement>('input[aria-label="Folder name"]')!;
    expect(byText("Create", picker)!.disabled).toBe(true);
    type(name, "best of");
    press(byText("Create", picker));
    await flush(8);
    expect(notice()).toContain("You already have a folder with that name.");
    picker = dialog("Add to folder")!;
    expect(picker).not.toBeNull();
    type(picker.querySelector<HTMLInputElement>('input[aria-label="Folder name"]')!, "Summer pack");
    press(byText("Create", picker));
    await flush(10);
    const created = g.fakeServer.of("POST", "/folders");
    const { name: sent, beatIds } = created[created.length - 1].body as { name: string; beatIds: string[] };
    expect([sent, [...beatIds].sort()]).toEqual(["Summer pack", ["g0", "g4"]]);
    expect(dialog("Add to folder")).toBeNull();
    expect(g.piles().map((pile) => pile.textContent)).toContain("Summer packPrivate · 2 beats");
    expect(g.cards()).toEqual(["g5"]);
    await g.teardown();
  });
});

describe("making a folder public", () => {
  it("asks once, with how many beats and where; Cancel changes nothing and Save sends the folder's version", async () => {
    const g = await mountGallery();
    await g.openFolder("Late nights");
    const pill = () => g.el.querySelector<HTMLElement>('[role="group"][aria-label="Folder visibility"]')!;
    expect(byText("Private", pill())!.getAttribute("aria-pressed")).toBe("true");
    press(byText("Public", pill()));
    let confirm = dialog("Make Late nights public?")!;
    expect(confirm.textContent).toContain("All 2 beats will be public on beatgaler.com/purp4821.");
    expect(g.fakeServer.of("PATCH", `/folders/${F1}`)).toEqual([]);
    press(byText("Cancel", confirm));
    expect(dialog("Make Late nights public?")).toBeNull();
    expect(byText("Private", pill())!.getAttribute("aria-pressed")).toBe("true");
    expect(g.fakeServer.calls.filter((call) => call.method !== "GET")).toEqual([]);

    press(byText("Public", pill()));
    confirm = dialog("Make Late nights public?")!;
    press(byText("Save", confirm));
    await flush(10);
    const [call] = g.fakeServer.of("PATCH", `/folders/${F1}`);
    expect(call.body).toEqual({ visibility: "PUBLIC" });
    expect(call.headers["If-Match"]).toBe('W/"f-1"');
    // The profile exists already: it is not written.
    expect(g.fakeServer.of("PUT", "/me/profile")).toEqual([]);
    expect(dialog("Make Late nights public?")).toBeNull();
    expect(notice()).toContain("Late nights and its 2 beats are public");
    expect(g.el.querySelector(".bgf-head p")!.textContent).toBe("Public · 2 beats");
    expect(g.el.querySelector('.bgf-head p .bg-dot[data-tone="public"]')).not.toBeNull();

    // A public folder has its link.
    press(g.el.querySelector('.bgf-head button[aria-label="Copy link"]'));
    await flush(2);
    expect(clipboard).toHaveBeenCalledWith(`${window.location.origin}/purp4821/f/${F1}`);
    await g.teardown();
  });

  it("back to private happens at once, without a confirmation", async () => {
    const g = await mountGallery();
    await g.openFolder("Best of");
    press(byText("Private", g.el.querySelector('[role="group"][aria-label="Folder visibility"]')!));
    await flush(8);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const [call] = g.fakeServer.of("PATCH", `/folders/${F2}`);
    expect(call.body).toEqual({ visibility: "PRIVATE" });
    expect(call.headers["If-Match"]).toBe('W/"f-4"');
    expect(g.el.querySelector('.bgf-head button[aria-label="Copy link"]')).toBeNull();
    await g.teardown();
  });

  it("the first public folder creates its profile in the same server command", async () => {
    const g = await mountGallery({ server: { profile: null, suggestion: "mika0042" } });
    await g.openFolder("Late nights");
    press(byText("Public", g.el.querySelector('[role="group"][aria-label="Folder visibility"]')!));
    const confirm = dialog("Make Late nights public?")!;
    expect(confirm.textContent).toContain("beatgaler.com/mika0042");
    press(byText("Save", confirm));
    await flush(10);
    const writes = g.fakeServer.calls.filter((call) => call.method !== "GET");
    expect(writes.map((call) => `${call.method} ${call.path}`)).toEqual([`PATCH /catalog/v1/folders/${F1}`]);
    expect(writes[0].headers["If-Match"]).toBe('W/"f-1"');
    expect(g.fakeServer.state.profile?.handle).toBe("mika0042");
    expect(g.el.querySelector('.bgf-head button[aria-label="Copy link"]')).not.toBeNull();
    await g.teardown();
  });

  it("without profiles on the server a private folder has no pill: there is nowhere to show it", async () => {
    const g = await mountGallery({ profile: false });
    await g.openFolder("Late nights");
    expect(g.el.querySelector(".bgf-head")).not.toBeNull();
    expect(g.el.querySelector('[role="group"][aria-label="Folder visibility"]')).toBeNull();
    expect(g.fakeServer.calls.some((call) => call.path.startsWith("/catalog/v1/me/profile"))).toBe(false);
    await g.teardown();
  });
});

describe("beat visibility", () => {
  const dot = (id: string, tone: string) => document.querySelector(`[data-beat-card-id="${id}"] [data-tone="${tone}"].bg-dot`);

  it("offers only the current menu direction, confirms public, and refreshes the approved dot", async () => {
    const g = await mountGallery();
    expect(dot("g5", "shared")).not.toBeNull();
    expect(dot("g0", "public")).toBeNull();
    g.openCardMenu("g0");
    press(menuItem("Make public"));
    const confirm = document.querySelector<HTMLElement>('[role="dialog"][aria-label^="Make "]')!;
    expect(confirm.querySelector(".bgo-text b")?.textContent).toBe("beatgaler.com/purp4821");
    expect(confirm.querySelector('button[aria-label="Close"]')).not.toBeNull();
    expect(g.changes).toEqual([]);
    press(byText("Cancel"));
    expect(g.changes).toEqual([]);
    g.openCardMenu("g0");
    press(menuItem("Make public"));
    press(byText("Save"));
    await flush(12);
    expect(g.changes[0]).toMatchObject({ body: { expectedVersion: "1", sharing: { privacy: "PUBLIC" } }, ifMatch: 'W/"2-1"' });
    expect(dot("g0", "public")).not.toBeNull();
    g.openCardMenu("g0");
    expect(menuItem("Make public")).toBeUndefined();
    press(menuItem("Make private"));
    await flush(12);
    expect(document.querySelector('[role="dialog"][aria-label^="Make "]')).toBeNull();
    expect(g.changes[1].body.sharing).toEqual({ privacy: "PRIVATE" });
    expect(dot("g0", "public")).toBeNull();
    await g.teardown();
  });

  it("Make public from the menu of a beat inside a folder translates the folder's refusal", async () => {
    const g = await mountGallery();
    await g.openFolder("Late nights");
    g.openCardMenu("g1");
    press(menuItem("Make public"));
    press(byText("Save"));
    await flush();
    expect(g.changes).toHaveLength(1);
    expect(notice()).toContain("This beat takes its visibility from its folder.");
    expect(dot("g1", "public")).toBeNull();
    await g.teardown();
  });

  it("bulk Save submits visibility through the selection operation and explains skipped beats", async () => {
    const g = await mountGallery();
    await g.select("g0");
    await g.select("g4");
    const dock = document.querySelector('[role="toolbar"][aria-label="Selection"]')!;
    press(byText("Edit", dock));
    const group = document.querySelector('[role="group"][aria-label="Visibility"]')!;
    expect(byText("Save")?.disabled).toBe(true);
    press(byText("Public", group));
    expect(g.changes).toEqual([]);
    press(byText("Save"));
    await flush(12);
    expect(g.changes[0].body).toMatchObject({ kind: "BULK_PATCH", sharing: { privacy: "PUBLIC" } });
    expect(g.changes[0].body.patch).toEqual({});
    expect(notice()).toContain("1/2 confirmed");
    expect(notice()).toContain("Beats in folders and saved copies keep their visibility.");
    await g.teardown();
  });

  it("the selection bar makes the selected beats public after one confirmation, and offers private once they are", async () => {
    const g = await mountGallery();
    await g.select("g0");
    const dock = () => document.querySelector('[role="toolbar"][aria-label="Selection"]')!;
    expect(byText("Make private", dock())).toBeFalsy();
    press(byText("Make public", dock()));
    expect(g.changes).toEqual([]);
    press(byText("Save"));
    await flush(12);
    expect(g.changes.map((change) => change.body)).toEqual([expect.objectContaining({ kind: "BULK_PATCH", patch: {}, sharing: { privacy: "PUBLIC" } })]);
    expect(notice()).toContain("Made public:");
    await g.teardown();
  });

  it("Select All acts on every beat, also the ones the page has not loaded", async () => {
    const g = await mountGallery({ beats: 600, server: { folders: [] } });
    const dock = () => document.querySelector('[role="toolbar"][aria-label="Selection"]')!;
    await g.select("g0");
    press(byText("Select All", dock()));
    await flush(12);
    expect(dock().textContent).toContain("600 selected");
    expect(g.services.store.getSnapshot().blocks.flatMap((block) => block.items).length).toBeLessThan(600);

    press(byText("Download", dock()));
    await flush(12);
    expect(dialog("Download")?.textContent).toContain("600 beats");
    press(buttons(dialog("Download")!).find((b) => b.getAttribute("aria-label") === "Close download window"));

    press(byText("Add to folder", dock()));
    await flush(12);
    expect(document.body.textContent).toContain("600 beats");
    press(buttons().find((b) => b.getAttribute("aria-label") === "Close"));

    press(byText("Make public", dock()));
    expect(document.body.textContent).toContain("Make 600 beats public?");
    press(byText("Save"));
    await flush(12);
    expect(g.changes.map((change) => change.body)).toEqual([expect.objectContaining({ kind: "BULK_PATCH", sharing: { privacy: "PUBLIC" } })]);
    await g.teardown();
  });

  it("visibility capability off hides beat actions, filename dots and folder visibility", async () => {
    const g = await mountGallery({ visibility: false });
    expect(dot("g5", "shared")).toBeNull();
    expect(g.piles()[1].textContent).toContain("1 beat");
    expect(g.piles()[1].textContent).not.toContain("Public");
    g.openCardMenu("g0");
    expect(menuItem("Make public")).toBeUndefined();
    expect(menuItem("View detail")).toBeUndefined();
    await g.teardown();
  });
});

describe("holding a beat and dropping it on a folder", () => {
  const pile = (g: Awaited<ReturnType<typeof mountGallery>>, id: string) => g.piles().find((node) => node.getAttribute("data-folder-card") === id)!;

  it("a finger holds, lifts the beat and drops it in the folder (a finger that moves first only scrolls)", async () => {
    const g = await mountGallery();
    vi.useFakeTimers();
    try {
      const cover = () => g.el.querySelector('[data-beat-card-id="g0"] .bg-card-cover')!;
      expect(dragBeat(cover(), pile(g, F1).querySelector(".bg-pile"), { pointerType: "touch" })).toEqual({ lifted: true, marked: true });
    } finally { vi.useRealTimers(); }
    await flush(8);
    expect(g.fakeServer.of("POST", `/folders/${F1}/items`)[0].body).toEqual({ beatIds: ["g0"] });
    expect(notice()).toContain("Added to Late nights");
    await g.teardown();
  });

  it("selecting, a selected card carries the whole selection, which ends after the drop", async () => {
    const g = await mountGallery();
    await g.select("g0"); await g.select("g4");
    dragBeat(g.el.querySelector('[data-beat-card-id="g4"] .bg-card-cover')!, pile(g, F2));
    await flush(8);
    expect([...(g.fakeServer.of("POST", `/folders/${F2}/items`)[0].body.beatIds as string[])].sort()).toEqual(["g0", "g4"]);
    expect(g.services.interaction.getSnapshot().selection.count).toBe(0);
    await g.teardown();
  });
});

describe("dropping a beat on another", () => {
  const cover = (g: Awaited<ReturnType<typeof mountGallery>>, id: string) => g.el.querySelector(`[data-beat-card-id="${id}"] .bg-card-cover`)!;
  const nameField = (g: Awaited<ReturnType<typeof mountGallery>>) => g.el.querySelector<HTMLInputElement>('input[aria-label="Folder name"]');

  it("marks the beat below, and makes a folder of the two that opens with its name ready to type", async () => {
    const g = await mountGallery();
    expect(dragBeat(cover(g, "g0"), cover(g, "g4"))).toEqual({ lifted: true, marked: true });
    await flush(12);
    expect(g.fakeServer.of("POST", "/folders")[0].body).toEqual({ name: "New folder", beatIds: ["g0", "g4"] });
    expect(g.cards().sort()).toEqual(["g0", "g4"]);
    const field = nameField(g)!;
    expect(document.activeElement).toBe(field);
    expect(field.value.slice(field.selectionStart!, field.selectionEnd!)).toBe("New folder");
    type(field, "Duets");
    act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush(8);
    expect(g.fakeServer.of("PATCH", `/folders/${folderId(3)}`)[0].body).toEqual({ name: "Duets" });
    expect(g.el.querySelector(".bgf-head h1")?.textContent).toBe("Duets");
    await g.teardown();
  });

  it("a second folder made this way gets a name of its own", async () => {
    const g = await mountGallery({ server: { folders: [{ folderId: F1, name: "new folder", visibility: "PRIVATE", version: 1, beatIds: ["g1"] }] } });
    dragBeat(cover(g, "g0"), cover(g, "g4"));
    await flush(12);
    expect(g.fakeServer.of("POST", "/folders")[0].body.name).toBe("New folder 2");
    await g.teardown();
  });

  it("selecting, the whole selection goes in with the beat below, and the selection ends", async () => {
    const g = await mountGallery();
    await g.select("g0"); await g.select("g5");
    dragBeat(cover(g, "g5"), cover(g, "g4"));
    await flush(12);
    expect([...(g.fakeServer.of("POST", "/folders")[0].body.beatIds as string[])].sort()).toEqual(["g0", "g4", "g5"]);
    expect(g.services.interaction.getSnapshot().selection.count).toBe(0);
    await g.teardown();
  });

  it("nothing happens on itself, on another beat of the same selection, or inside a folder", async () => {
    const g = await mountGallery();
    expect(dragBeat(cover(g, "g0"), cover(g, "g0")).marked).toBe(false);
    await g.select("g0"); await g.select("g5");
    dragBeat(cover(g, "g0"), cover(g, "g5"));
    await act(async () => { await g.services.interaction.clearSelection(); });
    await g.openFolder("Late nights");
    expect(g.cards().sort()).toEqual(["g1", "g2"]);
    expect(dragBeat(cover(g, "g1"), cover(g, "g2")).marked).toBe(false);
    await flush(8);
    expect(g.fakeServer.of("POST", "/folders")).toEqual([]);
    await g.teardown();
  });
});
