// Ola 3 (W2) — Archivos del visitante de un enlace: concesiones de `/share/v1/access` (la precarga de `open` incluida) y bytes en claro leídos
// por su sesión (shareTransport). En memoria: aquí no se guarda nada en disco; la clave se importa como CryptoKey no exportable y la
// cadena base64url se descarta con la respuesta.
//  - Concesiones: una por (beat, ranura), vigentes hasta poco antes de su TTL; las pedidas en el mismo turno van juntas (≤ 24 por petición).
//  - `read`: rango en claro del archivo, repartido por sus partes y llevado a trozos BGE1 enteros (lo que lee el Worker).
//  - `download`: el archivo entero; el Worker calcula el SHA-256 de lo cifrado de cada parte y se compara con el de PostgreSQL.
//  - `artworkUrl`: la portada descifrada como URL de objeto, una por concesión; se revocan al cerrar. Con `localArtwork` (el dueño en su propio
//    perfil, y las portadas públicas ya vistas) se mira antes una copia que ya tenga este navegador de exactamente ese archivo y revisión; si no
//    hay, se lee de Telegram y `keepArtwork` puede guardarla.
//  - `artworkIdle`: las portadas van primero; lo que no corre prisa (la cabecera del primer beat) espera a que terminen, con un tope.
import { BGE1_SCHEME, CIPHER_CHUNK_BYTES, PLAIN_CHUNK_BYTES, cipherSizeOf, importFileKeyText } from "../features/library/catalog/catalogFileCipher";
import { WEB_CATALOG_READ_MAX_BYTES, type WebTransportCatalogReadInput } from "../features/cloud/webTransportWorkerProtocol";
import type { ShareAccessItem, ShareApi, ShareMediaAccess, MediaSlot } from "./shareApi";
import type { ShareTransport } from "./shareTransport";

export interface ShareFilePart { partIndex: number; plainSize: number; cipherSize: number; cipherSha256: string | null; documentId: string; chatId: string; messageId: number }
/** Un archivo concedido, listo para leer: lo que el reproductor necesita (`ShareAudioAccess`) y la clave ya importada. */
export interface ShareFile {
  beatId: string; slot: MediaSlot; fileId: string; revision: string; cacheKey: string; filename: string | null; mime: string | null; plainSize: number; plainSha256: string | null;
  keyId: string; key: CryptoKey; parts: ShareFilePart[];
}
export type ShareMediaErrorCode = "NOT_AVAILABLE" | "FILE_KEY_MISSING" | "MEDIA_SIZE_MISMATCH" | "MEDIA_HASH_MISMATCH";
export class ShareMediaError extends Error {
  constructor(readonly code: ShareMediaErrorCode, message: string = code) { super(message); this.name = "ShareMediaError"; }
}

export interface ShareMedia {
  /** Concesión vigente de (beat, ranura); la precarga de `open` sirve sin red. `NOT_AVAILABLE` si el enlace no la da. */
  access(beatId: string, slot: MediaSlot, signal?: AbortSignal): Promise<ShareFile>;
  /** Rango en claro del archivo. Por defecto con prioridad de audio (pasa delante de portadas y descargas). */
  read(file: ShareFile, offset: number, length: number, signal?: AbortSignal, priority?: "audio" | "background"): Promise<Uint8Array>;
  /** El archivo entero, comprobado contra el SHA-256 de lo cifrado que fija PostgreSQL. `onProgress`: la fracción leída (0–1). */
  download(file: ShareFile, signal?: AbortSignal, onProgress?: (done: number) => void): Promise<Blob>;
  /** Portada descifrada (URL de objeto, viva hasta `close`); null si el beat no tiene o el enlace no la da. */
  artworkUrl(beatId: string, signal?: AbortSignal): Promise<string | null>;
  /** Se cumple cuando no queda ninguna portada pedida por cargar (las pedidas en este mismo turno cuentan), o pasados `capMs`. */
  artworkIdle(capMs: number): Promise<void>;
  close(): void;
}

