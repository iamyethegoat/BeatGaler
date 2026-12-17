// @vitest-environment node
// E75/Ola 2 — MAIN de prefijos construido por el navegador. Dobles: un «Cloud» en memoria que solo guarda METADATOS (con las mismas reglas que
// catalog/prefix-packs.js: umbral, ticket único con la clave del MAIN, compare-and-swap) y un «Telegram» en memoria que guarda objetos CIFRADOS
// (BGE1) y descifra como el Worker (tests/helpers/bge1Telegram.ts). El MAIN es un objeto BGE1 con su propia clave en cada construcción (D9).
// La implementación real del servidor se prueba contra PostgreSQL en catalog-prefix-packs.integration.cjs.
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
vi.setConfig({ testTimeout: 30_000 });
import { CatalogApiError } from "../../src/features/library/catalog/catalogApi";
import { DirectSendError } from "../../src/features/library/catalog/catalogDirectCore";
import type { DirectPort, DirectReadRef } from "../../src/features/library/catalog/catalogDirectTypes";
import { CIPHER_CHUNK_BYTES, PLAIN_CHUNK_BYTES, cipherSizeOf, importFileKeyText } from "../../src/features/library/catalog/catalogFileCipher";
import { createCatalogMediaClient } from "../../src/features/library/catalog/catalogMediaClient";
import { createMainPackCoordinator, encodeMainPack, rebuildMain, restoreFromMain, type MainEntry, type MainManifest, type MainPackApi } from "../../src/features/library/catalog/catalogMainPack";
import { createPrefixCache, type PrefixCache } from "../../src/features/library/catalog/catalogPrefixCache";
import { PREFIX_BYTES } from "../../src/features/library/catalog/catalogStreamSource";
import { sameBytes, sha256Hex } from "../helpers/bge1Fixture";
import { createBge1Telegram, type WireEncryption } from "../helpers/bge1Telegram";
import { bytesOf } from "../helpers/testUtils";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const conflict = (code: string, detail: Record<string, unknown> = {}) => new CatalogApiError(409, code, code, detail);
const THRESHOLD = 5;
/** Referencia de lectura de la parte 0 de un objeto cifrado, con su clave importada (lo que hace catalogMediaClient con el acceso o el manifiesto). */
const refOf = async (enc: WireEncryption, plainSize: number): Promise<DirectReadRef> => { const p = enc.parts[0]; return { chatId: p.chatId, messageId: p.messageId, documentId: p.documentId, size: p.cipherSize, mime: "application/octet-stream", cipher: { key: await importFileKeyText(enc.key), keyId: enc.keyId, partIndex: 0, partPlainSize: plainSize } }; };
const concat = (parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.byteLength; } return out; };

