// O2-1: la caja local del invitado (IndexedDB de mentira): sobrevive a la recarga, admite dos beats y no pierde el
// beat cuando el navegador no puede guardarlo.
import { describe, expect, it } from "vitest";
import { createGuestBeatBox, GUEST_BOX_DB, GuestBoxFull, type GuestBeatMeta } from "../../src/features/guest/guestBeatBox";
import { createFakeIndexedDb, quotaError } from "../helpers/fakeIndexedDb";

const meta = (name: string): GuestBeatMeta => ({ name, bpm: "98", key: "Dm", tags: ["trap"], rating: 4, color: "#111111", color2: "#222222", image_base64: "" });
const file = (text: string) => new Blob([text], { type: "audio/mpeg" });
const ids = () => { let n = 0; return () => `id-${++n}`; };
const box = (idb: ReturnType<typeof createFakeIndexedDb> | null, capacity?: number) => createGuestBeatBox({ idb: idb as unknown as IDBFactory | null, newId: ids(), capacity });

describe("caja del invitado", () => {
  it("el beat sigue ahí tras recargar, con su archivo, sus metadatos y su clave de importación", async () => {
    const disk = new Map();
    const first = box(createFakeIndexedDb(disk));
    const added = await first.add({ file: file("audio"), fileName: "vanta.mp3", meta: meta("Vanta") });
    expect(first.persisted(added.id)).toBe(true);
    await first.update(added.id, { meta: { ...meta("Vanta II"), rating: 5 } });

    const reloaded = box(createFakeIndexedDb(disk));
    const [kept] = await reloaded.list();
    expect(kept).toMatchObject({ id: added.id, order: 0, fileName: "vanta.mp3", idempotencyKey: added.idempotencyKey, accountId: null, meta: { name: "Vanta II", rating: 5 } });
    expect([kept.file instanceof Blob, kept.file!.size, kept.file!.type]).toEqual([true, 5, "audio/mpeg"]);
  });
  it("la caja de un invitado guarda un beat y ninguno más", async () => {
    const guest = box(null);
    await guest.add({ file: file("a"), fileName: "a.mp3", meta: meta("A") });
    await expect(guest.add({ file: file("b"), fileName: "b.mp3", meta: meta("B") })).rejects.toBeInstanceOf(GuestBoxFull);
    expect((await guest.list()).map((beat) => beat.meta.name)).toEqual(["A"]);
  });
  it("con sitio para dos, los guarda en su orden y ninguno más; quitar uno deja sitio y no vuelve tras recargar", async () => {
    const disk = new Map();
    const guest = box(createFakeIndexedDb(disk), 2);
    const a = await guest.add({ file: file("a"), fileName: "a.mp3", meta: meta("A") });
    const b = await guest.add({ file: file("b"), fileName: "b.mp3", meta: meta("B") });
    expect((await guest.list()).map((beat) => [beat.meta.name, beat.order])).toEqual([["A", 0], ["B", 1]]);
    expect(a.idempotencyKey).not.toBe(b.idempotencyKey);
    await expect(guest.add({ file: file("c"), fileName: "c.mp3", meta: meta("C") })).rejects.toBeInstanceOf(GuestBoxFull);
    await guest.remove(a.id);
    const c = await guest.add({ file: file("c"), fileName: "c.mp3", meta: meta("C") });
    expect(c.order).toBe(2);
    expect((await box(createFakeIndexedDb(disk)).list()).map((beat) => beat.meta.name)).toEqual(["B", "C"]);
  });
  it("anota la cuenta a la que se asignó un beat, y actualizar uno que ya no está no hace nada", async () => {
    const disk = new Map();
    const guest = box(createFakeIndexedDb(disk));
    const a = await guest.add({ file: file("a"), fileName: "a.mp3", meta: meta("A") });
    expect(await guest.update(a.id, { accountId: "cuenta-1" })).toMatchObject({ accountId: "cuenta-1", meta: { name: "A" } });
    expect((await box(createFakeIndexedDb(disk)).list())[0].accountId).toBe("cuenta-1");
    expect(await guest.update("no-existe", { accountId: "x" })).toBeNull();
  });
  it("un WAV se guarda antes de tener su MP3; el MP3 se guarda una sola vez y sobrevive a la recarga", async () => {
    const disk = new Map();
    const guest = box(createFakeIndexedDb(disk));
    const wav = { file: new Blob(["wav"], { type: "audio/wav" }), fileName: "a.wav" };
    const a = await guest.add({ file: null, fileName: "", wav, meta: meta("A") });
    expect((await box(createFakeIndexedDb(disk)).list())[0]).toMatchObject({ file: null, fileName: "", wav: { fileName: "a.wav" } });
    // Una edición y la llegada del MP3 a la vez: ninguna pisa a la otra.
    const master = new File(["mp3"], "a.mp3", { type: "audio/mpeg" });
    await Promise.all([guest.update(a.id, { meta: meta("A2") }), guest.keepMaster(a.id, master)]);
    expect(await guest.list()).toEqual([expect.objectContaining({ file: master, fileName: "a.mp3", meta: meta("A2") })]);
    // Ya tiene MP3: otro no lo sustituye.
    await guest.keepMaster(a.id, new File(["otro"], "b.mp3", { type: "audio/mpeg" }));
    const [kept] = await box(createFakeIndexedDb(disk)).list();
    expect([kept.fileName, kept.meta.name, kept.file!.size]).toEqual(["a.mp3", "A2", 3]);
    expect(await guest.keepMaster("no-existe", master)).toBeNull();
    await expect(guest.add({ file: null, fileName: "", meta: meta("B") })).rejects.toThrow("MP3 or its WAV");
  });
  it("sin sitio para el MP3, la pestaña lo conserva y el navegador sigue guardando el beat con su WAV, sin avisar de que se perderá", async () => {
    const idb = createFakeIndexedDb();
    const guest = box(idb);
    const a = await guest.add({ file: null, fileName: "", wav: { file: new Blob(["wav"], { type: "audio/wav" }), fileName: "a.wav" }, meta: meta("A") });
    idb.faults.abortTx = ({ mode }) => (mode === "readwrite" ? quotaError() : null);
    const master = new File(["mp3"], "a.mp3", { type: "audio/mpeg" });
    expect(await guest.keepMaster(a.id, master)).toMatchObject({ file: master, fileName: "a.mp3" });
    expect(guest.persisted(a.id)).toBe(true);
    expect((await guest.list())[0]).toMatchObject({ file: master, wav: { fileName: "a.wav" } });
    idb.faults.abortTx = undefined;
    expect([...idb.dump(GUEST_BOX_DB, "beats")!.values()]).toEqual([expect.objectContaining({ id: a.id, file: null })]);
  });
  it("entre pestañas manda la copia del navegador: un MP3 ya guardado por otra no se pisa, y un beat que otra ya migró no vuelve", async () => {
    const disk = new Map();
    const one = box(createFakeIndexedDb(disk)); const other = box(createFakeIndexedDb(disk));
    const a = await one.add({ file: null, fileName: "", wav: { file: new Blob(["wav"], { type: "audio/wav" }), fileName: "a.wav" }, meta: meta("A") });
    await other.list();
    const first = new File(["primero"], "a.mp3", { type: "audio/mpeg" });
    expect(await other.keepMaster(a.id, first)).toMatchObject({ fileName: "a.mp3" });
    // Esta pestaña aún no lo sabe: al guardar su MP3 se queda con el que ya había.
    expect(await one.keepMaster(a.id, new File(["segundo, otros bytes"], "a.mp3", { type: "audio/mpeg" }))).toMatchObject({ file: first });
    expect((await box(createFakeIndexedDb(disk)).list())[0].file!.size).toBe(first.size);

    // La otra pestaña lo migró (y lo quitó): guardar aquí el MP3 no lo resucita.
    await other.remove(a.id);
    const second = box(createFakeIndexedDb(disk), 2);
    const c = await second.add({ file: null, fileName: "", wav: { file: new Blob(["wav"], { type: "audio/wav" }), fileName: "c.wav" }, meta: meta("C") });
    await box(createFakeIndexedDb(disk)).remove(c.id);
    expect(await second.keepMaster(c.id, new File(["mp3"], "c.mp3", { type: "audio/mpeg" }))).toBeNull();
    expect(await second.list()).toEqual([]);
    expect(await box(createFakeIndexedDb(disk)).list()).toEqual([]);
  });
  it("sin espacio o sin IndexedDB el beat vive en la pestaña y la caja dice que no sobrevivirá a la recarga", async () => {
    const idb = createFakeIndexedDb();
    idb.faults.abortTx = () => quotaError();
    const full = box(idb);
    const kept = await full.add({ file: file("a"), fileName: "a.mp3", meta: meta("A") });
    expect(full.persisted(kept.id)).toBe(false);
    expect((await full.list()).map((beat) => beat.meta.name)).toEqual(["A"]);
    expect(idb.dump(GUEST_BOX_DB, "beats").size).toBe(0);
    // Cuando vuelve a haber sitio, el siguiente guardado lo deja en el navegador.
    idb.faults.abortTx = undefined;
    await full.update(kept.id, { meta: meta("A2") });
    expect(full.persisted(kept.id)).toBe(true);

    const none = box(null);
    const memory = await none.add({ file: file("b"), fileName: "b.mp3", meta: meta("B") });
    expect(none.persisted(memory.id)).toBe(false);
    expect(await none.list()).toHaveLength(1);
  });
});
