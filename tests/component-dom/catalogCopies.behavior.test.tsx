// @vitest-environment jsdom
// Ola 5 · W5 — saved copies in the Web: the client of POST /catalog/v1/copies against the contract's double, and what a copy
// shows and hides in the card menu, the beat object and the editor.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Beat } from "../../src/types";
import type { CatalogBeatDto } from "../../src/features/library/catalog/catalogApi";

vi.mock("../../src/platform", () => ({
  platform: { kind: "web", importer: { slotFilesForBeat: () => ({}), pickSlotFile: vi.fn(async () => null) }, editor: { pickFile: vi.fn(async () => null), commit: vi.fn() } },
}));

import Drawer from "../../src/components/Drawer";
import { CatalogBeatCard } from "../../src/features/library/catalog/CatalogBeatCards";
import { createGalleryBeatEditor } from "../../src/features/library/catalog/catalogBeatEditor";
import { canSaveCopy, createCatalogCopies, createSaveCopyAction } from "../../src/features/library/catalog/catalogCopies";
import { beatFromCatalogDetail } from "../../src/features/library/catalog/catalogMutations";
import { errorNotice, successNotice } from "../../src/lib/notice";
import { createCopiesFake } from "../helpers/copiesFake";
import { mountEditHarness, type EditHarness } from "../helpers/catalogEditHarness";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const haze = { ownerId: "u-sol", beatId: "b-haze", download: true };
const dto: CatalogBeatDto = {
  id: "b-copy-1", version: "1", state: "ACTIVE", name: "Haze", bpm: "84", key: "A", tags: ["ambient"], rating: 3, color: null, color2: null,
  artwork: null, playback: { fileId: "f-mp3", revision: "1" }, hasArtwork: false, hasWav: true, hasStems: false, hasProject: false, fileCount: 2,
  copy: { savedAt: "2026-12-17T10:00:00.000Z" },
};
const fromSol = { ...dto, copy: { ...dto.copy!, sourceBeatId: "b-haze", source: { userId: "u-sol", handle: "sol.wav" } } };

function keys() { let n = 0; return () => `key-${++n}`; }

