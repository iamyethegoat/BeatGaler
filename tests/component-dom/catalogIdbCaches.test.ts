// @vitest-environment node
// M3.6 — Caracterización de los adaptadores IndexedDB de las tres cachés locales del catálogo Web (arranque rápido E66, prefijos E71,
// portadas E79) sobre un doble mínimo de IndexedDB (tests/helpers/fakeIndexedDb.ts). Fijan lo OBSERVABLE: nombre de base de datos, stores, versión,
// claves, formato de los registros, orden de expulsión y qué hace cada caché ante un fallo de IndexedDB. Escritas contra el código previo a la
// refactorización y deben seguir en verde después, con las correcciones de confirmación y plazo de X34.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeIndexedDb, quotaError } from "../helpers/fakeIndexedDb";
import { bytesOf, settle } from "../helpers/testUtils";
import { createFirstBlockCache, entryKey, indexedDbFirstBlockBackend, type FirstBlockIdentity } from "../../src/features/library/catalog/catalogFirstBlockCache";
import { createPrefixCache } from "../../src/features/library/catalog/catalogPrefixCache";
import { PREFIX_BYTES } from "../../src/features/library/catalog/catalogStreamSource";
import { createArtworkCache } from "../../src/features/library/catalog/catalogArtworkCache";
import { CATALOG_IDB_TIMEOUTS as T } from "../../src/features/library/catalog/catalogIdb";
import type { CatalogPage } from "../../src/features/library/catalog/catalogApi";
import { Sha256 } from "../../src/features/library/catalog/catalogSha256";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
/** El plazo (ms) sale SIEMPRE de las constantes de catalogIdb: la prueba no fija ningún valor como requisito. */
async function expectAtDeadline<V>(operation: Promise<V>, expected: V, deadlineMs: number) {
  const pending = Symbol("pending");
  let result: V | typeof pending = pending;
  void operation.then((value) => { result = value; });
  await vi.advanceTimersByTimeAsync(deadlineMs - 1);
  expect(result).toBe(pending);
  await vi.advanceTimersByTimeAsync(1);
  expect(result).toEqual(expected);
}
/** Con relojes simulados una espera normal no avanza el doble de IndexedDB: avanza el tiempo hasta que la operación termina. */
const drive = async <V,>(op: Promise<V>): Promise<V> => {
  let done = false; let value: V | undefined;
  void op.then((v) => { done = true; value = v; });
  for (let i = 0; i < 200 && !done; i++) await vi.advanceTimersByTimeAsync(5);
  expect(done).toBe(true);
  return value as V;
};
const sha = (b: Uint8Array) => new Sha256().update(b).digestHex();
const blob = (n: number, fill = 7) => new Blob([new Uint8Array(n).fill(fill)]);
const disk = async (idb: ReturnType<typeof createFakeIndexedDb>, db: string, store: string) => { await settle(); return idb.dump(db, store); };
const sortedKeys = (m: Map<string, unknown> | undefined) => [...(m?.keys() ?? [])].sort();

// ---------------------------------------------------------------- arranque rápido (E66)
const ID: FirstBlockIdentity = { accountId: "u1", vaultId: "v", era: "era-1", epoch: "1", generationId: "gen-1" };
const page = (n = 3): CatalogPage => ({
  items: Array.from({ length: n }, (_, i) => ({ id: `b${i}`, version: "1", name: `beat ${i}`, tags: [], rating: 3 })),
  startOrdinal: 0, nextCursor: "n", previousCursor: null, resumeCursor: "r", revision: "rev-1", totalMatched: n, totalLibrary: n,
}) as unknown as CatalogPage;
function firstBlock(idb = createFakeIndexedDb(), extra: { now?: () => number; readTimeoutMs?: number } = {}) {
  const backend = indexedDbFirstBlockBackend(idb as unknown as IDBFactory);
  return { idb, backend, cache: createFirstBlockCache({ backend, ...extra }) };
}

