// @vitest-environment jsdom
// Edit on a friend's beat (coworkBeatEdit): files and a new cover go as the same REPLACE as the owner's, but on the grant
// (/cowork/:grantId/operations): the OWNER's era/epoch, If-Match of the version read, the grant's version, my own Direct session; its
// pending operation is kept apart from mine and nothing reaches my library's routes. Removing the cover goes in the grant's PATCH; the
// rating never travels. The grant routes are historyCoworkFakeServer; behind them, the operations of a catalog double stand in for the owner's.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCatalogCoworkApi } from "../../src/features/library/catalog/catalogCoworkApi";
import { createCoworkBeatEdit, createCoworkReplacer } from "../../src/features/library/catalog/coworkBeatEdit";
import { isEditConflict } from "../../src/lib/editConflict";
import type { Beat } from "../../src/types";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";
import { grantId, historyCoworkServer } from "../helpers/historyCoworkFakeServer";

const BASE = () => "https://cloud.invalid/api";
const G = grantId(1);
const OWNER_LIB = { era: "era-fake", epoch: "1" };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => { vi.stubGlobal("fetch", vi.fn(async () => json(503, {}))); localStorage.clear(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function collaborator({ direct = true } = {}) {
  // The owner's library (operations, Direct receipts) behind the grant routes: the beat b-haze at version 7.
  const owner = createCatalogFakeCommands({ beats: [{ ...fakeBeats(1)[0], id: "b-haze", version: 7, name: "Haze" }] });
  const ownerCalls: string[] = [];
  const inner: typeof fetch = async (input, init) => { ownerCalls.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`); return owner.fetchImpl(input, init); };
  const server = historyCoworkServer(inner, { viewerId: "u-me", libraries: { "u-owner": OWNER_LIB },
    grants: [{ grantId: G, ownerId: "u-owner", guestId: "u-me", state: "ACTIVE", version: 2, target: "BEAT", targetId: "b-haze", name: "Haze", beatIds: ["b-haze"] }],
    ownerBeats: [{ ownerId: "u-owner", beatId: "b-haze", version: 7, metadata: { name: "Haze", bpm: "84", key: "A", tags: ["ambient"], rating: 4 }, slots: [{ slotKey: "MASTER", role: "MASTER", filename: "haze.mp3" }] }] });
  const common = { fetchImpl: server.fetchImpl, baseUrl: BASE, token: () => "tok", csrf: () => "c", headers: () => ({ era: "era-me", epoch: "4" }) };
  const cowork = createCatalogCoworkApi(common);
  const read = await cowork.getBeat(G, "b-haze");
  const replaceFor = direct ? createCoworkReplacer({ transfer: { ...common, direct: owner.directPort, sleep: async () => {}, pollIntervalMs: 1 }, accountId: "u-me" }) : null;
  const edit = createCoworkBeatEdit({ cowork, read, files: replaceFor ? { replaceFor, loadProject: async () => null } : null });
  const beat = { ...fakeBeats(1)[0], id: "shared~u-owner~b-haze", name: "Haze", bpm: "84", key: "A", tags: ["ambient"], rating: 0, image_base64: "data:image/png;base64,AAAA" } as unknown as Beat;
  const save = (updated: Partial<Beat>, files: Record<string, File> = {}, artworkRemoved = false) =>
    edit.onWebSave({ kind: "edit", original: beat, updated: { ...beat, ...updated }, files, artworkRemoved, onProgress: () => {}, expectedVersion: edit.expectedVersion });
  return { server, owner, ownerCalls, save, coworkCalls: () => server.calls.map((c) => `${c.method} ${c.path}`) };
}
const mp3 = () => new File([new Uint8Array(2048).fill(7)], "haze v2.mp3", { type: "audio/mpeg" });

it("a new MP3 of a shared beat goes as the grant's REPLACE: the owner's era, If-Match of the version read, the grant's version", async () => {
  const c = await collaborator();
  // While the part is on its way, the pending operation is remembered under the grant's own key, never among mine.
  let kept: string[] = [];
  const send = c.owner.directPort.send.bind(c.owner.directPort);
  c.owner.directPort.send = async (input, options) => { kept = Object.keys(localStorage).filter((key) => localStorage.getItem(key)?.includes("top-")); return send(input, options); };
  await c.save({ name: "Haze (v2)", rating: 5 }, { MASTER: mp3() });
  expect(kept.length).toBe(1);
  expect(kept[0]).toContain(`u-me:cowork:${G}`);
  const create = c.server.calls.find((call) => call.method === "POST" && call.path === `/cowork/${G}/operations`)!;
  expect(create.headers).toMatchObject({ "if-match": '"7"', "x-catalog-era": OWNER_LIB.era, "x-catalog-epoch": OWNER_LIB.epoch });
  expect(create.body).toMatchObject({ kind: "REPLACE", beatId: "b-haze", expectedVersion: "7", grantVersion: "2", metadata: { name: "Haze (v2)" } });
  expect(JSON.stringify(create.body)).not.toContain("rating"); // only the owner rates
  expect((create.body!.parts as Array<{ role: string }>).map((p) => p.role)).toEqual(["MASTER"]);
  // Every step of the upload went on the grant (ticket, receipt, commit), with my own Direct session.
  expect(c.coworkCalls().some((call) => /^POST \/cowork\/[^/]+\/operations\/[^/]+\/commit$/.test(call))).toBe(true);
  expect(c.coworkCalls().some((call) => /\/parts\/MASTER(:|%3A)0\/send-ticket$/.test(call))).toBe(true);
  expect(c.owner.directSent).toHaveLength(1);
  // Nothing went to a route of my library (every operation call reached the owner's only through the grant).
  expect(c.ownerCalls.filter((call) => call.includes("/operations")).length).toBe(c.coworkCalls().filter((call) => call.includes("/operations")).length);
  expect(c.ownerCalls.some((call) => /PATCH|\/beats\//.test(call))).toBe(false);
});

it("removing the cover goes in the grant's PATCH with the metadata; never the rating", async () => {
  const c = await collaborator();
  await c.save({ bpm: "90", rating: 2, image_base64: null, image_preview_base64: null }, {}, true);
  const patch = c.server.calls.find((call) => call.method === "PATCH")!;
  expect(patch.path).toBe(`/cowork/${G}/beats/b-haze`);
  expect(patch.body).toEqual({ grantVersion: "2", patch: { bpm: "90", artwork: null } });
  expect(c.coworkCalls().some((call) => call.includes("/operations"))).toBe(false);
});

it("a REPLACE refused because the owner saved first opens the conflict window; nothing is sent again", async () => {
  const c = await collaborator();
  c.server.state.ownerBeats[0].version = 8; // the owner saved a moment before
  const error = await c.save({}, { MASTER: mp3() }).then(() => null, (e: unknown) => e);
  expect(isEditConflict(error)).toBe(true);
  expect(c.coworkCalls().filter((call) => call === `POST /cowork/${G}/operations`)).toHaveLength(1);
  expect(c.owner.directSent).toHaveLength(0);
});

it("without Direct here, files and a new cover are refused with a clear message and nothing is sent", async () => {
  const c = await collaborator({ direct: false });
  await expect(c.save({}, { MASTER: mp3() })).rejects.toThrow("Files and the cover of a shared beat can't be changed from here yet.");
  await expect(c.save({ image_base64: "data:image/png;base64,BBBB" })).rejects.toThrow("can't be changed from here yet");
  expect(c.server.calls.filter((call) => call.method !== "GET")).toEqual([]);
});
