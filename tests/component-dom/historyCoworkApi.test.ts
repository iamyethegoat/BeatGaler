// @vitest-environment node
// History and Cowork clients against doubles of their routes (tests/helpers/historyCoworkFakeServer.ts): each write names its
// library (own era/epoch for the owner's commands, the OWNER's for anything on a grant), carries CSRF, Idempotency-Key and If-Match,
// a retry with the same key gets the same effect once, cursors page, a refusal on a grant is a 404 and a stale context is a 409. Plus
// the explicit target: a collaborator's REPLACE runs the same mutations on /cowork/:grantId/operations, and a grant's file is read by
// the media client without touching the owner's caches. Capabilities from /context decide whether the clients exist at all.
import { describe, expect, it } from "vitest";
import { CatalogApiError } from "../../src/features/library/catalog/catalogApi";
import { createCatalogHistoryApi } from "../../src/features/library/catalog/catalogHistoryApi";
import { coworkTarget, createCatalogCoworkApi } from "../../src/features/library/catalog/catalogCoworkApi";
import { createCatalogCommandsApi } from "../../src/features/library/catalog/catalogCommandsApi";
import { createCatalogTransfer } from "../../src/features/library/catalog/catalogTransfer";
import { createCatalogMutations, createLocalOperationRefStore } from "../../src/features/library/catalog/catalogMutations";
import { createCatalogMediaClient } from "../../src/features/library/catalog/catalogMediaClient";
import { createCatalogServices } from "../../src/features/library/catalog/catalogLibraryProvider";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";
import { grantId, historyId, historyCoworkServer, type FakeGrant, type FakeOwnBeat, type FakeOwnerBeat } from "../helpers/historyCoworkFakeServer";

const BASE = () => "https://cloud.invalid/api";
const ME = { era: "era-me", epoch: "4" };
const OWNER = { era: "era-fake", epoch: "1" }; // the owner's library: the same as createCatalogFakeCommands, which answers its operations
const libraries = { "u-me": ME, "u-owner": OWNER };
const client = (fetchImpl: typeof fetch, headers = () => ME) => ({ fetchImpl, baseUrl: BASE, token: () => "tok", csrf: () => "csrf-1", headers });
const refusal = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e: unknown) => { if (!(e instanceof CatalogApiError)) throw e; return { status: e.status, code: e.code, detail: e.detail }; });

function ownBeat(): FakeOwnBeat {
  const files = (master: string) => [{ slotKey: "ARTWORK", role: "ARTWORK", filename: "cover.png" }, { slotKey: "MASTER", role: "MASTER", filename: master }];
  return { beatId: "b-1", version: 9, metadata: { name: "Night Drive v3", bpm: "140", tags: ["dark"] }, files: files("v3.mp3"), history: [3, 5, 8].map((version, i) => ({
    historyId: historyId(i + 1), version, actor: i === 1 ? "u-friend" : "u-me", archivedAt: `2026-12-1${i}T10:00:00.000Z`, changed: { fields: ["name"], slots: ["MASTER"] },
    metadata: { name: `Night Drive v${i}`, bpm: "140", tags: ["dark"] }, files: files(`v${i}.mp3`) })) };
}

