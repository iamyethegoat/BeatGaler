// @vitest-environment jsdom
// Ola 6 · «Edit» (owner's decisions of 2026-12-18/19): the entry and the window are called «Edit»; the version history lives inside Edit
// as one row under the cover that opens its own window, for the owner of the beat only and only where Galer Cloud announces it; and conflict B: when someone else saved
// first, a window of its own lists my unsaved changes with «See current version» and «Save mine», for the owner's own edit and for a
// collaborator's edit through a grant. The Gallery runs on the catalog's doubles; history and Cowork routes on tests/helpers/ola6FakeServer.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Drawer from "../../src/components/Drawer";
import { createCatalogServices, type CatalogServices } from "../../src/features/library/catalog/catalogLibraryProvider";
import { CatalogAppShell } from "../../src/features/library/catalog/CatalogAppShell";
import { createCatalogCoworkApi } from "../../src/features/library/catalog/catalogCoworkApi";
import { createCoworkBeatEdit } from "../../src/features/library/catalog/coworkBeatEdit";
import type { MediaGrant } from "../../src/features/library/catalog/catalogMediaClient";
import type { Beat } from "../../src/types";
import { createCatalogFakeApi } from "../helpers/catalogFakeApi";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";
import { installDomPolyfills } from "../helpers/shellDomPolyfills";
import { grantId, historyId, ola6Server, type FakeOwnBeat } from "../helpers/ola6FakeServer";
import { userAvatar } from "../../src/features/social/userAvatar";
import type { MyProfileApi } from "../../src/features/profile/myProfileApi";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const BASE = () => "https://cloud.invalid/api";
const LIB = { era: "era-fake", epoch: "1" };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let roots: Root[] = [];
let teardown: (() => Promise<void>) | null = null;
beforeEach(() => {
  installDomPolyfills();
  // Today is Saturday 19 Dec 2026, 10:00 local time: the history's dates read «Yesterday», «Dec 14».
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 19, 10, 0));
  vi.stubGlobal("fetch", vi.fn(async () => json(503, {}))); // nothing reaches a real service
  window.history.replaceState(null, "", "/gallery");
});
afterEach(async () => {
  for (const r of roots) act(() => r.unmount());
  roots = [];
  await teardown?.(); teardown = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers();
});
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
function mount(node: React.ReactNode) { const el = document.createElement("div"); document.body.appendChild(el); const root = createRoot(el); roots.push(root); act(() => root.render(node)); return el; }
const buttons = (scope: ParentNode = document) => [...scope.querySelectorAll("button")];
const byText = (text: string, scope: ParentNode = document) => buttons(scope).find((b) => b.textContent?.trim() === text);
const byLabel = (label: string, scope: ParentNode = document) => scope.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const press = async (node: Element | null | undefined) => { expect(node).toBeTruthy(); await act(async () => { (node as HTMLElement).click(); }); await flush(); };
const dialog = (label: string) => document.querySelector<HTMLElement>(`[role="dialog"][aria-label="${label}"]`);
const appDialog = () => document.querySelector<HTMLElement>("[data-beatgaler-dialog]");
/** The history's row in Edit, and the window it opens. */
const history = () => document.querySelector<HTMLElement>('section[aria-label="Version history"]');
const historyWindow = () => dialog("Version history");
const openHistory = async () => { await press(history()!.querySelector("button")); expect(historyWindow()).not.toBeNull(); return historyWindow()!; };
const rows = (scope: ParentNode) => [...scope.querySelectorAll<HTMLElement>(".bg-row")].map((r) => [r.querySelector("b")?.textContent, r.querySelector("small")?.textContent ?? null]);
const rowOf = (title: string, scope: ParentNode = document) => [...scope.querySelectorAll<HTMLElement>(".bg-row")].find((r) => r.querySelector("b")?.textContent === title);
function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  act(() => { input.dispatchEvent(new Event("input", { bubbles: true })); });
}
const bpmInput = () => document.querySelector<HTMLInputElement>('[data-beat-object] input[inputmode="decimal"]')!;
const nameInput = () => document.querySelector<HTMLInputElement>('input[aria-label="Beat name"]')!;
/** The catalog's beats with keys already as Edit writes them (no normalisation counted as a change). */
const beatsOf = () => fakeBeats(4).map((b) => ({ ...b, key: "cm" }));
const local = (y: number, m: number, d: number, h: number, min: number) => new Date(y, m, d, h, min).toISOString();