/** Biblioteca simulada: Telegram (objetos cifrados) + PostgreSQL (archivos vigentes con su clave, MAIN con la suya, ticket). El «Cloud» nunca toca bytes. */
function world() {
  const tg = createBge1Telegram({ firstMessageId: 100 });
  const current = new Map<string, { fileSha256: string; fileSize: number; encryption: WireEncryption }>(); // fileId → MASTER MP3 vigente
  type Pack = { packId: string; version: number; plainSize: number; sizeBytes: number; sha256: string; keyId: string; key: string; messageId: number; documentId: string; entries: MainEntry[] };
  let main: Pack | null = null;
  let staged: { packId: string; base: number; plainSize: number; sizeBytes: number; sha256: string; keyId: string; key: string; caption: string; entries: MainEntry[] } | null = null;
  let seq = 0; let salt = 0; const cloud = { requests: [] as string[], bodyBytes: 0, begins: [] as Array<Record<string, unknown>> }; const faults: string[] = [];
  const manifestOf = async (): Promise<MainManifest> => {
    const covered = new Map((main?.entries ?? []).map((e) => [e.fileId, e])); const entries: MainEntry[] = []; const pending: MainManifest["pending"] = [];
    for (const [fileId, f] of current) { const e = covered.get(fileId); if (e && e.fileSha256 === f.fileSha256) entries.push(e); else pending.push({ fileId, fileSha256: f.fileSha256, fileSize: f.fileSize, prefixLength: Math.min(PREFIX_BYTES, f.fileSize) }); }
    const mainOut = main ? { packId: main.packId, version: String(main.version), plainSize: main.plainSize, ref: await refOf({ scheme: "BGE1", keyId: main.keyId, key: main.key, parts: [{ partIndex: 0, plainSize: main.plainSize, cipherSize: main.sizeBytes, cipherSha256: main.sha256, documentId: main.documentId, chatId: "-1001", messageId: main.messageId, bytesVerified: false }] }, main.plainSize) } : null;
    return { generationId: "g1", prefixBytes: PREFIX_BYTES, threshold: THRESHOLD, main: mainOut, entries, pending, current: current.size, pendingCount: pending.length, rebuild: pending.length >= THRESHOLD, building: Boolean(staged) };
  };
  const api: Omit<MainPackApi, "prefix"> = {
    manifest: async () => { cloud.requests.push("manifest"); return manifestOf(); },
    begin: async (body) => {
      cloud.requests.push("begin"); cloud.bodyBytes += JSON.stringify(body).length; cloud.begins.push(body);
      // mismas comprobaciones de forma que prefix-packs.beginMain: tamaño cifrado, keyId UUID, clave de 32 bytes en base64url canónico, sesión
      if (body.sizeBytes !== cipherSizeOf(body.plainSize) || !/^[0-9a-f-]{36}$/.test(body.keyId) || Buffer.from(body.key, "base64url").toString("base64url") !== body.key || Buffer.from(body.key, "base64url").length !== 32 || body.sessionId !== "ds-test") throw new CatalogApiError(400, "INPUT_INVALID", "invalid", {});
      if (body.baseVersion !== String(main?.version ?? 0)) throw conflict("MAIN_VERSION_CONFLICT");
      if (staged) throw conflict("MAIN_BUILD_IN_PROGRESS", { retryAfterMs: 1000 });
      for (const e of body.entries) { const f = current.get(e.fileId); if (!f || f.fileSha256 !== e.fileSha256) throw conflict("MAIN_ENTRIES_STALE"); }
      staged = { packId: body.packId, base: main?.version ?? 0, plainSize: body.plainSize, sizeBytes: body.sizeBytes, sha256: body.sha256, keyId: body.keyId, key: body.key, caption: `catalog:v1 pack=${body.packId}`, entries: body.entries };
      return { packId: body.packId, attempt: 1, randomId: "-42", caption: staged.caption, chatId: "-1001", botId: "Bot20", sessionId: body.sessionId, filename: `${body.packId}.bgpack`, mime: "application/octet-stream", size: body.sizeBytes, plainSize: body.plainSize, baseVersion: body.baseVersion, expiresInMs: 600000 };
    },
    publish: async (packId, receipt) => {
      cloud.requests.push("publish");
      if (!staged || staged.packId !== packId) throw conflict("PACK_STATE_CONFLICT");
      const msg = tg.objects.get(receipt.messageId); // comprobación de METADATOS del mensaje (tamaño y marcador), no de sus bytes
      if (!msg || msg.sealed.byteLength !== staged.sizeBytes || msg.caption !== staged.caption) { staged = null; throw conflict("PACK_VERIFY_FAILED"); }
      if (staged.base !== (main?.version ?? 0)) { staged = null; throw conflict("MAIN_VERSION_CONFLICT"); }
      main = { packId, version: ++seq, plainSize: staged.plainSize, sizeBytes: staged.sizeBytes, sha256: staged.sha256, keyId: staged.keyId, key: staged.key, messageId: receipt.messageId, documentId: msg.documentId, entries: staged.entries }; staged = null;
      return { packId, version: String(main.version) };
    },
    cancel: async (packId) => { cloud.requests.push("cancel"); if (staged?.packId === packId) staged = null; return { cancelled: true }; },
  };
  /** Un navegador: su caché local, su puerto directo hacia el Telegram simulado y su API (el prefijo de un pendiente se lee con SU puerto). */
  function browser(name: string) {
    const cache = createPrefixCache({ backend: "memory" }); const reads: Array<{ messageId: number; offset: number; length: number }> = []; const sent: Array<{ messageId: number; size: number; caption: string }> = [];
    const direct: DirectPort = {
      ...tg.port,
      read: async (ref, o = {}) => { reads.push({ messageId: ref.messageId, offset: o.offset ?? 0, length: o.length ?? ref.cipher.partPlainSize }); return tg.port.read(ref, o); },
      send: async (input) => {
        const f = faults.shift();
        if (f === "rejected") throw new DirectSendError({ kind: "REJECTED", code: "FLOOD_WAIT_9", retryAfterMs: 9000 });
        const r = await tg.port.send(input); sent.push({ messageId: r.messageId, size: r.size, caption: input.caption });
        if (f === "lost") throw new DirectSendError({ kind: "UNCERTAIN", code: "TIMEOUT", retryAfterMs: 60000 });
        return r;
      },
    };
    const mine: MainPackApi = { ...api, prefix: async (fileId) => { const f = current.get(fileId)!; const r = await direct.read(await refOf(f.encryption, f.fileSize), { offset: 0, length: Math.min(PREFIX_BYTES, f.fileSize) }); return { fileSha256: f.fileSha256, fileSize: f.fileSize, bytes: r.bytes ?? new Uint8Array(await r.blob.arrayBuffer()) }; } };
    /** Subida confirmada de un MASTER MP3 (o reemplazo): bytes CIFRADOS a Telegram, prefijo EN CLARO a la caché local, versión vigente en SQL. */
    async function upload(fileId: string, size = 200_000, { failed = false } = {}) {
      const file = bytesOf(size, ++salt); if (failed) return file;
      const encryption = await tg.storeFile(file);
      await cache.putFromBlob({ account: "acc", fileSha256: sha(file), blob: new Blob([file as BlobPart]) });
      current.set(fileId, { fileSha256: sha(file), fileSize: file.length, encryption });
      return file;
    }
    return { name, cache, direct, api: mine, reads, sent, upload };
  }
  return { api, tg, current, cloud, faults, browser, manifest: manifestOf, get main() { return main; }, get staged() { return staged; }, expire: () => { staged = null; } };
}
type Browser = ReturnType<ReturnType<typeof world>["browser"]>;
const coordinatorFor = (b: Browser, over: Partial<Parameters<typeof createMainPackCoordinator>[0]> = {}) =>
  createMainPackCoordinator({ account: "acc", api: b.api, cache: b.cache, direct: b.direct, idleMs: 15, ...over });
