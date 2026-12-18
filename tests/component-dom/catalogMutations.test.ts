// T13 — Cliente de mutaciones sin INDEX: PATCH con conflicto tipado (sin PATCH automático) y retry con la misma operación; trash/restore
// por lotes ≤50 con conflicto que detiene lo siguiente; import/reemplazo por operaciones C7 con preparación de archivos conservada
// (strip ID3 / ZIP inyectados), referencias de operación por cuenta (reload, cambio de cuenta), cuota, archivos retenidos tras conflicto;
// purge pendiente hasta T15; get_index/replace_index = 0 en todas las mutaciones POSTGRES.
import { createHash, randomUUID } from "node:crypto";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CatalogApiError } from "../../src/features/library/catalog/catalogApi";
import { createCatalogCommandsApi } from "../../src/features/library/catalog/catalogCommandsApi";
import { cipherSizeOf } from "../../src/features/library/catalog/catalogFileCipher";
import { beatFromCatalogDetail, createCatalogMutations, createLocalOperationRefStore, metadataPatch, type CatalogMutationsOptions, type OperationRef } from "../../src/features/library/catalog/catalogMutations";
import { createCatalogTransfer, type SlotKey } from "../../src/features/library/catalog/catalogTransfer";
import { DirectUnavailableError } from "../../src/features/library/catalog/catalogDirectTypes";
import { readBlobAsArrayBuffer } from "../../src/lib/readBlob";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";

function memoryStorage() { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, dump: () => Object.fromEntries(m) }; }
function harness(opts: Parameters<typeof createCatalogFakeCommands>[0] = {}, account = "acc-1", extra: Partial<CatalogMutationsOptions> = {}) {
  const server = createCatalogFakeCommands(opts);
  const common = { fetchImpl: server.fetchImpl, baseUrl: () => "https://cloud.invalid/api", token: () => "tok", csrf: () => "c", headers: () => ({ era: "era-fake", epoch: "1" }) };
  const commands = createCatalogCommandsApi(common);
  const transfer = createCatalogTransfer({ ...common, direct: server.directPort, sleep: async () => {}, pollIntervalMs: 1, idempotencyKey: () => `k-${Math.random().toString(36).slice(2)}` });
  const storage = memoryStorage();
  let accountId = account;
  const prepared: string[] = [];
  const mutations = createCatalogMutations({ commands, transfer, accountId: () => accountId, refStore: createLocalOperationRefStore(storage), idempotencyKey: () => `idem-${Math.random().toString(36).slice(2)}`,
    prepareFiles: async (files, beatName) => { prepared.push(`prepare:${beatName}:${[files.master && "master", files.wav && "wav", files.artwork && "artwork", files.project && "project"].filter(Boolean).join(",")}`); return { ...files, master: files.master ? new File([new Uint8Array(files.master.size)], "stripped.mp3", { type: "audio/mpeg" }) : null, project: files.project ? new File([new Uint8Array(files.project.size)], "project.zip", { type: "application/zip" }) : null, projectFlags: files.project ? { openable: true, hasFlp: true, hasAls: false, hasSamples: false } : null }; }, ...extra });
  return { server, commands, transfer, mutations, storage, prepared, setAccount: (a: string) => { accountId = a; } };
}
const blob = (n: number, type = "audio/mpeg") => new File([new Uint8Array(n)], `f${n}.bin`, { type });