/** Beat 1 (g1) of the catalog doubles, with two earlier states: mine from yesterday and a friend's from Dec 14 (the first). */
function beatOneHistory(states = true): FakeOwnBeat {
  const files = (mp3: string, project?: string) => [{ slotKey: "MASTER", role: "MASTER", filename: mp3 }, ...(project ? [{ slotKey: "PROJECT", role: "PROJECT", filename: project }] : [])];
  return { beatId: "g1", version: 3, metadata: { name: "Beat 1", bpm: "101", key: "cm", tags: ["odd", "t1"] }, files: files("beat1_v3.mp3", "beat1_v3.flp"), history: states ? [
    { historyId: historyId(2), version: 2, actor: "u1", archivedAt: local(2026, 11, 18, 21, 40), changed: { fields: ["bpm", "tags"], slots: [] },
      metadata: { name: "Beat 1", bpm: "80", key: "Ab", tags: ["ambient"] }, files: files("beat1_v2.mp3", "beat1_v2.flp") },
    { historyId: historyId(1), version: 1, actor: "u-mika", archivedAt: local(2026, 11, 14, 18, 15), changed: { fields: [], slots: ["ARTWORK", "MASTER"] },
      metadata: { name: "Beat 1", bpm: "80", key: "Ab", tags: [] }, files: files("beat1.mp3") },
  ] : [] };
}

/** The signed-in Gallery of u1 (beats g0…g3), with `capabilities.history` or without it. */
async function mountGallery({ capability = true, states = true, currentActor = undefined as string | undefined, handle = undefined as string | undefined } = {}) {
  const catalog = createCatalogFakeCommands({ beats: beatsOf() });
  const patches: Array<{ expectedVersion: string; patch: Record<string, unknown> }> = [];
  let otherSavesFirst = false;
  const catalogFetch: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (init?.method === "PATCH" && path.endsWith("/beats/g1")) {
      const body = JSON.parse(String(init.body));
      patches.push(body);
      // Someone else saves Beat 1 a moment before this save arrives.
      if (otherSavesFirst) { otherSavesFirst = false; catalog.externalEdit("g1", { name: "Edited elsewhere" }); }
    }
    return catalog.fetchImpl(input, init);
  };
  const ola6 = ola6Server(catalogFetch, { viewerId: "u1", libraries: { u1: LIB }, beats: [{ ...beatOneHistory(states), currentActor }] });
  const api = createCatalogFakeApi({ n: 4, generate: (i) => ({ ...beatsOf()[i], version: "1", manualRank: i * 1000 }) as never });
  const real = createCatalogServices({ api: api as never, accountId: "u1", fetchImpl: ola6.fetchImpl, baseUrl: BASE, token: () => "tok", csrf: () => "c",
    context: { authority_era: LIB.era, authority_epoch: LIB.epoch, capabilities: capability ? { history: true } : {} } });
  // An earlier version's file is read with the grant Galer Cloud gives for it (the doubles' grant has no key, so the bytes are stood in).
  const acquireGranted = vi.fn(async (grant: MediaGrant, signal: AbortSignal) => { await grant(signal); return { url: "blob:earlier", cacheKey: "k", bytes: 3, release: vi.fn() }; });
  const grantedFile = vi.fn(async (grant: MediaGrant, signal: AbortSignal) => { await grant(signal); return { blob: new Blob(["mp3"]), mime: "audio/mpeg" }; });
  const profile = handle ? { getMine: async () => ({ profile: null, suggestion: handle }) } as unknown as MyProfileApi : real.profile;
  const services: CatalogServices = { ...real, profile, media: { ...real.media, acquireGranted, grantedFile } };
  const el = mount(<div style={{ height: 800 }}><CatalogAppShell services={services} accountId="u1" context={{ authority_era: LIB.era, authority_epoch: LIB.epoch, revision: "1" }} viewportHeightFallback={800} /></div>);
  teardown = () => act(async () => { await real.teardown(); });
  await flush(10);
  const menu = async (id: string) => {
    await press(el.querySelector(`[data-beat-card-id="${id}"] .bg-card-more`));
    return [...document.querySelectorAll<HTMLElement>('.bg-card-menu [role="menuitem"]')];
  };
  const openEdit = async (id: string) => { await press((await menu(id)).find((item) => item.textContent === "Edit")); await flush(); };
  return { el, catalog, ola6, patches, acquireGranted, grantedFile, menu, openEdit, armConflict: () => { otherSavesFirst = true; } };
}