describe("history client", () => {
  it("lists newest first in pages, reads one state and a file grant; reads carry the epoch and no write headers", async () => {
    const server = historyCoworkServer(undefined, { libraries, beats: [ownBeat()] });
    const history = createCatalogHistoryApi(client(server.fetchImpl));
    const first = await history.list("b-1", { limit: 2 });
    expect(first.currentVersion).toBe("9");
    expect(first.items.map((i) => i.version)).toEqual(["8", "5"]);
    const second = await history.list("b-1", { cursor: first.next, limit: 2 });
    expect(second.items.map((i) => i.version)).toEqual(["3"]);
    expect(second.next).toBeNull();
    const detail = await history.get("b-1", historyId(2));
    expect(detail).toMatchObject({ version: "5", actor: "u-friend", metadata: { name: "Night Drive v1" } });
    expect(detail.files.map((f) => f.slotKey)).toEqual(["ARTWORK", "MASTER"]);
    expect(await history.fileAccess("b-1", historyId(2), "MASTER")).toMatchObject({ beatId: "b-1", slotKey: "MASTER" });
    const read = server.calls[0];
    expect(read.headers).toMatchObject({ "x-catalog-epoch": "4" });
    expect(read.headers["x-beatgaler-csrf"]).toBeUndefined();
    expect(read.headers["idempotency-key"]).toBeUndefined();
    expect(server.calls.at(-1)).toMatchObject({ method: "POST", path: `/beats/b-1/history/${historyId(2)}/files/MASTER/access`, headers: { "x-beatgaler-csrf": "csrf-1" } });
  });

  it("restores once per key (a lost answer retried with the same key is a replay), asks again with keepCurrentName on NAME_TAKEN and never retries a conflict", async () => {
    const server = historyCoworkServer(undefined, { libraries, beats: [ownBeat()], takenNames: ["Night Drive v1"] });
    const history = createCatalogHistoryApi(client(server.fetchImpl));
    const taken = await refusal(history.restore("b-1", historyId(2), { currentVersion: "9", idempotencyKey: "k-1" }));
    expect(taken).toMatchObject({ status: 409, code: "NAME_TAKEN" });
    const restored = await history.restore("b-1", historyId(2), { currentVersion: "9", idempotencyKey: "k-2", keepCurrentName: true });
    expect(restored).toMatchObject({ beatId: "b-1", version: "10", replay: false, changed: { slots: ["MASTER"] } });
    const call = server.calls.at(-1)!;
    expect(call.headers).toMatchObject({ "x-beatgaler-csrf": "csrf-1", "x-catalog-era": "era-me", "x-catalog-epoch": "4", "idempotency-key": "k-2", "if-match": "\"9\"" });
    expect(call.body).toEqual({ keepCurrentName: true });
    // The answer was lost: the same request with the same key changes nothing more.
    expect(await history.restore("b-1", historyId(2), { currentVersion: "9", idempotencyKey: "k-2", keepCurrentName: true })).toMatchObject({ version: "10", replay: true });
    expect(server.state.beats[0]).toMatchObject({ version: 10, metadata: { name: "Night Drive v3" } });
    expect(server.state.beats[0].history).toHaveLength(4);
    // A key reused for another request, and a version someone moved on: refused, not retried.
    expect(await refusal(history.restore("b-1", historyId(1), { currentVersion: "9", idempotencyKey: "k-2" }))).toMatchObject({ code: "IDEMPOTENCY_MISMATCH" });
    expect(await refusal(history.restore("b-1", historyId(1), { currentVersion: "9", idempotencyKey: "k-3" }))).toMatchObject({ status: 409, code: "VERSION_CONFLICT", detail: { current_version: "10" } });
    expect(server.calls.filter((c) => c.path.endsWith("/restore"))).toHaveLength(5);
  });

  it("a library whose epoch moved on answers 409 to reads and writes; another beat or state is a 404", async () => {
    const server = historyCoworkServer(undefined, { libraries, beats: [ownBeat()] });
    const stale = createCatalogHistoryApi(client(server.fetchImpl, () => ({ era: "era-me", epoch: "3" })));
    expect(await refusal(stale.list("b-1"))).toMatchObject({ status: 409, code: "CATALOG_EPOCH_STALE" });
    expect(await refusal(stale.restore("b-1", historyId(1), { currentVersion: "9", idempotencyKey: "k-1" }))).toMatchObject({ code: "CATALOG_EPOCH_STALE" });
    const history = createCatalogHistoryApi(client(server.fetchImpl));
    expect(await refusal(history.list("b-2"))).toMatchObject({ status: 404 });
    expect(await refusal(history.get("b-1", historyId(9)))).toMatchObject({ status: 404 });
    expect(server.state.beats[0].version).toBe(9);
  });
});

const ownerBeats = (): FakeOwnerBeat[] => [1, 2, 3].map((n) => ({ ownerId: "u-owner", beatId: `g${n}`, version: 1, metadata: { name: `Beat ${n}`, bpm: "90", rating: 5 },
  slots: [{ slotKey: "MASTER", role: "MASTER", filename: `g${n}.mp3` }] }));
const received = (patch: Partial<FakeGrant> = {}): FakeGrant => ({ grantId: grantId(1), ownerId: "u-owner", guestId: "u-me", state: "PENDING", version: 1, target: "FOLDER", targetId: "fo-1", name: "Album", beatIds: ["g1", "g2", "g3"], ...patch });