describe("catalogMutations", () => {
  it("PATCH metadata-only: conflicto 409 → resultado `conflict` sin PATCH automático; retry con la misma clave de idempotencia replay; detalle SQL para la versión", async () => {
    const h = harness();
    const r1 = await h.mutations.patchBeat({ beatId: "g1", expectedVersion: "1", patch: { name: "Renamed" } });
    expect(r1.status).toBe("ok"); if (r1.status === "ok") expect(r1.beat?.version).toBe("2");
    // otro dispositivo edita; nuestro draft sigue siendo con versión 2 esperada → conflicto tipado
    h.server.externalEdit("g1");
    const r2 = await h.mutations.patchBeat({ beatId: "g1", expectedVersion: "2", patch: { bpm: "140" } });
    expect(r2.status).toBe("conflict"); if (r2.status === "conflict") { expect(r2.currentVersion).toBe("3"); expect(r2.expectedVersion).toBe("2"); }
    expect(h.server.beats.get("g1")!.bpm).not.toBe("140");
    expect(h.server.counters["PATCH /catalog/v1/beats/:id"]).toBe(2);
    // el detalle SQL da la versión actual; el retry (misma operación) reutiliza la clave: replay sin segundo efecto
    const detail = await h.mutations.getBeat("g1");
    const r3 = await h.mutations.patchBeat({ beatId: "g1", expectedVersion: detail.version, patch: { bpm: "140" }, idempotencyKey: "same-op" });
    const r4 = await h.mutations.patchBeat({ beatId: "g1", expectedVersion: detail.version, patch: { bpm: "140" }, idempotencyKey: "same-op" });
    expect([r3.status, r4.status]).toEqual(["ok", "ok"]); if (r4.status === "ok") expect(r4.replay).toBe(true);
    expect(h.server.beats.get("g1")!.version).toBe(4);
    expect(h.server.legacy).toEqual({ getLibraryIndex: 0, replaceLibraryIndex: 0 });
    // patch mínimo: los valores legacy no editados no viajan
    expect(metadataPatch({ name: "a", bpm: "1", key: "C", tags: ["x"], rating: 1, color: "#1", color2: "#2" }, { name: "a ", bpm: "2", key: "C", tags: ["x"], rating: 1, color: "#1", color2: "#2" })).toEqual({ bpm: "2" });
    const beat = beatFromCatalogDetail(detail);
    expect([beat.id, beat.cloud_status, beat.assets?.master?.object_id]).toEqual(["g1", "SYNCED", "catalog:f-g1"]);
  });

  it("trash/restore por lotes ≤50: 120 ítems → 3 lotes; un conflicto en el lote 2 detiene el 3 y el reporte nunca es éxito total; restore idempotente", async () => {
    const h = harness({ beats: fakeBeats(120) });
    const items = [...h.server.beats.values()].map((b) => ({ beatId: b.id, expectedVersion: String(b.version) }));
    h.server.externalEdit("g60"); // dentro del lote 2
    const r = await h.mutations.trashBeats(items, { idempotencyKey: "trash-1" });
    expect([r.status, r.applied.length, r.notExecuted.length, r.conflict?.batchIndex]).toEqual(["CONFLICT", 50, 70, 1]);
    expect(h.server.counters["POST /catalog/v1/beats/trash"]).toBe(2);
    expect([...h.server.beats.values()].filter((b) => b.state === "TRASH").length).toBe(50);
    const restoreItems = [...h.server.beats.values()].filter((b) => b.state === "TRASH").map((b) => ({ beatId: b.id, expectedVersion: String(b.version) }));
    const r2 = await h.mutations.restoreBeats(restoreItems, { idempotencyKey: "restore-1" });
    expect([r2.status, r2.applied.length]).toEqual(["COMPLETED", 50]);
    const r3 = await h.mutations.restoreBeats(restoreItems, { idempotencyKey: "restore-1" });
    expect(r3.status).toBe("COMPLETED"); // replay por clave (sin segundo efecto)
    expect(h.server.beats.get("g0")!.version).toBe(3);
    // purge durable (T15): 202 → pendiente con referencia por cuenta; el estado final solo llega del servidor (PURGED) y entonces se olvida la referencia
    const toTrash = [...h.server.beats.values()].slice(0, 3).map((b) => ({ beatId: b.id, expectedVersion: String(b.version) }));
    await h.mutations.trashBeats(toTrash, { idempotencyKey: "trash-for-purge" });
    const pg = await h.mutations.purgeTrash();
    expect([pg.status, pg.durable, pg.operation.progress.total]).toEqual(["pending", true, 3]);
    expect(h.mutations.pendingOperations().map((r) => r.kind)).toContain("PURGE");
    expect((await h.mutations.purgeState(pg.operationId)).status).toBe("pending");
    const fin = await h.mutations.purgeState(pg.operationId);
    expect([fin.status, fin.operation.progress.purged]).toEqual(["purged", 3]);
    expect(h.mutations.pendingOperations().map((r) => r.kind)).not.toContain("PURGE");
    expect([...h.server.beats.values()].filter((b) => b.state === "PURGED").length).toBe(3);
    expect(h.server.legacy).toEqual({ getLibraryIndex: 0, replaceLibraryIndex: 0 });
  });

  it("import: strip ID3/ZIP conservados como preparación, operación C7 (MASTER y PROJECT por Direct B: ticket → envío del navegador → recibo), progreso por etapas, commit; referencia de operación persistida y olvidada al confirmar", async () => {
    const h = harness();
    const stages: string[] = [];
    const r = await h.mutations.importBeat({ beat: { name: "Nuevo", bpm: "120", key: "Cm", tags: ["trap"], rating: 3, color: "#111", color2: "#222", image_base64: null }, files: { master: blob(3000), project: blob(500, "application/zip") }, onProgress: (p) => stages.push(`${p.stage}:${p.uploadedBytes}/${p.totalBytes}`) });
    expect(r.status).toBe("committed"); if (r.status === "committed") { expect(r.version).toBe("1"); expect(h.server.beats.get(r.beatId)?.name).toBe("Nuevo"); }
    expect(h.prepared).toEqual(["prepare:Nuevo:master,project"]);
    expect(stages[0]).toBe("preparing:0/3500"); expect(stages.at(-1)).toBe("library:3500/3500"); expect(stages.some((s) => s.startsWith("master:"))).toBe(true); expect(stages.some((s) => s.startsWith("project:"))).toBe(true);
    expect(h.server.counters["POST /catalog/v1/operations/:id/parts/:partKey/send-ticket"]).toBe(2);
    expect(h.server.counters["PUT /catalog/v1/operations/:id/parts/:partKey/direct-receipt"]).toBe(2);
    expect(h.server.directSent.map((x) => x.caption.split(" part=")[1]).sort()).toEqual(["MASTER:0", "PROJECT:0"]); // PROJECT también por el navegador, sin ruta propia en el Cloud
    expect(h.mutations.pendingOperations()).toEqual([]);
    expect(h.server.legacy).toEqual({ getLibraryIndex: 0, replaceLibraryIndex: 0 });
    await expect(h.mutations.importBeat({ beat: { name: "x", bpm: "", key: "", tags: [], rating: 0, color: "", color2: "", image_base64: null }, files: {} })).rejects.toMatchObject({ code: "INPUT_INVALID" });
  });

  it("reemplazo: conflicto de versión en el commit → `conflict` con archivos retenidos; reload recupera la referencia por cuenta; cambio de cuenta no la mezcla; cuota → error sin reintento", async () => {
    const h = harness({ transferVerifyAfterPolls: 2 });
    const original = { name: "Beat 5", bpm: "105", key: "F#m", tags: ["odd", "t5"], rating: 5, color: "", color2: "" };
    // mientras la parte se verifica, otro dispositivo edita el beat → el commit devuelve VERSION_CONFLICT y los objetos quedan retenidos
    let conflicted = false;
    const serverFetch = h.server.fetchImpl;
    const spyFetch: typeof fetch = async (input, init) => { const url = String(input); if (!conflicted && url.includes("/commit")) { conflicted = true; h.server.externalEdit("g5"); } return serverFetch(input, init); };
    const common = { fetchImpl: spyFetch, baseUrl: () => "https://cloud.invalid/api", token: () => "tok", csrf: () => "c", headers: () => ({ era: "era-fake", epoch: "1" }) };
    const storage = memoryStorage(); let account = "acc-A";
    const mutations = createCatalogMutations({ commands: createCatalogCommandsApi(common), transfer: createCatalogTransfer({ ...common, direct: h.server.directPort, sleep: async () => {}, pollIntervalMs: 1 }), accountId: () => account, refStore: createLocalOperationRefStore(storage), prepareFiles: async (f) => ({ ...f, projectFlags: null }) });
    const r = await mutations.replaceBeat({ beatId: "g5", expectedVersion: "1", original, updated: { ...original, name: "Beat 5 v2" }, files: { master: blob(2000) } });
    expect(r.status).toBe("conflict"); if (r.status === "conflict") { expect(r.retained).toBe(true); expect(r.error?.code).toBe("VERSION_CONFLICT"); }
    expect(h.server.beats.get("g5")!.name).toBe("Edited elsewhere");
    // la referencia de la operación persiste (sin tokens) y se recupera tras "recargar"
    const refs = mutations.pendingOperations(); expect(refs.map((x: OperationRef) => x.kind)).toEqual(["REPLACE"]);
    expect(JSON.stringify(storage.dump())).not.toMatch(/token|T0000/);
    const resolved = await mutations.resolvePendingTransfers();
    expect(resolved.map((x) => [x.ref.kind, x.operation?.status, x.terminal])).toEqual([["REPLACE", "CONFLICT", true]]);
    // cambio de cuenta: la lista es por cuenta
    account = "acc-B"; expect(mutations.pendingOperations()).toEqual([]);
    account = "acc-A"; expect(mutations.pendingOperations().length).toBe(1);
    // sin archivos nuevos → metadata-only → PATCH (no una transferencia vacía)
    const p = await mutations.replaceBeat({ beatId: "g6", expectedVersion: "1", original: { ...original, name: "Beat 6" }, updated: { ...original, name: "Beat 6 renamed" }, files: {} });
    expect(p.status).toBe("ok");
    expect(h.server.counters["PATCH /catalog/v1/beats/:id"]).toBe(1);
    // cuota agotada: error visible, sin reintentos ni efectos
    const q = harness({ beats: fakeBeats(3), quotaMax: 3 });
    await expect(q.mutations.importBeat({ beat: { name: "x", bpm: "", key: "", tags: [], rating: 0, color: "", color2: "", image_base64: null }, files: { master: blob(10) } })).rejects.toMatchObject({ code: "QUOTA_EXCEEDED", status: 409 });
    expect(q.server.counters["POST /catalog/v1/operations"]).toBe(1);
    expect(q.mutations.pendingOperations()).toEqual([]);
    expect(h.server.legacy).toEqual({ getLibraryIndex: 0, replaceLibraryIndex: 0 });
  });

  it("errores estables: 428 sin cabeceras no ocurre (el cliente siempre envía era/época); CatalogApiError con código del servidor", async () => {
    const h = harness();
    h.server.setFailure({ code: "LIBRARY_FROZEN", status: 409, route: /beats\/g2$/ });
    const r = await h.mutations.patchBeat({ beatId: "g2", expectedVersion: "1", patch: { name: "x" } });
    expect(r.status).toBe("error"); if (r.status === "error") expect((r.error as CatalogApiError).code).toBe("LIBRARY_FROZEN");
  });
});

