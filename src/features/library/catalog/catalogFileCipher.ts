// BGE1 (Ola 2, en construcción): cifrado por archivo de los bytes que guarda Galer Cloud. Módulo puro (solo WebCrypto, sin DOM ni imports):
// lo usan la página y el Worker de datos. Diseño: BeatGaler-arq/plan-v2-20261214/DISENO-OLA2-borrador.md §2 y docs/adr/0005-cajones-cifrado-puertas.md.
//
// - AES-256-GCM por trozos: cada trozo cifrado ocupa 65.536 bytes (65.520 de datos + 16 de etiqueta); el último de cada parte es más corto.
//   Tamaño cifrado = datos + 16·⌈datos/65.520⌉. Sin cabecera: los parámetros viven en PostgreSQL y llegan con el acceso, así el trozo i empieza en
//   i·65.536 (alineado a 4096 y sin cruzar un límite de 1 MiB, como pide getFile) y una parte de subida de 512 KiB son 8 trozos exactos.
// - Nonce (96 bits) = u32be(partIndex) ‖ u64be(chunkIndex), determinista. INVARIANTE: una clave cifra un solo contenido; repetir clave e índices
//   con otros datos (u otro tamaño de parte) reutiliza el flujo de clave de GCM y expone los datos y la autenticación de todo el archivo. Lo
//   garantizan los llamadores: clave nueva por contenido, con sus tamaños y SHA fijados en una sola pasada (catalogCipherPrep), que también
//   guarda el SHA en claro de cada parte de subida; antes de cifrar cada parte se compara su texto en claro con ese SHA y, si no coincide, no se
//   cifra ni se sube (catalogDirectCore). Un archivo pequeño se cifra entero y se compara el SHA de lo cifrado antes de subirlo.
// - AAD = "BGE1" ‖ keyId (16 bytes) ‖ u32be(partIndex) ‖ u64be(chunkIndex) ‖ u8(isFinal) ‖ u64be(partPlainSize): alterar, reordenar, intercambiar
//   o truncar trozos, o descifrar con otra clave, parte o tamaño hace fallar la etiqueta.
// - `partIndex` es el `part_index` del catálogo (un mensaje de Telegram de un slot); `chunkIndex` cuenta los trozos dentro de esa parte desde 0.
//   `isFinal` no lo elige el llamador: sale de `partPlainSize`.
//
// GCM no distingue una alteración de un reordenamiento ni de un indicador final equivocado: todos son AUTH_FAILED. Las comprobaciones de forma
// (bytes que faltan o sobran, trozo con longitud impropia de su posición) tienen su propio código.
// Bytes que se entregan a encrypt*/decrypt*/push: no modificarlos hasta que la promesa termine (se usan vistas, no copias). Esperar cada push
// antes del siguiente: un fallo solo detiene los push posteriores a él.

export const BGE1_SCHEME = "BGE1";
export const CIPHER_TAG_BYTES = 16;
export const CIPHER_CHUNK_BYTES = 65_536;
export const PLAIN_CHUNK_BYTES = CIPHER_CHUNK_BYTES - CIPHER_TAG_BYTES; // 65.520
/** Una parte de subida de Telegram (UPLOAD_PART_BYTES = 512 KiB) son 8 trozos cifrados. */
export const CHUNKS_PER_UPLOAD_PART = 8;
export const UPLOAD_PART_PLAIN_BYTES = CHUNKS_PER_UPLOAD_PART * PLAIN_CHUNK_BYTES; // 524.160
export const FILE_KEY_BYTES = 32;

const MAX_PART_INDEX = 0xffff_ffff;
const PARALLEL_CHUNKS = 16; // trozos en vuelo a la vez en encryptPart. Chrome 152 hace el trabajo síncrono en el hilo que llama (B-2): ahí no
// hay paralelismo, solo menos esperas; otros motores pueden repartirlo. Por eso cifrar y descifrar va en el Worker, nunca en la página.
const MAGIC = [0x42, 0x47, 0x45, 0x31]; // "BGE1"
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CipherErrorCode =
  | "AUTH_FAILED" // la etiqueta no cuadra: bytes alterados, trozos reordenados o intercambiados, otra clave/keyId/parte/tamaño, indicador final falso
  | "TRUNCATED" // el flujo terminó antes de los bytes esperados (p. ej. falta el trozo final)
  | "TRAILING_BYTES" // llegaron más bytes de los esperados
  | "CHUNK_LENGTH" // un trozo con una longitud que no corresponde a su posición
  | "BAD_INPUT" // argumentos inválidos (clave, keyId, índices, rangos)
  | "UNSUPPORTED"; // el entorno no ofrece WebCrypto (p. ej. una página sin contexto seguro)

