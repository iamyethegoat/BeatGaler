// Ola 2 (BGE1) — «Telegram» en memoria para las pruebas de lectura y del MAIN: guarda objetos CIFRADOS, como el real. Su puerto Direct B hace
// lo que el puerto y el Worker de transporte: comprueba que el mensaje es el documento y el tamaño cifrado que fija PostgreSQL (MEDIA_MISMATCH),
// lee trozos BGE1 enteros, descifra (DECRYPT_FAILED si no pasa) y, con la parte leída entera desde 0, da el SHA-256 de lo cifrado. Al enviar
// cifra con la clave de quien llama y compara el SHA de lo cifrado con el declarado (PART_BYTES_MISMATCH), como el Worker.
import { DirectSendError } from "../../src/features/library/catalog/catalogDirectCore";
import type { DirectPort, DirectReadOptions, DirectReadRef, DirectSendRequest } from "../../src/features/library/catalog/catalogDirectTypes";
import { CatalogCipherError, CipherStreamDecryptor, cipherSizeOf, encryptPart, fileKeyToText, generateFileKey, importFileKey } from "../../src/features/library/catalog/catalogFileCipher";
import { sha256Hex } from "./bge1Fixture";

export interface StoredObject { chatId: string; documentId: string; sealed: Uint8Array; caption: string }
/** Parte tal como la describe el acceso del Cloud (§2.4). */
interface WirePart { partIndex: number; plainSize: number; cipherSize: number; cipherSha256: string; documentId: string; chatId: string; messageId: number; bytesVerified: boolean }
export interface WireEncryption { scheme: "BGE1"; keyId: string; key: string; parts: WirePart[] }
interface ReadLog { messageId: number; offset: number; length: number; cipherOffset: number; cipherLength: number; priority?: string; hash?: boolean }

const failure = (code: string, message: string) => Object.assign(new Error(message), { code });

export function createBge1Telegram({ chatId = "-1001", firstMessageId = 7000 } = {}) {
  const objects = new Map<number, StoredObject>(); let next = firstMessageId;
  const reads: ReadLog[] = []; const sent: Array<{ messageId: number; size: number; caption: string; filename: string }> = [];
  const keep = (sealed: Uint8Array, caption = "") => { const messageId = ++next; objects.set(messageId, { chatId, documentId: String(900_000 + messageId), sealed, caption }); return messageId; };

  /** `plain` cifrado con una clave nueva, en partes de los tamaños dados (la parte i lleva el claro siguiente), y su `encryption` del acceso. */
  async function storeFile(plain: Uint8Array, { split = [plain.byteLength], bytesVerified = false }: { split?: number[]; bytesVerified?: boolean } = {}): Promise<WireEncryption> {
    const { keyId, raw } = generateFileKey(); const key = await importFileKey(raw);
    const parts: WirePart[] = []; let at = 0;
    for (const [partIndex, size] of split.entries()) {
      const sealed = await encryptPart(key, keyId, partIndex, plain.subarray(at, at + size), size, 0); at += size;
      const messageId = keep(sealed); const o = objects.get(messageId)!;
      parts.push({ partIndex, plainSize: size, cipherSize: sealed.byteLength, cipherSha256: sha256Hex(sealed), documentId: o.documentId, chatId, messageId, bytesVerified });
    }
    return { scheme: "BGE1", keyId, key: fileKeyToText(raw), parts };
  }

  async function read(ref: DirectReadRef, o: DirectReadOptions = {}) {
    const obj = objects.get(ref.messageId);
    if (!obj) throw failure("MEDIA_UNAVAILABLE", "no such message");
    if (obj.chatId !== ref.chatId || obj.documentId !== ref.documentId || obj.sealed.byteLength !== ref.size) throw failure("MEDIA_MISMATCH", "stored object does not match the catalog");
    const { key, keyId, partIndex, partPlainSize } = ref.cipher;
    const offset = o.offset ?? 0; const length = Math.min(o.length ?? partPlainSize - offset, partPlainSize - offset);
    const decryptor = new CipherStreamDecryptor(key, keyId, partIndex, partPlainSize, offset, length);
    const { cipherOffset, cipherLength } = decryptor.range;
    reads.push({ messageId: ref.messageId, offset, length, cipherOffset, cipherLength, priority: o.priority, hash: o.hash });
    const sealed = obj.sealed.subarray(cipherOffset, cipherOffset + cipherLength);
    let pieces: Uint8Array[];
    try { pieces = await decryptor.push(sealed); decryptor.finish(); } catch (error) {
      throw error instanceof CatalogCipherError && error.code !== "BAD_INPUT" ? failure("DECRYPT_FAILED", `stored object failed BGE1 (${error.code})`) : error;
    }
    const bytes = new Uint8Array(length); let at = 0; for (const p of pieces) { bytes.set(p, at); at += p.byteLength; }
    const whole = o.hash === true && offset === 0 && length === partPlainSize;
    return { blob: new Blob([bytes as BlobPart]), bytes, sha256: whole ? sha256Hex(sealed) : null };
  }

  async function send(input: DirectSendRequest) {
    const plain = new Uint8Array(await input.blob.arrayBuffer());
    const { key, keyId, partIndex, partPlainSize, declaredSha256 } = input.cipher;
    if (plain.byteLength !== partPlainSize || cipherSizeOf(partPlainSize) !== input.size) throw new DirectSendError({ kind: "PERMANENT", code: "FILE_SIZE_MISMATCH", retryAfterMs: 0 });
    const sealed = await encryptPart(key, keyId, partIndex, plain, partPlainSize, 0);
    if (sha256Hex(sealed) !== declaredSha256) throw new DirectSendError({ kind: "UPLOAD_FAILED", code: "PART_BYTES_MISMATCH", retryAfterMs: 0 });
    const messageId = keep(sealed, input.caption);
    sent.push({ messageId, size: sealed.byteLength, caption: input.caption, filename: input.filename });
    return { messageId, documentId: objects.get(messageId)!.documentId, size: sealed.byteLength, senderId: "20", chatId: input.chatId };
  }

  const port: DirectPort = { ready: async () => true, close: async () => {}, lease: () => ({ sessionId: "ds-test", transportId: "Bot20" }), read, send };
  return {
    objects, reads, sent, storeFile, port,
    /** Altera un byte guardado (lo que Telegram devolvería mal): la lectura de ese trozo no pasa BGE1. */
    tamper(messageId: number, at: number) { objects.get(messageId)!.sealed[at] ^= 0xff; },
  };
}
export type Bge1Telegram = ReturnType<typeof createBge1Telegram>;
