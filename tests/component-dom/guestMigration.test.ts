// @vitest-environment jsdom
// Los beats del invitado entran en la cuenta por la importación normal (servidor y Telegram de mentira). Casos:
// corte y reanudación sin duplicar ni reenviar, límite + 1, otra cuenta, varias
// pestañas, nombre repetido y reintentos.
import { describe, expect, it, vi } from "vitest";
import { createCatalogCommandsApi } from "../../src/features/library/catalog/catalogCommandsApi";
import { CatalogApiError } from "../../src/features/library/catalog/catalogHttp";
import { createCatalogMutations, createLocalOperationRefStore, type TransferOutcome } from "../../src/features/library/catalog/catalogMutations";
import { createCatalogTransfer } from "../../src/features/library/catalog/catalogTransfer";
import { DirectUnavailableError } from "../../src/features/library/catalog/catalogDirectTypes";
import { createGuestBeatBox, type GuestBeatMeta } from "../../src/features/guest/guestBeatBox";
import { migrateGuestBeats, startGuestMigration, type GuestMigrationPorts } from "../../src/features/guest/guestMigration";
import { createWebWavMaster } from "../../src/features/import/webWavMaster";
import { UnconvertibleWavError } from "../../src/features/import/unconvertibleWavError";
import { createCatalogFakeCommands, type FakeCommandsOptions } from "../helpers/catalogFakeCommands";
import { createFakeIndexedDb, quotaError } from "../helpers/fakeIndexedDb";

vi.mock("../../src/features/import/webWavMaster", () => ({ createWebWavMaster: vi.fn() }));

const meta = (name: string): GuestBeatMeta => ({ name, bpm: "98", key: "Dm", tags: ["trap"], rating: 4, color: "#111111", color2: "#222222", image_base64: "" });
const mp3 = (n: number) => new Blob([new Uint8Array(n)], { type: "audio/mpeg" });
const wav = (n: number) => new Blob([new Uint8Array(n)], { type: "audio/wav" });

function harness(options: FakeCommandsOptions = {}, idb: ReturnType<typeof createFakeIndexedDb> | null = null) {
  const server = createCatalogFakeCommands({ beats: [], ...options });
  const common = { fetchImpl: server.fetchImpl, baseUrl: () => "https://cloud.invalid/api", token: () => "tok", csrf: () => "c", headers: () => ({ era: "era-fake", epoch: "1" }) };
  const transfer = createCatalogTransfer({ ...common, direct: server.directPort, sleep: async () => {}, pollIntervalMs: 1 });
  const stored = new Map<string, string>();
  const mutations = createCatalogMutations({ commands: createCatalogCommandsApi(common), transfer, accountId: () => "acc-1", refStore: createLocalOperationRefStore({ getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => { stored.set(k, v); } }), prepareFiles: async (files) => files });
  let n = 0;
  // La migración vale para cualquier número de beats guardados, aunque hoy un invitado guarde uno.
  const box = createGuestBeatBox({ idb: idb as unknown as IDBFactory | null, capacity: 2, newId: () => `id-${++n}` });
  const ports: GuestMigrationPorts = { box, accountId: "acc-1", importBeat: mutations.importBeat, newKey: () => `key-${++n}` };
  const sent = () => server.directSent.map((message) => message.filename);
  return { server, mutations, box, ports, sent };
}

