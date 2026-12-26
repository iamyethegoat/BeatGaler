// Preparación de una parte cifrada antes de crear la operación de subida. La clave es nueva para cada operación y el
// servidor fija con ella los tamaños y los SHA-256 que devuelve esta función; al subir, el Worker de transporte compara el SHA en claro de cada
// parte con el de esta pasada antes de cifrarla con los mismos nonces, y no sube nada si no coincide (PART_BYTES_MISMATCH). El cálculo corre en
// un Worker propio (catalogCipherPrep.worker.ts).
import { CatalogCipherError } from "./catalogFileCipher";
import { digestEncryptedPart, type CipherPrepRequest, type CipherPrepResponse, type EncryptedPartPrep } from "./catalogCipherPrep.worker";

export type { EncryptedPartPrep };

let turn: Promise<unknown> = Promise.resolve();

/** Tamaños y SHA-256 (en claro y cifrado) de la parte `partIndex` cifrada con `key`. De una en una: cada una ocupa un núcleo entero, y dos a la vez
 * dejaban sin aire a un equipo de dos núcleos; lo que tarda en subir es la red. */
export function prepareEncryptedPart(file: Blob, key: CryptoKey, keyId: string, partIndex = 0): Promise<EncryptedPartPrep> {
  const job = turn.then(() => prepare({ file, key, keyId, partIndex }));
  turn = job.catch(() => {});
  return job;
}

/** Sin Worker (pruebas), en este hilo. */
function prepare(request: CipherPrepRequest): Promise<EncryptedPartPrep> {
  if (typeof Worker === "undefined") return digestEncryptedPart(request);
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./catalogCipherPrep.worker.ts", import.meta.url), { type: "module" });
    const finish = (settle: () => void) => { worker.terminate(); settle(); };
    worker.onmessage = ({ data }: MessageEvent<CipherPrepResponse>) => finish(() => {
      if (data.ok) resolve(data.result);
      else reject(data.code ? new CatalogCipherError(data.code, data.message.replace(/^BGE1 [A-Z_]+: /, "")) : new Error(data.message));
    });
    worker.onerror = () => finish(() => reject(new Error("Could not prepare the encrypted file.")));
    worker.postMessage(request);
  });
}