describe("Cowork client · the guest", () => {
  it("answers a pending grant in the OWNER's library, then reads and edits the owner's beats with the target the read gives", async () => {
    const server = historyCoworkServer(undefined, { libraries, grants: [received()], ownerBeats: ownerBeats() });
    const cowork = createCatalogCoworkApi(client(server.fetchImpl));
    const { items: [pending] } = await cowork.list("received");
    expect(pending).toMatchObject({ state: "PENDING", ownerId: "u-owner", era: "era-fake", epoch: "1", targetId: null });
    expect(await cowork.accept(pending, "k-accept")).toMatchObject({ state: "ACTIVE", version: "2", replay: false });
    expect(server.calls.at(-1)!.headers).toMatchObject({ "x-catalog-era": "era-fake", "x-catalog-epoch": "1", "if-match": "\"1\"", "idempotency-key": "k-accept", "x-beatgaler-csrf": "csrf-1" });
    // Answering again with the version it had is a conflict; the same key is the same answer.
    expect(await refusal(cowork.accept(pending, "k-again"))).toMatchObject({ code: "VERSION_CONFLICT" });
    expect(await cowork.accept(pending, "k-accept")).toMatchObject({ state: "ACTIVE", replay: true });

    const firstPage = await cowork.listBeats(pending.grantId, { limit: 2 });
    expect(firstPage).toMatchObject({ grantId: pending.grantId, grantVersion: "2", ownerId: "u-owner", era: "era-fake", epoch: "1" });
    expect(firstPage.items.map((b) => b.beatId)).toEqual(["g1", "g2"]);
    expect((await cowork.listBeats(pending.grantId, { cursor: firstPage.next })).items.map((b) => b.beatId)).toEqual(["g3"]);
    const read = await cowork.getBeat(pending.grantId, "g2");
    expect(read.beat).toMatchObject({ version: "1", etag: "\"1\"" });
    expect(read.beat.metadata).not.toHaveProperty("rating"); // never the owner's rating

    const target = coworkTarget(read);
    expect(target).toEqual({ grantId: pending.grantId, grantVersion: "2", ownerId: "u-owner", era: "era-fake", epoch: "1" });
    const edit = { expectedVersion: read.beat.version, patch: { name: "Beat 2 (feat. me)", tags: ["collab"] }, idempotencyKey: "k-edit" };
    expect(await cowork.patchBeat(target, "g2", edit)).toMatchObject({ beatId: "g2", version: "2", replay: false });
    expect(server.calls.at(-1)).toMatchObject({ method: "PATCH", path: `/cowork/${pending.grantId}/beats/g2`, body: { grantVersion: "2", patch: edit.patch },
      headers: { "x-catalog-era": "era-fake", "x-catalog-epoch": "1", "if-match": "\"1\"", "idempotency-key": "k-edit" } });
    expect(await cowork.patchBeat(target, "g2", edit)).toMatchObject({ version: "2", replay: true });
    // Another edit made on the version that was read: both opened v1, only one becomes v2.
    expect(await refusal(cowork.patchBeat(target, "g2", { ...edit, idempotencyKey: "k-late" }))).toMatchObject({ status: 409, code: "VERSION_CONFLICT", detail: { current_version: "2" } });
    expect(server.state.ownerBeats[1]).toMatchObject({ version: 2, metadata: { name: "Beat 2 (feat. me)", rating: 5 } });
    // A target built from the guest's own library is refused: the write names the owner's.
    expect(await refusal(cowork.patchBeat({ ...target, ...ME }, "g2", { ...edit, expectedVersion: "2", idempotencyKey: "k-own" }))).toMatchObject({ code: "CATALOG_ERA_MISMATCH" });
  });

  it("once the owner revokes, every read and edit of that grant is the same 404, and so is a grant that was never theirs", async () => {
    const server = historyCoworkServer(undefined, { libraries, grants: [received({ state: "ACTIVE", version: 2 }), received({ grantId: grantId(2), guestId: "u-other" })], ownerBeats: ownerBeats() });
    const cowork = createCatalogCoworkApi(client(server.fetchImpl));
    const target = coworkTarget(await cowork.getBeat(grantId(1), "g1"));
    server.state.grants[0].state = "CLOSED";
    expect(await refusal(cowork.getBeat(grantId(1), "g1"))).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(await refusal(cowork.patchBeat(target, "g1", { expectedVersion: "1", patch: { bpm: "92" }, idempotencyKey: "k-1" }))).toMatchObject({ status: 404 });
    expect(await refusal(cowork.listBeats(grantId(2)))).toMatchObject({ status: 404 });
    expect(await refusal(cowork.accept({ grantId: grantId(2), version: "1", ...OWNER }, "k-2"))).toMatchObject({ status: 404 });
    expect((await cowork.list("received")).items).toEqual([]);
  });

  it("leaves an active grant", async () => {
    const server = historyCoworkServer(undefined, { libraries, grants: [received({ state: "ACTIVE", version: 2 })], ownerBeats: ownerBeats() });
    const cowork = createCatalogCoworkApi(client(server.fetchImpl));
    const { items: [active] } = await cowork.list("received");
    expect(await cowork.leave(active, "k-leave")).toMatchObject({ state: "CLOSED", version: "3" });
    expect(await refusal(cowork.listBeats(active.grantId))).toMatchObject({ status: 404 });
  });
});

