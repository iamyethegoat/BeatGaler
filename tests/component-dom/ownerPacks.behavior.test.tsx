// @vitest-environment jsdom
// Ola 3 · W4b — the Quick Packs row above the Gallery and the owner's page of a pack (contract §3.2/§4.3, D5): the row
// shows the live packs (on and off, never an expired one) and stays on top for a search or a tag (owner's decision, 2026-12-19); the
// page renames with If-Match, takes beats out (never below two), turns the link off and on, deletes after a confirmation, opens the visitor's
// page, adds beats from the Gallery in Select and comes back with a reload. The owner's routes are a fake that follows §3.2.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCatalogServices } from "../../src/features/library/catalog/catalogLibraryProvider";
import { CatalogAppShell } from "../../src/features/library/catalog/CatalogAppShell";
import { createCatalogFakeApi } from "../helpers/catalogFakeApi";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";
import { installDomPolyfills } from "../helpers/shellDomPolyfills";
import { dragBeat } from "../helpers/beatDrag";
import { bringGalleryPieces } from "../helpers/galleryPieces";

beforeAll(bringGalleryPieces, 30_000);

const confirm = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../../src/lib/dialog", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../src/lib/dialog")>()), appConfirm: confirm }));

// jsdom has no canvas: the app's empty-cover marker (the procedural background of the beat) is a fixed picture per beat here.
vi.mock("../../src/lib/proceduralBeatBackground", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../src/lib/proceduralBeatBackground")>()), getProceduralBeatBackgroundDataUrl: (beatId: string) => `data:image/png;base64,PROC-${beatId}` }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const BASE = "https://cloud.invalid/api";
const DAY = 86_400_000;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const id = (n: number) => `door-00000000-0000-4000-8000-00000000000${n}`;
type FakePack = { packId: string; title: string; state: "ON" | "OFF"; expiresAt: string | null; plays: number; counts?: { downloads: number; saves: number }; beats: string[]; version: number; deleted?: boolean; meta?: Record<string, { bpm: string; key: string }> };
type Call = { method: string; path: string; headers: Record<string, string>; body: Record<string, unknown> | undefined };

/** The owner's pack routes (§3.2) in front of the catalog fake. */
function packsServer(inner: typeof fetch, packs: FakePack[], gate: Promise<void> = Promise.resolve()) {
  const calls: Call[] = [];
  const beats = new Map(fakeBeats(6).map((beat) => [beat.id, beat]));
  const summary = (pack: FakePack) => ({ packId: pack.packId, title: pack.title, state: pack.state, expiresAt: pack.expiresAt, plays: pack.plays, ...pack.counts, beatCount: pack.beats.length,
    coverBeatIds: pack.beats.slice(0, 3), path: `/p/TOKEN-${pack.packId.slice(-1)}`, version: String(pack.version) });
  const full = (pack: FakePack) => ({ ...summary(pack), state: pack.expiresAt && Date.parse(pack.expiresAt) <= Date.now() ? "EXPIRED" : pack.state, createdAt: "2026-12-16T00:00:00Z",
    beats: pack.beats.map((beatId, position) => { const beat = beats.get(beatId)!; return { beatId, position, name: beat.name, bpm: pack.meta?.[beatId]?.bpm ?? beat.bpm, key: pack.meta?.[beatId]?.key ?? beat.key, color: null, color2: null, hasArtwork: false }; }) });
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input)).pathname.replace(/^\/api/, "");
    const match = /^\/catalog\/v1\/(?:shares|packs(?:\/([^/]+)(\/beats(?:\/remove)?|\/delete)?)?)$/.exec(path);
    if (!match) return inner(input, init);
    const method = init.method ?? "GET";
    const headers = { ...(init.headers as Record<string, string>) };
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    calls.push({ method, path, headers, body });
    if (path === "/catalog/v1/shares") {
      await gate;
      const live = packs.filter((pack) => !pack.deleted);
      return json(200, { packs: live.map(summary), links: [], sharedBeatIds: [], limits: { maxPacks: 3, maxPackBeats: 20, livePacks: live.length } });
    }
    if (path === "/catalog/v1/packs") {
      const created: FakePack = { packId: id(5), title: String(body!.title), state: "ON", expiresAt: body!.expires === "never" ? null : new Date(Date.now() + 7 * DAY).toISOString(), plays: 0, beats: body!.beatIds as string[], version: 1 };
      packs.push(created);
      return json(201, { pack: full(created), replay: false });
    }
    const pack = packs.find((item) => item.packId === decodeURIComponent(match[1]) && !item.deleted);
    if (!pack) return json(404, { error: "Not found", code: "NOT_FOUND", detail: {} });
    if (method === "GET") return json(200, full(pack));
    if (!headers["If-Match"]) return json(428, { error: "If-Match", code: "PRECONDITION_REQUIRED", detail: {} });
    if (headers["If-Match"] !== `"${pack.version}"`) return json(409, { error: "Version", code: "VERSION_CONFLICT", detail: { current_version: String(pack.version) } });
    const action = match[2];
    if (action === "/delete") { pack.deleted = true; return json(200, { packId: pack.packId, deleted: true }); }
    if (action === "/beats/remove") {
      const remove = body!.remove as string[];
      const kept = pack.beats.filter((beatId) => !remove.includes(beatId)).length;
      if (kept < 2) return json(409, { error: "Too small", code: "PACK_TOO_SMALL", detail: { min: 2, count: kept } });
      pack.beats = pack.beats.filter((beatId) => !remove.includes(beatId));
    } else if (action === "/beats") {
      for (const beatId of body!.add as string[]) if (!pack.beats.includes(beatId)) pack.beats.push(beatId);
    } else {
      if (typeof body!.title === "string") pack.title = body!.title;
      if (typeof body!.linkOn === "boolean") pack.state = body!.linkOn ? "ON" : "OFF";
    }
    pack.version++;
    return json(200, { pack: full(pack) });
  }) as typeof fetch;
  const of = (suffix: string, method?: string) => calls.filter((call) => call.path === `/catalog/v1${suffix}` && (!method || call.method === method));
  return { fetchImpl, calls, of };
}

