// Ola 2 (BGE1, W2): cálculo de `prepareEncryptedPart` (catalogCipherPrep.ts), que la página lanza en este Worker propio: cifrar y resumir una
// parte grande (un PROJECT de 1 GB) no ocupa el hilo de la página. El módulo no importa catalogCipherPrep.ts (Vite no admite un Worker que se
// importa a sí mismo); la página lo importa para el mismo cálculo cuando no hay Worker (pruebas).
import { readBlobAsArrayBuffer } from "../../../lib/readBlob";
import { sha256Digest } from "./catalogDigest";
import { CHUNKS_PER_UPLOAD_PART, CatalogCipherError, UPLOAD_PART_PLAIN_BYTES, cipherSizeOf, encryptPart, type CipherErrorCode } from "./catalogFileCipher";
import { Sha256 } from "./catalogSha256";

/**
 * Lo que el servidor fija con la clave al crear la operación (S3): tamaños y SHA-256 en claro y cifrado de la parte. `plainPartSha256s` queda en
 * el navegador: el SHA-256 en claro de cada parte de subida, que el Worker de transporte compara antes de cifrar cada una (DirectSendCipher).
 */
export interface EncryptedPartPrep { plainSize: number; plainSha256: string; cipherSize: number; cipherSha256: string; plainPartSha256s: string[] }
export interface CipherPrepRequest { file: Blob; key: CryptoKey; keyId: string; partIndex: number }
export type CipherPrepResponse = { ok: true; result: EncryptedPartPrep } | { ok: false; code: CipherErrorCode | null; message: string };

/**
 * Lee la parte por tramos de 524.160 bytes (una parte de subida: 8 trozos), cifra cada tramo n con `encryptPart(…, n·8)` —los mismos bytes que
 * subirá el Worker de transporte— y lleva los dos SHA-256 de forma incremental, más el SHA-256 en claro de cada tramo. Los bytes cifrados se
 * tiran: nunca está entera en memoria.
 */
export async function digestEncryptedPart({ file, key, keyId, partIndex }: CipherPrepRequest): Promise<EncryptedPartPrep> {
  const plainSize = file.size;
  if (plainSize <= 0) throw new CatalogCipherError("BAD_INPUT", "an encrypted part needs at least one byte");
  const plain = new Sha256();
  const sealed = new Sha256();
  const plainPartSha256s: string[] = [];
  for (let n = 0, from = 0; from < plainSize; n += 1, from += UPLOAD_PART_PLAIN_BYTES) {
    const span = new Uint8Array(await readBlobAsArrayBuffer(file.slice(from, Math.min(plainSize, from + UPLOAD_PART_PLAIN_BYTES))));
    plain.update(span);
    plainPartSha256s.push(await sha256Digest(span));
    sealed.update(await encryptPart(key, keyId, partIndex, span, plainSize, n * CHUNKS_PER_UPLOAD_PART));
  }
  return { plainSize, plainSha256: plain.digestHex(), cipherSize: cipherSizeOf(plainSize), cipherSha256: sealed.digestHex(), plainPartSha256s };
}

type PrepScope = { onmessage: ((event: MessageEvent<CipherPrepRequest>) => void) | null; postMessage(message: CipherPrepResponse): void };
// Solo dentro de un Worker: importado desde la página (cálculo sin Worker) no toca nada global.
if (typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== "undefined") {
  const scope = globalThis as unknown as PrepScope;
  scope.onmessage = ({ data }) => {
    void digestEncryptedPart(data).then(
      result => scope.postMessage({ ok: true, result }),
      (error: unknown) => scope.postMessage({ ok: false, code: error instanceof CatalogCipherError ? error.code : null, message: String((error as Error | null)?.message ?? error) }),
    );
  };
}
