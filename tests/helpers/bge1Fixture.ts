// Partes cifradas con BGE1 (catalogFileCipher, W1) para las pruebas del transporte: lo que guarda Telegram son bytes cifrados.
import { createHash } from "node:crypto";
import { UPLOAD_PART_PLAIN_BYTES, cipherSizeOf, encryptPart, generateFileKey, importFileKey } from "../../src/features/library/catalog/catalogFileCipher";

/** Datos en claro de un trozo BGE1. */
export const P = 65_520;

/** Datos en claro deterministas: el byte de la posición i. */
export function plainBytes(size: number, seed = 7): Uint8Array {
  const out = new Uint8Array(size);
  for (let index = 0; index < size; index += 1) out[index] = (index * 31 + seed) & 0xff;
  return out;
}

export interface SealedPart {
  plain: Uint8Array;
  sealed: Uint8Array;
  cipherSize: number;
  sha256: string;
  cipher: { key: CryptoKey; keyId: string; partIndex: number; partPlainSize: number };
}

/** `plain` cifrada como la parte `partIndex` con una clave nueva (o la dada). */
export async function sealedPart(plain: Uint8Array, partIndex = 0, keyed?: { key: CryptoKey; keyId: string }): Promise<SealedPart> {
  const own = keyed ?? await (async () => { const { keyId, raw } = generateFileKey(); return { keyId, key: await importFileKey(raw) }; })();
  const sealed = await encryptPart(own.key, own.keyId, partIndex, plain, plain.byteLength, 0);
  return { plain, sealed, cipherSize: cipherSizeOf(plain.byteLength), sha256: sha256Hex(sealed), cipher: { key: own.key, keyId: own.keyId, partIndex, partPlainSize: plain.byteLength } };
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** SHA-256 en claro de cada parte de subida (UPLOAD_PART_PLAIN_BYTES), como los calcula prepareEncryptedPart. */
export function plainPartShas(plain: Uint8Array): string[] {
  const out: string[] = [];
  for (let from = 0; from < plain.byteLength; from += UPLOAD_PART_PLAIN_BYTES) out.push(sha256Hex(plain.subarray(from, from + UPLOAD_PART_PLAIN_BYTES)));
  return out;
}

/** Clave de envío de una parte cifrada: la declarada es la suya y los SHA por parte, los de su contenido. */
export const sendCipher = (part: SealedPart) => ({ ...part.cipher, declaredSha256: part.sha256, plainPartSha256s: plainPartShas(part.plain) });

/** Compara búferes grandes sin recorrerlos elemento a elemento (toEqual sobre megas tarda segundos). */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
}