describe("saving a copy (POST /catalog/v1/copies)", () => {
  it("sends the shared beat with CSRF, era, epoch and an Idempotency-Key; the door's token only when there is one", async () => {
    const fake = createCopiesFake({ shared: [haze, { ownerId: "u-sol", beatId: "b-link", download: true, doorToken: "t".repeat(24) }] });
    const copies = createCatalogCopies({ commands: fake.commands, newKey: keys() });
    expect(await copies.save(haze)).toEqual({ status: "saved", beatId: "b-copy-1" });
    expect(await copies.save({ ownerId: "u-sol", beatId: "b-link", doorToken: "t".repeat(24) })).toEqual({ status: "saved", beatId: "b-copy-2" });
    expect(fake.calls[0].body).toEqual({ ownerId: "u-sol", beatId: "b-haze" });
    expect(fake.calls[0].headers).toMatchObject({ "idempotency-key": "key-1", "x-catalog-era": "era-1", "x-catalog-epoch": "1", "x-beatgaler-csrf": "csrf-1" });
    expect(fake.calls[1].body).toEqual({ ownerId: "u-sol", beatId: "b-link", doorToken: "t".repeat(24) });
  });

  it("a retry after a lost answer repeats the key, so the beat is saved once; the next attempt gets a new key", async () => {
    const fake = createCopiesFake({ shared: [haze] });
    const copies = createCatalogCopies({ commands: fake.commands, newKey: keys() });
    fake.state.loseAnswers = 1;
    expect((await copies.save(haze)).status).toBe("failed");
    expect(await copies.save(haze)).toEqual({ status: "saved", beatId: "b-copy-1" });
    expect(fake.calls.map((call) => call.headers["idempotency-key"])).toEqual(["key-1", "key-1"]);
    expect(fake.savedCount()).toBe(1);
    expect(await copies.save(haze)).toEqual({ status: "already", beatId: "b-copy-1" });
    expect(fake.calls[2].headers["idempotency-key"]).toBe("key-2");
  });

  it("reads each refusal of Galer Cloud: the limit of the plan, a beat that changed, and one 404 for everything not shared", async () => {
    const fake = createCopiesFake({ maxCopies: 1, shared: [haze, { ownerId: "u-sol", beatId: "b-two", download: true }, { ownerId: "u-sol", beatId: "b-listen", download: false }, { ownerId: "u-me", beatId: "b-mine", download: true }] });
    const copies = createCatalogCopies({ commands: fake.commands, newKey: keys() });
    await copies.save(haze);
    expect(await copies.save({ ownerId: "u-sol", beatId: "b-two" })).toEqual({ status: "limit", max: 1 });
    for (const beatId of ["b-listen", "b-nowhere"]) expect(await copies.save({ ownerId: "u-sol", beatId })).toEqual({ status: "gone" });
    expect(await copies.save({ ownerId: "u-me", beatId: "b-mine" })).toEqual({ status: "gone" });
    fake.state.maxCopies = 20;
    fake.state.shared[1].changing = true;
    expect(await copies.save({ ownerId: "u-sol", beatId: "b-two" })).toEqual({ status: "changed" });
    fake.state.shared[1].changing = false;
    expect(await copies.save({ ownerId: "u-sol", beatId: "b-two" })).toEqual({ status: "saved", beatId: "b-copy-2" });
  });

  it("a key that Galer Cloud holds for another request is dropped: the next attempt works", async () => {
    const fake = createCopiesFake({ shared: [haze, { ownerId: "u-sol", beatId: "b-two", download: true }] });
    const copies = createCatalogCopies({ commands: fake.commands, newKey: (() => { const all = ["same", "same", "fresh"]; return () => all.shift()!; })() });
    await copies.save(haze);
    const clash = await copies.save({ ownerId: "u-sol", beatId: "b-two" });
    expect(clash.status === "failed" && (clash.error as { code?: string }).code).toBe("IDEMPOTENCY_MISMATCH");
    expect(await copies.save({ ownerId: "u-sol", beatId: "b-two" })).toEqual({ status: "saved", beatId: "b-copy-2" });
  });

  it("\"Save a copy\" is offered only where the beat can be downloaded, to a signed-in person who is not its owner", () => {
    expect(canSaveCopy({ ownerId: "u-sol", download: true }, "u-me")).toBe(true);
    expect(canSaveCopy({ ownerId: "u-sol", download: false }, "u-me")).toBe(false);
    expect(canSaveCopy({ ownerId: "u-sol", download: true }, null)).toBe(false);
    expect(canSaveCopy({ ownerId: "u-me", download: true }, "u-me")).toBe(false);
  });

  it("the action says what happened: saved shows it in the Gallery, saved before opens that copy, the limit names the number", async () => {
    const fake = createCopiesFake({ maxCopies: 1, shared: [haze, { ownerId: "u-sol", beatId: "b-two", download: true }] });
    const ports = { setNotice: vi.fn(), refresh: vi.fn(), openCopy: vi.fn() };
    const save = createSaveCopyAction({ copies: createCatalogCopies({ commands: fake.commands }), ...ports });
    await save(haze);
    expect(ports.refresh).toHaveBeenCalledOnce();
    expect(ports.setNotice).toHaveBeenLastCalledWith(successNotice("Saved to your gallery"));
    await save(haze);
    expect(ports.openCopy).toHaveBeenCalledExactlyOnceWith("b-copy-1");
    expect(ports.refresh).toHaveBeenCalledOnce();
    await save({ ownerId: "u-sol", beatId: "b-two" });
    expect(ports.setNotice).toHaveBeenLastCalledWith(errorNotice("Your plan keeps up to 1 saved copies. Remove one or upgrade to save more."));
    await save({ ownerId: "u-sol", beatId: "b-nowhere" });
    expect(ports.setNotice).toHaveBeenLastCalledWith(errorNotice("This beat is no longer shared."));
  });
});