const packsOf = (): FakePack[] => [
  { packId: id(1), title: "Dark pack", state: "ON", expiresAt: new Date(Date.now() + 6.5 * DAY).toISOString(), plays: 12, counts: { downloads: 3, saves: 1 }, beats: ["g0", "g2", "g4"], version: 3 },
  { packId: id(2), title: "For nine", state: "OFF", expiresAt: null, plays: 0, beats: ["g1"], version: 1 },
  { packId: id(3), title: "Rage ideas", state: "ON", expiresAt: null, plays: 1, beats: ["g3", "g5"], version: 1 },
  // Expired since the last read of the shares (D5): it is gone from the row.
  { packId: id(4), title: "Old pack", state: "ON", expiresAt: new Date(Date.now() - 1000).toISOString(), plays: 4, beats: ["g5"], version: 1 },
];

let roots: Root[] = [];
beforeEach(() => { confirm.mockClear(); window.history.replaceState(null, "", "/gallery"); });
afterEach(() => { for (const r of roots) act(() => r.unmount()); roots = []; document.body.innerHTML = ""; vi.restoreAllMocks(); window.history.replaceState(null, "", "/"); });
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const buttons = (scope: ParentNode = document) => [...scope.querySelectorAll("button")];
const byText = (text: string, scope: ParentNode = document) => buttons(scope).find((b) => b.textContent?.trim() === text);
const menuItem = (label: string) => buttons().find((b) => b.getAttribute("role") === "menuitem" && b.textContent?.trim() === label);
const press = (node: Element | undefined | null) => { expect(node).toBeTruthy(); act(() => (node as HTMLElement).click()); };
const notice = (scope: ParentNode = document) => scope.querySelector(".bg-floating-notice")?.textContent ?? "";

