// @vitest-environment node
// Ola 2 (W1) — BGE1, cifrado por archivo (catalogFileCipher). El formato se contrasta con una implementación independiente sobre node:crypto
// (AES-256-GCM, nonce y AAD montados aquí a mano), más un vector fijo que congela el formato: un cambio de BGE1 dejaría ilegibles los archivos ya
// subidos. Cubre tamaños en los bordes, el mapeo de rangos (propiedad con semilla fija), el descifrado en flujo y los rechazos.
import { createCipheriv, createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  CHUNKS_PER_UPLOAD_PART, CIPHER_CHUNK_BYTES, CatalogCipherError, CipherStreamDecryptor, PLAIN_CHUNK_BYTES, UPLOAD_PART_PLAIN_BYTES,
  chunkCountOf, cipherSizeOf, decryptChunk, encryptChunk, encryptPart, generateFileKey, importFileKey, plainRangeToCipherRange,
} from "../../src/features/library/catalog/catalogFileCipher";
import { UPLOAD_MAX_PARTS, UPLOAD_PART_BYTES } from "../../src/features/library/catalog/catalogDirectCore";

// ---------- Referencia independiente (node:crypto) ----------
const P = 65_520; // literal a propósito: no se toma del módulo
const KEY_ID = "00112233-4455-6677-8899-aabbccddeeff";
const OTHER_KEY_ID = "00112233-4455-6677-8899-aabbccddeef0";
const refIv = (partIndex: number, chunkIndex: number) => { const b = Buffer.alloc(12); b.writeUInt32BE(partIndex, 0); b.writeBigUInt64BE(BigInt(chunkIndex), 4); return b; };
function refAad(keyId: string, partIndex: number, chunkIndex: number, isFinal: boolean, partPlainSize: number) {
  const b = Buffer.alloc(41);
  b.write("BGE1", 0, "latin1");
  Buffer.from(keyId.replace(/-/g, ""), "hex").copy(b, 4);
  b.writeUInt32BE(partIndex, 20);
  b.writeBigUInt64BE(BigInt(chunkIndex), 24);
  b.writeUInt8(isFinal ? 1 : 0, 32);
  b.writeBigUInt64BE(BigInt(partPlainSize), 33);
  return b;
}
function refSeal(raw: Uint8Array, keyId: string, partIndex: number, chunkIndex: number, plain: Uint8Array, partPlainSize: number, isFinal = chunkIndex === Math.ceil(partPlainSize / P) - 1) {
  const c = createCipheriv("aes-256-gcm", raw, refIv(partIndex, chunkIndex));
  c.setAAD(refAad(keyId, partIndex, chunkIndex, isFinal, partPlainSize));
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}
const refEncrypt = (raw: Uint8Array, keyId: string, partIndex: number, plain: Uint8Array) => {
  const out: Buffer[] = [];
  for (let i = 0; i * P < plain.length; i++) out.push(refSeal(raw, keyId, partIndex, i, plain.subarray(i * P, Math.min(plain.length, (i + 1) * P)), plain.length));
  return Buffer.concat(out);
};

// ---------- Utilidades ----------
const mulberry32 = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const seededBytes = (n: number, seed: number) => { const r = mulberry32(seed); const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (r() * 256) | 0; return b; };
const buf = (u: Uint8Array) => Buffer.from(u.buffer, u.byteOffset, u.byteLength);
const same = (a: Uint8Array, b: Uint8Array) => a.byteLength === b.byteLength && Buffer.compare(buf(a), buf(b)) === 0;
const concat = (parts: Uint8Array[]) => Buffer.concat(parts.map(buf));
const RAW = new Uint8Array(Array.from({ length: 32 }, (_, i) => i));
const RAW2 = seededBytes(32, 99);

async function decryptAll(key: CryptoKey, keyId: string, partIndex: number, cipher: Uint8Array, partPlainSize: number, pieces = [CIPHER_CHUNK_BYTES]) {
  const d = new CipherStreamDecryptor(key, keyId, partIndex, partPlainSize);
  const out: Uint8Array[] = [];
  for (let pos = 0, i = 0; pos < cipher.length; i++) { const n = pieces[i % pieces.length]; out.push(...await d.push(cipher.subarray(pos, pos + n))); pos += n; }
  d.finish();
  return concat(out);
}
async function codeOf(work: () => Promise<unknown> | unknown): Promise<string> {
  try { await work(); } catch (error) { expect(error).toBeInstanceOf(CatalogCipherError); return (error as CatalogCipherError).code; }
  return "NO_ERROR";
}