const rebuild = (b: Browser, over: Partial<Parameters<typeof rebuildMain>[0]> = {}) => rebuildMain({ account: "acc", api: b.api, cache: b.cache, direct: b.direct, ...over });
/** Importación/reemplazo como lo hace catalogMutations: start → subida → end(confirmada). */
async function transfer(c: ReturnType<typeof createMainPackCoordinator>, run: () => Promise<unknown>, committed = true) { c.transferStarted(); try { await run(); } finally { c.transferFinished(committed); } }
const settle = async (c: ReturnType<typeof createMainPackCoordinator>) => { for (let i = 0; i < 200; i++) { await tick(10); if (!c.state.rebuilding && !(c.state.dirty && c.state.inflight === 0 && !c.state.batchOpen)) { await tick(40); if (!c.state.rebuilding) return; } } };

describe("documento BGPACK01 cifrado y restauración desde el MAIN", () => {
  // Documento de 6 prefijos en claro, cifrado como objeto BGE1 con su propia clave y guardado en el «Telegram».
  async function packed(mutate?: (plain: Uint8Array, entries: MainEntry[]) => void) {
    const tg = createBge1Telegram();
    const files = Array.from({ length: 6 }, (_, i) => bytesOf(150_000 + i * 1000, 10 + i));
    const items = files.map((f, i) => { const p = f.slice(0, PREFIX_BYTES); return { fileId: `f-${i}`, fileSha256: sha(f), fileSize: f.length, prefixSha256: sha(p), bytes: p }; });
    const doc = encodeMainPack({ packId: "pk-aaaaaaaaaaaa", generationId: "g", prefixBytes: PREFIX_BYTES, items });
    const plain = concat(doc.parts); mutate?.(plain, doc.entries);
    const enc = await tg.storeFile(plain);
    const manifest: MainManifest = { generationId: "g", prefixBytes: PREFIX_BYTES, threshold: 5, main: { packId: "pk-aaaaaaaaaaaa", version: "1", plainSize: plain.length, ref: await refOf(enc, plain.length) }, entries: doc.entries, pending: [], current: 6, pendingCount: 0, rebuild: false, building: false };
    let calls = 0; const direct: DirectPort = { ...tg.port, read: (ref, o) => { calls++; return tg.port.read(ref, o); } };
    return { tg, files, items, doc, plain, enc, manifest, direct, calls: () => calls };
  }
  const restore = (p: Awaited<ReturnType<typeof packed>>, cache: PrefixCache, over: Partial<Parameters<typeof restoreFromMain>[0]> = {}) => restoreFromMain({ account: "a", manifest: p.manifest, cache, direct: p.direct, yieldFn: async () => {}, ...over });

  it("la cabecera describe offsets absolutos en claro; un dispositivo vacío restaura todo con UNA lectura que descifra; uno con caché no lee nada", async () => {
    const p = await packed();
    expect(new TextDecoder().decode(p.plain.subarray(0, 8))).toBe("BGPACK01");
    const headerLen = new DataView(p.plain.buffer).getUint32(8, false); const header = JSON.parse(new TextDecoder().decode(p.plain.subarray(12, 12 + headerLen)));
    expect(header).toMatchObject({ format: "beatgaler.prefix-pack", kind: "MAIN", packId: "pk-aaaaaaaaaaaa" }); expect(header.entries).toEqual(p.doc.entries);
    for (const [i, e] of p.doc.entries.entries()) expect(sha(p.plain.subarray(e.offset, e.offset + e.length))).toBe(p.items[i].prefixSha256);
    // en «Telegram» solo hay bytes cifrados: ni la marca ni los prefijos aparecen en claro
    const stored = p.tg.objects.get(p.enc.parts[0].messageId)!.sealed;
    expect(stored.byteLength).toBe(cipherSizeOf(p.plain.length)); expect(new TextDecoder().decode(stored.subarray(0, 8))).not.toBe("BGPACK01");
    const cache = createPrefixCache({ backend: "memory" });
    expect(await restore(p, cache)).toMatchObject({ status: "done", wanted: 6, stored: 6, rejected: 0, requests: 1 });
    for (const f of p.files) expect(sameBytes((await cache.get("a", sha(f)))!.bytes, f.subarray(0, PREFIX_BYTES))).toBe(true); // la caché guarda el claro
    expect(await restore(p, cache)).toMatchObject({ wanted: 0, requests: 0 }); expect(p.calls()).toBe(1);
    await cache.drop("a", sha(p.files[3])); // falta uno y no hay plano directo → se deja para el streaming
    expect(await restoreFromMain({ account: "a", manifest: p.manifest, cache, direct: null })).toMatchObject({ status: "skipped", reason: "NO_DIRECT", wanted: 1 });
    expect(await restore(p, cache, { account: "b", manifest: { ...p.manifest, main: null, entries: [] } })).toMatchObject({ status: "skipped", reason: "NO_MAIN", requests: 0 });
  });

  it("salto a mitad del documento: solo falta una entrada intermedia; se lee su rango (no alineado) con trozos BGE1 enteros y se recorta exacto", async () => {
    const p = await packed(); const cache = createPrefixCache({ backend: "memory" });
    for (const [i, it2] of p.items.entries()) if (i !== 3) await cache.put({ account: "a", fileSha256: it2.fileSha256, fileSize: it2.fileSize, bytes: it2.bytes, source: "pack" });
    const e = p.doc.entries[3]; expect(e.offset % PLAIN_CHUNK_BYTES).not.toBe(0);
    expect(await restore(p, cache)).toMatchObject({ status: "done", wanted: 1, stored: 1, requests: 1, bytes: e.length });
    expect(p.tg.reads).toEqual([expect.objectContaining({ offset: e.offset, length: e.length, cipherOffset: Math.floor(e.offset / PLAIN_CHUNK_BYTES) * CIPHER_CHUNK_BYTES })]);
    expect(p.tg.reads[0].cipherLength % CIPHER_CHUNK_BYTES === 0 || p.tg.reads[0].cipherOffset + p.tg.reads[0].cipherLength === cipherSizeOf(p.plain.length)).toBe(true);
    expect(sameBytes((await cache.get("a", p.items[3].fileSha256))!.bytes, p.items[3].bytes)).toBe(true);
  });

  it("MAIN con un prefijo dañado pero bien cifrado → ese se rechaza; MAIN alterado en Telegram (DECRYPT_FAILED) u otro objeto (MEDIA_MISMATCH) → se deja, sin reintento ni nada guardado", async () => {
    const bad = await packed((plain, entries) => { plain[entries[3].offset + 5] ^= 0xff; });
    const cache = createPrefixCache({ backend: "memory" });
    expect(await restore(bad, cache)).toMatchObject({ status: "done", wanted: 6, stored: 5, rejected: 1, requests: 1 });
    expect(await cache.get("a", bad.items[3].fileSha256)).toBeNull();
    const t = await packed(); t.tg.tamper(t.enc.parts[0].messageId, CIPHER_CHUNK_BYTES + 3); const c2 = createPrefixCache({ backend: "memory" });
    expect(await restore(t, c2, { mergeGapBytes: 0, maxSpanBytes: PREFIX_BYTES })).toMatchObject({ status: "failed", reason: "DECRYPT_FAILED", stored: 0 }); // varios tramos: tras el primero no se insiste
    expect(t.calls()).toBe(1); expect((await c2.keys("a")).size).toBe(0);
    const m = await packed(); const c3 = createPrefixCache({ backend: "memory" });
    const wrong = { ...m.manifest, main: { ...m.manifest.main!, ref: { ...m.manifest.main!.ref!, documentId: "424242" } } };
    expect(await restore(m, c3, { manifest: wrong })).toMatchObject({ status: "failed", reason: "MEDIA_MISMATCH", stored: 0 }); expect(m.calls()).toBe(1); expect(m.tg.reads).toEqual([]);
    expect(await restore(m, c3, { manifest: { ...m.manifest, main: { ...m.manifest.main!, ref: null } } })).toMatchObject({ status: "skipped", reason: "NO_REFERENCE" });
  });

  it("el manifiesto del Cloud trae el MAIN con su clave (§2.5): el cliente de medios la importa una vez y restaura con ella; los pendientes se leen con el acceso del archivo", async () => {
    const p = await packed();
    const wire = { generationId: "g", prefixBytes: PREFIX_BYTES, threshold: 5, entries: p.doc.entries, pending: [{ fileId: "f-p", fileSha256: sha(p.files[0]), fileSize: p.files[0].length, prefixLength: PREFIX_BYTES }], current: 7, pendingCount: 1, rebuild: false, building: false, main: { packId: "pk-aaaaaaaaaaaa", version: "1", plainSize: p.plain.length, encryption: p.enc } };
    const fenc = await p.tg.storeFile(p.files[0]);
    const access = { fileId: "f-p", beatId: "b", role: "MASTER", slotKey: "MASTER", revision: "1", filename: "p.mp3", mime: "audio/mpeg", plainSize: p.files[0].length, plainSha256: sha(p.files[0]), cacheKey: "k", epoch: "1", revisionLibrary: "1", ttlMs: 600000, encryption: fenc };
    const fetchImpl = (async (input: RequestInfo | URL) => new Response(JSON.stringify(String(input).includes("/manifest") ? wire : access), { status: String(input).includes("/manifest") ? 200 : 201 })) as typeof fetch;
    const client = createCatalogMediaClient({ fetchImpl, baseUrl: () => "https://cloud.invalid/api", token: () => "t", csrf: () => "c", headers: () => ({ era: "e", epoch: "1" }), accountId: () => "a", direct: p.direct });
    const m = await client.mainPack.manifest();
    expect(m.main).toMatchObject({ packId: "pk-aaaaaaaaaaaa", version: "1", plainSize: p.plain.length, ref: { messageId: p.enc.parts[0].messageId, documentId: p.enc.parts[0].documentId, size: cipherSizeOf(p.plain.length), cipher: { keyId: p.enc.keyId, partIndex: 0, partPlainSize: p.plain.length } } });
    expect(m.main!.ref!.cipher.key).toBeInstanceOf(CryptoKey); expect(JSON.stringify(m)).not.toContain(p.enc.key); // la cadena de la clave no sobrevive al manifiesto
    const cache = createPrefixCache({ backend: "memory" });
    expect(await restoreFromMain({ account: "a", manifest: m, cache, direct: p.direct, yieldFn: async () => {} })).toMatchObject({ status: "done", stored: 6 });
    const pre = await client.mainPack.prefix("f-p");
    expect(pre).toMatchObject({ fileSha256: sha(p.files[0]), fileSize: p.files[0].length }); expect(sameBytes(pre.bytes, p.files[0].subarray(0, PREFIX_BYTES))).toBe(true);
    expect(p.tg.reads[p.tg.reads.length - 1]).toMatchObject({ offset: 0, length: PREFIX_BYTES, cipherOffset: 0, cipherLength: 2 * CIPHER_CHUNK_BYTES });
  });
});