async function mountGallery({ packs = packsOf(), sharing = true, sharesGate }: { packs?: FakePack[]; sharing?: boolean; sharesGate?: Promise<void> } = {}) {
  installDomPolyfills();
  const catalog = createCatalogFakeCommands({ beats: fakeBeats(6) });
  const server = packsServer(catalog.fetchImpl, packs, sharesGate);
  const services = createCatalogServices({ api: createCatalogFakeApi({ n: 6 }) as never, accountId: "u1", fetchImpl: server.fetchImpl, baseUrl: () => BASE, token: () => "tok", csrf: () => "c",
    context: { authority_era: "e1", authority_epoch: "1", capabilities: sharing ? { sharing: true } : {} } });
  const host = document.createElement("div"); document.body.appendChild(host);
  const root = createRoot(host); roots.push(root);
  act(() => root.render(<div style={{ height: 800 }}><CatalogAppShell services={services} accountId="u1" context={{ authority_era: "e1", authority_epoch: "1", revision: "1" }} viewportHeightFallback={800} /></div>));
  await flush(12);
  const row = () => host.querySelector('[aria-label="Quick Packs"]');
  const page = () => host.querySelector<HTMLElement>(".bgs-pack[data-pack]");
  const openPack = async (title: string) => { press(buttons(row()!).find((b) => b.querySelector("b")?.textContent === title)); await flush(); };
  const rows = () => [...page()!.querySelectorAll(".bg-list .bg-row:not(.bgs-pack-add) b")].map((b) => b.textContent);
  return { host, services, server, catalog, row, page, openPack, rows, teardown: () => act(async () => { await services.teardown(); }) };
}

describe("the Quick Packs row", () => {
  // Pendiente 12: the Gallery shows itself once, with the row already in place (it used to arrive later and push the grid down).
  it("the startup overlay stays until the Quick Packs are known, and the row is there when it goes", async () => {
    const overlay = document.createElement("div"); overlay.id = "beatgaler-startup-loader"; document.body.appendChild(overlay);
    let open!: () => void;
    const g = await mountGallery({ sharesGate: new Promise<void>((resolve) => { open = resolve; }) });
    expect(document.getElementById("beatgaler-startup-loader")).not.toBeNull();
    expect(g.row()).toBeNull();
    open(); await flush();
    expect(document.getElementById("beatgaler-startup-loader")).toBeNull();
    expect(g.row()).not.toBeNull();
    await g.teardown();
  });

  it("a right click on a pack opens the same Pack options as the «···» of its page", async () => {
    const g = await mountGallery();
    const pack = g.row()!.querySelector("button[data-pack]")!;
    const context = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 100 });
    act(() => pack.dispatchEvent(context));
    expect(context.defaultPrevented).toBe(true);
    const labels = () => [...document.querySelectorAll('[aria-label="Pack options"] [role="menuitem"]')].map(item => item.textContent);
    const fromContext = labels();
    expect(fromContext).toEqual(["Copy link", "Edit", "Turn off link", "Delete pack"]);
    // Every entry carries its icon, as the other menus of the Gallery do.
    expect([...document.querySelectorAll('[aria-label="Pack options"] [role="menuitem"]')].every((item) => item.querySelector("svg.bg-icon"))).toBe(true);
    press(menuItem("Edit"));
    await flush();
    expect(g.page()?.querySelector('[aria-label="Pack name"]')).not.toBeNull();
    press(g.page()!.querySelector('button[aria-label="More options"]'));
    expect(labels()).toEqual(fromContext);
    await g.teardown();
  });

  it("a pack's pile shows every cover beat, a beat without artwork with its generated background, as a folder's pile does", async () => {
    const g = await mountGallery();
    const pile = (title: string) => [...g.row()!.querySelectorAll("button[data-pack]")].find((b) => b.querySelector("b")?.textContent === title)!
      .querySelectorAll(".bg-pile > img");
    await vi.waitFor(async () => { await flush(2); expect(pile("Dark pack")).toHaveLength(3); });
    // Its first beat on top (last in the pile), none left out for lacking a picture.
    expect([...pile("Dark pack")].map((img) => img.getAttribute("src"))).toEqual(["PROC-g4", "PROC-g2", "PROC-g0"].map((p) => `data:image/png;base64,${p}`));
    expect(pile("Rage ideas")).toHaveLength(2);
    await g.teardown();
  });

  it("shows the packs on and off with their notes, never an expired one, and stays on top for a search or a tag", async () => {
    const g = await mountGallery();
    const items = [...g.row()!.querySelectorAll("button[data-pack]")].map((b) => [b.querySelector("b")!.textContent, b.querySelector("small")!.textContent]);
    expect(items).toEqual([["Dark pack", "Link on · 7 days left"], ["For nine", "Link off"], ["Rage ideas", "Link on · never expires"]]);
    expect(g.row()!.querySelectorAll("small > .bg-icon").length).toBe(3); // the yellow link symbol
    // The row comes before the grid, inside the same scroller.
    expect(g.row()!.compareDocumentPosition(g.host.querySelector(".bg-catalog-track")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    press(g.host.querySelector('button[aria-label="Search beats"]'));
    const field = g.host.querySelector<HTMLInputElement>('input[aria-label="Search beats"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "beat");
    act(() => { field.dispatchEvent(new Event("input", { bubbles: true })); });
    await flush();
    expect(g.row()).not.toBeNull();
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, ""); field.dispatchEvent(new Event("input", { bubbles: true })); });
    await flush();
    press(g.host.querySelector('.bgs-tag[data-label="even"]'));
    await flush();
    expect(g.row()).not.toBeNull();
    await g.teardown();
  });

  it("without the sharing capability there is no row and no pack page, and nothing is asked", async () => {
    window.history.replaceState(null, "", `/gallery?pack=${id(1)}`);
    const g = await mountGallery({ sharing: false });
    expect(g.row()).toBeNull();
    expect(g.page()).toBeNull();
    expect(g.host.querySelector(".bg-catalog-track")).not.toBeNull();
    expect(g.server.calls).toEqual([]);
    await g.teardown();
  });
});