describe("subida abandonada: sin nada enviado se descarta y el beat se puede repetir; si algo pudo enviarse se conserva (C7.8)", () => {
  afterEach(() => { vi.useRealTimers(); });
  const meta = (name: string) => ({ name, bpm: "", key: "", tags: [], rating: 0, color: "", color2: "", image_base64: null });
  const statuses = (h: ReturnType<typeof harness>) => h.server.transfers().map((t) => t.status);
  const SEND_TICKET = "POST /catalog/v1/operations/:id/parts/:partKey/send-ticket";
  const CANCEL = "POST /catalog/v1/operations/:id/cancel";
  /** Una importación creada y recordada que no llegó a enviar nada (p. ej. la pestaña se cerró antes del primer byte). */
  async function leftOver(h: ReturnType<typeof harness>, name: string) {
    const plainSha256 = "a".repeat(64);
    const op = await h.transfer.createOperation({ kind: "IMPORT", parts: [{ partKey: "MASTER:0", slotKey: "MASTER", role: "MASTER", partIndex: 0, plainSize: 100, plainSha256, size: cipherSizeOf(100), sha256: "b".repeat(64) }], keys: [{ slotKey: "MASTER", keyId: randomUUID(), key: "k".repeat(43), plainSha256 }], metadata: { name } }, { idempotencyKey: `old-${name}` });
    h.mutations.rememberOperation({ operationId: op.operationId, kind: "IMPORT", beatId: op.beatId, label: name, nameKey: name.toLowerCase() });
    return op.operationId;
  }

  it("sin sesión directa: queda CANCELED con la plaza liberada, la referencia se olvida y el mismo beat se sube enseguida", async () => {
    const h = harness();
    h.server.directState.ready = false;
    await expect(h.mutations.importBeat({ beat: meta("Retry"), files: { master: blob(100) } })).rejects.toMatchObject({ code: "DIRECT_UNAVAILABLE" });
    expect(statuses(h)).toEqual(["CANCELED"]); expect(h.server.transfers()[0].reservation).toMatchObject({ state: "RELEASED" });
    expect(h.mutations.pendingOperations()).toEqual([]); expect(h.server.directSent).toEqual([]);
    h.server.directState.ready = true;
    expect((await h.mutations.importBeat({ beat: meta("Retry"), files: { master: blob(100) } })).status).toBe("committed");
    expect(statuses(h)).toEqual(["CANCELED", "COMMITTED"]);
  });

  it("rechazos sin efecto agotados (cada intento informado): CANCELED y repetible, con un solo envío real en total", async () => {
    const h = harness();
    h.server.directState.faults.push("rejected", "rejected", "rejected", "rejected", "rejected");
    await expect(h.mutations.importBeat({ beat: meta("Flood"), files: { master: blob(100) } })).rejects.toMatchObject({ code: "SEND_REJECTED" });
    expect(h.server.counters[SEND_TICKET]).toBe(5); expect(statuses(h)).toEqual(["CANCELED"]); expect(h.mutations.pendingOperations()).toEqual([]);
    expect((await h.mutations.importBeat({ beat: meta("Flood"), files: { master: blob(100) } })).status).toBe("committed");
    expect(h.server.directSent).toHaveLength(1);
  });

  it("falla después de enviar (recibo rechazado): no se cancela ni se olvida, y guardar otra vez el mismo beat no reenvía", async () => {
    const h = harness();
    h.server.setFailure({ route: /direct-receipt$/, status: 409, code: "RECEIPT_CONFLICT" });
    await expect(h.mutations.importBeat({ beat: meta("Sent"), files: { master: blob(100) } })).rejects.toMatchObject({ code: "RECEIPT_CONFLICT" });
    h.server.setFailure(null);
    expect(h.server.counters[CANCEL]).toBeUndefined(); expect(statuses(h)).not.toContain("CANCELED");
    expect(h.mutations.pendingOperations()).toHaveLength(1);
    await expect(h.mutations.importBeat({ beat: meta("Sent"), files: { master: blob(100) } })).rejects.toMatchObject({ code: "OPERATION_PENDING" });
    expect(h.server.transfers()).toHaveLength(1); expect(h.server.directSent).toHaveLength(1);
  });

  it("una importación anterior sin nada enviado se descarta al guardar de nuevo el mismo beat (la nueva la sustituye)", async () => {
    const h = harness();
    const old = await leftOver(h, "Again");
    expect((await h.mutations.importBeat({ beat: meta("Again"), files: { master: blob(100) } })).status).toBe("committed");
    expect(h.server.transfer(old)?.status).toBe("CANCELED"); expect(statuses(h)).toEqual(["CANCELED", "COMMITTED"]);
    expect(h.mutations.pendingOperations()).toEqual([]);
  });

  it("al volver a añadir el beat solo se descarta lo que el servidor demuestra sin enviar: un ticket sin informe (pudo enviarse) la conserva y bloquea el reenvío", async () => {
    const h = harness();
    const unsent = await leftOver(h, "Unsent"); const dispatched = await leftOver(h, "Dispatched");
    await h.server.fetchImpl(`https://cloud.invalid/api/catalog/v1/operations/${dispatched}/parts/MASTER:0/send-ticket`, { method: "POST", headers: { "X-Catalog-Era": "era-fake", "X-Catalog-Epoch": "1" }, body: JSON.stringify({ sessionId: "ds-fake-1" }) });
    await expect(h.mutations.importBeat({ beat: meta("Dispatched"), files: { master: blob(100) } })).rejects.toMatchObject({ code: "OPERATION_PENDING" });
    expect(h.server.counters[CANCEL]).toBeUndefined();
    expect((await h.mutations.importBeat({ beat: meta("Unsent"), files: { master: blob(100) } })).status).toBe("committed");
    expect([h.server.transfer(unsent)?.status, h.server.transfer(dispatched)?.status]).toEqual(["CANCELED", "PREPARED"]);
    expect(h.mutations.pendingOperations().map((r) => r.operationId)).toEqual([dispatched]);
    expect(h.server.counters[CANCEL]).toBe(1);
  });

  it("renueva la reserva cada 5 min mientras la subida sigue y deja de hacerlo al terminar; un reemplazo (sin reserva) no renueva", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = harness();
    const RENEW = "POST /catalog/v1/operations/:id/reservation/renew";
    let release!: () => void; const held = new Promise<void>((r) => { release = r; });
    let entered!: () => void; const sending = new Promise<void>((r) => { entered = r; });
    const send = h.server.directPort.send.bind(h.server.directPort);
    h.server.directPort.send = async (input, o) => { entered(); await held; return send(input, o); };
    const job = h.mutations.importBeat({ beat: meta("Long"), files: { master: blob(100) } });
    await sending;
    await vi.advanceTimersByTimeAsync(5 * 60_000 * 2 + 1);
    expect(h.server.counters[RENEW]).toBe(2);
    release(); expect((await job).status).toBe("committed");
    await vi.advanceTimersByTimeAsync(5 * 60_000 * 3);
    expect(h.server.counters[RENEW]).toBe(2);
    const original = { name: "Beat 1", bpm: "", key: "", tags: [], rating: 0, color: "", color2: "" };
    expect((await h.mutations.replaceBeat({ beatId: "g1", expectedVersion: "1", original, updated: original, files: { master: blob(10) } })).status).toBe("committed");
    await vi.advanceTimersByTimeAsync(5 * 60_000 * 3);
    expect(h.server.counters[RENEW]).toBe(2);
  });
});