describe("umbral y lotes: cuándo se reconstruye el MAIN", () => {
  it("4 beats no reconstruyen; el quinto reconstruye UNA vez y el contador queda a cero; el Cloud solo recibe metadatos", async () => {
    const w = world(); const b = w.browser("A"); const c = coordinatorFor(b);
    for (let i = 0; i < 4; i++) await transfer(c, () => b.upload(`f-${i}`));
    await settle(c); expect(c.state.rebuilds).toBe(0); expect(w.main).toBeNull(); expect((await w.manifest()).pendingCount).toBe(4);
    await transfer(c, () => b.upload("f-4")); await settle(c);
    expect(c.state.rebuilds).toBe(1); expect(c.state.last).toMatchObject({ status: "published", entries: 5, fetched: 0, version: "1" });
    expect(await w.manifest()).toMatchObject({ pendingCount: 0, rebuild: false }); expect((await w.manifest()).entries).toHaveLength(5);
    // el documento viajó SOLO por el puerto directo; al Cloud llegó un ticket JSON pequeño (sin bytes de audio)
    expect(b.sent).toHaveLength(1); expect(b.sent[0].size).toBeGreaterThan(5 * PREFIX_BYTES); expect(b.sent[0].caption).toBe(`catalog:v1 pack=${w.main!.packId}`);
    expect(w.cloud.bodyBytes).toBeLessThan(5 * 400); expect(b.reads).toHaveLength(0); // todos los prefijos eran locales: ninguna lectura de Telegram
    // D9: el MAIN es un objeto BGE1 con su propia clave. El ticket fijó tamaño en claro, tamaño y SHA-256 de lo CIFRADO y la clave; en «Telegram»
    // está exactamente eso (el Worker compara el SHA antes de enviar) y no el documento en claro.
    const begin = w.cloud.begins[0] as { plainSize: number; sizeBytes: number; sha256: string; keyId: string; key: string; sessionId: string };
    const sealed = w.tg.objects.get(w.main!.messageId)!.sealed;
    expect(begin.sizeBytes).toBe(cipherSizeOf(begin.plainSize)); expect(sealed.byteLength).toBe(begin.sizeBytes); expect(sha256Hex(sealed)).toBe(begin.sha256);
    expect(new TextDecoder().decode(sealed.subarray(0, 8))).not.toBe("BGPACK01"); expect(begin.sessionId).toBe("ds-test");
    // otro dispositivo lo descifra con la clave del manifiesto y obtiene los mismos prefijos en claro
    const n = w.browser("N"); expect(await restoreFromMain({ account: "acc", manifest: await w.manifest(), cache: n.cache, direct: n.direct })).toMatchObject({ status: "done", stored: 5 });
    c.teardown();
  });

  it("lote de 12 con la interfaz ocupada: una sola reconstrucción al terminar el lote, contador a cero", async () => {
    const w = world(); const b = w.browser("A"); const c = coordinatorFor(b);
    c.setBatchOpen(true); // revisiones en cola / tarjetas subiendo
    for (let i = 0; i < 12; i++) { await transfer(c, () => b.upload(`f-${i}`)); await tick(30); } // huecos mayores que la espera de calma entre subidas
    expect(c.state.rebuilds).toBe(0); expect(w.cloud.requests).not.toContain("begin");
    c.setBatchOpen(false); await settle(c);
    expect(c.state.rebuilds).toBe(1); expect(w.cloud.requests.filter((x) => x === "begin")).toHaveLength(1); expect(b.sent).toHaveLength(1);
    expect(await w.manifest()).toMatchObject({ pendingCount: 0, current: 12 }); expect(w.main!.entries).toHaveLength(12);
    c.teardown();
  });

  it("subidas simultáneas sin lote declarado: espera a que no quede ninguna en curso y reconstruye una vez", async () => {
    const w = world(); const b = w.browser("A"); const c = coordinatorFor(b);
    await Promise.all(Array.from({ length: 7 }, (_, i) => transfer(c, async () => { await tick(5 + i * 12); await b.upload(`f-${i}`); })));
    await settle(c); expect(c.state.rebuilds).toBe(1); expect((await w.manifest()).pendingCount).toBe(0);
    c.teardown();
  });

  it("reemplazar un MP3 cuenta como cambio y el prefijo antiguo deja de servirse; una subida fallida no cuenta", async () => {
    const w = world(); const b = w.browser("A"); const c = coordinatorFor(b);
    for (let i = 0; i < 5; i++) await transfer(c, () => b.upload(`f-${i}`));
    await settle(c); expect(w.main!.version).toBe(1);
    const oldSha = w.current.get("f-0")!.fileSha256;
    await transfer(c, () => b.upload("f-0", 180_000)); // reemplazo: mismo file slot, otro contenido
    await settle(c);
    const m = await w.manifest(); expect(m.pendingCount).toBe(1); expect(m.pending[0].fileId).toBe("f-0"); expect(m.entries.some((e) => e.fileSha256 === oldSha)).toBe(false); // la entrada antigua ya no se sirve
    expect(c.state.rebuilds).toBe(1); // 1 cambio < umbral
    await transfer(c, () => b.upload("f-x", 200_000, { failed: true }), false); // subida fallida: ni vigente ni contabilizada
    await settle(c); expect((await w.manifest()).pendingCount).toBe(1); expect(c.state.rebuilds).toBe(1);
    for (let i = 5; i < 9; i++) await transfer(c, () => b.upload(`f-${i}`)); // 1 reemplazo + 4 nuevos = 5
    await settle(c); expect(c.state.rebuilds).toBe(2); expect(w.main!.version).toBe(2);
    expect(w.cloud.begins[1].keyId).not.toBe(w.cloud.begins[0].keyId); expect(w.cloud.begins[1].key).not.toBe(w.cloud.begins[0].key); // clave nueva en cada construcción
    const e0 = (await w.manifest()).entries.find((e) => e.fileId === "f-0")!; expect(e0.fileSha256).toBe(w.current.get("f-0")!.fileSha256); expect(e0.fileSha256).not.toBe(oldSha);
    expect((await w.manifest()).pendingCount).toBe(0);
    c.teardown();
  });
});