export class CatalogCipherError extends Error {
  readonly code: CipherErrorCode;
  readonly chunkIndex: number | null;
  constructor(code: CipherErrorCode, message: string, chunkIndex: number | null = null) {
    super(`BGE1 ${code}: ${message}`);
    this.name = "CatalogCipherError";
    this.code = code;
    this.chunkIndex = chunkIndex;
  }
}

const badInput = (message: string) => new CatalogCipherError("BAD_INPUT", message);
const assertCount = (value: number, what: string) => {
  if (!Number.isSafeInteger(value) || value < 0) throw badInput(`${what} must be a non-negative safe integer`);
};
const subtle = (): SubtleCrypto => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new CatalogCipherError("UNSUPPORTED", "WebCrypto (crypto.subtle) is not available");
  return s;
};

// ---------- Tamaños y rangos ----------

/** Número de trozos de una parte de `plainSize` bytes (0 para una parte vacía). */
export function chunkCountOf(plainSize: number): number {
  assertCount(plainSize, "plainSize");
  return Math.ceil(plainSize / PLAIN_CHUNK_BYTES);
}

/** Tamaño cifrado de una parte: datos + 16·⌈datos/65.520⌉. */
export function cipherSizeOf(plainSize: number): number {
  const size = plainSize + CIPHER_TAG_BYTES * chunkCountOf(plainSize);
  if (!Number.isSafeInteger(size)) throw badInput("plainSize too large");
  return size;
}

export interface CipherRange {
  /** Primer byte cifrado que hay que leer (múltiplo de 65.536). */
  cipherOffset: number;
  /** Bytes cifrados que hay que leer: trozos completos. */
  cipherLength: number;
  firstChunk: number;
  chunkCount: number;
  /** Bytes de datos que sobran al principio del primer trozo descifrado. */
  skip: number;
  /** Bytes de datos que se conservan tras `skip` (= la longitud pedida). */
  keep: number;
}

/**
 * Rango cifrado (alineado a trozos) que cubre el rango de datos [offset, offset+length) de una parte. Con `partPlainSize` se valida que el rango
 * quepa y el final se recorta al tamaño cifrado real (el último trozo es más corto); sin él se supone que el rango no toca el último trozo.
 */
export function plainRangeToCipherRange(offset: number, length: number, partPlainSize?: number): CipherRange {
  assertCount(offset, "offset");
  assertCount(length, "length");
  if (partPlainSize !== undefined) {
    assertCount(partPlainSize, "partPlainSize");
    if (offset + length > partPlainSize) throw badInput("range exceeds partPlainSize");
  }
  const firstChunk = Math.floor(offset / PLAIN_CHUNK_BYTES);
  const cipherOffset = firstChunk * CIPHER_CHUNK_BYTES;
  if (length === 0) return { cipherOffset, cipherLength: 0, firstChunk, chunkCount: 0, skip: 0, keep: 0 };
  const lastChunk = Math.floor((offset + length - 1) / PLAIN_CHUNK_BYTES);
  let cipherEnd = (lastChunk + 1) * CIPHER_CHUNK_BYTES;
  if (partPlainSize !== undefined) cipherEnd = Math.min(cipherEnd, cipherSizeOf(partPlainSize));
  if (!Number.isSafeInteger(cipherEnd)) throw badInput("range too large");
  return { cipherOffset, cipherLength: cipherEnd - cipherOffset, firstChunk, chunkCount: lastChunk - firstChunk + 1, skip: offset - firstChunk * PLAIN_CHUNK_BYTES, keep: length };
}

// ---------- Claves ----------

/** Clave nueva de un archivo: 32 bytes aleatorios y su identificador (UUID). El valor crudo viaja una sola vez al Cloud, que lo envuelve. */
export function generateFileKey(): { keyId: string; raw: Uint8Array } {
  const c = globalThis.crypto;
  if (!c?.getRandomValues || typeof c.randomUUID !== "function") throw new CatalogCipherError("UNSUPPORTED", "WebCrypto random source is not available");
  return { keyId: c.randomUUID(), raw: c.getRandomValues(new Uint8Array(FILE_KEY_BYTES)) };
}

