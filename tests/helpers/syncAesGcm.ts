// Ola 2 (BGE1) — Doble de AES-256-GCM para las pruebas con reloj falso. WebCrypto de Node cifra en su pool de hilos y su promesa se resuelve
// fuera de la cola de microtareas: lo que antes terminaba al avanzar el reloj falso pasa a depender de la velocidad de la máquina. Este doble
// cifra con node:crypto en el mismo paso (los mismos bytes que WebCrypto: IV y AAD de quien llama, etiqueta de 16 bytes al final) y resuelve
// en microtareas. Solo sustituye AES-GCM con etiqueta de 128 bits y el resumen SHA-256 (el SHA en claro de cada parte de subida, mismos
// bytes con node:crypto); lo demás sigue en WebCrypto. Devuelve la función que lo retira.
import { createCipheriv, createDecipheriv, createHash, KeyObject } from "node:crypto";

const TAG_BYTES = 16;
const view = (data: BufferSource) => (ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data));
const isGcm = (algorithm: unknown): algorithm is AesGcmParams =>
  typeof algorithm === "object" && algorithm !== null && (algorithm as AesGcmParams).name === "AES-GCM" && ((algorithm as AesGcmParams).tagLength ?? 128) === 128;
const toArrayBuffer = (b: Buffer) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const operationError = () => new DOMException("The operation failed for an operation-specific reason", "OperationError");

export function installSyncAesGcm(): () => void {
  const subtle = globalThis.crypto.subtle;
  const own = { encrypt: Object.getOwnPropertyDescriptor(subtle, "encrypt"), decrypt: Object.getOwnPropertyDescriptor(subtle, "decrypt"), digest: Object.getOwnPropertyDescriptor(subtle, "digest") };
  const encrypt = subtle.encrypt; const decrypt = subtle.decrypt; const digest = subtle.digest;
  subtle.digest = function (algorithm: AlgorithmIdentifier, data: BufferSource) {
    const name = typeof algorithm === "string" ? algorithm : algorithm?.name;
    if (String(name).toUpperCase() !== "SHA-256") return digest.call(subtle, algorithm, data);
    return Promise.resolve(toArrayBuffer(createHash("sha256").update(view(data)).digest()));
  } as SubtleCrypto["digest"];
  subtle.encrypt = function (algorithm: AlgorithmIdentifier | AesGcmParams, key: CryptoKey, data: BufferSource) {
    if (!isGcm(algorithm)) return encrypt.call(subtle, algorithm, key, data);
    try {
      const cipher = createCipheriv("aes-256-gcm", KeyObject.from(key), view(algorithm.iv));
      if (algorithm.additionalData) cipher.setAAD(view(algorithm.additionalData));
      return Promise.resolve(toArrayBuffer(Buffer.concat([cipher.update(view(data)), cipher.final(), cipher.getAuthTag()])));
    } catch { return Promise.reject(operationError()); }
  } as SubtleCrypto["encrypt"];
  subtle.decrypt = function (algorithm: AlgorithmIdentifier | AesGcmParams, key: CryptoKey, data: BufferSource) {
    if (!isGcm(algorithm)) return decrypt.call(subtle, algorithm, key, data);
    try {
      const sealed = view(data); if (sealed.byteLength < TAG_BYTES) throw operationError();
      const decipher = createDecipheriv("aes-256-gcm", KeyObject.from(key), view(algorithm.iv));
      if (algorithm.additionalData) decipher.setAAD(view(algorithm.additionalData));
      decipher.setAuthTag(sealed.subarray(sealed.byteLength - TAG_BYTES));
      return Promise.resolve(toArrayBuffer(Buffer.concat([decipher.update(sealed.subarray(0, sealed.byteLength - TAG_BYTES)), decipher.final()])));
    } catch { return Promise.reject(operationError()); }
  } as SubtleCrypto["decrypt"];
  return () => {
    for (const name of ["encrypt", "decrypt", "digest"] as const) { const d = own[name]; if (d) Object.defineProperty(subtle, name, d); else Reflect.deleteProperty(subtle, name); }
  };
}