describe("IndexedDB · arranque rápido (primer bloque)", () => {
  it("abre/crea beatgaler-catalog-first-block v2 con las stores `entries` y `meta` (keyPath key); guarda y lee por clave; persiste entre instancias", async () => {
    let t = 0; const { idb, cache } = firstBlock(undefined, { now: () => ++t });
    expect(await cache.write(ID, "q", page())).toEqual({ ok: true });
    expect(idb.opens).toEqual([{ name: "beatgaler-catalog-first-block", version: 2 }]);
    const db = idb.databases.get("beatgaler-catalog-first-block")!;
    expect(db.version).toBe(2); expect([...db.stores.keys()]).toEqual(["entries", "meta"]); expect(db.stores.get("entries")!.keyPath).toBe("key"); expect(db.stores.get("meta")!.keyPath).toBe("key");
    expect(sortedKeys(idb.dump("beatgaler-catalog-first-block", "entries"))).toEqual([entryKey(ID, "q")]);
    const stored = idb.dump("beatgaler-catalog-first-block", "entries")!.get(entryKey(ID, "q")) as Record<string, unknown>;
    expect(stored).toMatchObject({ v: 1, accountId: "u1", queryKey: "q", revision: "rev-1", totalLibrary: 3, key: entryKey(ID, "q"), savedAt: 1 });
    expect(idb.dump("beatgaler-catalog-first-block", "meta")!.get(entryKey(ID, "q"))).toEqual({ key: entryKey(ID, "q"), savedAt: 1 }); // la fecha, aparte del bloque
    const again = firstBlock(idb).cache; // «recarga»: instancia nueva sobre el mismo almacenamiento
    expect((await again.read(ID, "q"))?.page.items.map((i) => i.id)).toEqual(["b0", "b1", "b2"]);
    expect(await again.read({ ...ID, epoch: "2" }, "q")).toBeNull();
  });

  it("poda por antigüedad (savedAt): conserva las 8 más recientes de la cuenta y borra las demás del disco (también su fecha), sin leer los bloques", async () => {
    let t = 0; const { idb, cache } = firstBlock(undefined, { now: () => ++t });
    for (let i = 0; i < 8; i++) await cache.write(ID, `q${i}`, page());
    const ops: string[] = []; idb.faults.failRequest = ({ store, op }) => { ops.push(`${store}.${op}`); return null; };
    for (let i = 8; i < 11; i++) await cache.write(ID, `q${i}`, page());
    const kept = Array.from({ length: 8 }, (_, i) => entryKey(ID, `q${i + 3}`)).sort();
    expect(sortedKeys(idb.dump("beatgaler-catalog-first-block", "entries"))).toEqual(kept);
    expect(sortedKeys(idb.dump("beatgaler-catalog-first-block", "meta"))).toEqual(kept);
    expect(ops.filter((op) => op === "entries.getAll" || op === "entries.get")).toEqual([]); // con la cuenta llena, guardar no lee ningún bloque
    expect(ops.filter((op) => op === "meta.getAll")).toHaveLength(3);
  });

  it("una base v1 (sin `meta`) se actualiza a v2 conservando las copias; las que no tienen fecha son las primeras en podarse", async () => {
    const idb = createFakeIndexedDb();
    const legacy = (q: string) => ({ v: 1, ...ID, key: entryKey(ID, q), queryKey: q, revision: "rev-1", savedAt: 1000, bytes: 1, totalMatched: 3, totalLibrary: 3, page: { items: page().items, startOrdinal: 0, nextCursor: null, previousCursor: null, resumeCursor: "r" } });
    idb.databases.set("beatgaler-catalog-first-block", { version: 1, stores: new Map([["entries", { keyPath: "key", data: new Map(["old0", "old1"].map((q) => [entryKey(ID, q), legacy(q)])) }]]) });
    let t = 0; const { cache } = firstBlock(idb, { now: () => ++t });
    expect((await cache.read(ID, "old0"))?.page.items.length).toBe(3);
    expect(idb.databases.get("beatgaler-catalog-first-block")!.version).toBe(2);
    for (let i = 0; i < 7; i++) await cache.write(ID, `q${i}`, page()); // 9 copias de la cuenta → sale una de v1, aunque su savedAt interno sea mayor
    expect(sortedKeys(idb.dump("beatgaler-catalog-first-block", "entries"))).toHaveLength(8);
    expect(sortedKeys(idb.dump("beatgaler-catalog-first-block", "entries")).filter((k) => k.endsWith("old0") || k.endsWith("old1"))).toHaveLength(1);
  });

  it("invalidateAccount / dropBeat / usage operan sobre el disco; corrupto → se borra al leer", async () => {
    const { idb, cache } = firstBlock();
    await cache.write(ID, "q1", page()); await cache.write({ ...ID, accountId: "u2" }, "q1", page(1));
    expect(await cache.usage("u1")).toMatchObject({ entries: 1 });
    expect(await cache.dropBeat("u1", "b0")).toBe(1); expect(sortedKeys(idb.dump("beatgaler-catalog-first-block", "entries"))).toEqual([entryKey({ ...ID, accountId: "u2" }, "q1")]);
    await cache.write(ID, "q2", page()); expect(await cache.invalidateAccount("u1")).toBe(1);
    idb.dump("beatgaler-catalog-first-block", "entries")!.set(entryKey({ ...ID, accountId: "u2" }, "q1"), { key: entryKey({ ...ID, accountId: "u2" }, "q1"), v: 9 });
    expect(await cache.read({ ...ID, accountId: "u2" }, "q1")).toBeNull();
    await settle(); expect(idb.dump("beatgaler-catalog-first-block", "entries")!.size).toBe(0);
  });

  it("errores: abrir falla → sin copia / `error` sin lanzar y SE REINTENTA abrir en la operación siguiente; bloqueado = fallo; transacción abortada = `error`", async () => {
    const { idb, cache } = firstBlock();
    idb.faults.failOpen = new Error("blocked by browser");
    expect(await cache.read(ID, "q")).toBeNull(); expect(await cache.write(ID, "q", page())).toEqual({ ok: false, reason: "error" });
    expect(await cache.usage("u1")).toEqual({ entries: 0, bytes: 0 }); expect(await cache.invalidateAccount("u1")).toBe(0);
    idb.faults.failOpen = null; idb.faults.blockOpen = true;
    expect(await cache.write(ID, "q", page())).toEqual({ ok: false, reason: "error" });
    idb.faults.blockOpen = false;
    expect(await cache.write(ID, "q", page())).toEqual({ ok: true }); // abrir se reintenta tras un fallo (no se cachea el rechazo)
    expect(idb.opens.length).toBe(6); // read, write, usage, invalidate, write(bloqueado), write(ok): cada operación reabre tras el fallo
    idb.faults.abortTx = ({ mode }) => (mode === "readwrite" ? new Error("aborted") : null);
    expect(await cache.write(ID, "q2", page())).toEqual({ ok: false, reason: "error" });
    expect(sortedKeys(idb.dump("beatgaler-catalog-first-block", "entries"))).toEqual([entryKey(ID, "q")]); // la transacción abortada no dejó nada
  });

  it("cuota: libera TODAS las demás copias y reintenta una vez (ok); si sigue llena → `quota`", async () => {
    const { idb, cache } = firstBlock();
    await cache.write({ ...ID, accountId: "otra" }, "q", page()); await cache.write(ID, "old", page());
    let fails = 1; idb.faults.abortTx = ({ mode }) => (mode === "readwrite" && fails-- > 0 ? quotaError() : null);
    expect(await cache.write(ID, "new", page())).toEqual({ ok: true });
    expect(sortedKeys(idb.dump("beatgaler-catalog-first-block", "entries"))).toEqual([entryKey(ID, "new")]);
    idb.faults.abortTx = ({ mode }) => (mode === "readwrite" ? quotaError() : null);
    expect(await cache.write(ID, "x", page())).toEqual({ ok: false, reason: "quota" });
  });

  it("lectura lenta (abrir no responde) → sin copia dentro del plazo; onversionchange cierra la conexión y la siguiente operación reabre", async () => {
    const slow = firstBlock(undefined, { readTimeoutMs: 20 }); slow.idb.faults.hangOpen = true;
    expect(await slow.cache.read(ID, "q")).toBeNull(); expect(await slow.cache.candidates("u1")).toEqual([]);
    const { idb, cache } = firstBlock();
    await cache.write(ID, "q", page()); expect(idb.opens.length).toBe(1);
    const h = idb.handles.at(-1)!; (h as unknown as { onversionchange: () => void }).onversionchange();
    expect(h.closed).toBe(true);
    expect(await cache.read(ID, "q")).not.toBeNull(); expect(idb.opens.length).toBe(2);
  });

  it("si open no responde, la lectura devuelve ausencia en su plazo y la escritura falla en el suyo (constantes de primer bloque)", async () => {
    vi.useFakeTimers();
    const { idb, cache } = firstBlock();
    idb.faults.hangOpen = true;
    await expectAtDeadline(cache.read(ID, "q"), null, T.firstBlock.read);
    await expectAtDeadline(cache.write(ID, "q", page()), { ok: false, reason: "error" }, T.firstBlock.write);
  });

  it("open lento (responde a los 400 ms): la operación vencida no apaga la caché; la siguiente lee y escribe", async () => {
    vi.useFakeTimers();
    const { idb, cache } = firstBlock();
    idb.faults.openDelayMs = 400; expect(T.firstBlock.read).toBeLessThan(400); expect(T.firstBlock.write).toBeGreaterThan(400);
    await expectAtDeadline(cache.read(ID, "q"), null, T.firstBlock.read); // vence esperando la apertura
    await vi.advanceTimersByTimeAsync(400);
    expect(await drive(cache.write(ID, "q", page()))).toEqual({ ok: true });
    expect((await drive(cache.read(ID, "q")))?.page.items.length).toBe(3);
    expect(sortedKeys(idb.dump("beatgaler-catalog-first-block", "entries"))).toEqual([entryKey(ID, "q")]);
    expect(idb.opens.length).toBe(1); // la misma apertura sirvió a todas
  });

  it("al vencer el plazo de la escritura se aborta la transacción y la siguiente operación está sana", async () => {
    vi.useFakeTimers();
    const { idb, cache } = firstBlock();
    expect(await drive(cache.write(ID, "q0", page()))).toEqual({ ok: true }); // abre y crea la base
    idb.faults.hangTx = true;
    await expectAtDeadline(cache.write(ID, "q", page()), { ok: false, reason: "error" }, T.firstBlock.write);
    expect(idb.aborts.count).toBeGreaterThan(0);
    idb.faults.hangTx = false; await vi.advanceTimersByTimeAsync(10);
    expect(await drive(cache.write(ID, "q2", page()))).toEqual({ ok: true });
    expect(sortedKeys(idb.dump("beatgaler-catalog-first-block", "entries"))).toEqual([entryKey(ID, "q0"), entryKey(ID, "q2")].sort());
  });
});