/** Importa la clave cruda como CryptoKey AES-GCM no exportable. */
export function importFileKey(raw: Uint8Array): Promise<CryptoKey> {
  if (!raw || raw.byteLength !== FILE_KEY_BYTES) return Promise.reject(badInput(`file key must be ${FILE_KEY_BYTES} bytes`));
  return subtle().importKey("raw", raw as BufferSource, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

const KEY_TEXT_RE = /^[A-Za-z0-9_-]{43}$/; // 32 bytes en base64url sin relleno, como los escribe el Cloud (Buffer 'base64url')

/** Clave cruda en base64url sin relleno: la forma en que viaja, una sola vez, al Cloud. */
export function fileKeyToText(raw: Uint8Array): string {
  if (!raw || raw.byteLength !== FILE_KEY_BYTES) throw badInput(`file key must be ${FILE_KEY_BYTES} bytes`);
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Importa la clave que llega del Cloud en base64url; los bytes crudos se ponen a cero en cuanto existe la CryptoKey. */
export async function importFileKeyText(text: string): Promise<CryptoKey> {
  if (typeof text !== "string" || !KEY_TEXT_RE.test(text)) throw badInput("file key must be 32 bytes in base64url");
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const raw = new Uint8Array(FILE_KEY_BYTES);
  for (let i = 0; i < FILE_KEY_BYTES; i++) raw[i] = binary.charCodeAt(i);
  try { return await importFileKey(raw); } finally { raw.fill(0); }
}

// ---------- Trozos ----------

interface PartContext { keyIdRaw: Uint8Array; partIndex: number; partPlainSize: number; chunks: number }

function partContext(keyId: string, partIndex: number, partPlainSize: number): PartContext {
  if (typeof keyId !== "string" || !UUID_RE.test(keyId)) throw badInput("keyId must be a UUID");
  if (!Number.isInteger(partIndex) || partIndex < 0 || partIndex > MAX_PART_INDEX) throw badInput("partIndex must be a u32");
  const hex = keyId.replace(/-/g, "");
  const keyIdRaw = new Uint8Array(16);
  for (let i = 0; i < 16; i++) keyIdRaw[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return { keyIdRaw, partIndex, partPlainSize, chunks: chunkCountOf(partPlainSize) };
}

const putU64 = (view: DataView, at: number, value: number) => {
  view.setUint32(at, Math.floor(value / 0x1_0000_0000));
  view.setUint32(at + 4, value >>> 0);
};

/** Longitud de datos del trozo `chunkIndex` (valida que exista). */
function chunkPlainLength(part: PartContext, chunkIndex: number): number {
  if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= part.chunks) throw badInput(`chunkIndex ${chunkIndex} out of range (part has ${part.chunks} chunks)`);
  return Math.min(PLAIN_CHUNK_BYTES, part.partPlainSize - chunkIndex * PLAIN_CHUNK_BYTES);
}

function gcmParams(part: PartContext, chunkIndex: number): AesGcmParams {
  const iv = new Uint8Array(12);
  const ivView = new DataView(iv.buffer);
  ivView.setUint32(0, part.partIndex);
  putU64(ivView, 4, chunkIndex);
  const aad = new Uint8Array(41);
  const aadView = new DataView(aad.buffer);
  aad.set(MAGIC, 0);
  aad.set(part.keyIdRaw, 4);
  aadView.setUint32(20, part.partIndex);
  putU64(aadView, 24, chunkIndex);
  aad[32] = chunkIndex === part.chunks - 1 ? 1 : 0;
  putU64(aadView, 33, part.partPlainSize);
  return { name: "AES-GCM", iv, additionalData: aad, tagLength: 128 };
}

async function sealChunk(key: CryptoKey, part: PartContext, chunkIndex: number, plain: Uint8Array): Promise<Uint8Array> {
  const expected = chunkPlainLength(part, chunkIndex);
  if (plain.byteLength !== expected) throw new CatalogCipherError("CHUNK_LENGTH", `chunk ${chunkIndex} must hold ${expected} plain bytes, got ${plain.byteLength}`, chunkIndex);
  return new Uint8Array(await subtle().encrypt(gcmParams(part, chunkIndex), key, plain as BufferSource));
}

async function openChunk(key: CryptoKey, part: PartContext, chunkIndex: number, cipher: Uint8Array): Promise<Uint8Array> {
  const expected = chunkPlainLength(part, chunkIndex) + CIPHER_TAG_BYTES;
  if (cipher.byteLength !== expected) throw new CatalogCipherError("CHUNK_LENGTH", `chunk ${chunkIndex} must be ${expected} bytes, got ${cipher.byteLength}`, chunkIndex);
  try {
    return new Uint8Array(await subtle().decrypt(gcmParams(part, chunkIndex), key, cipher as BufferSource));
  } catch (error) {
    if ((error as { name?: unknown })?.name === "OperationError") throw new CatalogCipherError("AUTH_FAILED", `chunk ${chunkIndex} of part ${part.partIndex} failed authentication`, chunkIndex);
    throw error;
  }
}

/**
 * Cifra un trozo: `plain` debe tener exactamente la longitud de datos del trozo `chunkIndex` en una parte de `partPlainSize` bytes.
 * Misma clave e índices solo con los mismos datos (ver INVARIANTE arriba).
 */
export function encryptChunk(key: CryptoKey, keyId: string, partIndex: number, plain: Uint8Array, partPlainSize: number, chunkIndex: number): Promise<Uint8Array> {
  try { return sealChunk(key, partContext(keyId, partIndex, partPlainSize), chunkIndex, plain); } catch (error) { return Promise.reject(error); }
}

/** Descifra y autentica un trozo; `cipher` debe tener la longitud cifrada del trozo `chunkIndex`. */
export function decryptChunk(key: CryptoKey, keyId: string, partIndex: number, cipher: Uint8Array, partPlainSize: number, chunkIndex: number): Promise<Uint8Array> {
  try { return openChunk(key, partContext(keyId, partIndex, partPlainSize), chunkIndex, cipher); } catch (error) { return Promise.reject(error); }
}

/**
 * Cifra trozos consecutivos de una parte desde `firstChunkIndex`. `plain` son los datos de esos trozos: un múltiplo de 65.520 bytes o hasta el
 * final de la parte. Pensado para subir por partes: la parte de subida n son los datos [n·524.160, …) con `firstChunkIndex = n·8`, y salen
 * exactamente 524.288 bytes (menos en la última). El resultado es determinista: repetir una parte tras una renovación da los mismos bytes, si
 * los datos son los mismos (ver INVARIANTE arriba).
 */
export async function encryptPart(key: CryptoKey, keyId: string, partIndex: number, plain: Uint8Array, partPlainSize: number, firstChunkIndex = 0): Promise<Uint8Array> {
  const part = partContext(keyId, partIndex, partPlainSize);
  assertCount(firstChunkIndex, "firstChunkIndex");
  const len = plain.byteLength;
  if (len === 0 && part.chunks === 0 && firstChunkIndex === 0) return new Uint8Array(0);
  const remaining = partPlainSize - firstChunkIndex * PLAIN_CHUNK_BYTES;
  if (len === 0 || len > remaining || (len < remaining && len % PLAIN_CHUNK_BYTES !== 0)) {
    throw badInput(`span of ${len} bytes at chunk ${firstChunkIndex} is not whole chunks of a ${partPlainSize}-byte part`);
  }
  const count = Math.ceil(len / PLAIN_CHUNK_BYTES);
  const out = new Uint8Array(len + count * CIPHER_TAG_BYTES);
  for (let base = 0; base < count; base += PARALLEL_CHUNKS) {
    const batch: Promise<void>[] = [];
    for (let i = base; i < Math.min(count, base + PARALLEL_CHUNKS); i++) {
      const from = i * PLAIN_CHUNK_BYTES;
      batch.push(sealChunk(key, part, firstChunkIndex + i, plain.subarray(from, Math.min(len, from + PLAIN_CHUNK_BYTES))).then((sealed) => { out.set(sealed, i * CIPHER_CHUNK_BYTES); }));
    }
    await Promise.all(batch);
  }
  return out;
}

// ---------- Descifrado en flujo ----------

/**
 * Descifra un rango de datos de una parte a medida que llegan sus bytes cifrados. Se le entregan, en orden, los bytes de `range` (cipherOffset,
 * cipherLength) en trozos de cualquier tamaño; cada `push` descifra los trozos que ya están completos (en paralelo) y devuelve sus datos, ya
 * recortados a [offset, offset+length). `finish()` confirma que no falta nada. Los datos entregados por `push` ya están autenticados: un fallo
 * posterior (TRUNCATED) no los invalida, solo indica que el rango no llegó entero.
 */
export class CipherStreamDecryptor {
  readonly range: CipherRange;
  private readonly key: CryptoKey;
  private readonly part: PartContext;
  private readonly endChunk: number;
  private next: number;
  private carry = new Uint8Array(CIPHER_CHUNK_BYTES);
  private carryLen = 0;
  private failed: Error | null = null; // el primer error de cualquier clase deja el flujo inservible

  constructor(key: CryptoKey, keyId: string, partIndex: number, partPlainSize: number, offset = 0, length = partPlainSize - offset) {
    this.key = key;
    this.part = partContext(keyId, partIndex, partPlainSize);
    this.range = plainRangeToCipherRange(offset, length, partPlainSize);
    this.next = this.range.firstChunk;
    this.endChunk = this.range.firstChunk + this.range.chunkCount;
  }

  /** Bytes cifrados que aún se esperan (todos los trozos anteriores al último del rango son completos). */
  get remainingCipherBytes(): number {
    if (this.next >= this.endChunk) return 0;
    return this.range.cipherLength - (this.next - this.range.firstChunk) * CIPHER_CHUNK_BYTES - this.carryLen;
  }

  push(bytes: Uint8Array): Promise<Uint8Array[]> {
    if (this.failed) return Promise.reject(this.failed);
    if (!(bytes instanceof Uint8Array)) {
      this.failed = badInput("push expects a Uint8Array");
      return Promise.reject(this.failed);
    }
    const opened: Promise<Uint8Array>[] = [];
    let pos = 0;
    while (pos < bytes.byteLength) {
      if (this.next >= this.endChunk) {
        this.failed = new CatalogCipherError("TRAILING_BYTES", `${bytes.byteLength - pos} bytes beyond the expected range`);
        for (const p of opened) p.catch(() => {});
        return Promise.reject(this.failed);
      }
      const want = chunkPlainLength(this.part, this.next) + CIPHER_TAG_BYTES;
      const take = Math.min(want - this.carryLen, bytes.byteLength - pos);
      let chunk: Uint8Array | null = null;
      if (this.carryLen === 0 && take === want) {
        chunk = bytes.subarray(pos, pos + take);
      } else {
        this.carry.set(bytes.subarray(pos, pos + take), this.carryLen);
        this.carryLen += take;
        if (this.carryLen === want) { chunk = this.carry.slice(0, want); this.carryLen = 0; }
      }
      pos += take;
      if (chunk) opened.push(this.open(this.next++, chunk));
    }
    return this.collect(opened);
  }

  finish(): void {
    if (this.failed) throw this.failed;
    if (this.next < this.endChunk) {
      this.failed = new CatalogCipherError("TRUNCATED", `stream ended with ${this.remainingCipherBytes} cipher bytes missing`, this.next);
      throw this.failed;
    }
  }

  /** Resultados en orden; si varios trozos fallan se informa el primero, y el flujo queda inservible (los push siguientes fallan igual). */
  private async collect(opened: Promise<Uint8Array>[]): Promise<Uint8Array[]> {
    for (const p of opened) p.catch(() => {});
    const out: Uint8Array[] = [];
    try {
      for (const p of opened) out.push(await p);
    } catch (error) {
      this.failed ??= error instanceof Error ? error : new Error(String(error));
      throw error;
    }
    return out;
  }

  private async open(chunkIndex: number, cipher: Uint8Array): Promise<Uint8Array> {
    const plain = await openChunk(this.key, this.part, chunkIndex, cipher);
    const at = (chunkIndex - this.range.firstChunk) * PLAIN_CHUNK_BYTES; // posición del trozo dentro del rango descifrado
    return plain.subarray(Math.max(0, this.range.skip - at), Math.min(plain.byteLength, this.range.skip + this.range.keep - at));
  }
}