describe("BGE1: constantes y tamaños", () => {
  it("trozo de 65.536 cifrados = 65.520 de datos + 16; 8 trozos = una parte de subida de 512 KiB", () => {
    expect(CIPHER_CHUNK_BYTES).toBe(65_536);
    expect(PLAIN_CHUNK_BYTES).toBe(65_520);
    expect(CHUNKS_PER_UPLOAD_PART * CIPHER_CHUNK_BYTES).toBe(UPLOAD_PART_BYTES);
    expect(UPLOAD_PART_PLAIN_BYTES).toBe(524_160);
  });

  it.each([
    [0, 0, 0], [1, 1, 17], [65_519, 1, 65_535], [65_520, 1, 65_536], [65_521, 2, 65_553],
    [524_160, 8, 524_288], [524_161, 9, 524_305], [10 * 1024 * 1024, 161, 10 * 1024 * 1024 + 161 * 16],
    [1900 * 1024 * 1024, 30_408, 1900 * 1024 * 1024 + 30_408 * 16],
  ])("cipherSizeOf(%i): %i trozos, %i bytes", (plain, chunks, cipher) => {
    expect(chunkCountOf(plain)).toBe(chunks);
    expect(cipherSizeOf(plain)).toBe(cipher);
  });

  it("un PROJECT de 1900 MiB cifrado cabe en las partes de subida del proveedor", () => {
    const parts = Math.ceil(cipherSizeOf(1900 * 1024 * 1024) / UPLOAD_PART_BYTES);
    expect(parts).toBe(3801);
    expect(parts).toBeLessThanOrEqual(UPLOAD_MAX_PARTS);
  });

  it("tamaños inválidos: BAD_INPUT", async () => {
    for (const v of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER]) expect(await codeOf(() => cipherSizeOf(v))).toBe("BAD_INPUT");
  });
});

describe("BGE1: formato contra node:crypto", () => {
  it("vector fijo (congela el formato): clave 00..1f, parte 1, «BeatGaler»", async () => {
    const key = await importFileKey(RAW);
    const plain = new TextEncoder().encode("BeatGaler");
    const sealed = await encryptChunk(key, KEY_ID, 1, plain, plain.length, 0);
    expect(buf(sealed).toString("hex")).toBe("0653acde4b3b98cd2dd4bc199ac1267abf7bb7dc3cf06ea7b1");
    expect(buf(sealed).toString("hex")).toBe(refSeal(RAW, KEY_ID, 1, 0, plain, plain.length).toString("hex"));
    expect(new TextDecoder().decode(await decryptChunk(key, KEY_ID, 1, sealed, plain.length, 0))).toBe("BeatGaler");
  });

  it("vectores fijos en índices altos (palabras altas de u64, trozo no final y final): parte 0xfffffffe, trozo 2^33+7", async () => {
    const key = await importFileKey(RAW);
    const hi = 2 ** 33 + 7;
    // Trozo completo no final de una parte enorme: se fija el sha-256 de sus 65.536 bytes (literal calculado con node:crypto).
    const full = await encryptChunk(key, KEY_ID, 0xffff_fffe, new Uint8Array(P).fill(0xab), (hi + 2) * P, hi);
    expect(createHash("sha256").update(full).digest("hex")).toBe("9858620f1bad30711dd466a1a20f63943acfd6b305e351d42c9a248ba24fb4c8");
    // Trozo final corto en el mismo índice: 3 bytes de datos + 16 de etiqueta.
    const last = await encryptChunk(key, KEY_ID, 0xffff_fffe, new TextEncoder().encode("BGE"), hi * P + 3, hi);
    expect(buf(last).toString("hex")).toBe("9d5897bc743241c475a02d1c5f24294c54af42");
  });

  it.each([1, 65_519, 65_520, 65_521, 3 * P + 7, 524_160, 524_161, 2 * 524_160 + 1000])("parte de %i bytes: mismos bytes que la referencia y vuelta atrás", async (size) => {
    const key = await importFileKey(RAW2);
    const plain = seededBytes(size, size);
    const ours = await encryptPart(key, KEY_ID, 3, plain, size);
    const ref = refEncrypt(RAW2, KEY_ID, 3, plain);
    expect(ours.length).toBe(cipherSizeOf(size));
    expect(same(ours, ref)).toBe(true);
    expect(same(await decryptAll(key, KEY_ID, 3, ref, size, [4096, 70_000, 1]), plain)).toBe(true);
  });

  it("por partes de subida (8 trozos, firstChunkIndex = n·8) da lo mismo que de una vez; cada parte llena mide 524.288", async () => {
    const key = await importFileKey(RAW2);
    const size = 2 * UPLOAD_PART_PLAIN_BYTES + 1000;
    const plain = seededBytes(size, 7);
    const parts: Uint8Array[] = [];
    for (let n = 0; n * UPLOAD_PART_PLAIN_BYTES < size; n++) {
      const slice = plain.subarray(n * UPLOAD_PART_PLAIN_BYTES, Math.min(size, (n + 1) * UPLOAD_PART_PLAIN_BYTES));
      parts.push(await encryptPart(key, KEY_ID, 0, slice, size, n * CHUNKS_PER_UPLOAD_PART));
    }
    expect(parts.map((p) => p.length)).toEqual([UPLOAD_PART_BYTES, UPLOAD_PART_BYTES, 1016]);
    expect(same(concat(parts), await encryptPart(key, KEY_ID, 0, plain, size))).toBe(true);
  });

  it("determinista: misma clave e índices → mismos bytes; otra parte → otros bytes", async () => {
    const key = await importFileKey(RAW);
    const plain = seededBytes(2 * P + 5, 3);
    const a = await encryptPart(key, KEY_ID, 0, plain, plain.length);
    const b = await encryptPart(await importFileKey(RAW), KEY_ID, 0, plain, plain.length);
    expect(same(a, b)).toBe(true);
    expect(same(a, await encryptPart(key, KEY_ID, 1, plain, plain.length))).toBe(false);
  });

  it("una parte vacía no tiene trozos", async () => {
    const key = await importFileKey(RAW);
    expect((await encryptPart(key, KEY_ID, 0, new Uint8Array(0), 0)).length).toBe(0);
    expect((await decryptAll(key, KEY_ID, 0, new Uint8Array(0), 0)).length).toBe(0);
  });

  it("un tramo que no son trozos enteros se rechaza (BAD_INPUT / CHUNK_LENGTH)", async () => {
    const key = await importFileKey(RAW);
    const plain = seededBytes(3 * P, 1);
    expect(await codeOf(() => encryptPart(key, KEY_ID, 0, plain.subarray(0, P + 1), plain.length, 0))).toBe("BAD_INPUT");
    expect(await codeOf(() => encryptPart(key, KEY_ID, 0, plain.subarray(0, P), plain.length, 3))).toBe("BAD_INPUT");
    expect(await codeOf(() => encryptChunk(key, KEY_ID, 0, plain.subarray(0, P - 1), plain.length, 0))).toBe("CHUNK_LENGTH");
  });
});

