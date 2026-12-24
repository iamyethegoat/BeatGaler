// @vitest-environment node
// E71/Ola 2 — Caché de prefijos en claro (direccionada por contenido, 2 trozos BGE1), streaming progresivo con SHA-256 incremental y acquireStream
// del cliente de medios sobre objetos CIFRADOS (el MAIN de prefijos se prueba en catalogMainPack.test.ts). Dobles: un «Telegram» en memoria que
// guarda bytes BGE1 y descifra como el Worker (tests/helpers/bge1Telegram.ts); sin red ni MSE real (la compatibilidad MSE real está en el probe de Chrome).
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
vi.setConfig({ testTimeout: 30_000 });
import { createPrefixCache } from "../../src/features/library/catalog/catalogPrefixCache";
import { PREFIX_BYTES, feedStream, type StreamSink } from "../../src/features/library/catalog/catalogStreamSource";
import { createCatalogMediaClient } from "../../src/features/library/catalog/catalogMediaClient";
import type { DirectPort } from "../../src/features/library/catalog/catalogDirectTypes";
import { CIPHER_CHUNK_BYTES, cipherSizeOf } from "../../src/features/library/catalog/catalogFileCipher";
import { P, sameBytes } from "../helpers/bge1Fixture";
import { createBge1Telegram, type Bge1Telegram, type WireEncryption } from "../helpers/bge1Telegram";
import { bytesOf } from "../helpers/testUtils";
import { FakeManagedMediaSource } from "../helpers/fakeMediaSource";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
function sink() { const got: Uint8Array[] = []; let ended = false; let failed: Error | null = null; let duration: number | null = null; const s: StreamSink = { append: async (b) => { got.push(b.slice()); }, end: async () => { ended = true; }, fail: (e) => { failed = e; }, setDuration: (d) => { duration = d; } }; return { s, got, get ended() { return ended; }, get failed() { return failed; }, get duration() { return duration; }, all: () => { const n = got.reduce((x, b) => x + b.length, 0); const o = new Uint8Array(n); let p = 0; for (const b of got) { o.set(b, p); p += b.length; } return o; } }; }

describe("catalogPrefixCache", () => {
  it("clave = cuenta + SHA del archivo: sin mezcla de versiones ni cuentas; valida tamaño y hash; LRU por bytes", async () => {
    const c = createPrefixCache({ backend: "memory", maxBytes: 3 * PREFIX_BYTES });
    const f1 = bytesOf(300_000, 1); const f2 = bytesOf(300_000, 2);
    expect(await c.putFromBlob({ account: "a", fileSha256: sha(f1), blob: new Blob([f1 as BlobPart]) })).toBe(true);
    expect((await c.get("a", sha(f1)))!.bytes).toEqual(f1.subarray(0, PREFIX_BYTES));
    expect(await c.get("b", sha(f1))).toBeNull(); // otra cuenta
    expect(await c.get("a", sha(f2))).toBeNull(); // otra versión (otro hash)
    // prefijo con hash declarado distinto o tamaño incorrecto → rechazado
    expect(await c.put({ account: "a", fileSha256: sha(f2), fileSize: f2.length, bytes: f2.subarray(0, PREFIX_BYTES), prefixSha256: "0".repeat(64), source: "pack" })).toBe(false);
    expect(await c.put({ account: "a", fileSha256: sha(f2), fileSize: f2.length, bytes: f2.subarray(0, 1000), source: "pack" })).toBe(false);
    // el prefijo son exactamente 2 trozos en claro: uno de 128 KiB (el de antes de BGE1) ya no vale
    expect(PREFIX_BYTES).toBe(2 * P);
    expect(await c.put({ account: "a", fileSha256: sha(f2), fileSize: f2.length, bytes: f2.subarray(0, 128 * 1024), source: "stream" })).toBe(false);
    // archivo corto: el prefijo es el archivo completo
    const small = bytesOf(5000, 3); expect(await c.put({ account: "a", fileSha256: sha(small), fileSize: small.length, bytes: small, source: "pack" })).toBe(true);
    for (let i = 4; i < 9; i++) { const f = bytesOf(200_000, i); await c.putFromBlob({ account: "a", fileSha256: sha(f), blob: new Blob([f as BlobPart]) }); }
    expect(c.metrics.bytes).toBeLessThanOrEqual(3 * PREFIX_BYTES); expect(c.metrics.evictions).toBeGreaterThan(0);
    await c.dropAccount("a"); expect((await c.keys("a")).size).toBe(0);
  });
});