// ---------------------------------------------------------------- prefijos (E71)
const PDB = "beatgaler-catalog-prefix";
function prefix(opts: { maxBytes?: number; now?: () => number } = {}, idb = createFakeIndexedDb()) {
  vi.stubGlobal("indexedDB", idb);
  return { idb, cache: createPrefixCache({ backend: "indexeddb", ...opts }) };
}
const putPrefix = (c: ReturnType<typeof createPrefixCache>, f: Uint8Array, account = "a") => c.put({ account, fileSha256: sha(f), fileSize: f.length, bytes: f.subarray(0, PREFIX_BYTES), source: "pack" });

describe("IndexedDB · prefijos de audio", () => {
  it("abre/crea beatgaler-catalog-prefix v1, store `prefixes` sin keyPath, clave cuenta|sha; guarda, lee, persiste y verifica el hash propio", async () => {
    const { idb, cache } = prefix(); const f = bytesOf(300_000, 1);
    expect(await putPrefix(cache, f)).toBe(true);
    const db = idb.databases.get(PDB)!;
    expect(db.version).toBe(1); expect([...db.stores.keys()]).toEqual(["prefixes"]); expect(db.stores.get("prefixes")!.keyPath).toBeNull();
    expect(sortedKeys(await disk(idb, PDB, "prefixes"))).toEqual([`a|${sha(f)}`]);
    const stored = idb.dump(PDB, "prefixes")!.get(`a|${sha(f)}`) as { bytes: Uint8Array; fileSize: number; source: string; prefixSha256: string };
    expect(stored).toMatchObject({ fileSize: 300_000, source: "pack", prefixSha256: sha(f.subarray(0, PREFIX_BYTES)) }); expect(stored.bytes.byteLength).toBe(PREFIX_BYTES);
    const again = prefix({}, idb).cache; // recarga
    expect((await again.get("a", sha(f)))!.bytes).toEqual(f.subarray(0, PREFIX_BYTES));
    expect(await again.get("b", sha(f))).toBeNull(); expect(await again.has("a", sha(f))).toBe(true);
    expect(await again.usage("a")).toEqual({ entries: 1, bytes: PREFIX_BYTES });
    stored.bytes[0] ^= 0xff; // bytes dañados en disco → se descarta
    expect(await again.get("a", sha(f))).toBeNull(); expect(sortedKeys(await disk(idb, PDB, "prefixes"))).toEqual([]);
    // Ola 2: entrada de antes (128 KiB exactos, hash propio correcto) ≠ 2 trozos BGE1 en claro → se descarta y su sitio queda libre
    const old = f.subarray(0, 131_072);
    idb.dump(PDB, "prefixes")!.set(`a|${sha(f)}`, { ...stored, bytes: old.slice(), prefixSha256: sha(old) });
    const after = prefix({}, idb).cache;
    expect(await after.get("a", sha(f))).toBeNull(); expect(sortedKeys(await disk(idb, PDB, "prefixes"))).toEqual([]);
    expect(await after.put({ account: "a", fileSha256: sha(f), fileSize: f.length, bytes: old, source: "pack" })).toBe(false); // tampoco se acepta al guardar
  });

  it("LRU por bytes: expulsa el de menor `lastUsed` en memoria; el uso (get) NO se persiste → tras recargar el índice sale solo de las claves y lo de visitas anteriores sale antes que lo usado en esta; un prefijo mayor que el tope se guarda y se expulsa a sí mismo", async () => {
    let t = 1000; const { idb, cache } = prefix({ maxBytes: 2 * PREFIX_BYTES, now: () => t });
    const [fa, fb, fc] = [bytesOf(200_000, 1), bytesOf(200_000, 2), bytesOf(200_000, 3)];
    await putPrefix(cache, fa); t += 10; await putPrefix(cache, fb); t += 10;
    await cache.get("a", sha(fa)); t += 10; // «a» se usa (solo en el índice en memoria)
    await putPrefix(cache, fc); // excede el tope → sale la menos usada = «b»
    expect(sortedKeys(await disk(idb, PDB, "prefixes"))).toEqual([`a|${sha(fa)}`, `a|${sha(fc)}`].sort());
    expect(cache.metrics).toMatchObject({ evictions: 1, entries: 2, bytes: 2 * PREFIX_BYTES });
    // tras recargar, el índice se construye con las claves (sin leer los 128 KiB de cada entrada): lo guardado en visitas anteriores cuenta
    // como lo menos usado, así que «c», usado en esta visita, se queda y sale «a»
    t += 10; const re = prefix({ maxBytes: 2 * PREFIX_BYTES, now: () => t }, idb).cache; const fd = bytesOf(200_000, 4);
    const ops: string[] = []; idb.faults.failRequest = ({ op }) => { ops.push(op); return null; };
    expect(await re.get("a", sha(fc))).not.toBeNull(); t += 10;
    await putPrefix(re, fd);
    expect(sortedKeys(await disk(idb, PDB, "prefixes"))).toEqual([`a|${sha(fc)}`, `a|${sha(fd)}`].sort());
    // el índice no recorre los valores: una lectura de claves; los únicos valores leídos son el del get
    expect(ops.filter((op) => op === "getAllKeys")).toHaveLength(1);
    expect(ops.filter((op) => op === "getAll")).toEqual([]);
    expect(ops.filter((op) => op === "get")).toHaveLength(1);
    idb.faults.failRequest = undefined;
    const tiny = prefix({ maxBytes: 1000 }); const fe = bytesOf(200_000, 5);
    expect(await putPrefix(tiny.cache, fe)).toBe(true); expect(tiny.cache.metrics).toMatchObject({ entries: 0, bytes: 0, evictions: 1 }); expect((await disk(tiny.idb, PDB, "prefixes"))!.size).toBe(0);
  });

  it("dropAccount / drop / keys sobre el disco", async () => {
    const { idb, cache } = prefix(); const [f1, f2] = [bytesOf(1000, 1), bytesOf(1000, 2)];
    await putPrefix(cache, f1); await putPrefix(cache, f2); await putPrefix(cache, f1, "b");
    expect([...(await cache.keys("a"))].sort()).toEqual([sha(f1), sha(f2)].sort());
    await cache.drop("a", sha(f1)); await cache.dropAccount("a");
    expect(sortedKeys(await disk(idb, PDB, "prefixes"))).toEqual([`b|${sha(f1)}`]);
  });

  it("error al abrir: el índice no carga → `available:false` y trabaja en memoria esta sesión; el rechazo de abrir queda CACHEADO (no reintenta)", async () => {
    const { idb, cache } = prefix(); const f = bytesOf(1000, 1);
    idb.faults.failOpen = new Error("private mode");
    expect(await cache.get("a", sha(f))).toBeNull(); // lectura: safe → miss
    expect(await putPrefix(cache, f)).toBe(true); // el índice no carga → memoria
    expect(cache.available).toBe(false); expect(await cache.has("a", sha(f))).toBe(true); expect((await cache.get("a", sha(f)))!.bytes.byteLength).toBe(1000);
    expect(idb.databases.size).toBe(0);
    // el rechazo de open() se cachea: aunque el navegador ya funcione, una caché que falló una vez no reabre
    const solo = prefix(); const g = bytesOf(2000, 2); expect(await putPrefix(solo.cache, g)).toBe(true);
    const re = prefix({}, solo.idb).cache; solo.idb.faults.failOpen = new Error("x");
    expect(await re.get("a", sha(g))).toBeNull(); solo.idb.faults.failOpen = null;
    expect(await re.get("a", sha(g))).toBeNull();
  });

  it("devuelve put=false si falla la petición o si se aborta la transacción después del éxito de la petición", async () => {
    const { idb, cache } = prefix(); const [f1, f2] = [bytesOf(1000, 1), bytesOf(1000, 2)];
    await putPrefix(cache, f1); // carga el índice y crea la base
    idb.faults.failRequest = ({ op }) => (op === "put" ? quotaError() : null);
    expect(await putPrefix(cache, f2)).toBe(false); expect(cache.metrics.rejected).toBe(1);
    idb.faults.failRequest = undefined;
    idb.faults.abortTx = ({ mode }) => (mode === "readwrite" ? quotaError() : null);
    expect(await putPrefix(cache, f2)).toBe(false);
    expect(cache.metrics).toMatchObject({ puts: 1, rejected: 2, entries: 1 });
    expect(sortedKeys(await disk(idb, PDB, "prefixes"))).toEqual([`a|${sha(f1)}`]);
  });

  it("si el recorrido del índice vence (plazo de índice), devuelve vacío SIN apagar la caché ni pasarla a memoria; después vuelve a leer el disco", async () => {
    const { idb, cache } = prefix(); const f = bytesOf(1000, 1); await putPrefix(cache, f);
    const again = prefix({}, idb).cache; // recarga: el índice se lee del disco
    idb.faults.hangTx = true;
    vi.useFakeTimers();
    await expectAtDeadline(again.keys("a"), new Set(), T.prefix.index);
    expect(again.available).toBe(true);
    idb.faults.hangTx = false; await vi.advanceTimersByTimeAsync(10);
    expect([...(await drive(again.keys("a")))]).toEqual([sha(f)]); // el índice se reintenta y sigue siendo IndexedDB
    expect(await drive(again.put({ account: "a", fileSha256: sha(bytesOf(2000, 3)), fileSize: 2000, bytes: bytesOf(2000, 3), source: "pack" }))).toBe(true);
    expect(sortedKeys(idb.dump(PDB, "prefixes"))).toHaveLength(2);
  });

  it("acierto con el recorrido del índice colgado: get vuelve en el plazo de lectura y dos get seguidos comparten UN solo recorrido", async () => {
    const { idb, cache } = prefix(); const f = bytesOf(1000, 1); await putPrefix(cache, f);
    const again = prefix({}, idb).cache; // índice aún sin cargar
    idb.faults.hangCursor = true; const c0 = idb.cursors.count;
    vi.useFakeTimers();
    let r1: unknown = "pending"; let r2: unknown = "pending";
    void again.get("a", sha(f)).then((v) => { r1 = v; });
    await vi.advanceTimersByTimeAsync(T.prefix.read);
    expect(r1).not.toBe("pending"); expect((r1 as { bytes: Uint8Array }).bytes.byteLength).toBe(1000); // no esperó el índice
    void again.get("a", sha(f)).then((v) => { r2 = v; });
    await vi.advanceTimersByTimeAsync(T.prefix.read);
    expect(r2).not.toBe("pending");
    expect(idb.cursors.count - c0).toBe(1); // una sola carga compartida
    await vi.advanceTimersByTimeAsync(T.prefix.index);
    expect(again.available).toBe(true);
  });

  it("si open no responde: el get falla en el plazo de lectura y el put en índice + escritura", async () => {
    vi.useFakeTimers();
    const { idb, cache } = prefix();
    idb.faults.hangOpen = true;
    const f = bytesOf(1000);
    await expectAtDeadline(cache.get("a", sha(f)), null, T.prefix.read);
    await expectAtDeadline(putPrefix(cache, f), false, T.prefix.index + T.prefix.write);
  });

  it("open lento (responde a los 400 ms): el get vencido no apaga la caché; el put siguiente se guarda en IndexedDB y se lee", async () => {
    vi.useFakeTimers();
    const { idb, cache } = prefix(); const f = bytesOf(1000, 1);
    idb.faults.openDelayMs = 400; expect(T.prefix.read).toBeLessThan(400); expect(T.prefix.write).toBeGreaterThan(400);
    await expectAtDeadline(cache.get("a", sha(f)), null, T.prefix.read);
    await vi.advanceTimersByTimeAsync(400);
    expect(await drive(putPrefix(cache, f))).toBe(true);
    expect((await drive(cache.get("a", sha(f))))!.bytes.byteLength).toBe(1000);
    expect(cache.available).toBe(true);
    expect(sortedKeys(idb.dump(PDB, "prefixes"))).toEqual([`a|${sha(f)}`]);
    expect(idb.opens.length).toBe(1);
  });

  it("lectura que no responde → miss en el plazo de lectura; al vencer una escritura se aborta la transacción y la siguiente funciona", async () => {
    const { idb, cache } = prefix(); const [f, g] = [bytesOf(1000, 1), bytesOf(1000, 2)]; await putPrefix(cache, f);
    const again = prefix({}, idb).cache; await again.keys("a"); // índice cargado
    idb.faults.hangTx = true;
    vi.useFakeTimers();
    await expectAtDeadline(again.get("a", sha(f)), null, T.prefix.read);
    const before = idb.aborts.count;
    await expectAtDeadline(putPrefix(again, g), false, T.prefix.write);
    expect(idb.aborts.count).toBeGreaterThan(before);
    idb.faults.hangTx = false; await vi.advanceTimersByTimeAsync(10);
    expect(await drive(putPrefix(again, g))).toBe(true);
    expect((await drive(again.get("a", sha(g))))!.bytes.byteLength).toBe(1000);
    expect(sortedKeys(idb.dump(PDB, "prefixes"))).toEqual([`a|${sha(f)}`, `a|${sha(g)}`].sort());
  });
});