describe("nombre de beat: máximo 50 caracteres (rechazo claro, nunca recorte)", () => {
  const long = "ñ".repeat(51); const fifty = "ñ".repeat(50);
  it("patch con nombre de 50 se envía tal cual; de 51 se rechaza ANTES de cualquier petición con mensaje claro y sin tocar el beat", async () => {
    const h = harness();
    const ok = await h.mutations.patchBeat({ beatId: "g1", expectedVersion: "1", patch: { name: fifty } });
    expect(ok.status).toBe("ok"); expect(h.server.beats.get("g1")?.name).toBe(fifty);
    const before = h.server.beats.get("g1")?.name;
    const bad = await h.mutations.patchBeat({ beatId: "g1", expectedVersion: "2", patch: { name: long } });
    expect(bad).toMatchObject({ status: "error", error: { code: "INPUT_INVALID", detail: { reason: "NAME_TOO_LONG", field: "name" }, message: expect.stringContaining("50 characters") } });
    expect(h.server.beats.get("g1")?.name).toBe(before);
  });
  it("import: nombre de 51 se rechaza antes de preparar o subir archivos (el archivo original no se toca ni se renombra); 50 se importa íntegro", async () => {
    const h = harness();
    const meta = { bpm: "120", key: "Cm", tags: ["trap"], rating: 3, color: "#111", color2: "#222", image_base64: null };
    await expect(h.mutations.importBeat({ beat: { name: long, ...meta }, files: { master: blob(3000) } })).rejects.toMatchObject({ code: "INPUT_INVALID", detail: { reason: "NAME_TOO_LONG" } });
    expect(h.prepared).toEqual([]);
    const r = await h.mutations.importBeat({ beat: { name: ` ${fifty} `, ...meta }, files: { master: blob(3000) } });
    expect(r.status).toBe("committed"); if (r.status === "committed") expect(h.server.beats.get(r.beatId)?.name).toBe(fifty);
  });
  it("cuenta code points, no unidades UTF-16: 50 emojis son válidos, 51 no", async () => {
    const h = harness();
    const e15 = "🎵".repeat(50);
    expect((await h.mutations.patchBeat({ beatId: "g1", expectedVersion: "1", patch: { name: e15 } })).status).toBe("ok");
    expect(await h.mutations.patchBeat({ beatId: "g1", expectedVersion: "2", patch: { name: "🎵".repeat(51) } })).toMatchObject({ status: "error", error: { detail: { reason: "NAME_TOO_LONG" } } });
  });
});