describe("BGE1: claves", () => {
  it("generateFileKey: 32 bytes aleatorios y un UUID; distintos cada vez", () => {
    const a = generateFileKey(); const b = generateFileKey();
    expect(a.raw.length).toBe(32);
    expect(a.keyId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a.keyId).not.toBe(b.keyId);
    expect(same(a.raw, b.raw)).toBe(false);
  });

  it("importFileKey: no exportable; longitud distinta de 32 → BAD_INPUT", async () => {
    const key = await importFileKey(generateFileKey().raw);
    expect(key.extractable).toBe(false);
    await expect(globalThis.crypto.subtle.exportKey("raw", key)).rejects.toBeTruthy();
    expect(await codeOf(() => importFileKey(new Uint8Array(31)))).toBe("BAD_INPUT");
  });
});

describe("BGE1: rango de datos → rango cifrado", () => {
  it("ejemplos del diseño: 2 trozos = 131.040 datos en 131.072 cifrados; desde 131.072 → trozo 2 saltando 32", () => {
    expect(plainRangeToCipherRange(0, 131_040)).toEqual({ cipherOffset: 0, cipherLength: 131_072, firstChunk: 0, chunkCount: 2, skip: 0, keep: 131_040 });
    const after = plainRangeToCipherRange(131_072, 1000);
    expect(after).toMatchObject({ cipherOffset: 2 * 65_536, firstChunk: 2, chunkCount: 1, skip: 32, keep: 1000 });
    expect(plainRangeToCipherRange(10, 0, 100)).toMatchObject({ cipherLength: 0, chunkCount: 0, keep: 0 });
    // Con el tamaño, el final se recorta al último trozo (más corto).
    expect(plainRangeToCipherRange(P, 10, P + 10)).toMatchObject({ cipherOffset: 65_536, cipherLength: 26, chunkCount: 1, skip: 0 });
  });

  it("fuera de la parte o negativo → BAD_INPUT", async () => {
    expect(await codeOf(() => plainRangeToCipherRange(5, 10, 14))).toBe("BAD_INPUT");
    expect(await codeOf(() => plainRangeToCipherRange(-1, 10))).toBe("BAD_INPUT");
    expect(await codeOf(() => plainRangeToCipherRange(Number.MAX_SAFE_INTEGER - 10, 5))).toBe("BAD_INPUT"); // sin tamaño: el fin no cabe
  });

  it("propiedad (300 casos, semilla fija): descifrar el rango cifrado da exactamente el trozo de datos pedido", async () => {
    const rnd = mulberry32(20261215);
    const int = (n: number) => Math.floor(rnd() * n);
    const key = await importFileKey(RAW2);
    const sizes = [1, P - 1, P, P + 1, 2 * P, 3 * P + 17, 5 * P - 3];
    const cache = new Map<number, { plain: Uint8Array; cipher: Buffer }>();
    for (const size of sizes) { const plain = seededBytes(size, size + 1); cache.set(size, { plain, cipher: refEncrypt(RAW2, KEY_ID, 2, plain) }); }
    for (let k = 0; k < 300; k++) {
      const size = sizes[int(sizes.length)];
      const { plain, cipher } = cache.get(size)!;
      const offset = int(size + 1);
      const length = int(size - offset + 1);
      const r = plainRangeToCipherRange(offset, length, size);
      expect(r.cipherOffset % CIPHER_CHUNK_BYTES).toBe(0);
      expect(r.cipherOffset + r.cipherLength).toBeLessThanOrEqual(cipher.length);
      const loose = plainRangeToCipherRange(offset, length); // sin tamaño: mismos trozos, el final puede pasarse
      expect([loose.firstChunk, loose.chunkCount, loose.skip, loose.keep]).toEqual([r.firstChunk, r.chunkCount, r.skip, r.keep]);
      const d = new CipherStreamDecryptor(key, KEY_ID, 2, size, offset, length);
      expect(d.range).toEqual(r);
      const slice = cipher.subarray(r.cipherOffset, r.cipherOffset + r.cipherLength);
      const out: Uint8Array[] = [];
      for (let pos = 0; pos < slice.length;) { const n = 1 + int(90_000); out.push(...await d.push(slice.subarray(pos, pos + n))); pos += n; }
      d.finish();
      expect(same(concat(out), plain.subarray(offset, offset + length))).toBe(true);
    }
  });

  it("cada trozo se descifra en cuanto llegan sus bytes", async () => {
    const key = await importFileKey(RAW);
    const plain = seededBytes(2 * P + 9, 5);
    const cipher = refEncrypt(RAW, KEY_ID, 0, plain);
    const d = new CipherStreamDecryptor(key, KEY_ID, 0, plain.length);
    expect(await d.push(cipher.subarray(0, 65_535))).toEqual([]);
    const first = await d.push(cipher.subarray(65_535, 65_537));
    expect(first.map((p) => p.length)).toEqual([P]);
    expect(d.remainingCipherBytes).toBe(cipher.length - 65_537);
  });
});