describe("«Edit»", () => {
  it("is the entry of the beat's menu and of the selection, with no «Edit metadata» anywhere", async () => {
    const g = await mountGallery();
    const items = (await g.menu("g1")).map((item) => item.textContent);
    expect(items).toContain("Edit");
    expect(items.some((label) => /metadata/i.test(label ?? ""))).toBe(false);
    await g.openEdit("g1");
    expect(document.querySelector('[data-beat-object="g1"][data-mode="edit"]')).not.toBeNull();
    expect(document.body.textContent).not.toMatch(/Edit metadata/);
  });
});

describe("version history inside Edit", () => {
  it("is one row under the cover, in Edit's left column: last change and how many versions, none of the versions themselves", async () => {
    const g = await mountGallery();
    await g.openEdit("g1");
    const section = history()!;
    expect(section).not.toBeNull();
    const [left, right] = [...document.querySelector('[data-beat-object="g1"]')!.children];
    expect(left.contains(section)).toBe(true);
    expect(right.contains(section)).toBe(false);
    expect(left.querySelector(".bgo-beat-cover")!.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(left.querySelector(".bgo-acts")!.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy(); // under the cover's buttons
    expect(section.querySelector("button")!.textContent).toBe("Version history · 3 versionsLast change Yesterday, 9:40 PM›");
    // Edit holds no version row, however many there are: they're in the window.
    expect(rowOf("Yesterday, 9:40 PM")).toBeUndefined();
    expect(historyWindow()).toBeNull();
    expect(g.ola6.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("opens its own window over Edit: the current version on top, then each earlier state with when, who and what changed", async () => {
    const g = await mountGallery();
    await g.openEdit("g1");
    const window = await openHistory();
    expect(rows(window)).toEqual([
      ["Beat 1", "101 BPM · cm"],
      ["Beat 1", "101 BPM · cm · BPM and tags changed"],
      ["Yesterday, 9:40 PM", "You · New MP3 and cover"],
      ["Dec 14, 6:15 PM", "First version"],
    ]);
    expect(window.textContent).toContain("3 versions");
    expect(rowOf("Beat 1", window.querySelectorAll(".bg-list")[1])!.textContent).toContain("Current");
    // Edit stays open under it; closing the window comes back to Edit.
    expect(document.querySelector('[data-beat-object="g1"][data-mode="edit"]')).not.toBeNull();
    await press(byLabel("Close", window));
    expect(historyWindow()).toBeNull();
    expect(document.querySelector('[data-beat-object="g1"][data-mode="edit"]')).not.toBeNull();
    expect(g.ola6.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("Escape closes the window and leaves Edit open", async () => {
    await (await mountGallery()).openEdit("g1");
    await openHistory();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await flush();
    expect(historyWindow()).toBeNull();
    expect(document.querySelector('[data-beat-object="g1"][data-mode="edit"]')).not.toBeNull();
  });

  it("the current version says who made it, and my rows wear my own initial, not a generic one", async () => {
    const g = await mountGallery({ currentActor: "u1", handle: "purp1234" });
    await g.openEdit("g1");
    expect(history()!.textContent).toContain("Last change Yesterday, 9:40 PM · You");
    const window = await openHistory();
    const list = window.querySelectorAll(".bg-list")[1];
    expect(rows(list)[0]).toEqual(["Beat 1", "You · 101 BPM · cm · BPM and tags changed"]);
    const mine = userAvatar({ userId: "u1", handle: "purp1234", displayName: "purp1234" });
    expect(rowOf("Beat 1", list)!.querySelector("img")?.getAttribute("src")).toBe(mine);
    expect(rowOf("Yesterday, 9:40 PM", list)!.querySelector("img")?.getAttribute("src")).toBe(mine);
    expect(mine).not.toBe(userAvatar({ userId: "u1", handle: "You", displayName: "You" }));
  });

  it("plays an earlier state apart from the Playbar: its own grant, no queue, the beat untouched", async () => {
    const g = await mountGallery();
    await g.openEdit("g1");
    await openHistory();
    await press(byLabel("Listen to the Yesterday, 9:40 PM version"));
    expect(g.acquireGranted).toHaveBeenCalledOnce();
    expect(g.ola6.calls.at(-1)).toMatchObject({ method: "POST", path: `/beats/g1/history/${historyId(2)}/files/MASTER/access` });
    expect(byLabel("Pause the Yesterday, 9:40 PM version")).not.toBeNull();
    expect(historyWindow()!.textContent).toContain("You're listening to an earlier version. Beat 1 itself hasn't changed.");
    expect(document.querySelector(".bg-playbar")).toBeNull();
    await press(byLabel("Pause the Yesterday, 9:40 PM version"));
    expect(byLabel("Listen to the Yesterday, 9:40 PM version")).not.toBeNull();
    expect((await g.acquireGranted.mock.results[0].value).release).toHaveBeenCalledOnce();
  });

  it("closing the window stops an earlier version that is playing", async () => {
    const g = await mountGallery();
    await g.openEdit("g1");
    await openHistory();
    await press(byLabel("Listen to the Yesterday, 9:40 PM version"));
    await press(byLabel("Close", historyWindow()!));
    expect((await g.acquireGranted.mock.results[0].value).release).toHaveBeenCalledOnce();
  });

  it("a row opens in place that state's data and files, each one downloadable with its own grant", async () => {
    const g = await mountGallery();
    await g.openEdit("g1");
    const window = await openHistory();
    await press(rowOf("Yesterday, 9:40 PM", window));
    expect(window.textContent).toContain("80 BPM · Ab · ambient");
    expect(window.textContent).toContain("beat1_v2.mp3");
    expect(window.textContent).toContain("beat1_v2.flp");
    // In place: the details sit right under their row, before the next one.
    const opened = window.querySelector(".bgo-history-open")!;
    expect(rowOf("Yesterday, 9:40 PM", window)!.compareDocumentPosition(opened) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(opened.compareDocumentPosition(rowOf("Dec 14, 6:15 PM", window)!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const saved: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { saved.push(this.download); });
    await press(byLabel("Download this Project"));
    expect(g.grantedFile).toHaveBeenCalledOnce();
    expect(g.ola6.calls.at(-1)).toMatchObject({ method: "POST", path: `/beats/g1/history/${historyId(2)}/files/PROJECT/access` });
    expect(saved).toEqual(["beat1_v2.flp"]);
    expect(byText("Restore this version", window)).toBeTruthy();
  });

  it("restores after a confirmation that says what changes, that links play it and that the current version stays", async () => {
    const g = await mountGallery();
    await g.openEdit("g1");
    await press(rowOf("Yesterday, 9:40 PM", await openHistory()));
    await press(byText("Restore this version"));
    const confirm = dialog("Restore this version?")!;
    expect(confirm).not.toBeNull();
    expect(confirm.textContent).toContain("Beat 1 goes back to that version: its name, BPM, key, tags, rating and colours, and the files and cover it had.");
    expect(confirm.textContent).toContain("Your links and your profile will play this version.");
    expect(confirm.textContent).toContain("The current version stays in the history, so you can come back to it.");
    // Escape answers the confirmation, not the window under it.
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await flush();
    expect(dialog("Restore this version?")).toBeNull();
    expect(historyWindow()).not.toBeNull();
    expect(g.ola6.calls.some((c) => c.path.endsWith("/restore"))).toBe(false);

    await press(byText("Restore this version"));
    await press(byText("Cancel", dialog("Restore this version?")!));
    expect(dialog("Restore this version?")).toBeNull();
    expect(g.ola6.calls.some((c) => c.path.endsWith("/restore"))).toBe(false);

    await press(byText("Restore this version"));
    await press(byText("Restore", dialog("Restore this version?")!));
    const restore = g.ola6.calls.filter((c) => c.path.endsWith("/restore"));
    expect(restore).toHaveLength(1);
    expect(restore[0]).toMatchObject({ method: "POST", path: `/beats/g1/history/${historyId(2)}/restore`, headers: { "if-match": '"3"', "x-catalog-era": LIB.era } });
    expect(restore[0].headers["idempotency-key"]).toBeTruthy();
    expect(g.ola6.state.beats[0]).toMatchObject({ version: 4, metadata: { bpm: "80" } });
    // Edit and the window close on the restored beat, and say where the replaced version went.
    expect(document.querySelector("[data-beat-object]")).toBeNull();
    expect(historyWindow()).toBeNull();
    expect(document.body.textContent).toContain("Restored. The version it replaced is in the history.");
  });

  it("with unsaved changes in Edit, restoring first warns that they'll be lost", async () => {
    const g = await mountGallery();
    await g.openEdit("g1");
    type(bpmInput(), "140");
    await press(rowOf("Yesterday, 9:40 PM", await openHistory()));
    await press(byText("Restore this version"));
    expect(appDialog()!.textContent).toContain("Discard your changes?");
    expect(appDialog()!.textContent).toContain("Edit has changes you haven't saved. Restoring an earlier version discards them.");
    await press(byText("Cancel", appDialog()!));
    expect(dialog("Restore this version?")).toBeNull();
    expect(bpmInput().value).toBe("140");

    await press(byText("Restore this version"));
    await press(byText("Discard and continue", appDialog()!));
    expect(dialog("Restore this version?")).not.toBeNull();
    expect(g.ola6.calls.some((c) => c.path.endsWith("/restore"))).toBe(false);
  });

  it("says when earlier versions will appear while there are none, in the row and in the window", async () => {
    await (await mountGallery({ states: false })).openEdit("g1");
    expect(history()!.querySelector("button")!.textContent).toBe("Version historyNo earlier versions yet›");
    const window = await openHistory();
    expect(window.textContent).toContain("No earlier versions yet");
    expect(window.textContent).toContain("They'll appear here when something changes: a file, the cover, the name, BPM, key or tags.");
    expect(window.textContent).toContain("1 version");
    expect(window.textContent).not.toContain("1 versions");
  });

  it("is not there at all when the server doesn't announce it", async () => {
    const g = await mountGallery({ capability: false });
    await g.openEdit("g1");
    expect(document.querySelector('[data-beat-object="g1"][data-mode="edit"]')).not.toBeNull();
    expect(history()).toBeNull();
    expect(document.body.textContent).not.toContain("Version history");
    expect(g.ola6.calls).toEqual([]);
  });

  it("is the owner's alone: a collaborator editing a shared beat never sees it", async () => {
    const c = await mountCollaborator();
    expect(document.querySelector("[data-beat-object]")).not.toBeNull();
    expect(history()).toBeNull();
    expect(document.body.textContent).not.toContain("Version history");
    expect(c.server.calls.some((call) => call.path.includes("/history"))).toBe(false);
  });
});

describe("Edit's layout (owner's choice «1a», 19-dic)", () => {
  const facts = () => [...document.querySelectorAll<HTMLElement>("[data-beat-object] .bgo-facts > *")].map((f) => f.querySelector("small")?.textContent);
  it("BPM, Key and Price share one line; no BPM range, key hint or «Files stay pending» note", async () => {
    await (await mountGallery()).openEdit("g1");
    expect(facts()).toEqual(["BPM", "Key", "Price"]);
    const text = document.querySelector("[data-beat-object]")!.textContent;
    expect(text).not.toContain("60–300");
    expect(text).not.toMatch(/Major:|Minor:/);
    expect(text).not.toMatch(/Files stay pending|Nothing is uploaded/);
  });

  it("each file is its kind, then what it is, then Replace or Add at the end of the line", async () => {
    await (await mountGallery()).openEdit("g1");
    const files = [...document.querySelectorAll<HTMLElement>("[data-beat-object] .bgo-files .bg-row")];
    expect(files.map((r) => [...r.children].map((c) => c.textContent))).toEqual([
      ["MP3Master audio", "Replace"], ["WAVNot added", "Add"], ["ProjectNot added", "Add"]]);
    expect(files.map((r) => [...r.querySelector(".bg-row-text")!.children].map((c) => c.tagName))).toEqual([["B", "SMALL"], ["B", "SMALL"], ["B", "SMALL"]]);
  });

  it("an invalid BPM is said under its own field and blocks the save; nothing is sent", async () => {
    const g = await mountGallery();
    await g.openEdit("g1");
    type(bpmInput(), "999");
    const bpm = bpmInput().closest("label")!;
    expect(bpm.querySelector('.bgo-hint[data-tone="error"]')?.textContent).toBe("BPM must be between 60 and 300.");
    expect(bpmInput().getAttribute("aria-invalid")).toBe("true");
    expect(byText("Save changes")!.disabled).toBe(true);
    await press(byText("Save changes"));
    expect(g.patches).toEqual([]);
    type(bpmInput(), "120");
    expect(bpm.querySelector(".bgo-hint")).toBeNull();
    expect(byText("Save changes")!.disabled).toBe(false);
  });

  it("a tag's label sits in its own box, with its × or + after it, on the right", async () => {
    await (await mountGallery()).openEdit("g1");
    const chosen = [...document.querySelectorAll<HTMLElement>(".bgo-tags-box .bg-chip")];
    const ideas = [...document.querySelectorAll<HTMLElement>(".bgo-tags-ideas .bg-chip")];
    expect(chosen.length).toBeGreaterThan(0);
    expect(ideas.length).toBeGreaterThan(0);
    for (const chip of [...chosen, ...ideas]) expect([...chip.children].map((c) => c.tagName.toLowerCase())).toEqual(["span", "svg"]);
    expect(chosen.map((c) => c.firstElementChild!.textContent)).toEqual(["odd", "t1"]);
  });

  it("a collaborator's Edit has the same line without Price, and no stars", async () => {
    await mountCollaborator();
    expect(facts()).toEqual(["BPM", "Key"]);
    expect(document.querySelector("[data-beat-object] .bgo-stars")).toBeNull();
  });
});

describe("conflict B on the owner's own beat", () => {
  async function conflicted() {
    const g = await mountGallery();
    await g.openEdit("g1");
    g.armConflict();
    type(bpmInput(), "140");
    await press(byText("Save changes"));
    await flush();
    return g;
  }

  it("opens a window of its own that lists my unsaved changes; nothing is sent again by itself", async () => {
    const g = await conflicted();
    const window = dialog("Someone saved first")!;
    expect(window).not.toBeNull();
    expect(window.textContent).toContain("Beat 1 changed while you were editing. Your changes are not saved yet, and nothing is lost.");
    expect(rows(window)).toEqual([["BPM", "101 → 140"]]);
    expect(window.textContent).toContain("Their version stays in the history.");
    expect(g.patches).toHaveLength(1);
    expect(document.querySelector('[data-beat-object="g1"]')).not.toBeNull();
    expect(bpmInput().value).toBe("140");
  });

  it("«See current version» shows the beat as it is now and keeps nothing of mine", async () => {
    const g = await conflicted();
    await press(byText("See current version"));
    expect(dialog("Someone saved first")).toBeNull();
    expect(nameInput().value).toBe("Edited elsewhere");
    expect(bpmInput().value).toBe("101");
    expect(g.patches).toHaveLength(1);
  });

  it("«Save mine» sends my changes on top of the current version, matching its new version", async () => {
    const g = await conflicted();
    await press(byText("Save mine"));
    await flush();
    expect(g.patches).toEqual([
      { expectedVersion: "1", patch: { bpm: "140" } },
      { expectedVersion: "2", patch: { bpm: "140" } },
    ]);
    expect(dialog("Someone saved first")).toBeNull();
    expect(document.querySelector("[data-beat-object]")).toBeNull();
  });
});

/** Drawer on the owner's beat «b-haze» through an active grant, as whoever opens Edit for shared beats mounts it. */
async function mountCollaborator() {
  const G = grantId(1);
  const server = ola6Server(undefined, { viewerId: "u-me", libraries: { "u-owner": LIB },
    grants: [{ grantId: G, ownerId: "u-owner", guestId: "u-me", state: "ACTIVE", version: 2, target: "BEAT", targetId: "b-haze", name: "Haze", beatIds: ["b-haze"] }],
    ownerBeats: [{ ownerId: "u-owner", beatId: "b-haze", version: 7, metadata: { name: "Haze", bpm: "84", key: "A", tags: ["ambient"], rating: 4 }, slots: [{ slotKey: "MASTER", role: "MASTER", filename: "haze.mp3" }] }] });
  const cowork = createCatalogCoworkApi({ fetchImpl: server.fetchImpl, baseUrl: BASE, token: () => "tok", csrf: () => "c", headers: () => ({ era: "era-me", epoch: "4" }) });
  const read = await cowork.getBeat(G, "b-haze");
  const beat = { ...fakeBeats(1)[0], id: "b-haze", name: "Haze", bpm: "84", key: "A", tags: ["ambient"], rating: 4, folder_path: "", mp3_path: "", playback_path: "", image_base64: null } as unknown as Beat;
  const edit = createCoworkBeatEdit({ cowork, read, historyKept: true });
  const onClose = vi.fn();
  mount(<Drawer beat={beat} mode="edit" rateable={false} onClose={onClose} onReleaseAudio={() => {}} mutationAllowed onWebSave={edit.onWebSave} conflict={edit.conflict} expectedVersion={edit.expectedVersion} />);
  await flush();
  /** The owner saves first: Haze's name changes and its version moves on. */
  const ownerSaves = () => { const b = server.state.ownerBeats[0]; b.metadata.name = "Haze (owner)"; b.version++; };
  const patches = () => server.calls.filter((c) => c.method === "PATCH");
  return { server, onClose, ownerSaves, patches };
}

describe("conflict B on a collaborator's edit through a grant", () => {
  async function conflicted() {
    const c = await mountCollaborator();
    c.ownerSaves();
    type(bpmInput(), "90");
    await press(byText("Save changes"));
    await flush();
    return c;
  }

  it("the same window, with my changes; the refused save is not repeated", async () => {
    const c = await conflicted();
    const window = dialog("Someone saved first")!;
    expect(window).not.toBeNull();
    expect(rows(window)).toEqual([["BPM", "84 → 90"]]);
    expect(c.patches()).toHaveLength(1);
    expect(c.patches()[0].headers).toMatchObject({ "if-match": '"7"', "x-catalog-era": LIB.era, "x-catalog-epoch": LIB.epoch });
  });

  it("«See current version» reads the owner's beat again and keeps nothing of mine", async () => {
    const c = await conflicted();
    await press(byText("See current version"));
    expect(dialog("Someone saved first")).toBeNull();
    expect(nameInput().value).toBe("Haze (owner)");
    expect(bpmInput().value).toBe("84");
    expect(c.patches()).toHaveLength(1);
    expect(c.onClose).not.toHaveBeenCalled();
  });

  it("«Save mine» patches the current version with my change only (never the owner's rating)", async () => {
    const c = await conflicted();
    await press(byText("Save mine"));
    await flush();
    const [first, second] = c.patches();
    expect(first.body).toMatchObject({ grantVersion: "2", patch: { bpm: "90" } });
    expect(second.headers["if-match"]).toBe('"8"');
    expect(second.headers["idempotency-key"]).not.toBe(first.headers["idempotency-key"]);
    expect(second.body).toEqual({ grantVersion: "2", patch: { bpm: "90" } });
    expect(c.server.state.ownerBeats[0]).toMatchObject({ version: 9, metadata: { name: "Haze (owner)", bpm: "90", rating: 4 } });
    expect(c.onClose).toHaveBeenCalledOnce();
  });
});