describe("subida cifrada (BGE1, Ola 2)", () => {
  const meta = (name: string) => ({ name, bpm: "", key: "", tags: [], rating: 0, color: "", color2: "", image_base64: null });
  const patterned = (n: number, seed: number, type: string, name: string) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * seed + 11) & 0xff; return new File([b], name, { type }); };
  const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
  /** Cuerpos de POST /operations tal como salen del navegador (para buscar las claves en crudo donde no deben estar). */
  function capturing(h: ReturnType<typeof harness>) {
    const bodies: Array<{ keys: Array<{ slotKey: string; keyId: string; key: string; plainSha256: string }>; parts: Array<Record<string, unknown>> }> = [];
    const fetchImpl: typeof fetch = async (input, init) => { if (String(input).endsWith("/catalog/v1/operations") && init?.method === "POST") bodies.push(JSON.parse(String(init.body))); return h.server.fetchImpl(input, init); };
    return { bodies, fetchImpl };
  }

  it("cada operación cifra cada slot con una clave nueva; lo que guarda Telegram está cifrado y abre con la clave que recibió el Cloud; el prefijo local usa el SHA en claro", async () => {
    const masters: Array<[number, string]> = [];
    const h = harness({}, "acc-1", { onMasterPrepared: (file, spec) => { masters.push([file.size, spec.plainSha256]); } });
    const wav = patterned(70_000, 7, "audio/wav", "take.wav"); const wavBytes = new Uint8Array(await readBlobAsArrayBuffer(wav));
    expect((await h.mutations.importBeat({ beat: meta("Cifrado"), files: { master: blob(3000), wav, project: blob(500, "application/zip") } })).status).toBe("committed");
    const original = { name: "Beat 1", bpm: "", key: "", tags: [], rating: 0, color: "", color2: "" };
    expect((await h.mutations.replaceBeat({ beatId: "g1", expectedVersion: "1", original, updated: original, files: { wav } })).status).toBe("committed");
    // Una clave por slot y por operación: el mismo WAV en dos operaciones lleva dos claves distintas.
    const keys = [...h.server.transferKeys.values()];
    expect(keys.map((k) => k.map((x) => x.slotKey).sort())).toEqual([["FILES:0", "MASTER", "PROJECT"], ["FILES:0"]]);
    const all = keys.flat();
    expect(new Set(all.map((k) => k.keyId)).size).toBe(4); expect(new Set(all.map((k) => k.key)).size).toBe(4);
    // Declarado = cifrado: tamaño cifrado, SHA de los bytes que llegan a Telegram; el claro solo como plainSize/plainSha256.
    const wavParts = h.server.transfers().map((t) => t.parts.find((p) => p.slotKey === "FILES:0")!);
    expect(wavParts.map((p) => [p.plainSize, p.size, p.plainSha256])).toEqual([[70_000, cipherSizeOf(70_000), sha(wavBytes)], [70_000, cipherSizeOf(70_000), sha(wavBytes)]]);
    const sentWavs = h.server.directSent.filter((m) => m.filename === "take.wav");
    expect(sentWavs.map((m) => sha(m.sealed))).toEqual(wavParts.map((p) => p.sha256));
    expect(sentWavs[0].sealed.byteLength).toBe(cipherSizeOf(70_000));
    expect(Buffer.from(sentWavs[0].sealed).includes(Buffer.from(wavBytes.subarray(1000, 1064)))).toBe(false);
    for (const m of h.server.directSent) expect((await h.server.openSent(m)).byteLength).toBe(m.size);
    expect(Buffer.from(await h.server.openSent(sentWavs[1])).equals(Buffer.from(wavBytes))).toBe(true);
    // Cada ticket nombró el arriendo y cada envío fue con su bot.
    expect(new Set(h.server.ticketSessions)).toEqual(new Set(["ds-fake-1"])); expect(new Set(h.server.directSent.map((m) => m.transportId))).toEqual(new Set(["Bot20"]));
    expect(masters).toEqual([[3000, sha(new Uint8Array(3000))]]);
  });

  it("reanudar con la misma clave de idempotencia cifra con las mismas claves: es la misma operación, no reenvía lo recibido y las claves de quien reanuda no se tocan", async () => {
    const h = harness();
    const saved: SlotKey[][] = [];
    const resume = { idempotencyKey: "guest-1", guest: true, persistKeys: async (keys: SlotKey[]) => { saved.push(keys); } };
    const files = { master: blob(4000), wav: blob(5000, "audio/wav") };
    // Primer intento: llega el MASTER y el transporte cae antes del WAV; la operación sigue viva (algo pudo enviarse).
    const send = h.server.directPort.send; let calls = 0; let down = true;
    h.server.directPort.send = async (input, o) => { if (++calls >= 2 && down) throw new DirectUnavailableError("SESSION"); return send(input, o); };
    await expect(h.mutations.importBeat({ beat: meta("Vuelve"), files, resume })).rejects.toMatchObject({ code: "UPLOAD_FAILED" });
    expect(saved).toHaveLength(1);
    const [kept] = saved; const before = kept.map((k) => Buffer.from(k.raw).toString("hex"));
    expect(kept.map((k) => [k.slotKey, k.raw.some((b) => b !== 0)])).toEqual([["MASTER", true], ["FILES:0", true]]);
    // Segundo intento con las claves guardadas: ni claves nuevas ni otra operación; solo sale el WAV, cifrado con su clave de antes.
    down = false;
    expect((await h.mutations.importBeat({ beat: meta("Vuelve"), files, resume: { ...resume, keys: kept } })).status).toBe("committed");
    expect(saved).toHaveLength(1); expect(h.server.transfers()).toHaveLength(1);
    expect(kept.map((k) => Buffer.from(k.raw).toString("hex"))).toEqual(before);
    expect(h.server.directSent.map((m) => [m.filename, m.keyId])).toEqual([["stripped.mp3", kept[0].keyId], ["f5000.bin", kept[1].keyId]]);
    for (const m of h.server.directSent) expect((await h.server.openSent(m)).byteLength).toBe(m.size);
    // Otras claves con la misma clave de idempotencia declaran otro contenido: el Cloud lo rechaza y no sale nada.
    await expect(h.mutations.importBeat({ beat: meta("Vuelve"), files, resume: { idempotencyKey: "guest-1", guest: true } })).rejects.toMatchObject({ code: "IDEMPOTENCY_MISMATCH" });
    expect(h.server.directSent).toHaveLength(2);
  });

  it("la clave en crudo no sobrevive a la creación de la operación: durante el envío nada retiene el cuerpo que la llevaba", async () => {
    setFlagsFromString("--expose-gc"); const gc = runInNewContext("gc") as () => void;
    const h = harness(); let body: WeakRef<object> | null = null; const alive: boolean[] = [];
    const transfer = { ...h.transfer,
      createOperation: (intent: Parameters<typeof h.transfer.createOperation>[0], o: Parameters<typeof h.transfer.createOperation>[1]) => { expect(intent.keys).toHaveLength(1); body = new WeakRef(intent); return h.transfer.createOperation(intent, o); },
      uploadPart: async (args: Parameters<typeof h.transfer.uploadPart>[0]) => { await new Promise((r) => setTimeout(r, 0)); gc(); await new Promise((r) => setTimeout(r, 0)); alive.push(body?.deref() !== undefined); return h.transfer.uploadPart(args); } };
    const mutations = createCatalogMutations({ commands: h.commands, transfer, accountId: () => "acc-1", refStore: createLocalOperationRefStore(memoryStorage()), idempotencyKey: () => "idem-raw" });
    expect((await mutations.importBeat({ beat: meta("Sin clave"), files: { master: blob(900) } })).status).toBe("committed");
    expect(alive).toEqual([false]);
  });

  it("si lo cifrado al subir no es lo declarado, el Worker no envía nada (PART_BYTES_MISMATCH) y la clave no aparece en logs, errores ni almacenamiento", async () => {
    const h = harness(); const c = capturing(h);
    const logs: unknown[][] = []; const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...args: unknown[]) => { logs.push(args); }));
    try {
      // El ticket declara otro SHA cifrado (otro archivo elegido con la misma clave): no se sube ni se envía.
      const tampered: typeof fetch = async (input, init) => { const r = await c.fetchImpl(input, init); if (!String(input).endsWith("/send-ticket") || r.status !== 201) return r; const t = await r.json(); return new Response(JSON.stringify({ ...t, declaredSha256: "0".repeat(64) }), { status: 201, headers: { "content-type": "application/json" } }); };
      const common = { fetchImpl: tampered, baseUrl: () => "https://cloud.invalid/api", token: () => "tok", csrf: () => "c", headers: () => ({ era: "era-fake", epoch: "1" }) };
      const storage = memoryStorage();
      const mutations = createCatalogMutations({ commands: createCatalogCommandsApi(common), transfer: createCatalogTransfer({ ...common, direct: h.server.directPort, sleep: async () => {}, pollIntervalMs: 1 }), accountId: () => "acc-1", refStore: createLocalOperationRefStore(storage) });
      const errors: unknown[] = [];
      await mutations.importBeat({ beat: meta("Mal"), files: { master: blob(900) } }).catch((e: unknown) => errors.push(e));
      expect(errors[0]).toMatchObject({ status: 409, code: "PART_BYTES_MISMATCH" });
      expect(h.server.directSent).toEqual([]); expect(h.server.counters["POST /catalog/v1/operations/:id/parts/:partKey/send-ticket"]).toBe(1);
      // Un error del Cloud al crear la operación (cuota) con la clave en el cuerpo.
      const full = harness({ beats: fakeBeats(1), quotaMax: 1 }); const cf = capturing(full);
      const fullCommon = { ...common, fetchImpl: cf.fetchImpl };
      await createCatalogMutations({ commands: createCatalogCommandsApi(fullCommon), transfer: createCatalogTransfer({ ...fullCommon, direct: full.server.directPort, sleep: async () => {} }), accountId: () => "acc-1", refStore: createLocalOperationRefStore(storage) })
        .importBeat({ beat: meta("Lleno"), files: { master: blob(900) } }).catch((e: unknown) => errors.push(e));
      expect(errors[1]).toMatchObject({ code: "QUOTA_EXCEEDED" });
      const secrets = [...c.bodies, ...cf.bodies].flatMap((b) => b.keys.map((k) => k.key)).flatMap((k) => [k, Buffer.from(k, "base64url").toString("hex"), Buffer.from(k, "base64url").toString("base64")]);
      expect(secrets).toHaveLength(6);
      const seen = JSON.stringify([logs, errors.map((e) => ({ message: (e as Error).message, stack: (e as Error).stack, detail: (e as CatalogApiError).detail })), storage.dump()]);
      for (const secret of secrets) expect(seen.includes(secret)).toBe(false);
    } finally { for (const spy of spies) spy.mockRestore(); }
  });
});