describe("BGE1: rechazos", () => {
  const size = 3 * P + 100;
  const plain = seededBytes(size, 11);
  const cipher = refEncrypt(RAW, KEY_ID, 4, plain);
  const chunk = (i: number) => cipher.subarray(i * 65_536, Math.min(cipher.length, (i + 1) * 65_536));

  it("un bit cambiado (en los datos o en la etiqueta) → AUTH_FAILED", async () => {
    const key = await importFileKey(RAW);
    for (const at of [0, 30_000, 65_535, 3 * 65_536 + 115]) {
      const bad = Buffer.from(cipher); bad[at] ^= 0x01;
      expect(await codeOf(() => decryptAll(key, KEY_ID, 4, bad, size))).toBe("AUTH_FAILED");
    }
  });

  it("dos trozos intercambiados → AUTH_FAILED en el primero", async () => {
    const key = await importFileKey(RAW);
    const swapped = Buffer.concat([chunk(1), chunk(0), chunk(2), chunk(3)]);
    const d = new CipherStreamDecryptor(key, KEY_ID, 4, size);
    const error = await d.push(swapped).catch((e) => e);
    expect(error).toBeInstanceOf(CatalogCipherError);
    expect([error.code, error.chunkIndex]).toEqual(["AUTH_FAILED", 0]);
    await expect(d.push(new Uint8Array(1))).rejects.toBe(error); // el flujo queda inservible
  });

  it("falta el trozo final (o se corta a mitad) → TRUNCATED al terminar; lo anterior ya era auténtico", async () => {
    const key = await importFileKey(RAW);
    const d = new CipherStreamDecryptor(key, KEY_ID, 4, size);
    const got = await d.push(cipher.subarray(0, 3 * 65_536));
    expect(same(concat(got), plain.subarray(0, 3 * P))).toBe(true);
    expect(await codeOf(() => d.finish())).toBe("TRUNCATED");
    expect(await codeOf(() => decryptAll(key, KEY_ID, 4, cipher.subarray(0, cipher.length - 1), size))).toBe("TRUNCATED");
  });

  it("bytes de más → TRAILING_BYTES", async () => {
    const key = await importFileKey(RAW);
    expect(await codeOf(() => decryptAll(key, KEY_ID, 4, Buffer.concat([cipher, Buffer.alloc(1)]), size))).toBe("TRAILING_BYTES");
  });

  it("indicador final falso → AUTH_FAILED", async () => {
    const key = await importFileKey(RAW);
    // El último trozo sellado como no final, y un trozo intermedio sellado como final.
    const lastNotFinal = refSeal(RAW, KEY_ID, 4, 3, plain.subarray(3 * P), size, false);
    const midFinal = refSeal(RAW, KEY_ID, 4, 1, plain.subarray(P, 2 * P), size, true);
    expect(await codeOf(() => decryptChunk(key, KEY_ID, 4, lastNotFinal, size, 3))).toBe("AUTH_FAILED");
    expect(await codeOf(() => decryptChunk(key, KEY_ID, 4, midFinal, size, 1))).toBe("AUTH_FAILED");
    // Cortar la parte en trozos enteros y declarar un tamaño menor: el último trozo restante no era final (y el tamaño cambia) → AUTH_FAILED.
    expect(await codeOf(() => decryptAll(key, KEY_ID, 4, cipher.subarray(0, 2 * 65_536), 2 * P))).toBe("AUTH_FAILED");
  });

  it("otra keyId, otra parte u otra clave → AUTH_FAILED", async () => {
    const key = await importFileKey(RAW);
    expect(await codeOf(() => decryptChunk(key, OTHER_KEY_ID, 4, chunk(0), size, 0))).toBe("AUTH_FAILED");
    expect(await codeOf(() => decryptChunk(key, KEY_ID, 5, chunk(0), size, 0))).toBe("AUTH_FAILED");
    const otherKey = await importFileKey(RAW2);
    expect(await codeOf(() => decryptChunk(otherKey, KEY_ID, 4, chunk(0), size, 0))).toBe("AUTH_FAILED");
    expect(same(await decryptChunk(key, KEY_ID, 4, chunk(0), size, 0), plain.subarray(0, P))).toBe(true); // control
  });

  it("trozo con longitud impropia de su posición → CHUNK_LENGTH; argumentos inválidos → BAD_INPUT", async () => {
    const key = await importFileKey(RAW);
    expect(await codeOf(() => decryptChunk(key, KEY_ID, 4, chunk(3), size, 1))).toBe("CHUNK_LENGTH");
    expect(await codeOf(() => decryptChunk(key, KEY_ID, 4, chunk(0), size, 4))).toBe("BAD_INPUT");
    expect(await codeOf(() => decryptChunk(key, "no-es-un-uuid", 4, chunk(0), size, 0))).toBe("BAD_INPUT");
    expect(await codeOf(() => decryptChunk(key, KEY_ID, 2 ** 32, chunk(0), size, 0))).toBe("BAD_INPUT");
  });

  it("cualquier error deja el flujo inservible: una entrada que no es Uint8Array o un fallo ajeno a GCM", async () => {
    const key = await importFileKey(RAW);
    const d = new CipherStreamDecryptor(key, KEY_ID, 4, size);
    expect(await codeOf(() => d.push("x" as unknown as Uint8Array))).toBe("BAD_INPUT");
    expect(await codeOf(() => d.push(chunk(0)))).toBe("BAD_INPUT");
    expect(await codeOf(() => d.finish())).toBe("BAD_INPUT");
    // Una clave que no es CryptoKey hace fallar a WebCrypto con un error que no es de autenticación: tampoco se sigue.
    const broken = new CipherStreamDecryptor({} as CryptoKey, KEY_ID, 4, size);
    const first = await broken.push(chunk(0)).catch((e) => e);
    expect(first).not.toBeInstanceOf(CatalogCipherError);
    await expect(broken.push(chunk(1))).rejects.toBe(first);
    expect(() => broken.finish()).toThrow(first);
  });

  it("sin WebCrypto → UNSUPPORTED", async () => {
    vi.stubGlobal("crypto", undefined);
    try {
      expect(await codeOf(() => importFileKey(RAW))).toBe("UNSUPPORTED");
      expect(await codeOf(() => generateFileKey())).toBe("UNSUPPORTED");
    } finally { vi.unstubAllGlobals(); }
  });
});
