// SHA-256 de bytes ya presentes en el navegador: subidas (hash declarado de cada parte), descargas, streaming y prefijos locales.
// WebCrypto (`crypto.subtle.digest`) es nativo y asíncrono: no bloquea la página como el SHA-256 en JavaScript (~100 MB/s en el hilo principal).
// Necesita los bytes juntos en memoria: hasta NATIVE_DIGEST_MAX_BYTES se usa WebCrypto; por encima (o sin WebCrypto: http sin TLS, pruebas)
// se recorre por trozos con el SHA-256 en JavaScript de catalogSha256.ts. Mismo resultado en ambos caminos.
import { Sha256 } from "./catalogSha256";

export const NATIVE_DIGEST_MAX_BYTES = 64 * 1024 * 1024;
const HASH_CHUNK_BYTES = 4 * 1024 * 1024;

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const toHex = (buffer: ArrayBuffer) => { const b = new Uint8Array(buffer); let out = ""; for (let i = 0; i < b.length; i++) out += HEX[b[i]]; return out; };
const subtle = (): SubtleCrypto | null => { const s = globalThis.crypto?.subtle; return s && typeof s.digest === "function" ? s : null; };
// Detección estructural (no instanceof): en entornos con varios realms (jsdom/vitest) Uint8Array y Blob pueden no compartir constructor.
const isBlob = (v: unknown): v is Blob => typeof (v as Blob)?.size === "number" && typeof (v as Blob)?.slice === "function";

function join(parts: readonly Uint8Array[], size: number): Uint8Array {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(size); let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}

// Lectura de un trozo de Blob: Blob.arrayBuffer() en navegadores modernos; FileReader como respaldo (entornos sin arrayBuffer, p. ej. jsdom).
function readBlob(part: Blob): Promise<ArrayBuffer> {
  if (typeof part.arrayBuffer === "function") return part.arrayBuffer();
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("Blob read failed"));
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.readAsArrayBuffer(part);
  });
}

/** SHA-256 hex en JavaScript leyendo por trozos (memoria acotada por chunkBytes). Respaldo de sha256Digest. */
export async function sha256Hex(data: Blob | Uint8Array, chunkBytes = HASH_CHUNK_BYTES): Promise<string> {
  const h = new Sha256();
  if (!isBlob(data)) return h.update(data).digestHex();
  for (let off = 0; off < data.size; off += chunkBytes) h.update(new Uint8Array(await readBlob(data.slice(off, Math.min(data.size, off + chunkBytes)))));
  return h.digestHex();
}

/** SHA-256 (hex en minúsculas) de un Blob, de unos bytes o de trozos consecutivos (en orden). */
export async function sha256Digest(data: Blob | Uint8Array | readonly Uint8Array[]): Promise<string> {
  const parts = isBlob(data) ? null : data instanceof Uint8Array || ArrayBuffer.isView(data) ? [data as Uint8Array] : (data as readonly Uint8Array[]);
  const size = parts ? parts.reduce((n, p) => n + p.byteLength, 0) : (data as Blob).size;
  const native = subtle();
  if (native && size <= NATIVE_DIGEST_MAX_BYTES) {
    try {
      const bytes = parts ? join(parts, size) : typeof (data as Blob).arrayBuffer === "function" ? new Uint8Array(await (data as Blob).arrayBuffer()) : null;
      if (bytes) return toHex(await native.digest("SHA-256", bytes as BufferSource));
    } catch { /* WebCrypto no acepta estos bytes en este entorno: se calcula en JavaScript */ }
  }
  if (!parts) return sha256Hex(data as Blob);
  const h = new Sha256();
  for (const p of parts) h.update(p);
  return h.digestHex();
}
