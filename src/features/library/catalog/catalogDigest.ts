// SHA-256 de bytes ya presentes en el navegador (descargas, streaming, prefijos locales; reutilizable por la subida).
// WebCrypto (`crypto.subtle.digest`) es nativo y asíncrono: no bloquea la página como el SHA-256 en JavaScript (~100 MB/s en el hilo principal).
// Necesita los bytes juntos en memoria: hasta NATIVE_DIGEST_MAX_BYTES se usa WebCrypto; por encima (o sin WebCrypto: http sin TLS, pruebas)
// se recorre por trozos con el SHA-256 en JavaScript de siempre. Mismo resultado en ambos caminos.
import { Sha256, sha256Hex as sha256HexByChunks } from "./catalogTransfer";

export const NATIVE_DIGEST_MAX_BYTES = 64 * 1024 * 1024;

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const toHex = (buffer: ArrayBuffer) => { const b = new Uint8Array(buffer); let out = ""; for (let i = 0; i < b.length; i++) out += HEX[b[i]]; return out; };
const subtle = (): SubtleCrypto | null => { const s = globalThis.crypto?.subtle; return s && typeof s.digest === "function" ? s : null; };
const isBlob = (v: unknown): v is Blob => typeof (v as Blob)?.size === "number" && typeof (v as Blob)?.slice === "function";

function join(parts: readonly Uint8Array[], size: number): Uint8Array {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(size); let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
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
  if (!parts) return sha256HexByChunks(data as Blob);
  const h = new Sha256();
  for (const p of parts) h.update(p);
  return h.digestHex();
}