// ---------------------------------------------------------------- portadas (E79)
const ADB = "beatgaler-catalog-artwork";
function artwork(opts: { maxBytes?: number; maxEntryBytes?: number; touchEveryMs?: number; now?: () => number } = {}, idb = createFakeIndexedDb()) {
  vi.stubGlobal("indexedDB", idb);
  return { idb, cache: createArtworkCache(opts) };
}

describe("IndexedDB · portadas originales", () => {
  it("abre/crea beatgaler-catalog-artwork v1 con stores `meta` y `blobs` (sin keyPath, clave = key); guarda juntos, lee, persiste; una portada por beat", async () => {
    const { idb, cache } = artwork();
    expect(await cache.put({ key: "A|1|f-1|3", account: "A", beatId: "b1", blob: blob(100, 1) })).toBe(true);
    const db = idb.databases.get(ADB)!;
    expect(db.version).toBe(1); expect([...db.stores.keys()].sort()).toEqual(["blobs", "meta"]); expect(db.stores.get("meta")!.keyPath).toBeNull(); expect(db.stores.get("blobs")!.keyPath).toBeNull();
    expect(sortedKeys(idb.dump(ADB, "meta"))).toEqual(["A|1|f-1|3"]); expect(sortedKeys(idb.dump(ADB, "blobs"))).toEqual(["A|1|f-1|3"]);
    expect(idb.dump(ADB, "meta")!.get("A|1|f-1|3")).toMatchObject({ key: "A|1|f-1|3", account: "A", beatId: "b1", size: 100 });
    const again = artwork({}, idb).cache;
    expect(new Uint8Array(await (await again.get("A|1|f-1|3"))!.arrayBuffer())).toEqual(new Uint8Array(100).fill(1));
    expect(await again.get("B|1|f-1|3")).toBeNull();
    await again.put({ key: "A|1|f-2|4", account: "A", beatId: "b1", blob: blob(50) }); // reemplazo: borra la anterior de AMBAS stores
    expect(sortedKeys(idb.dump(ADB, "meta"))).toEqual(["A|1|f-2|4"]); expect(sortedKeys(idb.dump(ADB, "blobs"))).toEqual(["A|1|f-2|4"]);
    expect(await again.usage("A")).toEqual({ entries: 1, bytes: 50 });
    await again.dropBeat("A", "b1"); expect(idb.dump(ADB, "meta")!.size + idb.dump(ADB, "blobs")!.size).toBe(0);
  });

  it("LRU por bytes con el último uso PERSISTIDO (touch ≥ touchEveryMs): expulsa la menos usada; la recién guardada nunca; tope por entrada", async () => {
    let t = 1000; const mk = (idb?: ReturnType<typeof createFakeIndexedDb>) => artwork({ maxBytes: 250, maxEntryBytes: 120, touchEveryMs: 10, now: () => t }, idb);
    const { idb, cache } = mk();
    await cache.put({ key: "k-a", account: "A", beatId: "a", blob: blob(100) }); t += 100;
    await cache.put({ key: "k-b", account: "A", beatId: "b", blob: blob(100) }); t += 100;
    expect(await cache.put({ key: "k-big", account: "A", beatId: "big", blob: blob(121) })).toBe(false);
    expect(await cache.get("k-a")).not.toBeNull(); await settle(); t += 100;
    expect((idb.dump(ADB, "meta")!.get("k-a") as { lastUsed: number }).lastUsed).toBe(1200); // el uso se escribió en disco
    const re = mk(idb).cache; await re.put({ key: "k-c", account: "A", beatId: "c", blob: blob(100) });
    expect(sortedKeys(idb.dump(ADB, "meta"))).toEqual(["k-a", "k-c"]); expect(sortedKeys(idb.dump(ADB, "blobs"))).toEqual(["k-a", "k-c"]);
    expect(re.metrics).toMatchObject({ evictions: 1, bytes: 200, entries: 2 });
    const solo = artwork({ maxBytes: 50, now: () => t }); await solo.cache.put({ key: "k-z", account: "A", beatId: "z", blob: blob(100) });
    expect(sortedKeys(solo.idb.dump(ADB, "meta"))).toEqual(["k-z"]); // la recién guardada sobrevive aunque exceda sola el tope
  });

  it("error al abrir (índice ilegible) → trabaja en memoria esta sesión (put=true, nada en disco); el rechazo de abrir queda cacheado", async () => {
    const { idb, cache } = artwork(); idb.faults.failOpen = new Error("blocked");
    expect(await cache.get("k1")).toBeNull();
    expect(await cache.put({ key: "k2", account: "A", beatId: "b2", blob: blob(10) })).toBe(true);
    expect((await cache.get("k2"))!.size).toBe(10); expect(idb.databases.size).toBe(0);
    idb.faults.failOpen = null; // sigue en memoria: el backend ya se sustituyó
    await cache.put({ key: "k3", account: "A", beatId: "b3", blob: blob(10) }); expect(idb.databases.size).toBe(0);
  });

  it("errores de escritura: cuota/aborto/petición fallida → put=false y NADA queda (ni meta ni blob); lectura fallida → miss y el registro se elimina del disco", async () => {
    const { idb, cache } = artwork(); await cache.put({ key: "k1", account: "A", beatId: "b1", blob: blob(40) });
    idb.faults.abortTx = ({ mode }) => (mode === "readwrite" ? quotaError() : null);
    expect(await cache.put({ key: "k2", account: "A", beatId: "b2", blob: blob(10) })).toBe(false);
    idb.faults.abortTx = undefined; idb.faults.failRequest = ({ op, store }) => (op === "put" && store === "blobs" ? quotaError() : null);
    expect(await cache.put({ key: "k3", account: "A", beatId: "b3", blob: blob(10) })).toBe(false);
    idb.faults.failRequest = undefined;
    expect(sortedKeys(idb.dump(ADB, "meta"))).toEqual(["k1"]); expect(sortedKeys(idb.dump(ADB, "blobs"))).toEqual(["k1"]);
    idb.faults.failRequest = ({ op }) => (op === "get" ? new Error("io") : null);
    expect(await cache.get("k1")).toBeNull(); idb.faults.failRequest = undefined; await settle();
    expect(idb.dump(ADB, "meta")!.size + idb.dump(ADB, "blobs")!.size).toBe(0); expect(cache.metrics).toMatchObject({ misses: 1, entries: 0, bytes: 0 });
  });

  it("si open no responde, el get devuelve ausencia en el plazo de lectura y el put falla en lectura (índice) + escritura", async () => {
    vi.useFakeTimers();
    const { idb, cache } = artwork();
    idb.faults.hangOpen = true;
    const entry = { key: "k1", account: "A", beatId: "b1", blob: blob(10) };
    await expectAtDeadline(cache.get("k1"), null, T.artwork.read);
    await expectAtDeadline(cache.put(entry), false, T.artwork.read + T.artwork.write);
  });

  it("open lento (responde a los 400 ms): el índice vencido no apaga la caché; el put siguiente se guarda en IndexedDB y se lee", async () => {
    vi.useFakeTimers();
    const { idb, cache } = artwork();
    idb.faults.openDelayMs = T.artwork.read + 400; // llega después del plazo de lectura, antes del de escritura
    expect(T.artwork.write).toBeGreaterThan(T.artwork.read + 400);
    const entry = { key: "k1", account: "A", beatId: "b1", blob: blob(10) };
    await expectAtDeadline(cache.get("k1"), null, T.artwork.read);
    await vi.advanceTimersByTimeAsync(400);
    expect(await drive(cache.put(entry))).toBe(true);
    expect((await drive(cache.get("k1")))?.size).toBe(10);
    expect(sortedKeys(idb.dump(ADB, "meta"))).toEqual(["k1"]); expect(sortedKeys(idb.dump(ADB, "blobs"))).toEqual(["k1"]);
    expect(idb.opens.length).toBe(1);
  });

  it("al vencer el plazo de escritura se aborta la transacción y la siguiente operación está sana (no queda nada a medias)", async () => {
    const { idb, cache } = artwork();
    expect(await cache.put({ key: "k0", account: "A", beatId: "b0", blob: blob(10) })).toBe(true); // índice cargado, base creada
    idb.faults.hangTx = true;
    vi.useFakeTimers();
    await expectAtDeadline(cache.put({ key: "k1", account: "A", beatId: "b1", blob: blob(10) }), false, T.artwork.write);
    expect(idb.aborts.count).toBeGreaterThan(0);
    idb.faults.hangTx = false; await vi.advanceTimersByTimeAsync(10);
    expect(await drive(cache.put({ key: "k2", account: "A", beatId: "b2", blob: blob(10) }))).toBe(true);
    expect(sortedKeys(idb.dump(ADB, "meta"))).toEqual(["k0", "k2"]); expect(sortedKeys(idb.dump(ADB, "blobs"))).toEqual(["k0", "k2"]);
  });

  it("lectura vencida de una portada → miss en el plazo de lectura SIN borrar la entrada; get no espera a forget; la siguiente lectura sana la encuentra", async () => {
    const { idb, cache } = artwork();
    await cache.put({ key: "k0", account: "A", beatId: "b0", blob: blob(10) });
    const again = artwork({}, idb).cache; await again.usage("A"); // índice cargado
    idb.faults.hangTx = true;
    vi.useFakeTimers();
    await expectAtDeadline(again.get("k0"), null, T.artwork.read); // vuelve en el plazo de lectura: no espera ningún borrado
    await vi.advanceTimersByTimeAsync(T.artwork.write + 10);
    idb.faults.hangTx = false;
    expect(sortedKeys(idb.dump(ADB, "meta"))).toEqual(["k0"]); expect(sortedKeys(idb.dump(ADB, "blobs"))).toEqual(["k0"]); // nada borrado
    expect((await drive(again.get("k0")))?.size).toBe(10); // la lectura sana encuentra la portada
  });

  it("registro sin imagen: get devuelve miss sin esperar el borrado, aunque el borrado esté colgado (forget con su propio plazo)", async () => {
    const { idb, cache } = artwork();
    await cache.put({ key: "k0", account: "A", beatId: "b0", blob: blob(10) });
    const again = artwork({}, idb).cache; await again.usage("A");
    idb.dump(ADB, "blobs")!.delete("k0"); // registro sin imagen
    idb.faults.hangWrites = true;
    vi.useFakeTimers();
    await expectAtDeadline(again.get("k0"), null, 1); // no espera el plazo de escritura del borrado
    await vi.advanceTimersByTimeAsync(T.artwork.write + 10); // el borrado vence solo, sin colgar nada
    expect(again.metrics).toMatchObject({ misses: 1, entries: 0 });
  });
});