describe("migración del invitado", () => {
  it("los dos beats entran, primero el último añadido, cada uno una vez, y la caja queda vacía", async () => {
    const h = harness();
    await h.box.add({ file: mp3(100), fileName: "uno.mp3", meta: meta("Uno") });
    await h.box.add({ file: mp3(200), fileName: "dos.mp3", wav: { file: wav(300), fileName: "dos.wav" }, meta: meta("Dos") });
    expect(await migrateGuestBeats(h.ports)).toEqual({ imported: ["Dos", "Uno"], waiting: 0, limit: false });
    expect(h.sent()).toEqual(["dos.mp3", "dos.wav", "uno.mp3"]);
    expect(await h.box.list()).toEqual([]);
    // Otra pasada no tiene nada que hacer.
    expect(await migrateGuestBeats(h.ports)).toEqual({ imported: [], waiting: 0, limit: false });
    expect(h.sent()).toHaveLength(3);
  });
  it("un WAV que se guardó sin su MP3 (se cerró la galería antes) lo recibe y lo guarda antes de enviar nada", async () => {
    const h = harness();
    const original = new File([new Uint8Array(300)], "tres.wav", { type: "audio/wav" });
    await h.box.add({ file: null, fileName: "", wav: { file: original, fileName: "tres.wav" }, meta: meta("Tres") });
    // Si hoy no se puede hacer, el beat espera en la caja y no sale nada.
    vi.mocked(createWebWavMaster).mockRejectedValueOnce(new Error("decode failed"));
    expect(await migrateGuestBeats(h.ports)).toEqual({ imported: [], waiting: 1, limit: false });
    expect(h.sent()).toEqual([]);
    expect((await h.box.list())[0]).toMatchObject({ file: null, accountId: "acc-1" });

    const master = new File([new Uint8Array(120)], "tres.mp3", { type: "audio/mpeg" });
    vi.mocked(createWebWavMaster).mockResolvedValueOnce(master);
    expect(await migrateGuestBeats(h.ports)).toEqual({ imported: ["Tres"], waiting: 0, limit: false });
    expect(vi.mocked(createWebWavMaster).mock.calls.map(([wav]) => [wav.name, wav.size])).toEqual([["tres.wav", 300], ["tres.wav", 300]]);
    expect(h.sent()).toEqual(["tres.mp3", "tres.wav"]);
    expect(await h.box.list()).toEqual([]);
  });
  it("un WAV que nunca se podrá convertir sale de la caja una sola vez, con su motivo, y no se vuelve a intentar", async () => {
    const h = harness();
    vi.mocked(createWebWavMaster).mockClear();
    await h.box.add({ file: null, fileName: "", wav: { file: new File([new Uint8Array(300)], "roto.wav", { type: "audio/wav" }), fileName: "roto.wav" }, meta: meta("Roto") });
    vi.mocked(createWebWavMaster).mockRejectedValue(new UnconvertibleWavError("Could not convert WAV to MASTER MP3 at 320 kbps. Unable to decode audio data"));
    const landed: Array<[string, string | null]> = []; const failed: string[][] = []; const results: unknown[] = []; const waits: number[] = [];
    const run = startGuestMigration({ ...h.ports, onLanded: (id, beatId) => landed.push([id, beatId]), onFailed: (name, reason) => failed.push([name, reason]) }, (result) => results.push(result), { set: (_fn, ms) => waits.push(ms), clear: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(results).toEqual([{ imported: [], waiting: 0, limit: false }]);
    expect(failed).toEqual([["Roto", "Could not convert WAV to MASTER MP3 at 320 kbps. Unable to decode audio data"]]);
    expect(await h.box.list()).toEqual([]);
    expect(landed).toEqual([["id-1", null]]);
    // Nada pendiente: no hay otra vuelta ni otra decodificación.
    expect(waits).toEqual([]);
    run.again(); await new Promise((resolve) => setTimeout(resolve, 0));
    expect(createWebWavMaster).toHaveBeenCalledTimes(1);
    expect(h.sent()).toEqual([]);
    run.stop();
    vi.mocked(createWebWavMaster).mockReset();
  });
  it("el aviso de un WAV que no se puede convertir no se pierde aunque la migración se detenga a mitad de la pasada", async () => {
    const h = harness();
    await h.box.add({ file: null, fileName: "", wav: { file: new File([new Uint8Array(300)], "roto.wav", { type: "audio/wav" }), fileName: "roto.wav" }, meta: meta("Roto") });
    let refuse!: (error: Error) => void;
    vi.mocked(createWebWavMaster).mockReturnValueOnce(new Promise<File>((_resolve, reject) => { refuse = reject; }));
    const failed: string[] = []; const results: unknown[] = [];
    const run = startGuestMigration({ ...h.ports, onFailed: (name) => failed.push(name) }, (result) => results.push(result), { set: () => 0, clear: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Se sale de la galería mientras se decodifica el WAV.
    run.stop();
    refuse(new UnconvertibleWavError("Could not convert WAV to MASTER MP3 at 320 kbps. Unable to decode audio data"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await h.box.list()).toEqual([]);
    expect(results).toEqual([]);
    expect(failed).toEqual(["Roto"]);
  });
  it("sin sitio en el navegador para el MP3 recién hecho, el beat entra igual con ese MP3 y no se queda esperando", async () => {
    const idb = createFakeIndexedDb();
    const h = harness({}, idb);
    const original = new File([new Uint8Array(300)], "cuatro.wav", { type: "audio/wav" });
    const added = await h.box.add({ file: null, fileName: "", wav: { file: original, fileName: "cuatro.wav" }, meta: meta("Cuatro") });
    await h.box.update(added.id, { accountId: "acc-1" });
    // A partir de aquí el navegador no admite ninguna escritura.
    idb.faults.abortTx = ({ mode }) => (mode === "readwrite" ? quotaError() : null);
    const master = new File([new Uint8Array(120)], "cuatro.mp3", { type: "audio/mpeg" });
    vi.mocked(createWebWavMaster).mockResolvedValueOnce(master);
    expect(await migrateGuestBeats(h.ports)).toEqual({ imported: ["Cuatro"], waiting: 0, limit: false });
    expect(h.server.directSent.map((message) => [message.filename, message.size])).toEqual([["cuatro.mp3", 120], ["cuatro.wav", 300]]);
    expect(await h.box.list()).toEqual([]);
  });
  it("un corte a mitad deja el beat en la caja con su cuenta anotada; al reintentar sigue la misma operación y no reenvía lo ya recibido", async () => {
    const h = harness();
    await h.box.add({ file: mp3(200), fileName: "dos.mp3", wav: { file: wav(300), fileName: "dos.wav" }, meta: meta("Dos") });
    // El primer archivo llega; a partir de ahí el transporte se cae.
    const send = h.server.directPort.send; let calls = 0; let down = true;
    h.server.directPort.send = async (input, opts) => { if (++calls >= 2 && down) throw new DirectUnavailableError("SESSION"); return send(input, opts); };
    expect(await migrateGuestBeats(h.ports)).toEqual({ imported: [], waiting: 1, limit: false });
    const [kept] = await h.box.list();
    expect(kept).toMatchObject({ accountId: "acc-1", idempotencyKey: "id-2" });
    expect(h.sent()).toEqual(["dos.mp3"]);

    down = false;
    expect(await migrateGuestBeats(h.ports)).toEqual({ imported: ["Dos"], waiting: 0, limit: false });
    expect(h.sent()).toEqual(["dos.mp3", "dos.wav"]);
    expect(await h.box.list()).toEqual([]);
  });
  it("si el beat ya quedó confirmado y la caja no llegó a borrarlo, no se sube otra vez ni se duplica", async () => {
    const h = harness();
    const beat = await h.box.add({ file: mp3(100), fileName: "uno.mp3", meta: meta("Uno") });
    // Como en la migración, las claves de archivo quedan con el beat antes de crear la operación.
    const first = await h.mutations.importBeat({ beat: { ...beat.meta, tags: ["trap"], image_base64: null }, files: { master: new File([beat.file], beat.fileName, { type: "audio/mpeg" }), wav: null }, resume: { idempotencyKey: beat.idempotencyKey, guest: true, persistKeys: async (keys) => { await h.box.update(beat.id, { fileKeys: keys }); } } });
    expect(first.status).toBe("committed");
    expect(await migrateGuestBeats(h.ports)).toEqual({ imported: ["Uno"], waiting: 0, limit: false });
    expect(h.sent()).toEqual(["uno.mp3"]);
    expect(await h.box.list()).toEqual([]);
  });
  it("tras recargar a mitad, la misma importación sigue cifrando con las claves guardadas con el beat: ni operación nueva ni reenvío", async () => {
    const disk = new Map();
    const h = harness({}, createFakeIndexedDb(disk));
    await h.box.add({ file: mp3(200), fileName: "dos.mp3", wav: { file: wav(300), fileName: "dos.wav" }, meta: meta("Dos") });
    const send = h.server.directPort.send; let calls = 0; let down = true;
    h.server.directPort.send = async (input, opts) => { if (++calls >= 2 && down) throw new DirectUnavailableError("SESSION"); return send(input, opts); };
    expect(await migrateGuestBeats(h.ports)).toEqual({ imported: [], waiting: 1, limit: false });
    // La pestaña se cierra. Lo que queda en el navegador: el beat con su cuenta y las claves de su importación, una por archivo.
    const reloaded = createGuestBeatBox({ idb: createFakeIndexedDb(disk) as unknown as IDBFactory, capacity: 2 });
    const [kept] = await reloaded.list();
    expect(kept.fileKeys!.map((k) => [k.slotKey, k.raw.byteLength])).toEqual([["MASTER", 32], ["FILES:0", 32]]);
    const [op] = h.server.transfers();
    expect(h.server.transferKeys.get(op.operationId)!.map((k) => [k.keyId, k.key])).toEqual(kept.fileKeys!.map((k) => [k.keyId, Buffer.from(k.raw).toString("base64url")]));
    down = false;
    expect(await migrateGuestBeats({ ...h.ports, box: reloaded })).toEqual({ imported: ["Dos"], waiting: 0, limit: false });
    expect(h.server.transfers()).toHaveLength(1);
    expect(h.server.directSent.map((m) => [m.filename, m.keyId])).toEqual([["dos.mp3", kept.fileKeys![0].keyId], ["dos.wav", kept.fileKeys![1].keyId]]);
    for (const m of h.server.directSent) expect((await h.server.openSent(m)).byteLength).toBe(m.size);
    expect(await reloaded.list()).toEqual([]);
  });
  it("cuenta llena: entra un beat por encima del límite; el siguiente se queda en la caja y se avisa del límite", async () => {
    const h = harness({ beats: [{ id: "g0", version: 1, name: "Ya estaba", bpm: "90", key: "Am", tags: [], rating: 0, state: "ACTIVE" } as never], quotaMax: 1 });
    await h.box.add({ file: mp3(100), fileName: "uno.mp3", meta: meta("Uno") });
    await h.box.add({ file: mp3(200), fileName: "dos.mp3", meta: meta("Dos") });
    expect(await migrateGuestBeats(h.ports)).toEqual({ imported: ["Dos"], waiting: 1, limit: true });
    expect((await h.box.list()).map((beat) => beat.meta.name)).toEqual(["Uno"]);
    expect(h.sent()).toEqual(["dos.mp3"]);
  });
  it("un beat anotado para otra cuenta no se importa en esta", async () => {
    const h = harness();
    const other = await h.box.add({ file: mp3(100), fileName: "uno.mp3", meta: meta("Uno") });
    await h.box.update(other.id, { accountId: "otra-cuenta" });
    await h.box.add({ file: mp3(200), fileName: "dos.mp3", meta: meta("Dos") });
    expect(await migrateGuestBeats(h.ports)).toEqual({ imported: ["Dos"], waiting: 0, limit: false });
    expect((await h.box.list()).map((beat) => [beat.meta.name, beat.accountId])).toEqual([["Uno", "otra-cuenta"]]);
  });
});

describe("migración del invitado: decisiones", () => {
  const committed = { status: "committed", operationId: "op", beatId: "b", version: "1", revision: "1", operation: {} } as TransferOutcome;
  const ready = async () => { let n = 0; const box = createGuestBeatBox({ idb: null, newId: () => `id-${++n}` }); await box.add({ file: mp3(10), fileName: "a.mp3", meta: meta("Vanta") }); return { box, newKey: () => `key-${++n}` }; };

  it("nombre repetido en la cuenta: entra con otro nombre y otra clave", async () => {
    const base = await ready();
    const importBeat = vi.fn<GuestMigrationPorts["importBeat"]>().mockRejectedValueOnce(new CatalogApiError(409, "NAME_TAKEN", "taken", { name: "Vanta" })).mockResolvedValueOnce(committed);
    expect(await migrateGuestBeats({ ...base, accountId: "acc-1", importBeat })).toEqual({ imported: ["Vanta 2"], waiting: 0, limit: false });
    expect(importBeat.mock.calls.map(([input]) => [input.beat.name, input.resume.idempotencyKey, input.resume.guest])).toEqual([["Vanta", "id-2", true], ["Vanta 2", "key-3", true]]);
  });
  it("nombre repetido que el servidor descubre al terminar la subida: también entra con otro nombre", async () => {
    const base = await ready();
    const taken = { status: "failed", operationId: "op", beatId: "b", operation: null, retained: true, error: new CatalogApiError(409, "NAME_TAKEN", "taken") } as TransferOutcome;
    const importBeat = vi.fn<GuestMigrationPorts["importBeat"]>().mockResolvedValueOnce(taken).mockResolvedValueOnce(committed);
    expect(await migrateGuestBeats({ ...base, accountId: "acc-1", importBeat })).toEqual({ imported: ["Vanta 2"], waiting: 0, limit: false });
  });
  it("una operación terminada sin beat se repite con clave nueva y claves de archivo nuevas; una incierta espera con las mismas", async () => {
    const base = await ready();
    const failed = { status: "failed", operationId: "op", beatId: "b", operation: null, retained: true, error: null } as TransferOutcome;
    const fileKey = (keyId: string) => [{ slotKey: "MASTER", keyId, raw: new Uint8Array(32).fill(1) }];
    // Cada importación guarda sus claves antes de crear la operación (lo hace importBeat por `persistKeys`).
    const importBeat = vi.fn<GuestMigrationPorts["importBeat"]>()
      .mockImplementationOnce(async ({ resume }) => { await resume.persistKeys!(fileKey("k-1")); return failed; })
      .mockImplementationOnce(async ({ resume }) => { await resume.persistKeys!(fileKey("k-2")); return { status: "uncertain", operationId: "op2", beatId: "b", parts: ["MASTER:0"], operation: null }; });
    expect(await migrateGuestBeats({ ...base, accountId: "acc-1", importBeat })).toEqual({ imported: [], waiting: 1, limit: false });
    expect(importBeat.mock.calls.map(([input]) => [input.resume.idempotencyKey, input.resume.keys?.map((k) => k.keyId) ?? null])).toEqual([["id-2", null], ["key-3", null]]);
    expect((await base.box.list())[0]).toMatchObject({ idempotencyKey: "key-3", fileKeys: fileKey("k-2") });
    importBeat.mockResolvedValueOnce(committed);
    await migrateGuestBeats({ ...base, accountId: "acc-1", importBeat });
    expect([importBeat.mock.calls[2][0].resume.idempotencyKey, importBeat.mock.calls[2][0].resume.keys]).toEqual(["key-3", fileKey("k-2")]);
  });
  it("solo una pestaña importa a la vez", async () => {
    const base = await ready();
    const importBeat = vi.fn<GuestMigrationPorts["importBeat"]>().mockResolvedValue(committed);
    const busy = { request: vi.fn(async (_name: string, _options: unknown, run: (lock: unknown) => unknown) => run(null)) } as unknown as Pick<LockManager, "request">;
    expect(await migrateGuestBeats({ ...base, accountId: "acc-1", importBeat, locks: busy })).toBeNull();
    expect(importBeat).not.toHaveBeenCalled();
    const free = { request: vi.fn(async (_name: string, _options: unknown, run: (lock: unknown) => unknown) => run({})) } as unknown as Pick<LockManager, "request">;
    expect(await migrateGuestBeats({ ...base, accountId: "acc-1", importBeat, locks: free })).toMatchObject({ imported: ["Vanta"] });
  });
  it("reintenta sola con esperas crecientes mientras algo siga pendiente; con el plan lleno espera a que cambie la capacidad", async () => {
    const base = await ready();
    const importBeat = vi.fn<GuestMigrationPorts["importBeat"]>().mockRejectedValueOnce(new Error("sin red")).mockRejectedValueOnce(new CatalogApiError(409, "QUOTA_EXCEEDED", "quota", {})).mockResolvedValueOnce(committed);
    const waits: Array<{ fn: () => void; ms: number }> = []; const results: unknown[] = [];
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const run = startGuestMigration({ ...base, accountId: "acc-1", importBeat }, (result) => results.push(result), { set: (fn, ms) => waits.push({ fn, ms }), clear: () => {} });
    await settle();
    expect([results, waits.map((wait) => wait.ms)]).toEqual([[{ imported: [], waiting: 1, limit: false }], [5000]]);
    waits[0].fn(); await settle();
    expect(results[1]).toEqual({ imported: [], waiting: 1, limit: true });
    expect(waits).toHaveLength(1);
    run.again(); await settle();
    expect(results[2]).toEqual({ imported: ["Vanta"], waiting: 0, limit: false });
    expect(waits).toHaveLength(1);
    run.stop();
  });
});