describe("the owner's page of a pack", () => {
  it("opens from the row at ?pack=, says the link's state, renames with If-Match and Back returns to the Gallery", async () => {
    const g = await mountGallery();
    await g.openPack("Dark pack");
    expect(new URLSearchParams(window.location.search).get("pack")).toBe(id(1));
    const page = g.page()!;
    expect(page.querySelector("h1")!.textContent).toBe("Dark pack");
    expect(page.textContent).toContain("Link on · expires in 7 days");
    expect(page.querySelector(".bgs-pack-activity")!.textContent).toBe("12 plays · 3 downloads · 1 save");
    expect(page.querySelector('aside .bg-dot[data-tone="shared"]')).not.toBeNull();
    expect(g.rows()).toEqual(["Beat 0", "Beat 2", "Beat 4"]);
    expect(g.host.querySelector(".bg-catalog-track")).toBeNull(); // the page takes the Gallery's place

    press(page.querySelector("h1 > button"));
    const input = page.querySelector<HTMLInputElement>('h1 > input[aria-label="Pack name"]')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "  Late night "); input.dispatchEvent(new Event("input", { bubbles: true })); });
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
    const [rename] = g.server.of(`/packs/${id(1)}`, "PATCH");
    expect(rename.body).toEqual({ title: "Late night" });
    expect(rename.headers).toMatchObject({ "If-Match": '"3"', "X-Catalog-Era": "e1", "X-Catalog-Epoch": "1", "X-BeatGaler-CSRF": "c" });
    expect(rename.headers["Idempotency-Key"]).toBeTruthy();
    expect(g.page()!.querySelector("h1")!.textContent).toBe("Late night");

    const back = vi.spyOn(window.history, "back").mockImplementation(() => { window.history.replaceState(null, "", "/gallery"); window.dispatchEvent(new PopStateEvent("popstate")); });
    press(g.host.querySelector('button[aria-label="Back"]'));
    await flush();
    expect(back).toHaveBeenCalledTimes(1);
    expect(g.page()).toBeNull();
    expect(g.host.querySelector(".bg-catalog-track")).not.toBeNull();
    // The row was read again after the change: the new title is there.
    expect([...g.row()!.querySelectorAll("button[data-pack]")].map((b) => b.querySelector("b")!.textContent)).toContain("Late night");
    await g.teardown();
  });

  it("a beat's line shows only the parts it has (no dangling separator, no line at all without BPM and key) and an empty cover gets the app's marker", async () => {
    const packs = packsOf();
    packs[0].meta = { g0: { bpm: "", key: "" }, g2: { bpm: "140", key: "" }, g4: { bpm: "", key: "D minor" } };
    const g = await mountGallery({ packs });
    await g.openPack("Dark pack");
    const rows = [...g.page()!.querySelectorAll(".bg-list .bg-row:not(.bgs-pack-add)")];
    expect(rows.map((row) => row.querySelector("small")?.textContent ?? null)).toEqual([null, "140 BPM", "Dm"]);
    expect(rows.map((row) => row.querySelector("img")?.getAttribute("src"))).toEqual(["data:image/png;base64,PROC-g0", "data:image/png;base64,PROC-g2", "data:image/png;base64,PROC-g4"]);
    await g.teardown();
  });

  it("takes a beat out with its X while more than two are left; with two (or an older pack of one) there is no X", async () => {
    const packs = packsOf();
    const g = await mountGallery({ packs });
    await g.openPack("Dark pack");
    press(g.page()!.querySelectorAll(".bg-row-remove")[1]);
    await flush();
    expect(g.server.of(`/packs/${id(1)}/beats/remove`)).toMatchObject([{ method: "POST", body: { remove: ["g2"] }, headers: { "If-Match": '"3"' } }]);
    expect(g.rows()).toEqual(["Beat 0", "Beat 4"]);
    expect(g.page()!.querySelector(".bg-row-remove")).toBeNull();
    press(g.host.querySelector('button[aria-label="Back"]'));
    await flush();

    await g.openPack("For nine");
    expect(g.rows()).toEqual(["Beat 1"]);
    expect(g.page()!.querySelector(".bg-row-remove")).toBeNull();
    await g.teardown();
  });

  it("«···» turns the link off and on again, and deletes the pack only after the confirmation", async () => {
    const g = await mountGallery();
    await g.openPack("Rage ideas");
    press(g.page()!.querySelector('button[aria-label="More options"]'));
    press(menuItem("Turn off link"));
    await flush();
    expect(g.server.of(`/packs/${id(3)}`, "PATCH").map((call) => [call.body, call.headers["If-Match"]])).toEqual([[{ linkOn: false }, '"1"']]);
    expect(g.page()!.textContent).toContain("Link off · never expires");
    expect(g.page()!.querySelector(".bgs-pack-activity")!.textContent).toBe("1 play"); // no downloads or saves counted yet
    expect(g.page()!.querySelector('aside .bg-dot[data-tone="shared"]')).toBeNull();
    press(g.page()!.querySelector('button[aria-label="More options"]'));
    press(menuItem("Turn on link"));
    await flush();
    expect(g.server.of(`/packs/${id(3)}`, "PATCH").map((call) => [call.body, call.headers["If-Match"]])[1]).toEqual([{ linkOn: true }, '"2"']);
    expect(g.page()!.textContent).toContain("Link on · never expires");

    confirm.mockResolvedValueOnce(false);
    press(g.page()!.querySelector('button[aria-label="More options"]'));
    press(menuItem("Delete pack"));
    await flush();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(g.server.of(`/packs/${id(3)}/delete`)).toEqual([]);
    expect(g.page()).not.toBeNull();

    press(g.page()!.querySelector('button[aria-label="More options"]'));
    press(menuItem("Delete pack"));
    await flush();
    expect(g.server.of(`/packs/${id(3)}/delete`)).toMatchObject([{ method: "POST", body: {}, headers: { "If-Match": '"3"' } }]);
    expect(g.page()).toBeNull();
    expect(notice()).toContain("Quick Pack deleted");
    expect([...g.row()!.querySelectorAll("button[data-pack]")].map((b) => b.querySelector("b")!.textContent)).toEqual(["Dark pack", "For nine"]);
    await g.teardown();
  });

  it("the pack opens from Gallery and Copy link copies it without a visitor button", async () => {
    const g = await mountGallery();
    const clipboard = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText: clipboard }, configurable: true });
    await g.openPack("Dark pack");
    expect(byText("View as visitor", g.host)).toBeUndefined();
    press(g.page()!.querySelector('button[aria-label="Copy link"]'));
    await flush(2);
    expect(clipboard).toHaveBeenCalledWith(`${window.location.origin}/p/TOKEN-1`);
    expect(notice()).toContain("Link copied");
    await g.teardown();
  });

  it("Add beats: the Gallery in Select with «Add to <title>» in the dock; the chosen beats go in with If-Match and the page comes back", async () => {
    const g = await mountGallery();
    await g.openPack("For nine");
    press(g.page()!.querySelector(".bgs-pack-add"));
    await flush();
    expect(g.page()).toBeNull();
    expect(g.row()).toBeNull();
    const dock = () => g.host.querySelector('[role="toolbar"][aria-label="Selection"]')!;
    expect(buttons(dock()).map((b) => b.textContent?.trim())).toEqual(["Add to For nine", "Done"]);
    expect(byText("Add to For nine", dock())!.disabled).toBe(true);
    const { filters, sort } = g.services.store.getSnapshot();
    for (const beatId of ["g3", "g5"]) {
      await act(async () => { await g.services.interaction.toggle(beatId, { shiftKey: false, ordinal: Number(beatId.slice(1)), query: { filters, sort, revision: g.catalog.revision() } }); });
      await flush(4);
    }
    press(byText("Add to For nine", dock()));
    await flush();
    expect(g.server.of(`/packs/${id(2)}/beats`)).toMatchObject([{ method: "POST", body: { add: ["g3", "g5"] }, headers: { "If-Match": '"1"' } }]);
    expect(notice()).toContain("Added to For nine");
    expect(g.rows()).toEqual(["Beat 1", "Beat 3", "Beat 5"]);

    // Done without adding: back to the page, nothing sent.
    press(g.page()!.querySelector(".bgs-pack-add"));
    press(byText("Done", dock()));
    await flush();
    expect(g.page()).not.toBeNull();
    expect(g.server.of(`/packs/${id(2)}/beats`).length).toBe(1);
    await g.teardown();
  });

  it("survives a reload: ?pack= opens the page; Back replaces the address; an expired or unknown pack goes back to the Gallery", async () => {
    window.history.replaceState(null, "", `/gallery?pack=${id(3)}`);
    const g = await mountGallery();
    expect(g.page()!.querySelector("h1")!.textContent).toBe("Rage ideas");
    const back = vi.spyOn(window.history, "back");
    press(g.host.querySelector('button[aria-label="Back"]'));
    await flush();
    expect(back).not.toHaveBeenCalled();
    expect(window.location.search).toBe("");
    expect(g.page()).toBeNull();
    await g.teardown();

    for (const [pack, text] of [[id(4), "This Quick Pack has expired."], [id(9), "This Quick Pack no longer exists."]]) {
      window.history.replaceState(null, "", `/gallery?pack=${pack}`);
      const again = await mountGallery();
      expect(again.page()).toBeNull();
      expect(window.location.search).toBe("");
      expect(notice(again.host)).toContain(text);
      await again.teardown();
    }
  });
});