describe("feedStream", () => {
  const file = bytesOf(900_000, 5); const fileSha = sha(file);
  const reader = (log: Array<[number, number]>, data = file) => async (off: number, len: number) => { log.push([off, len]); return data.slice(off, off + len); };
  // Cada lectura empieza en un límite de trozo BGE1 y acaba en otro o en el final del archivo: ningún trozo cifrado se pide dos veces.
  const wholeChunks = (log: Array<[number, number]>, size: number) => { for (const [off, len] of log) { expect(off % P).toBe(0); expect((off + len) % P === 0 || off + len === size).toBe(true); } };
  it("con prefijo local: el primer append es inmediato, solo se pide el resto (desde el trozo 2), bytes contiguos y verificación SHA al final", async () => {
    const log: Array<[number, number]> = []; const k = sink();
    const r = await feedStream({ size: file.length, fileSha256: fileSha, prefix: file.slice(0, PREFIX_BYTES), read: reader(log), sink: k.s, signal: new AbortController().signal });
    expect(log[0]).toEqual([2 * P, 4 * P]); expect(log.reduce((n, x) => n + x[1], 0)).toBe(file.length - PREFIX_BYTES);
    expect(sameBytes(k.all(), file)).toBe(true); expect(k.ended).toBe(true); expect(r).toMatchObject({ prefixUsed: true, verified: true, networkBytes: file.length - PREFIX_BYTES });
    for (let i = 1; i < log.length; i++) expect(log[i][0]).toBe(log[i - 1][0] + log[i - 1][1]); // continuidad
    wholeChunks(log, file.length); expect(Math.max(...log.map((x) => x[1]))).toBeLessThanOrEqual(32 * P);
  });
  it("sin prefijo: primera lectura de 2 trozos (131.040, se ofrece para la caché) y rangos crecientes de trozos enteros; hash incorrecto → falla y no termina", async () => {
    const log: Array<[number, number]> = []; const k = sink(); let offered: Uint8Array | null = null;
    await feedStream({ size: file.length, fileSha256: fileSha, prefix: null, read: reader(log), sink: k.s, signal: new AbortController().signal, onPrefix: (h) => { offered = h; } });
    expect(log[0]).toEqual([0, 2 * P]); expect(offered!).toEqual(file.subarray(0, PREFIX_BYTES)); expect(log[2][1]).toBeGreaterThan(log[1][1]); wholeChunks(log, file.length);
    const bad = file.slice(); bad[500_000] ^= 1; const k2 = sink(); let integrity: boolean | null = null;
    await expect(feedStream({ size: file.length, fileSha256: fileSha, prefix: null, read: reader([], bad), sink: k2.s, signal: new AbortController().signal, onIntegrity: (ok) => { integrity = ok; } })).rejects.toMatchObject({ code: "MEDIA_HASH_MISMATCH" });
    expect(integrity).toBe(false); expect(k2.failed).not.toBeNull(); expect(k2.ended).toBe(false);
    // un prefijo local corrupto también se detecta al final (el hash cubre todos los bytes en orden)
    const pref = file.slice(0, PREFIX_BYTES); pref[10] ^= 1;
    await expect(feedStream({ size: file.length, fileSha256: fileSha, prefix: pref, read: reader([]), sink: sink().s, signal: new AbortController().signal })).rejects.toMatchObject({ code: "MEDIA_HASH_MISMATCH" });
  });
  it("onFile: recibe el archivo completo (un solo búfer) solo si termina verificado o sin hash; con hash incorrecto o cancelado, nunca", async () => {
    const small = bytesOf(300_000, 6); const smallSha = sha(small);
    const files: Uint8Array[] = []; const onFile = (b: Uint8Array) => { files.push(b); };
    const feed = (over: Partial<Parameters<typeof feedStream>[0]>) => feedStream({ size: small.length, fileSha256: smallSha, prefix: null, read: reader([], small), sink: sink().s, signal: new AbortController().signal, onFile, ...over });
    await feed({ prefix: small.slice(0, PREFIX_BYTES) });
    await feed({ fileSha256: null });
    expect(files).toHaveLength(2); for (const f of files) expect(sameBytes(f, small)).toBe(true);
    const bad = small.slice(); bad[200_000] ^= 1;
    await expect(feed({ read: reader([], bad) })).rejects.toMatchObject({ code: "MEDIA_HASH_MISMATCH" });
    const ac = new AbortController(); ac.abort();
    await expect(feed({ signal: ac.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(files).toHaveLength(2);
  });
  it("duración: se consulta con cada trozo y su posición hasta que se conoce; se fija antes de añadir ese trozo y ya no se consulta más", async () => {
    const order: string[] = []; const asked: number[] = [];
    const k: StreamSink = { append: async (b) => { order.push(`append ${b.length}`); }, end: async () => {}, fail: () => {}, setDuration: (d) => { order.push(`duration ${d}`); } };
    await feedStream({ size: file.length, fileSha256: null, prefix: file.slice(0, PREFIX_BYTES), read: reader([]), sink: k, signal: new AbortController().signal, durationOf: (_bytes, offset) => { asked.push(offset); return offset === 0 ? null : 42; } });
    expect(asked).toEqual([0, PREFIX_BYTES]);
    expect(order.slice(0, 3)).toEqual([`append ${PREFIX_BYTES}`, "duration 42", `append ${4 * P}`]);
    expect(order.filter((e) => e.startsWith("duration"))).toHaveLength(1);
  });
  it("cancelación (cambio rápido de canción): no se añade nada más y se detienen las lecturas", async () => {
    const ac = new AbortController(); const log: Array<[number, number]> = []; const k = sink();
    const slow = async (off: number, len: number) => { log.push([off, len]); await new Promise((r) => setTimeout(r, 5)); if (off > 0) ac.abort(); return file.slice(off, off + len); };
    await expect(feedStream({ size: file.length, fileSha256: fileSha, prefix: null, read: slow, sink: k.s, signal: ac.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(k.got.length).toBe(1); expect(log.length).toBeLessThanOrEqual(3);
  });
});

describe("catalogMediaClient.acquireStream sobre objetos BGE1", () => {
  const file = bytesOf(700_000, 9); const fsha = sha(file);
  const accessOf = (encryption: WireEncryption | null, over: Record<string, unknown> = {}) => ({ fileId: "f-1", beatId: "b-1", role: "MASTER", slotKey: "MASTER", revision: "1", filename: "a.mp3", mime: "audio/mpeg", plainSize: file.length, plainSha256: fsha, cacheKey: "u:1:b-1:f-1:1", epoch: "1", revisionLibrary: "1", ttlMs: 600000, encryption, ...over });
  async function harness({ split, accessGate = null, manifest = null, bytesOnly = false, browserMse = false, cache = createPrefixCache({ backend: "memory" }), access = (e: WireEncryption) => accessOf(e) as unknown }: { split?: number[]; accessGate?: Promise<void> | null; manifest?: unknown; bytesOnly?: boolean; /** Sin dobles de MSE: el cliente elige la fuente del navegador. */ browserMse?: boolean; cache?: ReturnType<typeof createPrefixCache>; access?: (e: WireEncryption) => unknown } = {}) {
    const tg: Bge1Telegram = createBge1Telegram(); const enc = await tg.storeFile(file, split ? { split } : {});
    const reads: Array<{ offset: number; length: number; priority?: string }> = []; const posts: unknown[] = []; let accesses = 0; let portCalls = 0; let blobUses = 0; const refs: unknown[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.includes("/access")) { accesses++; if (accessGate) await accessGate; return new Response(JSON.stringify(access(enc)), { status: 201 }); }
      if (u.includes("/bytes")) { posts.push(JSON.parse(String(init?.body))); return new Response("{}", { status: 200 }); }
      if (u.includes("/prefix-packs/manifest")) return new Response(JSON.stringify(manifest), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    // E77: los rangos se leen de Telegram por el puerto directo (doble que descifra como el Worker); el Cloud solo autoriza y da la clave.
    const direct: DirectPort = { ...tg.port, read: async (ref, o = {}) => {
      portCalls++; refs.push(ref);
      const r = await tg.port.read(ref, o); reads.push({ offset: o.offset ?? 0, length: r.bytes.byteLength, priority: o.priority });
      return bytesOnly ? { get blob() { blobUses++; return r.blob; }, bytes: r.bytes, sha256: r.sha256 } : r; // como el puerto real: Blob perezoso
    } };
    const k = sink(); let closed = 0;
    const client = createCatalogMediaClient({ fetchImpl, baseUrl: () => "https://cloud.invalid/api", token: () => "t", csrf: () => "c", headers: () => ({ era: "e", epoch: "1" }), accountId: () => "acc", direct, prefixCache: cache, ...(browserMse ? {} : { mseSupported: () => true, createSink: () => ({ ...k.s, url: "blob:mse-1", close: () => { closed++; } }) }), createObjectURL: () => "blob:recent", revokeObjectURL: () => {} });
    return { client, cache, tg, enc, reads, posts, refs, k, closed: () => closed, accesses: () => accesses, portCalls: () => portCalls, blobUses: () => blobUses };
  }
  type H = Awaited<ReturnType<typeof harness>>;
  const cachePrefix = (h: H, bytes = file) => h.cache.put({ account: "acc", fileSha256: sha(bytes), fileSize: bytes.length, bytes: bytes.slice(0, PREFIX_BYTES), source: "upload" });
  const manifestFor = (fileSha256: string, fileSize: number) => ({ generationId: "g", prefixBytes: PREFIX_BYTES, threshold: 5, main: null, entries: [], pending: [{ fileId: "f-1", fileSha256, fileSize, prefixLength: PREFIX_BYTES }], current: 1, pendingCount: 1, rebuild: false, building: false });

  it("reproduce desde el prefijo: sin él, la primera lectura son 2 trozos (131.040 en claro, 128 KiB cifrados) y se guarda EN CLARO; con él, se lee desde el trozo 2 y nada se pide dos veces", async () => {
    const h = await harness();
    const lease = await h.client.acquireStream("f-1", "player"); expect(lease.url).toBe("blob:mse-1");
    expect(await lease.stream!).toMatchObject({ prefixUsed: false, verified: true }); expect(sameBytes(h.k.all(), file)).toBe(true);
    expect(h.reads[0]).toEqual({ offset: 0, length: PREFIX_BYTES, priority: "audio" });
    expect(h.tg.reads[0]).toMatchObject({ cipherOffset: 0, cipherLength: 2 * CIPHER_CHUNK_BYTES }); // los mismos 128 KiB de red que antes de BGE1
    for (const r of h.tg.reads) { expect(r.cipherOffset % CIPHER_CHUNK_BYTES).toBe(0); expect(r.offset % P).toBe(0); }
    const cipherSpans = h.tg.reads.map((r) => [r.cipherOffset, r.cipherOffset + r.cipherLength]); for (let i = 1; i < cipherSpans.length; i++) expect(cipherSpans[i][0]).toBe(cipherSpans[i - 1][1]); // contiguo, sin solapes
    expect(cipherSpans[cipherSpans.length - 1][1]).toBe(cipherSizeOf(file.length));
    // la caché guarda los datos YA DESCIFRADOS (claro), con la clave del contenido en claro
    const stored = await h.cache.get("acc", fsha); expect(stored!.bytes).toEqual(file.subarray(0, PREFIX_BYTES)); expect(stored!.fileSize).toBe(file.length);
    // otro dispositivo (memoria vacía) con esa caché: arranca del prefijo y lee desde el trozo 2 (offset cifrado 131.072)
    const h2 = await harness({ cache: h.cache });
    const l2 = await h2.client.acquireStream("f-1", "player");
    expect(await l2.stream!).toMatchObject({ prefixUsed: true, verified: true, networkBytes: file.length - PREFIX_BYTES }); expect(sameBytes(h2.k.all(), file)).toBe(true);
    expect(h2.reads[0]).toEqual({ offset: PREFIX_BYTES, length: 4 * P, priority: "audio" }); expect(h2.tg.reads[0]).toMatchObject({ cipherOffset: 2 * CIPHER_CHUNK_BYTES });
    expect(h2.client.metrics.prefixHits).toBe(1);
    // repetir: memoria reciente (claro), sin red ni acceso nuevo
    const before = h2.portCalls(); const again = await h2.client.acquireStream("f-1", "player");
    expect(again.url).toBe("blob:recent"); expect(again.bytes).toBe(file.length); expect(h2.portCalls()).toBe(before); expect(h2.accesses()).toBe(1); expect(h2.client.metrics.recentHits).toBe(1);
    // por rangos no hay resumen de lo cifrado: el streaming no atestigua BYTES (BGE1 ya autenticó cada trozo)
    await new Promise((r) => setTimeout(r, 0)); expect(h.posts).toEqual([]); expect(h2.posts).toEqual([]);
  });

  it("precarga de la siguiente canción: concesión (con su clave importada) y prefijo listos antes de Play; Play a la vez que la precarga comparte la concesión", async () => {
    let h = await harness(); await cachePrefix(h); const reads = vi.spyOn(h.cache, "get");
    await h.client.prefetch("f-1");
    expect([h.accesses(), reads.mock.calls.length]).toEqual([1, 1]);
    const lease = await h.client.acquireStream("f-1", "player");
    expect([h.accesses(), reads.mock.calls.length]).toEqual([1, 1]);
    expect(await lease.stream!).toMatchObject({ prefixUsed: true, verified: true }); expect(h.reads[0].offset).toBe(PREFIX_BYTES);
    h = await harness(); await cachePrefix(h);
    const [, both] = await Promise.all([h.client.prefetch("f-1"), h.client.acquireStream("f-1", "player")]);
    expect(h.accesses()).toBe(1);
    expect(await both.stream!).toMatchObject({ prefixUsed: true });
  });

  it("precarga sin prefijo en este navegador: lo lee de Telegram una vez, de fondo, y lo guarda; Next arranca desde él, también si llega a mitad de la lectura", async () => {
    const head = { offset: 0, length: PREFIX_BYTES, priority: "background" };
    const h = await harness();
    await h.client.prefetch("f-1");
    expect(h.reads).toEqual([head]); expect((await h.cache.get("acc", fsha))!.bytes).toEqual(file.subarray(0, PREFIX_BYTES));
    await h.client.prefetch("f-1"); expect(h.reads).toEqual([head]); // ya está: no se vuelve a leer
    const lease = await h.client.acquireStream("f-1", "player");
    expect(await lease.stream!).toMatchObject({ prefixUsed: true, verified: true, networkBytes: file.length - PREFIX_BYTES }); expect(sameBytes(h.k.all(), file)).toBe(true);
    expect(h.reads[1]).toEqual({ offset: PREFIX_BYTES, length: 4 * P, priority: "audio" }); expect(h.reads.filter((r) => r.offset === 0)).toEqual([head]);
    // Next mientras la precarga aún lee: espera esa lectura, no pide el prefijo otra vez
    const mid = await harness();
    const [, next] = await Promise.all([mid.client.prefetch("f-1"), mid.client.acquireStream("f-1", "player")]);
    expect(await next.stream!).toMatchObject({ prefixUsed: true, verified: true }); expect(mid.reads.filter((r) => r.offset === 0)).toEqual([head]); expect(mid.accesses()).toBe(1);
    // lo que no suena por streaming (un WAV) no tiene prefijo que adelantar; y si Telegram falla, la precarga no rompe nada: Next lo lee
    const wav = await harness({ access: (e) => accessOf(e, { mime: "audio/wav", filename: "a.wav" }) });
    await wav.client.prefetch("f-1"); expect(wav.reads).toEqual([]);
    const down = await harness(); const read = vi.spyOn(down.tg.port, "read").mockRejectedValueOnce(new Error("offline"));
    await down.client.prefetch("f-1"); expect(read).toHaveBeenCalledTimes(1); expect(await down.cache.has("acc", fsha)).toBe(false);
    expect(await (await down.client.acquireStream("f-1", "player")).stream!).toMatchObject({ prefixUsed: false, verified: true });
  });

  it("iPhone (ManagedMediaSource, sin MediaSource): la galería suena por streaming desde el prefijo, no con el archivo entero", async () => {
    const sources: FakeManagedMediaSource[] = [];
    vi.stubGlobal("ManagedMediaSource", FakeManagedMediaSource);
    // El <audio> de la galería lleva `disableRemotePlayback` (useAudio): la fuente se abre al asignarle la URL.
    vi.spyOn(URL, "createObjectURL").mockImplementation((ms) => { sources.push(ms as unknown as FakeManagedMediaSource); sources[0].attach({ disableRemotePlayback: true }); return "blob:managed"; });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    try {
      expect(typeof MediaSource).toBe("undefined");
      const h = await harness({ browserMse: true });
      const lease = await h.client.acquireStream("f-1", "player");
      expect(lease.url).toBe("blob:managed"); expect(h.reads).toEqual([]); // URL inmediata: aún no se ha leído nada
      expect(await lease.stream!).toMatchObject({ verified: true }); expect(sources[0]).toBeInstanceOf(FakeManagedMediaSource);
      expect(sources[0].appended[0].length).toBe(PREFIX_BYTES); expect(sameBytes(sources[0].all(), file)).toBe(true); expect(sources[0].ended).toBe(true);
      expect(h.reads[0]).toEqual({ offset: 0, length: PREFIX_BYTES, priority: "audio" });
    } finally { vi.unstubAllGlobals(); vi.restoreAllMocks(); }
  });

  it("con el hash del manifiesto MAIN el prefijo local se lee mientras llega la concesión; si la concesión dice otro hash, ese prefijo no se usa", async () => {
    let open!: () => void; const gate = new Promise<void>((r) => { open = r; });
    const h = await harness({ accessGate: gate, manifest: manifestFor(fsha, file.length) }); await cachePrefix(h); const reads = vi.spyOn(h.cache, "get");
    await h.client.mainPack.manifest();
    const pending = h.client.acquireStream("f-1", "player");
    await new Promise((r) => setTimeout(r, 0));
    expect([h.accesses(), reads.mock.calls.length]).toEqual([1, 1]); // concesión aún en camino y lectura local ya hecha
    open(); const lease = await pending;
    expect(await lease.stream!).toMatchObject({ prefixUsed: true, verified: true }); expect(reads).toHaveBeenCalledTimes(1);
    // manifiesto desfasado (otro MASTER): su prefijo, aunque esté en caché, nunca llega al audio de este archivo
    const other = bytesOf(700_000, 4);
    const h2 = await harness({ manifest: manifestFor(sha(other), other.length) }); await cachePrefix(h2, other);
    await h2.client.mainPack.manifest();
    const l2 = await h2.client.acquireStream("f-1", "player");
    expect(await l2.stream!).toMatchObject({ prefixUsed: false, verified: true }); expect(h2.reads[0]).toMatchObject({ offset: 0, length: PREFIX_BYTES }); expect(sameBytes(h2.k.all(), file)).toBe(true);
  });

  it("hash en claro distinto del de PostgreSQL → MEDIA_HASH_MISMATCH, se borra el prefijo local y no queda en memoria reciente; release cancela", async () => {
    const h = await harness({ access: (e) => accessOf(e, { plainSha256: sha(bytesOf(700_000, 2)) }) }); // la clave cifró otro contenido que el declarado
    const wrong = sha(bytesOf(700_000, 2));
    const l = await h.client.acquireStream("f-1", "player");
    await expect(l.stream!).rejects.toMatchObject({ code: "MEDIA_HASH_MISMATCH" });
    await new Promise((r) => setTimeout(r, 0)); expect(await h.cache.has("acc", wrong)).toBe(false); expect(h.client.metrics.hashMismatches).toBe(1);
    const l2 = await h.client.acquireStream("f-1", "player"); expect(l2.url).toBe("blob:mse-1"); l2.release(); await expect(l2.stream!).rejects.toBeTruthy(); expect(h.closed()).toBeGreaterThan(0);
  });

  it("DECRYPT_FAILED y MEDIA_MISMATCH son definitivos: el audio falla, ningún rango se vuelve a pedir y nada entra en la memoria reciente", async () => {
    const h = await harness(); h.tg.tamper(h.enc.parts[0].messageId, 5 * CIPHER_CHUNK_BYTES + 10); // un byte del trozo 5 alterado en «Telegram»
    const l = await h.client.acquireStream("f-1", "player");
    await expect(l.stream!).rejects.toMatchObject({ code: "DECRYPT_FAILED" }); expect(h.k.failed).not.toBeNull(); expect(h.k.ended).toBe(false);
    const asked = h.tg.reads.map((r) => r.offset); expect(new Set(asked).size).toBe(asked.length); // sin reintento silencioso
    expect(h.client.metrics.integrityFailures).toBe(1);
    const again = await h.client.acquireStream("f-1", "player"); expect(again.url).toBe("blob:mse-1"); // no quedó como audio reciente
    await expect(again.stream!).rejects.toMatchObject({ code: "DECRYPT_FAILED" }); // el mismo trozo vuelve a fallar en una reproducción nueva
    const calls = h.portCalls(); await expect(h.client.downloadFile("f-1")).rejects.toMatchObject({ code: "DECRYPT_FAILED", status: 502 }); expect(h.portCalls()).toBe(calls + 1);
    // el mensaje no es el documento que fija PostgreSQL (otro objeto con la misma clave): ni se lee
    const m = await harness({ access: (e) => accessOf({ ...e, parts: e.parts.map((p) => ({ ...p, documentId: "424242" })) }) });
    const lm = await m.client.acquireStream("f-1", "player");
    await expect(lm.stream!).rejects.toMatchObject({ code: "MEDIA_MISMATCH" }); expect(m.portCalls()).toBe(1); expect(m.tg.reads).toEqual([]);
    await expect(m.client.downloadFile("f-1")).rejects.toMatchObject({ code: "MEDIA_MISMATCH" }); expect(m.portCalls()).toBe(2);
    expect(m.client.metrics.integrityFailures).toBe(2);
  });

  it("tamaño en claro frente al cifrado: el reproductor y la descarga ven el claro; Telegram y la atestiguación, el cifrado; sin clave no hay lectura", async () => {
    const h = await harness({ bytesOnly: true });
    const l = await h.client.acquireStream("f-1", "player");
    expect(l.bytes).toBe(file.length); expect(await l.stream!).toMatchObject({ verified: true }); expect(sameBytes(h.k.all(), file)).toBe(true);
    expect(h.refs[0]).toMatchObject({ chatId: "-1001", messageId: h.enc.parts[0].messageId, documentId: h.enc.parts[0].documentId, size: cipherSizeOf(file.length), cipher: { keyId: h.enc.keyId, partIndex: 0, partPlainSize: file.length } });
    expect((h.refs[0] as { cipher: { key: unknown } }).cipher.key).toBeInstanceOf(CryptoKey); // la clave viaja como CryptoKey, nunca como texto
    expect(new Set(h.reads.map((r) => r.priority))).toEqual(new Set(["audio"])); expect(h.blobUses()).toBe(0); // lo que va a sonar: carriles reservados; bytes del Worker sin Blob
    const d = await h.client.downloadFile("f-1");
    expect(d.blob.size).toBe(file.length); expect(sameBytes(new Uint8Array(await d.blob.arrayBuffer()), file)).toBe(true); expect(h.reads[h.reads.length - 1].priority).toBe("background");
    await new Promise((r) => setTimeout(r, 0));
    expect(h.posts).toEqual([{ sha256: h.enc.parts[0].cipherSha256, size: cipherSizeOf(file.length) }]); // BYTES: hash y tamaño de lo CIFRADO recibido
    // varias partes: el desplazamiento global se reparte por la suma de los tamaños en claro
    const multi = await harness({ split: [300_000, 400_000] });
    const lm = await multi.client.acquireStream("f-1", "player"); expect(await lm.stream!).toMatchObject({ verified: true }); expect(sameBytes(multi.k.all(), file)).toBe(true);
    expect(new Set(multi.refs.map((r) => (r as { cipher: { partIndex: number } }).cipher.partIndex))).toEqual(new Set([0, 1]));
    expect(sameBytes(new Uint8Array(await (await multi.client.downloadFile("f-1")).blob.arrayBuffer()), file)).toBe(true);
    // sin clave o con tamaños que no son los de BGE1: error, nunca una lectura en claro
    for (const bad of [(e: WireEncryption) => accessOf(null), (e: WireEncryption) => accessOf({ ...e, parts: e.parts.map((p) => ({ ...p, cipherSize: p.plainSize })) })]) {
      const x = await harness({ access: bad });
      await expect(x.client.acquireStream("f-1", "player")).rejects.toMatchObject({ code: "FILE_KEY_MISSING" }); expect(x.portCalls()).toBe(0);
    }
  });
});