export interface ShareMediaOptions {
  api: Pick<ShareApi, "access">;
  transport: Pick<ShareTransport, "read">;
  /** Concesiones que trajo `open`. */
  prefetch?: readonly ShareAccessItem[];
  /** Una copia de esta portada que ya tiene el navegador, o null: entonces se lee de Telegram. */
  localArtwork?: (file: ShareFile) => Promise<Blob | null>;
  /** Una portada recién leída y comprobada, para la próxima visita. */
  keepArtwork?: (file: ShareFile, blob: Blob) => void;
  now?: () => number;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
}

/** Lo más que espera la cabecera automática del primer beat a las portadas en pantalla (un toque nunca espera: lee al momento). */
export const COVERS_FIRST_MAX_MS = 1_500;
const ACCESS_BATCH_MAX = 24;
/** Una concesión se renueva un poco antes de su TTL: la lectura que empieza tiene tiempo de terminar. */
const ACCESS_TTL_MARGIN_MS = 30_000;
/** Datos en claro de una llamada al Worker: como mucho 256 trozos BGE1. */
const READ_BLOCK_PLAIN_BYTES = (WEB_CATALOG_READ_MAX_BYTES / CIPHER_CHUNK_BYTES) * PLAIN_CHUNK_BYTES;
const abortError = () => new DOMException("The operation was aborted.", "AbortError");
const keyOf = (beatId: string, slot: MediaSlot) => `${beatId}\n${slot}`;

/** Clave importada y partes en orden, sin huecos y con el tamaño cifrado de BGE1; si no, nunca se lee nada. */
async function importShareFile(beatId: string, slot: MediaSlot, wire: ShareMediaAccess): Promise<ShareFile> {
  const enc = wire.encryption;
  if (!enc || enc.scheme !== BGE1_SCHEME || typeof enc.key !== "string") throw new ShareMediaError("FILE_KEY_MISSING");
  const parts = [...(enc.parts ?? [])].sort((a, b) => a.partIndex - b.partIndex);
  const valid = parts.length > 0 && parts.every((p, i) => p.partIndex === i && Number.isSafeInteger(p.plainSize) && p.plainSize > 0 &&
    p.cipherSize === cipherSizeOf(p.plainSize) && typeof p.documentId === "string" && p.documentId.length > 0);
  if (!valid || parts.reduce((n, p) => n + p.plainSize, 0) !== wire.plainSize) throw new ShareMediaError("FILE_KEY_MISSING");
  const key = await importFileKeyText(enc.key).catch(() => { throw new ShareMediaError("FILE_KEY_MISSING"); });
  return {
    beatId, slot, fileId: wire.fileId, revision: String(wire.revision), cacheKey: wire.cacheKey, filename: wire.filename, mime: wire.mime, plainSize: wire.plainSize, plainSha256: wire.plainSha256,
    keyId: enc.keyId, key,
    parts: parts.map(p => ({ partIndex: p.partIndex, plainSize: p.plainSize, cipherSize: p.cipherSize, cipherSha256: p.cipherSha256,
      documentId: p.documentId as string, chatId: p.chatId, messageId: p.messageId })),
  };
}

function withSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(abortError());
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

