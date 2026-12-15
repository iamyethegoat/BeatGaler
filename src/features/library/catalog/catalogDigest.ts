// SHA-256 de bytes ya presentes en el navegador: subidas (hash declarado de cada parte), descargas, streaming y prefijos locales.
// WebCrypto (`crypto.subtle.digest`) es nativo y asíncrono: no bloquea la página como el SHA-256 en JavaScript (~100 MB/s en el hilo principal).
// Necesita los bytes juntos en memoria: hasta NATIVE_DIGEST_MAX_BYTES se usa WebCrypto; por encima (o sin WebCrypto: http sin TLS, pruebas)
// se recorre por trozos con el SHA-256 en JavaScript de catalogSha256.ts. Mismo resultado en ambos caminos.
// Los Blobs grandes (> SERIAL_BLOB_BYTES) se leen de uno en uno: una importación de varios archivos a la vez no junta cientos de MiB en memoria.
import { Sha256 } from "./catalogSha256";
import { readBlobAsArrayBuffer } from "../../../lib/readBlob";

export const NATIVE_DIGEST_MAX_BYTES = 64 * 1024 * 1024;
const SERIAL_BLOB_BYTES = 8 * 1024 * 1024;
const HASH_CHUNK_BYTES = 4 * 1024 * 1024;

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const toHex = (buffer: ArrayBuffer) => { const b = new Uint8Array(buffer); let out = ""; for (let i = 0; i < b.length; i++) out += HEX[b[i]]; return out; };
const subtle = (): SubtleCrypto | null => { const s = globalThis.crypto?.subtle; return s && typeof s.digest === "function" ? s : null; };
// Detección estructural (no instanceof): en entornos con varios realms (jsdom/vitest) Uint8Array y Blob pueden no compartir constructor.
const isBlob = (v: unknown): v is Blob => typeof (v as Blob)?.size === "number" && typeof (v as Blob)?.slice === "function";

// Turno único para los Blobs grandes (semáforo de 1).
let bigBlobTurn: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const run = bigBlobTurn.then(fn);
  bigBlobTurn = run.catch(() => {});
  return run;
}

/** SHA-256 hex en JavaScript leyendo por trozos (memoria acotada por chunkBytes). Respaldo de sha256Digest. */
export async function sha256Hex(data: Blob | Uint8Array, chunkBytes = HASH_CHUNK_BYTES): Promise<string> {
  const h = new Sha256();
  if (!isBlob(data)) return h.update(data).digestHex();
  for (let off = 0; off < data.size; off += chunkBytes) h.update(new Uint8Array(await readBlobAsArrayBuffer(data.slice(off, Math.min(data.size, off + chunkBytes)))));
  return h.digestHex();
}

/** SHA-256 (hex en minúsculas) de un Blob o de unos bytes. */
export async function sha256Digest(data: Blob | Uint8Array): Promise<string> {
  const native = subtle();
  const blob = isBlob(data) ? data : null;
  // Un Blob sin `arrayBuffer` (jsdom) no se lee de una vez: se recorre por trozos en JavaScript.
  if (native && (blob ? typeof blob.arrayBuffer === "function" && blob.size <= NATIVE_DIGEST_MAX_BYTES : (data as Uint8Array).byteLength <= NATIVE_DIGEST_MAX_BYTES)) {
    const digest = async () => {
      try {
        const bytes = blob ? new Uint8Array(await blob.arrayBuffer()) : data;
        return toHex(await native.digest("SHA-256", bytes as BufferSource));
      } catch { return null; } // WebCrypto no acepta estos bytes en este entorno: se calcula en JavaScript
    };
    const hex = blob && blob.size > SERIAL_BLOB_BYTES ? await oneAtATime(digest) : await digest();
    if (hex) return hex;
  }
  return sha256Hex(data);
}