describe("a saved copy in the Gallery", () => {
  let host: HTMLDivElement; let root: Root;
  beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
  afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ""; });
  const noop = () => undefined;
  const labels = (selector: string) => [...document.body.querySelectorAll<HTMLElement>(selector)].map((node) => node.getAttribute("aria-label") || node.textContent || "");
  const drawer = (beat: Beat, mode: "detail" | "edit" = "detail") => act(async () => root.render(
    <Drawer beat={beat} mode={mode} onClose={noop} onReleaseAudio={noop} onPlay={noop} onDownload={noop} onPublish={noop} onWebSave={noop} />));

  it("the list marks the copy; only the detail says whose beat it was, and null when that account is gone", () => {
    expect(beatFromCatalogDetail({ ...dto, copy: null }).copy).toBeUndefined();
    expect(beatFromCatalogDetail(dto).copy).toEqual({});
    expect(beatFromCatalogDetail(fromSol).copy).toEqual({ source: { userId: "u-sol", handle: "sol.wav" } });
    expect(beatFromCatalogDetail({ ...fromSol, copy: { ...fromSol.copy, source: null } }).copy).toEqual({ source: null });
  });

  it("the beat object shows where the copy came from and keeps Play and Download; nothing shares it", async () => {
    await drawer(beatFromCatalogDetail(fromSol));
    const object = document.body.querySelector("[data-beat-object]")!;
    expect(object.querySelector(".bgo-by")!.textContent).toBe("Saved from @sol.wav");
    expect(object.querySelector(".bgo-by > img")).not.toBeNull();
    const buttons = labels("[data-beat-object] button");
    expect(buttons).toEqual(expect.arrayContaining(["Play", "Download"]));
    for (const gone of ["Copy link", "Publish to YouTube", "Private", "Public"]) expect(buttons).not.toContain(gone);
    // The files it came with, and no place for the ones it has not.
    expect([...object.querySelectorAll(".bg-row-text > b")].map((node) => node.textContent)).toEqual(["MP3", "WAV"]);
  });

  it("an author who deleted the account leaves the origin empty; before the detail arrives the line only says it is a copy", async () => {
    await drawer(beatFromCatalogDetail({ ...fromSol, copy: { ...fromSol.copy, source: null } }));
    const line = () => document.body.querySelector(".bgo-by")!;
    expect(line().textContent).toBe("Saved from a deleted account");
    expect(line().querySelector("img")).toBeNull();
    await drawer(beatFromCatalogDetail(dto));
    expect(line().textContent).toBe("Saved copy");
  });

  it("a beat of one's own keeps its whole object", async () => {
    await drawer(beatFromCatalogDetail({ ...dto, copy: null }));
    expect(document.body.querySelector(".bgo-by")).toBeNull();
    expect(labels("[data-beat-object] button")).toEqual(expect.arrayContaining(["Copy link", "Publish to YouTube"]));
    expect([...document.body.querySelectorAll(".bg-row-text > b")].map((node) => node.textContent)).toEqual(["MP3", "WAV", "Project"]);
  });

  it("editing a copy changes its name, tags and stars, never its files or cover", async () => {
    await drawer(beatFromCatalogDetail(fromSol), "edit");
    const buttons = labels("[data-beat-object] button");
    for (const gone of ["Replace", "Add file", "Add cover", "Change cover"]) expect(buttons).not.toContain(gone);
    expect(document.body.querySelector<HTMLInputElement>('input[aria-label="Beat name"]')!.value).toBe("Haze");
    await drawer(beatFromCatalogDetail({ ...dto, copy: null }), "edit");
    expect(labels("[data-beat-object] button")).toEqual(expect.arrayContaining(["Replace", "Add file", "Add cover"]));
  });

  it("the card menu of a copy has no Quick Pack, Make public or YouTube", async () => {
    const card = (beat: Beat) => act(async () => root.render(
      <CatalogBeatCard beat={beat} playbackInteractive playing={false} selected={false} selectedCount={0} selectMode={false}
        onBulkEdit={noop} onBulkDelete={noop} onPlay={noop} onDetail={noop} onEdit={noop} onDelete={noop} onAddToQueue={noop} onCloudFiles={noop} onUpload={noop} onToggleSelect={noop} onAddToFolder={noop} onVisibility={noop} />));
    const menu = async () => {
      await act(async () => { document.body.querySelector<HTMLButtonElement>(".bg-card-more")!.click(); });
      return [...document.body.querySelectorAll('.bg-card-menu [role="menuitem"]')].map((node) => node.textContent!.replace("Coming soon", ""));
    };
    await card(beatFromCatalogDetail(dto));
    expect(await menu()).toEqual(["View detail", "Add to folder", "Download", "Edit metadata", "Add to queue", "Remove from library"]);
    await act(async () => root.render(null));
    await card(beatFromCatalogDetail({ ...dto, copy: null }));
    expect(await menu()).toEqual(["View detail", "Quick Pack", "Add to folder", "Make public", "Upload to YouTube", "Download", "Edit metadata", "Add to queue", "Remove from library"]);
  });

  it("a file or a cover dropped on a copy is refused before asking or sending anything", async () => {
    const mutations = { patchBeat: vi.fn(), replaceBeat: vi.fn(), trashBeats: vi.fn(), getBeat: vi.fn(), listBeatFiles: vi.fn(), saveCopy: vi.fn() };
    const effects = { refreshAfterMutation: vi.fn(), setNotice: vi.fn(), setBusy: vi.fn(), onTrashConfirmed: vi.fn(), forgetArtworkOf: vi.fn(), setDrawer: vi.fn() };
    const confirm = vi.fn(async () => true);
    const editor = createGalleryBeatEditor({ mutations, media: { downloadFile: vi.fn() }, knownDto: () => dto, errorMessage: String, confirm, ...effects });
    await editor.replaceAudioByDrop(dto.id, new File(["x"], "other.mp3", { type: "audio/mpeg" }));
    await editor.replaceArtworkByDrop(dto.id, [{ kind: "file", file: new File(["x"], "cover.png", { type: "image/png" }) }]);
    expect(effects.setNotice).toHaveBeenCalledTimes(2);
    expect(effects.setNotice).toHaveBeenLastCalledWith(errorNotice("A saved copy keeps its files: they can't be replaced."));
    for (const untouched of [confirm, mutations.getBeat, mutations.replaceBeat, effects.setBusy]) expect(untouched).not.toHaveBeenCalled();
  });
});