describe("Cowork client · the owner", () => {
  it("invites a friend in its own library, refuses a second invite and a stranger, and revokes", async () => {
    const server = historyCoworkServer(undefined, { libraries, friends: ["u-friend"], beats: [ownBeat()] });
    const cowork = createCatalogCoworkApi(client(server.fetchImpl));
    const invited = await cowork.invite("u-friend", { folderId: "fo-night" }, "k-1");
    expect(invited).toMatchObject({ state: "PENDING", version: "1", replay: false });
    expect(server.calls.at(-1)).toMatchObject({ path: "/cowork/invites", body: { friendId: "u-friend", folderId: "fo-night" }, headers: { "x-catalog-era": "era-me", "x-catalog-epoch": "4", "idempotency-key": "k-1" } });
    expect(await refusal(cowork.invite("u-friend", { folderId: "fo-night" }, "k-2"))).toMatchObject({ code: "COWORK_EXISTS" });
    expect(await refusal(cowork.invite("u-stranger", { folderId: "fo-1" }, "k-3"))).toMatchObject({ code: "NOT_FRIENDS" });
    const { items: [mine] } = await cowork.list("mine");
    expect(mine).toMatchObject({ grantId: invited.grantId, guestId: "u-friend", target: "FOLDER", targetId: "fo-night", ...ME });
    expect(await cowork.cancel(mine, "k-4")).toMatchObject({ state: "CLOSED" });
    expect(await refusal(cowork.revoke(mine, "k-5"))).toMatchObject({ code: "VERSION_CONFLICT" });
  });

  it("an invite link: the same link on every ask; whoever opens it previews, accepts in the owner's library and becomes a friend", async () => {
    const grants: FakeGrant[] = []; const friends: string[] = [];
    const owner = historyCoworkServer(undefined, { viewerId: "u-owner", libraries, grants, friends });
    const link = await createCatalogCoworkApi(client(owner.fetchImpl, () => OWNER)).inviteLink({ folderId: "fo-1" }, "k-link");
    expect(link).toMatchObject({ state: "PENDING", path: expect.stringMatching(/^\/collab#/) });
    expect((await createCatalogCoworkApi(client(owner.fetchImpl, () => OWNER)).inviteLink({ folderId: "fo-1" }, "k-link-2")).grantId).toBe(link.grantId);
    const token = link.path!.slice("/collab#".length);

    const guest = historyCoworkServer(undefined, { viewerId: "u-me", libraries, grants, friends });
    const cowork = createCatalogCoworkApi(client(guest.fetchImpl));
    const preview = await cowork.previewLink(token);
    expect(preview).toMatchObject({ state: "PENDING", target: "FOLDER", ownerId: "u-owner", grantId: null, ...OWNER });
    expect(guest.calls.at(-1)!.query).toBe(""); // the token never goes in the URL
    expect(await cowork.acceptLink(preview, token, "k-accept")).toMatchObject({ grantId: link.grantId, state: "ACTIVE" });
    expect(guest.calls.at(-1)!.headers).toMatchObject({ "x-catalog-era": "era-fake", "x-catalog-epoch": "1" });
    expect(await cowork.previewLink(token)).toMatchObject({ state: "ACTIVE", grantId: link.grantId });
    expect(friends).toContain("u-owner");
    expect(await refusal(cowork.previewLink("tok-unknown"))).toMatchObject({ status: 404 });
  });
});

describe("explicit target: a collaborator's files and edits", () => {
  it("the same replaceBeat runs on /cowork/:grantId/operations with the owner's era/epoch, If-Match and grantVersion; the owner's own path is untouched", async () => {
    const owner = createCatalogFakeCommands({ beats: fakeBeats(3) }); // answers the operations as the owner's library
    const server = historyCoworkServer(owner.fetchImpl, { libraries, grants: [received({ state: "ACTIVE", version: 2 })], ownerBeats: ownerBeats() });
    const cowork = createCatalogCoworkApi(client(server.fetchImpl));
    const read = await cowork.getBeat(grantId(1), "g1");
    const common = client(server.fetchImpl);
    const transfer = createCatalogTransfer({ ...common, direct: owner.directPort, sleep: async () => {}, pollIntervalMs: 1, target: coworkTarget(read) });
    const mutations = createCatalogMutations({ commands: createCatalogCommandsApi(common), transfer, accountId: () => `u-me:cowork:${grantId(1)}`, refStore: createLocalOperationRefStore(null) });
    const original = { name: "Beat 1", bpm: "90", key: "", tags: [], rating: 0, color: null, color2: null } as never;
    const master = new File([new Uint8Array(1500).fill(7)], "take2.mp3", { type: "audio/mpeg" });
    const outcome = await mutations.replaceBeat({ beatId: "g1", expectedVersion: read.beat.version, original, updated: original, files: { master } });
    expect(outcome).toMatchObject({ status: "committed", beatId: "g1" });

    const ops = server.calls.filter((c) => c.path.startsWith(`/cowork/${grantId(1)}/operations`));
    expect(ops.map((c) => `${c.method} ${c.path.replace(/operations\/[^/]+/, "operations/:id").replace(/parts\/[^/]+/, "parts/:part")}`)).toEqual(expect.arrayContaining([
      `POST /cowork/${grantId(1)}/operations`, `POST /cowork/${grantId(1)}/operations/:id/parts/:part/send-ticket`, `PUT /cowork/${grantId(1)}/operations/:id/parts/:part/direct-receipt`, `POST /cowork/${grantId(1)}/operations/:id/commit`]));
    expect(ops.every((c) => c.headers["x-catalog-era"] === "era-fake" && c.headers["x-catalog-epoch"] === "1")).toBe(true); // reads too
    expect(ops[0]).toMatchObject({ headers: { "if-match": "\"1\"" }, body: { kind: "REPLACE", beatId: "g1", expectedVersion: "1", grantVersion: "2" } });
    expect(server.calls.some((c) => c.path.startsWith("/operations"))).toBe(false);
    expect(owner.directSent).toHaveLength(1);
  });

  it("a collaborator only replaces, on a version that was read; the owner's own transfer keeps its routes and headers", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => { seen.push({ url: String(input), headers: init.headers as Record<string, string> }); return new Response(JSON.stringify({ operationId: "op-1", status: "PREPARED" }), { status: 200 }); }) as typeof fetch;
    const target = { grantId: grantId(1), grantVersion: "2", ownerId: "u-owner", ...OWNER };
    const coworkTransfer = createCatalogTransfer({ ...client(fetchImpl), target });
    expect(await refusal(coworkTransfer.createOperation({ kind: "IMPORT", parts: [], keys: [] }))).toMatchObject({ status: 400, detail: { reason: "COWORK_REPLACE" } });
    expect(await refusal(coworkTransfer.renewReservation("op-1"))).toMatchObject({ status: 404 });
    expect(seen).toHaveLength(0);
    const own = createCatalogTransfer(client(fetchImpl));
    await own.getOperation("op-1");
    await own.createOperation({ kind: "IMPORT", parts: [], keys: [] }, { idempotencyKey: "k-1" });
    expect(seen.map((s) => s.url)).toEqual(["https://cloud.invalid/api/catalog/v1/operations/op-1", "https://cloud.invalid/api/catalog/v1/operations"]);
    expect(seen[0].headers["X-Catalog-Era"]).toBeUndefined();
    expect(seen[1].headers).toMatchObject({ "X-Catalog-Era": "era-me", "Idempotency-Key": "k-1" });
    expect(seen[1].headers["If-Match"]).toBeUndefined();
  });

  it("a grant's file and an earlier version's file are read with a grant asked for on every play, outside the owner's caches", async () => {
    const owner = createCatalogFakeCommands({ beats: fakeBeats(3) });
    // The double hands out the real BGE1 access of the owner's file g1 for any grant read.
    const access = async () => (await owner.fetchImpl("https://cloud.invalid/api/catalog/v1/files/f-g1/access", { method: "POST", headers: { "X-Catalog-Era": "era-fake", "X-Catalog-Epoch": "1" } })).json();
    const server = historyCoworkServer(owner.fetchImpl, { libraries, grants: [received({ state: "ACTIVE", version: 2 })], ownerBeats: ownerBeats(), beats: [ownBeat()], access });
    let n = 0;
    const media = createCatalogMediaClient({ ...client(server.fetchImpl), accountId: () => "u-me", direct: owner.directPort, mseSupported: () => false, createObjectURL: () => `blob:${++n}`, revokeObjectURL: () => {} });
    const cowork = createCatalogCoworkApi(client(server.fetchImpl));
    const history = createCatalogHistoryApi(client(server.fetchImpl));
    const target = coworkTarget(await cowork.getBeat(grantId(1), "g1"));
    const signal = new AbortController().signal;

    const file = await media.grantedFile((s) => cowork.fileAccess(target, "g1", "MASTER", s), signal);
    expect(new Uint8Array(await file.blob.arrayBuffer())).toEqual(owner.mediaBytes("g1"));
    const lease = await media.acquireGranted((s) => cowork.fileAccess(target, "g1", "MASTER", s), signal);
    lease.release();
    await media.grantedFile((s) => history.fileAccess("b-1", historyId(1), "MASTER", s), signal);
    const grants = server.calls.filter((c) => c.path.endsWith("/access"));
    expect(grants.map((c) => c.path)).toEqual(["/shared/u-owner/beats/g1/files/MASTER/access", "/shared/u-owner/beats/g1/files/MASTER/access", `/beats/b-1/history/${historyId(1)}/files/MASTER/access`]);
    expect(grants[0].body).toEqual({ grantId: grantId(1) });
    expect(media.metrics.accesses).toBe(0); // the owner's access cache never saw them
    server.state.grants[0].state = "CLOSED";
    expect(await refusal(media.grantedFile((s) => cowork.fileAccess(target, "g1", "MASTER", s), signal))).toMatchObject({ status: 404 });
  });

  it("a copy saved from a grant names it", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init: RequestInit = {}) => { calls.push(JSON.parse(String(init.body))); return new Response(JSON.stringify({ beatId: "b-copy" }), { status: 201 }); }) as typeof fetch;
    const commands = createCatalogCommandsApi(client(fetchImpl));
    await commands.saveCopy({ ownerId: "u-owner", beatId: "g1", grantId: grantId(1) }, "k-1");
    await commands.saveCopy({ ownerId: "u-owner", beatId: "g1", doorToken: "t".repeat(20) }, "k-2");
    expect(calls).toEqual([{ ownerId: "u-owner", beatId: "g1", grantId: grantId(1) }, { ownerId: "u-owner", beatId: "g1", doorToken: "t".repeat(20) }]);
  });
});

describe("capabilities", () => {
  it("the clients exist only when /context announces history and cowork", async () => {
    const base = { api: {} as never, accountId: "u-me", direct: null, prefixCache: null, artworkCache: null, prefixSyncDelayMs: null, directPreconnectDelayMs: null };
    const off = createCatalogServices({ ...base, context: { authority_era: "era-me", authority_epoch: "4", capabilities: { history: false } } });
    expect(off.history).toBeNull(); expect(off.cowork).toBeNull();
    const on = createCatalogServices({ ...base, context: { authority_era: "era-me", authority_epoch: "4", capabilities: { history: true, cowork: true } } });
    expect(typeof on.history?.restore).toBe("function"); expect(typeof on.cowork?.patchBeat).toBe("function");
    await off.teardown(); await on.teardown();
  });
});