describe("fallos y concurrencia", () => {
  it("reconstrucción fallida (rechazo sin efecto): se libera el ticket, el MAIN anterior y los pendientes siguen; el siguiente lote publica", async () => {
    const w = world(); const b = w.browser("A"); const c = coordinatorFor(b);
    for (let i = 0; i < 5; i++) await transfer(c, () => b.upload(`f-${i}`));
    await settle(c); const v1 = w.main!.packId;
    w.faults.push("rejected");
    for (let i = 5; i < 10; i++) await transfer(c, () => b.upload(`f-${i}`));
    await settle(c);
    expect(c.state.last).toMatchObject({ status: "failed", reason: "FLOOD_WAIT_9" }); expect(w.cloud.requests).toContain("cancel"); expect(w.staged).toBeNull();
    expect(w.main!.packId).toBe(v1); expect((await w.manifest()).pendingCount).toBe(5); expect((await w.manifest()).entries).toHaveLength(5); // nada perdido
    await transfer(c, () => b.upload("f-10")); await settle(c);
    expect(c.state.last!.status).toBe("published"); expect(await w.manifest()).toMatchObject({ pendingCount: 0, current: 11 });
    c.teardown();
  });

  it("envío incierto: no se reenvía ni se cancela (C7.8); el MAIN vigente no cambia y los pendientes se conservan", async () => {
    const w = world(); const b = w.browser("A"); const c = coordinatorFor(b);
    w.faults.push("lost");
    for (let i = 0; i < 5; i++) await transfer(c, () => b.upload(`f-${i}`));
    await settle(c);
    expect(c.state.last).toMatchObject({ status: "uncertain" }); expect(b.sent).toHaveLength(1); expect(w.cloud.requests).not.toContain("cancel"); expect(w.cloud.requests).not.toContain("publish");
    expect(w.main).toBeNull(); expect((await w.manifest()).pendingCount).toBe(5); expect(w.staged).not.toBeNull(); // el ticket caduca solo
    await transfer(c, () => b.upload("f-5")); await settle(c);
    expect(b.sent).toHaveLength(1); // construcción en curso: no se envía otro documento
    w.expire(); await transfer(c, () => b.upload("f-6")); await settle(c);
    expect(c.state.last!.status).toBe("published"); expect((await w.manifest()).pendingCount).toBe(0); expect(b.sent).toHaveLength(2); // identidad nueva, nunca la misma
    c.teardown();
  });

  it("dos navegadores a la vez: una sola construcción; el que llega tarde no pisa nada y ningún cambio se pierde", async () => {
    const w = world(); const a = w.browser("A"); const b = w.browser("B");
    for (let i = 0; i < 3; i++) await a.upload(`a-${i}`);
    for (let i = 0; i < 3; i++) await b.upload(`b-${i}`);
    const [ra, rb] = await Promise.all([rebuild(a), rebuild(b)]);
    const results = [ra.status, rb.status].sort(); expect(results[1]).toBe("published"); expect(["conflict", "skipped"]).toContain(results[0]);
    expect(w.main!.version).toBe(1); expect(await w.manifest()).toMatchObject({ pendingCount: 0, current: 6 }); expect(w.main!.entries).toHaveLength(6); // el ganador leyó de Telegram los prefijos del otro
    expect(a.sent.length + b.sent.length).toBe(1);
    // base obsoleta: B tomó el manifiesto antes de que A publicara una versión nueva → su ticket se rechaza y el MAIN de A queda intacto
    const stale = await w.manifest();
    for (let i = 3; i < 8; i++) await a.upload(`a-${i}`);
    expect((await rebuild(a)).status).toBe("published"); const v2 = w.main!.packId;
    await b.upload("b-9");
    expect(await rebuild(b, { manifest: stale })).toMatchObject({ status: "conflict", reason: "MAIN_VERSION_CONFLICT" });
    expect(w.main!.packId).toBe(v2); expect((await w.manifest()).pending.map((p) => p.fileId)).toEqual(["b-9"]); // el cambio de B sigue pendiente, no perdido
  });
});