describe("the Quick Pack object (fixes over W4a)", () => {
  it("Open page opens the owner's page; a link that never expires says so", async () => {
    const g = await mountGallery({ packs: [] });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const { filters, sort } = g.services.store.getSnapshot();
    for (const beatId of ["g2", "g4"]) {
      await act(async () => { await g.services.interaction.toggle(beatId, { shiftKey: false, ordinal: Number(beatId.slice(1)), query: { filters, sort, revision: g.catalog.revision() } }); });
      await flush(4);
    }
    press(byText("Quick Pack", g.host.querySelector('[role="toolbar"][aria-label="Selection"]')!));
    const form = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Quick Pack"]')!;
    press(byText("Never", form));
    press(byText("Create link", form));
    await flush();
    expect(g.server.of("/packs")).toMatchObject([{ method: "POST", body: { beatIds: ["g2", "g4"], expires: "never" } }]);
    const done = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Quick Pack"]')!;
    expect(done.textContent).toContain("Link ready · never expires.");
    press(byText("Open page", done));
    await flush();
    expect(open).not.toHaveBeenCalled();
    expect(new URLSearchParams(window.location.search).get("pack")).toBe(id(5));
    expect(document.querySelector('[role="dialog"][aria-label="Quick Pack"]')).toBeNull();
    expect(g.page()!.querySelector("h1")!.textContent).toBe("Quick Pack");
    await g.teardown();
  });
});