export function createShareMedia({
  api, transport, prefetch = [], localArtwork, keepArtwork, now = () => Date.now(),
  createObjectURL = blob => URL.createObjectURL(blob), revokeObjectURL = url => URL.revokeObjectURL(url),
}: ShareMediaOptions): ShareMedia {
  type Entry = { file: Promise<ShareFile>; expiresAt: number };
  const grants = new Map<string, Entry>();
  let batch: Array<{ beatId: string; slot: MediaSlot; resolve(wire: ShareMediaAccess | null): void; reject(error: unknown): void }> = [];
  const artwork = new Map<string, Promise<string | null>>(); // cacheKey → URL de objeto
  const urls = new Set<string>();
  let closed = false;
  let artworkBusy = 0; // portadas pedidas que aún no terminan (con su concesión)
  const idleWaiters = new Set<() => void>();

  function remember(beatId: string, slot: MediaSlot, wire: Promise<ShareMediaAccess | null>): Promise<ShareFile> {
    const key = keyOf(beatId, slot);
    const entry: Entry = { expiresAt: Infinity, file: null as never };
    entry.file = wire.then(found => {
      if (!found) throw new ShareMediaError("NOT_AVAILABLE");
      entry.expiresAt = now() + Math.max(0, Number(found.ttlMs) || 0) - ACCESS_TTL_MARGIN_MS;
      return importShareFile(beatId, slot, found);
    });
    // Un fallo no se recuerda: la siguiente petición vuelve a preguntar.
    entry.file.catch(() => { if (grants.get(key) === entry) grants.delete(key); });
    grants.set(key, entry);
    return entry.file;
  }
  for (const item of prefetch) remember(item.beatId, item.slot, Promise.resolve(item.access)).catch(() => {});

  function flush(): void {
    const pending = batch;
    batch = [];
    for (let from = 0; from < pending.length; from += ACCESS_BATCH_MAX) {
      const slice = pending.slice(from, from + ACCESS_BATCH_MAX);
      api.access(slice.map(({ beatId, slot }) => ({ beatId, slot }))).then(({ items }) => {
        for (const wanted of slice) {
          const found = items.find(item => item.beatId === wanted.beatId && item.slot === wanted.slot);
          wanted.resolve(found?.access ?? null);
        }
      }, error => { for (const wanted of slice) wanted.reject(error); });
    }
  }

  function access(beatId: string, slot: MediaSlot, signal?: AbortSignal): Promise<ShareFile> {
    if (closed) return Promise.reject(new ShareMediaError("NOT_AVAILABLE"));
    const known = grants.get(keyOf(beatId, slot));
    if (known && known.expiresAt > now()) return withSignal(known.file, signal);
    const wire = new Promise<ShareMediaAccess | null>((resolve, reject) => {
      if (!batch.length) queueMicrotask(flush);
      batch.push({ beatId, slot, resolve, reject });
    });
    return withSignal(remember(beatId, slot, wire), signal);
  }

  /** Rango en claro [offset, offset+length) de una parte, en llamadas de trozos enteros; `hash` solo con la parte entera. */
  async function readPart(file: ShareFile, part: ShareFilePart, offset: number, length: number, priority: "audio" | "background", signal?: AbortSignal, hash = false, onRead?: (bytes: number) => void): Promise<{ bytes: Uint8Array[]; sha256: string | null }> {
    const out: Uint8Array[] = [];
    let position = Math.floor(offset / PLAIN_CHUNK_BYTES) * PLAIN_CHUNK_BYTES;
    let skip = offset - position;
    let got = 0;
    let sha256: string | null = null;
    const end = Math.min(part.plainSize, Math.ceil((offset + length) / PLAIN_CHUNK_BYTES) * PLAIN_CHUNK_BYTES);
    const session = hash ? crypto.randomUUID() : null;
    while (got < length) {
      if (signal?.aborted) throw abortError();
      const ask = Math.min(READ_BLOCK_PLAIN_BYTES, end - position);
      const input: WebTransportCatalogReadInput = {
        chatId: part.chatId, messageId: part.messageId, documentId: part.documentId, cipherSize: part.cipherSize, offset: position, length: ask,
        cipher: { key: file.key, keyId: file.keyId, partIndex: part.partIndex, partPlainSize: part.plainSize }, priority,
        ...(session ? { hash: { session, final: position + ask === end } } : {}),
      };
      const result = await transport.read(input, signal);
      const bytes = new Uint8Array(result.buffer).subarray(skip, skip + length - got);
      skip = 0;
      if (input.hash?.final) sha256 = result.sha256 ?? null;
      if (!bytes.byteLength) break;
      out.push(bytes);
      got += bytes.byteLength;
      onRead?.(bytes.byteLength);
      position += result.buffer.byteLength;
      if (result.buffer.byteLength < ask) break;
    }
    if (got < length) throw new ShareMediaError("MEDIA_SIZE_MISMATCH", `short read: ${got} of ${length} bytes`);
    return { bytes: out, sha256 };
  }

  async function read(file: ShareFile, offset: number, length: number, signal?: AbortSignal, priority: "audio" | "background" = "audio"): Promise<Uint8Array> {
    const pieces: Uint8Array[] = [];
    let base = 0;
    for (const part of file.parts) {
      const from = Math.max(offset, base);
      const to = Math.min(offset + length, base + part.plainSize);
      if (from < to) pieces.push(...(await readPart(file, part, from - base, to - from, priority, signal)).bytes);
      base += part.plainSize;
    }
    if (pieces.length === 1) return pieces[0];
    const all = new Uint8Array(pieces.reduce((n, piece) => n + piece.byteLength, 0));
    let at = 0;
    for (const piece of pieces) { all.set(piece, at); at += piece.byteLength; }
    return all;
  }

  async function download(file: ShareFile, signal?: AbortSignal, onProgress?: (done: number) => void): Promise<Blob> {
    let done = 0;
    const onRead = onProgress && ((bytes: number) => onProgress(Math.min(1, (done += bytes) / file.plainSize)));
    const blobs: Blob[] = [];
    for (const part of file.parts) {
      const { bytes, sha256 } = await readPart(file, part, 0, part.plainSize, "background", signal, true, onRead);
      if (sha256 && part.cipherSha256 && sha256 !== part.cipherSha256) throw new ShareMediaError("MEDIA_HASH_MISMATCH");
      blobs.push(new Blob(bytes as BlobPart[]));
    }
    return new Blob(blobs, { type: file.mime ?? "application/octet-stream" });
  }

  function artworkUrl(beatId: string, signal?: AbortSignal): Promise<string | null> {
    artworkBusy++;
    const url = loadArtwork(beatId, signal);
    void url.catch(() => {}).finally(() => { if (--artworkBusy === 0) for (const wake of [...idleWaiters]) wake(); });
    return url;
  }

  function artworkIdle(capMs: number): Promise<void> {
    return new Promise(resolve => {
      const done = () => { idleWaiters.delete(done); clearTimeout(cap); resolve(); };
      const cap = setTimeout(done, capMs);
      idleWaiters.add(done);
      // Las portadas que la página pide en este mismo turno (otro efecto del mismo render) también se esperan.
      setTimeout(() => { if (!artworkBusy) done(); }, 0);
    });
  }

  async function loadArtwork(beatId: string, signal?: AbortSignal): Promise<string | null> {
    let file: ShareFile;
    try { file = await access(beatId, "ARTWORK", signal); } catch (error) {
      if (error instanceof ShareMediaError && error.code === "NOT_AVAILABLE") return null;
      throw error;
    }
    let url = artwork.get(file.cacheKey);
    if (!url) {
      const local = localArtwork ? localArtwork(file).catch(() => null) : Promise.resolve(null);
      url = local.then(blob => blob ?? download(file).then(read => { keepArtwork?.(file, read); return read; })).then(blob => {
        if (closed) return null;
        const created = createObjectURL(blob);
        urls.add(created);
        return created;
      });
      const pending = url;
      pending.catch(() => { if (artwork.get(file.cacheKey) === pending) artwork.delete(file.cacheKey); });
      artwork.set(file.cacheKey, pending);
    }
    return withSignal(url, signal);
  }

  return {
    access, read, download, artworkUrl, artworkIdle,
    close() {
      closed = true;
      for (const wake of [...idleWaiters]) wake();
      grants.clear();
      artwork.clear();
      for (const url of urls) revokeObjectURL(url);
      urls.clear();
    },
  };
}