describe("dispositivos nuevos", () => {
  it("con MAIN: lo restaura con una lectura y NO reconstruye aunque haya pendientes; los posteriores al MAIN quedan para el streaming normal", async () => {
    const w = world(); const a = w.browser("A"); const ca = coordinatorFor(a);
    for (let i = 0; i < 6; i++) await transfer(ca, () => a.upload(`f-${i}`));
    await settle(ca); expect(w.main!.entries).toHaveLength(6);
    for (let i = 6; i < 11; i++) await a.upload(`f-${i}`); // 5 pendientes que nadie ha consolidado aún
    const n = w.browser("N"); let known: string | null = null; const cn = coordinatorFor(n, { knownVersion: () => known, rememberVersion: (v) => { known = v; } });
    await cn.open();
    expect(cn.state.lastRestore).toMatchObject({ status: "done", wanted: 6, stored: 6, requests: 1 }); expect(n.reads).toHaveLength(1); expect(n.reads[0].messageId).toBe(w.main!.messageId);
    expect((await n.cache.keys("acc")).size).toBe(6); expect(cn.state.rebuilds).toBe(0); expect(n.sent).toHaveLength(0); // no se le exige reconstruir
    expect(known).toBe("1");
    await cn.open(); expect(cn.state.lastRestore).toMatchObject({ status: "skipped", reason: "KNOWN_VERSION" }); expect(n.reads).toHaveLength(1); // misma versión: no repite la descarga
    // el dispositivo que subió los pendientes sí consolida al volver a abrir (ya los tiene todos en local)
    const ca2 = coordinatorFor(a); await ca2.open();
    expect(ca2.state.rebuilds).toBe(1); expect(await w.manifest()).toMatchObject({ pendingCount: 0, current: 11 }); expect(a.reads).toHaveLength(0);
    ca.teardown(); cn.teardown(); ca2.teardown();
  });

  it("sin MAIN o con el MAIN ilegible: no hay error ni dependencia (la reproducción sigue por streaming); sin plano directo no se intenta nada", async () => {
    const w = world(); const n = w.browser("N"); const cn = coordinatorFor(n);
    const a = w.browser("A"); for (let i = 0; i < 3; i++) await a.upload(`f-${i}`);
    await cn.open(); expect(cn.state.lastRestore).toMatchObject({ status: "skipped", reason: "NO_MAIN", requests: 0 }); expect(cn.state.rebuilds).toBe(0);
    for (let i = 3; i < 5; i++) await a.upload(`f-${i}`);
    expect((await rebuild(a)).status).toBe("published");
    w.tg.objects.delete(w.main!.messageId); // el documento ya no se puede leer
    const n2 = w.browser("N2"); const c2 = coordinatorFor(n2); await c2.open();
    expect(c2.state.lastRestore).toMatchObject({ status: "done", stored: 0 }); expect((await n2.cache.keys("acc")).size).toBe(0);
    expect((await rebuild(n2, { direct: null })).status).toBe("skipped");
    cn.teardown(); c2.teardown();
  });
});
