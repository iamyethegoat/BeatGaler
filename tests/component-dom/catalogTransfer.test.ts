// T12 — Cliente de transferencias por capacidad: SHA-256 incremental, capacidad → PUT con reintento solo ante rechazo sin efecto
// (Retry-After, nueva capacidad, misma parte), nunca reenvío tras 202/PART_UNCERTAIN, reselección distinta → error, commit con
// observación hasta estado terminal. Ola 2 (BGE1): sellado de un contenido antes de declararlo y MAIN de prefijos cifrado con su propia clave.
// Sin red: fetch inyectado; el «Worker» es el núcleo real de envío (runDirectSend) con un Telegram de mentira.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CatalogApiError } from "../../src/features/library/catalog/catalogApi";
import { runDirectSend } from "../../src/features/library/catalog/catalogDirectCore";
import type { DirectPort, DirectSendRequest } from "../../src/features/library/catalog/catalogDirectTypes";
import { CipherStreamDecryptor, cipherSizeOf, encryptPart, generateFileKey, importFileKey } from "../../src/features/library/catalog/catalogFileCipher";
import { encodeMainPack } from "../../src/features/library/catalog/catalogMainPack";
import { createCatalogTransfer, encodeFileKey, sealContent, sealMainPack, type MainSendTicket } from "../../src/features/library/catalog/catalogTransfer";
import { Sha256 } from "../../src/features/library/catalog/catalogSha256";
import { sha256Hex } from "../../src/features/library/catalog/catalogDigest";
import { readBlobAsArrayBuffer } from "../../src/lib/readBlob";

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
function fakeFetch(handler: (call: Call, n: number) => { status: number; body?: unknown; headers?: Record<string, string> } | Error) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = { url: String(input), method: init?.method ?? "GET", headers: (init?.headers as Record<string, string>) ?? {}, body: init?.body };
    calls.push(call);
    const r = handler(call, calls.length);
    if (r instanceof Error) throw r;
    return new Response(r.body === undefined ? "" : JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json", ...(r.headers ?? {}) } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}
const waits: number[] = [];
const mk = (fetchImpl: typeof fetch, over: Record<string, unknown> = {}) => createCatalogTransfer({ fetchImpl, baseUrl: () => "https://cloud.invalid/api", token: () => "tok", csrf: () => "csrf-1", headers: () => ({ era: "e1", epoch: "7" }), sleep: async (ms) => { waits.push(ms); }, pollIntervalMs: 1, idempotencyKey: () => "idem-1", ...over });
const TOKEN = "T".repeat(43);
const cap = (attempt: number, size = 3) => ({ operationId: "top-1", partKey: "m0", token: TOKEN, expiresAt: "2026-11-09T00:10:00Z", attempt, uploadPath: `/catalog/v1/transfer/upload/${TOKEN}`, method: "PUT", declaredSize: String(size), declaredSha256: null, singleUse: true });
const op = (status: string, extra: Record<string, unknown> = {}) => ({ operationId: "top-1", kind: "IMPORT", status, beatId: "b-1", parts: [], progress: { total: 1, verified: 0, receipts: 0 }, reservation: null, result: null, lastError: null, ...extra });

describe("catalogTransfer", () => {
  it("SHA-256 incremental: vectores conocidos, fronteras de bloque y Blob por trozos coinciden con node:crypto", async () => {
    expect(new Sha256().update(new Uint8Array(0)).digestHex()).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(await sha256Hex(new TextEncoder().encode("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    for (const n of [55, 56, 63, 64, 65, 119, 120, 128, 1000, 100_003]) {
      const bytes = new Uint8Array(n); for (let i = 0; i < n; i++) bytes[i] = (i * 31 + 7) & 0xff;
      const expected = createHash("sha256").update(bytes).digest("hex");
      expect(new Sha256().update(bytes).digestHex()).toBe(expected);
      // actualización troceada irregular
      const h = new Sha256(); let off = 0; let step = 1; while (off < n) { h.update(bytes.subarray(off, Math.min(n, off + step))); off += step; step = (step * 3) % 97 + 1; }
      expect(h.digestHex()).toBe(expected);
    }
    // Blob por trozos (jsdom acepta partes string; los bytes UTF-8 se comparan con node:crypto)
    for (const n of [0, 1, 999, 1000, 1001, 100_003]) {
      const text = Array.from({ length: n }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
      expect(await sha256Hex(new Blob([text]), 1000)).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
    }
  });

  it("sealContent fija con la clave lo que se declara: tamaños y SHA-256 en claro y cifrado, iguales a cifrar la parte entera con esa clave", async () => {
    for (const n of [1, 3, 65_520, 65_521, 524_160 + 7]) {
      const plain = new Uint8Array(n); for (let i = 0; i < n; i++) plain[i] = (i * 13 + 1) & 0xff;
      const fileKey = generateFileKey();
      const sealed = await sealContent(new Blob([plain]), fileKey);
      const whole = await encryptPart(await importFileKey(fileKey.raw), fileKey.keyId, 0, plain, n, 0);
      expect({ ...sealed, key: null }).toEqual({ keyId: fileKey.keyId, key: null, plainSize: n, plainSha256: createHash("sha256").update(plain).digest("hex"), cipherSize: cipherSizeOf(n), cipherSha256: createHash("sha256").update(whole).digest("hex") });
      expect(sealed.key.extractable).toBe(false);
    }
    const raw = generateFileKey().raw;
    expect(encodeFileKey(raw)).toBe(Buffer.from(raw).toString("base64url"));
  });

  it("createOperation envía Idempotency-Key, era/época, CSRF y bearer; uploadPart sin puerto directo → DIRECT_UNAVAILABLE sin ninguna llamada (E77: el Cloud no recibe bytes)", async () => {
    const blob = new Blob([new TextEncoder().encode("abc")], { type: "audio/mpeg" });
    const f = fakeFetch((c) => (c.url.endsWith("/catalog/v1/operations") ? { status: 201, body: op("PREPARED", { created: true }) } : { status: 404, body: { code: "NOT_FOUND" } }));
    const t = mk(f.fetchImpl);
    const created = await t.createOperation({ kind: "IMPORT", parts: [{ partKey: "m0", slotKey: "MASTER", role: "MASTER", partIndex: 0, plainSize: 3, plainSha256: "a".repeat(64), size: 19, sha256: "b".repeat(64) }], keys: [{ slotKey: "MASTER", keyId: "00000000-0000-4000-8000-000000000000", key: "k".repeat(43), plainSha256: "a".repeat(64) }], metadata: { name: "x" } });
    expect(created.created).toBe(true);
    const h0 = f.calls[0].headers;
    expect([h0["Idempotency-Key"], h0["X-Catalog-Era"], h0["X-Catalog-Epoch"], h0["X-BeatGaler-CSRF"], h0.Authorization]).toEqual(["idem-1", "e1", "7", "csrf-1", "Bearer tok"]);
    const sealed = await sealContent(blob, generateFileKey());
    await expect(t.uploadPart({ operationId: "top-1", partKey: "m0", blob, cipher: { key: sealed.key, keyId: sealed.keyId, partIndex: 0 } })).rejects.toMatchObject({ status: 503, code: "DIRECT_UNAVAILABLE", detail: { reason: "NO_DIRECT" } });
    expect(f.calls).toHaveLength(1); // solo la creación de la operación: ni capacidad, ni PUT de bytes
    expect(Object.keys(t).sort()).toEqual(["cancel", "commit", "createOperation", "getOperation", "renewReservation", "uploadPart"]); // sin issueCapability ni uploadProject
  });

  it("commit: 200 → COMMITTED, 202 → observar hasta COMMITTED, VERSION_CONFLICT → CONFLICT con error", async () => {
    const f1 = fakeFetch(() => ({ status: 200, body: op("COMMITTED", { result: { beatId: "b-1", version: "1", revision: "3" } }) }));
    expect((await mk(f1.fetchImpl).commit("top-1")).status).toBe("COMMITTED");
    const seq = ["VERIFYING", "VERIFYING", "READY"]; let i = 0;
    const f2 = fakeFetch((c) => {
      if (c.method === "POST" && c.url.endsWith("/commit")) return i < 3 ? { status: 202, body: op("VERIFYING", { pending: ["m0"] }) } : { status: 200, body: op("COMMITTED") };
      return { status: 200, body: op(seq[Math.min(i++, seq.length - 1)]) };
    });
    const r2 = await mk(f2.fetchImpl).commit("top-1");
    expect(r2.status).toBe("COMMITTED");
    expect(f2.calls.map((c) => c.method)).toEqual(["POST", "GET", "GET", "GET", "POST"]);
    const f3 = fakeFetch((c) => (c.method === "POST" ? { status: 409, body: { error: "v", code: "VERSION_CONFLICT", detail: { current_version: "2", expected_version: "1" } } } : { status: 200, body: op("CONFLICT", { lastError: "VERSION_CONFLICT" }) }));
    const r3 = await mk(f3.fetchImpl).commit("top-1");
    expect(r3.status).toBe("CONFLICT");
    if (r3.status === "CONFLICT") expect(r3.error).toBeInstanceOf(CatalogApiError);
    const f4 = fakeFetch((c) => (c.method === "POST" ? { status: 202, body: op("VERIFYING") } : { status: 200, body: op("VERIFYING") }));
    const r4 = await mk(f4.fetchImpl, { maxPollMs: 0 }).commit("top-1");
    expect(r4.status).toBe("TIMEOUT");
  });
});

// ---------- MAIN de prefijos cifrado (§2.5, D9) ----------
/** «Worker» de transporte: el núcleo real de envío (cifra, compara el SHA declarado y solo entonces envía) sobre un Telegram de mentira. */
function telegramPort(lease = { sessionId: "ds-7", transportId: "Bot7" }) {
  const stored: Array<{ bytes: Uint8Array; caption: string; transportId: string }> = []; let uploaded: Uint8Array | null = null;
  const deps = {
    client: {
      uploadFile: async (p: { file: Blob }) => { uploaded = new Uint8Array(await readBlobAsArrayBuffer(p.file)); return { uploaded: true }; },
      sendMedia: async () => ({ id: 700 + stored.length, media: { fileSize: uploaded!.byteLength, raw: { id: { toString: () => "88" } } } }),
    },
    makeMedia: (u: unknown) => u, toLong: (d: string) => d, chatId: -1001,
  };
  const port: Pick<DirectPort, "lease" | "send"> = {
    lease: () => lease,
    send: async (input: DirectSendRequest) => {
      const r = await runDirectSend(deps as never, { file: input.blob, filename: input.filename, mime: input.mime, caption: input.caption, randomId: input.randomId, size: input.size, cipher: input.cipher });
      stored.push({ bytes: uploaded!, caption: input.caption, transportId: input.transportId });
      return { messageId: r.messageId, documentId: r.documentId, size: r.size, senderId: "7", chatId: input.chatId };
    },
  };
  return { port, stored };
}
const mainTicket = (size: number): MainSendTicket => ({ randomId: "-42", caption: "catalog:v1 pack=pk-0123456789ab", chatId: "-1001", botId: "Bot7", filename: "pk-0123456789ab.bgpack", mime: "application/octet-stream", size });
const open = async (sealed: Uint8Array, key: string, keyId: string, plainSize: number) => {
  const d = new CipherStreamDecryptor(await importFileKey(new Uint8Array(Buffer.from(key, "base64url"))), keyId, 0, plainSize);
  const out = await d.push(sealed); d.finish();
  return new Uint8Array(Buffer.concat(out));
};

describe("MAIN de prefijos cifrado", () => {
  const prefix = (seed: number) => { const b = new Uint8Array(131_040); for (let i = 0; i < b.length; i++) b[i] = (i * seed + 3) & 0xff; return b; };
  const items = [1, 2, 3].map((n) => ({ fileId: `f-${n}`, fileSha256: String(n).repeat(64), fileSize: 900_000 + n, prefixSha256: createHash("sha256").update(prefix(n)).digest("hex"), bytes: prefix(n) }));

  it("el documento construido en el navegador viaja cifrado con una clave propia de cada construcción, por el bot del arriendo; el Cloud recibe la clave y nada más", async () => {
    const doc = encodeMainPack({ packId: "pk-0123456789ab", generationId: "g1", prefixBytes: 131_040, items });
    const document = new Blob(doc.parts as BlobPart[]);
    const plain = new Uint8Array(await readBlobAsArrayBuffer(document));
    const { port, stored } = telegramPort();
    const first = await sealMainPack(document, port);
    expect(first.fields).toMatchObject({ sessionId: "ds-7", plainSize: doc.size, sizeBytes: cipherSizeOf(doc.size) });
    expect(first.fields.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const sent = await port.send(first.sendRequest(mainTicket(first.fields.sizeBytes)));
    expect(sent.size).toBe(cipherSizeOf(doc.size));
    // Lo que guarda Telegram: el documento cifrado (ni un prefijo en claro), con el SHA declarado; abre con la clave que recibió el Cloud.
    const [message] = stored;
    expect(message.transportId).toBe("Bot7");
    expect(createHash("sha256").update(message.bytes).digest("hex")).toBe(first.fields.sha256);
    expect(Buffer.from(message.bytes).includes(Buffer.from(items[0].bytes.subarray(0, 64)))).toBe(false);
    expect(Buffer.from(await open(message.bytes, first.fields.key, first.fields.keyId, doc.size)).equals(Buffer.from(plain))).toBe(true);
    // Otra construcción del mismo documento: otra clave y otros bytes.
    const second = await sealMainPack(document, port);
    expect([second.fields.keyId === first.fields.keyId, second.fields.key === first.fields.key, second.fields.sha256 === first.fields.sha256]).toEqual([false, false, false]);
  });

  it("sin arriendo no se sella nada; un ticket con otro tamaño cifrado no da envío (PART_BYTES_MISMATCH)", async () => {
    const document = new Blob([new Uint8Array(5000).fill(9)]);
    await expect(sealMainPack(document, { lease: () => null })).rejects.toMatchObject({ name: "DirectUnavailableError" });
    const { port, stored } = telegramPort();
    const sealed = await sealMainPack(document, port);
    expect(() => sealed.sendRequest(mainTicket(5000))).toThrow(expect.objectContaining({ code: "PART_BYTES_MISMATCH" }));
    expect(stored).toHaveLength(0);
  });
});