describe("copies in the signed-in Gallery (useCatalogGalleryScope)", () => {
  let h: EditHarness | undefined;
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null); });
  afterEach(async () => { vi.restoreAllMocks(); await h?.teardown(); h = undefined; vi.useRealTimers(); });
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  it("opening a copy asks its detail once and the object then says whose beat it was", async () => {
    h = await mountEditHarness();
    await h.flush();
    const source = { userId: "u-sol", handle: "sol.wav" };
    h.onRequest((request) => (request.method === "GET" && request.path === "/catalog/v1/beats/g1" ? json(200, { ...h!.dto("g1"), copy: { savedAt: "2026-12-17T10:00:00.000Z", sourceBeatId: "b-haze", source } }) : undefined));
    const mark = h.mark();
    await act(async () => { h!.scope().actions.onDetail({ ...h!.scope().toBeat(h!.dto("g1")), copy: {} }); });
    expect(h.scope().editor.drawer).toMatchObject({ mode: "detail", beat: { id: "g1", copy: {} } });
    await h.flush();
    expect(h.scope().editor.drawer!.beat.copy).toEqual({ source });
    // A beat of one's own opens without asking anything.
    await act(async () => { h!.scope().actions.onDetail(h!.scope().toBeat(h!.dto("g2"))); });
    await h.flush();
    expect(h.since(mark).filter((request) => request.path.startsWith("/catalog/v1/beats/")).map((request) => request.path)).toEqual(["/catalog/v1/beats/g1"]);
  });

  it("\"Save a copy\" of a beat saved before opens that copy", async () => {
    h = await mountEditHarness();
    await h.flush();
    h.onRequest((request) => {
      if (request.path === "/catalog/v1/copies") return json(409, { error: "saved", code: "ALREADY_SAVED", detail: { beatId: "g3" } });
      if (request.method === "GET" && request.path === "/catalog/v1/beats/g3") return json(200, { ...h!.dto("g3"), copy: { savedAt: "2026-12-17T10:00:00.000Z", sourceBeatId: "b-haze", source: null } });
      return undefined;
    });
    let result: unknown;
    await act(async () => { result = await h!.scope().actions.onSaveCopy({ ownerId: "u-sol", beatId: "b-haze" }); });
    await h.flush();
    expect(result).toEqual({ status: "already", beatId: "g3" });
    expect(h.scope().editor.drawer).toMatchObject({ mode: "detail", beat: { id: "g3", copy: { source: null } } });
  });
});