// ---------------------------------------------------------------- módulo común (catalogIdb)
describe("catalogIdb · inyección uniforme y LRU", () => {
  it("las tres cachés aceptan un IDBFactory inyectado (sin tocar el global) y usan la misma base de datos que con el global", async () => {
    const idb = createFakeIndexedDb(); const f = bytesOf(1000, 1);
    expect(await createPrefixCache({ idb: idb as unknown as IDBFactory }).put({ account: "a", fileSha256: sha(f), fileSize: 1000, bytes: f, source: "pack" })).toBe(true);
    expect(await createArtworkCache({ idb: idb as unknown as IDBFactory }).put({ key: "k", account: "A", beatId: "b", blob: blob(10) })).toBe(true);
    expect(await createFirstBlockCache({ backend: indexedDbFirstBlockBackend(idb as unknown as IDBFactory) }).write(ID, "q", page())).toEqual({ ok: true });
    await settle(); expect([...idb.databases.keys()].sort()).toEqual([ADB, PDB, "beatgaler-catalog-first-block"].sort());
    expect(createPrefixCache({ idb: null }).available).toBe(true); // sin IndexedDB: memoria
    expect(indexedDbFirstBlockBackend(null)).toBeNull();
  });

  it("evictLeastRecentlyUsed: menos usada primero, desempate estable, se detiene al llegar al tope y nunca expulsa la protegida", async () => {
    const { evictLeastRecentlyUsed } = await import("../../src/features/library/catalog/catalogIdb");
    const m = new Map([["a", { lastUsed: 3, size: 10 }], ["b", { lastUsed: 1, size: 10 }], ["c", { lastUsed: 1, size: 10 }], ["d", { lastUsed: 2, size: 10 }]]);
    let total = 40; const out: string[] = [];
    const n = await evictLeastRecentlyUsed(m.entries(), { totalBytes: () => total, maxBytes: 20, evict: async (k, e) => { out.push(k); total -= e.size; } });
    expect([n, out]).toEqual([2, ["b", "c"]]);
    total = 40; out.length = 0;
    expect(await evictLeastRecentlyUsed(m.entries(), { totalBytes: () => total, maxBytes: 0, protectKey: "d", evict: async (k, e) => { out.push(k); total -= e.size; } })).toBe(2); expect(out).toEqual(["b", "c"]);
  });
});