describe("holding a beat and dropping it on a Quick Pack", () => {
  it("adds it at the end of that pack with its version, marks the pack while over it and never plays the beat", async () => {
    const g = await mountGallery();
    const pack = g.row()!.querySelector(`button[data-pack="${id(3)}"]`)!;
    const result = dragBeat(g.host.querySelector('[data-beat-card-id="g1"] .bg-card-cover')!, pack.querySelector(".bg-pile"));
    expect(result).toEqual({ lifted: true, marked: true });
    await flush();
    expect(g.server.of(`/packs/${id(3)}/beats`)).toMatchObject([{ method: "POST", body: { add: ["g1"] }, headers: { "If-Match": '"1"' } }]);
    expect(notice()).toContain("Added to Rage ideas");
    // The click that ended the drag did not play it.
    expect(g.host.querySelector('[data-playing="true"]')).toBeNull();
    expect(document.querySelector(".bg-beat-ghost")).toBeNull();
    expect(g.host.querySelector("[data-lifted], [data-drop-over]")).toBeNull();
    await g.teardown();
  });

  it("let go over nothing, or pressed on the card's «···», nothing is asked", async () => {
    const g = await mountGallery();
    dragBeat(g.host.querySelector('[data-beat-card-id="g1"] .bg-card-cover')!, g.host.querySelector('[data-beat-card-id="g2"]'));
    expect(dragBeat(g.host.querySelector('[data-beat-card-id="g1"] .bg-card-more')!, g.row()!.querySelector("button[data-pack]")).lifted).toBe(false);
    await flush();
    expect(g.server.calls.filter((call) => call.method === "POST")).toEqual([]);
    await g.teardown();
  });

  it("a search keeps the Quick Packs on top, so a beat found can be dropped on one", async () => {
    const g = await mountGallery();
    press(g.host.querySelector('button[aria-label="Search beats"]'));
    const search = g.host.querySelector<HTMLInputElement>('input[aria-label="Search beats"]')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "Beat 1"); search.dispatchEvent(new Event("input", { bubbles: true })); });
    await vi.waitFor(async () => { await flush(2); expect(g.services.store.getSnapshot().filters.q.toLowerCase()).toBe("beat 1"); });
    expect(g.row()).not.toBeNull();
    dragBeat(g.host.querySelector('[data-beat-card-id="g1"] .bg-card-cover')!, g.row()!.querySelector(`button[data-pack="${id(3)}"]`));
    await flush();
    expect(g.server.of(`/packs/${id(3)}/beats`)).toMatchObject([{ body: { add: ["g1"] } }]);
    await g.teardown();
  });
});
