// E71/Ola 2 — Streaming progresivo de MP3 para la Playbar del catálogo (Documento Maestro §7.3), sobre Direct B (navegador ← Telegram; el Cloud
// no sirve bytes). Todo en el espacio EN CLARO: `size` es el tamaño en claro y las lecturas devuelven datos ya descifrados (BGE1, en el Worker).
//  - Empieza con el prefijo local (si existe y coincide con la versión exacta: clave = SHA-256 del archivo completo en claro) y pide SOLO el resto.
//  - Sin prefijo, la primera lectura es el prefijo (2 trozos BGE1, 131.040 bytes: arranque rápido, 128 KiB en la red) y el resto llega en rangos
//    crecientes de trozos enteros (4 → 32 trozos); siempre se lee un rango por delante. Cada lectura empieza y acaba en un límite de trozo (o en
//    el final del archivo): ningún byte cifrado se pide dos veces.
//  - SHA-256 de TODOS los bytes en orden (prefijo incluido): no bloquea el inicio; al final, una discrepancia detiene el audio,
//    borra el prefijo local y se informa (integridad). El audio original en Telegram nunca se toca. Los trozos se copian a un único búfer del
//    tamaño del archivo y el hash se calcula con WebCrypto sobre él (nativo, sin bloquear la página) si cabe en NATIVE_DIGEST_MAX_BYTES; si no,
//    SHA-256 en JavaScript trozo a trozo. Ese mismo búfer es el archivo completo que recibe `onFile` (memoria reciente del llamador).
//  - MSE `audio/mpeg`: el analizador del navegador re-sincroniza frames, así que un corte en un byte arbitrario es válido SOLO si los trozos se
//    añaden en orden y contiguos (comprobado en Chrome real: E71). Nunca se añaden trozos fuera de orden ni de otra versión.
//  - Sin MSE para MP3 → el llamador usa la descarga completa (fallback funcional).
//  - Ola 3 (W3): la página del visitante elige con `mp3MediaSource` también `ManagedMediaSource` (iPhone) y lo pasa a `createMseSink`; la
//    galería del dueño sigue con `mseSupportsMp3` y `MediaSource`.
import { Sha256 } from "./catalogSha256";
import { NATIVE_DIGEST_MAX_BYTES, sha256Digest } from "./catalogDigest";
import { PLAIN_CHUNK_BYTES } from "./catalogFileCipher";
import { abortError, sleep } from "../../../lib/async";

/** Bytes en claro de un prefijo: 2 trozos BGE1 (131.040). Igual que `PREFIX_BYTES` del servidor (prefix-packs.js). Vive aquí, y no en la
 *  caché de prefijos, para que la página del visitante (sin IndexedDB) lo use sin cargar esa caché. */
export const PREFIX_BYTES = 2 * PLAIN_CHUNK_BYTES;

export interface StreamSink {
  append(bytes: Uint8Array): Promise<void>;
  end(): Promise<void>;
  fail(error: Error): void;
  setDuration?(seconds: number): void;
}
export interface FeedOptions {
  size: number;
  fileSha256: string | null;
  prefix: Uint8Array | null;
  read: (offset: number, length: number, signal: AbortSignal) => Promise<Uint8Array>;
  sink: StreamSink;
  signal: AbortSignal;
  firstBytes?: number;
  chunkBytes?: number;
  maxChunkBytes?: number;
  onPrefix?: (bytes: Uint8Array) => void;
  onIntegrity?: (ok: boolean, actual: string | null) => void;
  onProgress?: (receivedBytes: number, totalBytes: number) => void;
  /** Duración a partir de los bytes que van llegando (trozo y su posición en el archivo); se consulta hasta que da un valor. */
  durationOf?: (bytes: Uint8Array, offset: number) => number | null;
  /** Con él, el archivo completo (un solo búfer) se entrega al terminar bien: verificado, o sin hash declarado. */
  onFile?: (bytes: Uint8Array) => void;
}
export interface FeedResult { requests: number; networkBytes: number; prefixUsed: boolean; verified: boolean | null; firstAppendMs: number; totalMs: number }

const STREAM_DEFAULTS = Object.freeze({ firstBytes: PREFIX_BYTES, chunkBytes: 4 * PLAIN_CHUNK_BYTES, maxChunkBytes: 32 * PLAIN_CHUNK_BYTES });
const aborted = () => abortError("stream cancelled");

export async function feedStream(o: FeedOptions): Promise<FeedResult> {
  const nowMs = typeof performance !== "undefined" ? () => performance.now() : () => Date.now();
  const t0 = nowMs(); const clock = () => nowMs() - t0;
  const firstBytes = o.firstBytes ?? STREAM_DEFAULTS.firstBytes;
  let chunk = o.chunkBytes ?? STREAM_DEFAULTS.chunkBytes; const maxChunk = o.maxChunkBytes ?? STREAM_DEFAULTS.maxChunkBytes;
  // Un solo búfer del tamaño del archivo para el hash nativo al final (y para `onFile`); un archivo enorme se recorre en JavaScript.
  const native = Boolean(o.fileSha256) && o.size <= NATIVE_DIGEST_MAX_BYTES;
  const hasher = o.fileSha256 && !native ? new Sha256() : null;
  let file: Uint8Array | null = native || o.onFile ? new Uint8Array(o.size) : null;
  let pos = 0; let requests = 0; let networkBytes = 0; let firstAppendMs = -1;
  const prefixUsed = Boolean(o.prefix && o.prefix.byteLength > 0 && o.prefix.byteLength <= o.size);
  let durationKnown = !o.durationOf;
  const push = async (bytes: Uint8Array) => {
    if (o.signal.aborted) throw aborted();
    // Sin duración el navegador no puede mostrar el avance hasta el final del archivo: se fija en cuanto los bytes la revelan (al cerrar el
    // flujo, endOfStream la sustituye por la real de lo recibido).
    if (!durationKnown) { const d = o.durationOf!(bytes, pos); if (d && Number.isFinite(d) && d > 0) { durationKnown = true; o.sink.setDuration?.(d); } }
    file?.set(bytes, pos); hasher?.update(bytes);
    await o.sink.append(bytes);
    if (firstAppendMs < 0) firstAppendMs = clock();
    pos += bytes.byteLength; o.onProgress?.(pos, o.size);
  };
  const fetchRange = async (offset: number, length: number) => {
    const b = await o.read(offset, length, o.signal);
    requests++; networkBytes += b.byteLength;
    if (b.byteLength !== length) throw Object.assign(new Error(`short read at ${offset}: ${b.byteLength} of ${length}`), { code: "MEDIA_SHORT_READ" });
    return b;
  };
  try {
    if (prefixUsed) await push(o.prefix!);
    else {
      const head = await fetchRange(0, Math.min(firstBytes, o.size));
      o.onPrefix?.(head);
      await push(head);
    }
    // Un rango por delante: mientras el navegador decodifica el trozo n, ya se descarga el n+1.
    let next: Promise<Uint8Array> | null = pos < o.size ? fetchRange(pos, Math.min(chunk, o.size - pos)) : null;
    while (next) {
      const bytes = await next;
      const after = pos + bytes.byteLength;
      chunk = Math.min(maxChunk, chunk * 2);
      next = after < o.size ? fetchRange(after, Math.min(chunk, o.size - after)) : null;
      next?.catch(() => {}); // si el actual falla, el siguiente no queda como rechazo sin manejar
      await push(bytes);
    }
    let verified: boolean | null = null;
    if (o.fileSha256) {
      const actual = hasher ? hasher.digestHex() : await sha256Digest(file!); verified = actual === o.fileSha256;
      o.onIntegrity?.(verified, actual);
      if (!verified) { const e = Object.assign(new Error("audio hash differs from the declared hash"), { code: "MEDIA_HASH_MISMATCH" }); o.sink.fail(e); throw e; }
    }
    await o.sink.end();
    if (file) o.onFile?.(file);
    return { requests, networkBytes, prefixUsed, verified, firstAppendMs, totalMs: clock() };
  } catch (error) {
    if ((error as { name?: string }).name !== "AbortError" && (error as { code?: string }).code !== "MEDIA_HASH_MISMATCH") o.sink.fail(error instanceof Error ? error : new Error(String(error)));
    throw error;
  } finally { file = null; }
}

export function mseSupportsMp3(): boolean {
  return typeof MediaSource !== "undefined" && typeof MediaSource.isTypeSupported === "function" && MediaSource.isTypeSupported("audio/mpeg");
}

/** Constructor que instancia `createMseSink`: `MediaSource` o `ManagedMediaSource` (misma interfaz). */
export type MediaSourceCtor = { new (): MediaSource; isTypeSupported(type: string): boolean };
/** MSE para MP3: `MediaSource` o, si no lo hay (iPhone, iOS ≥ 17.1), `ManagedMediaSource`; `managed` exige `disableRemotePlayback` en el audio. */
export function mp3MediaSource(scope: object = globalThis): { ctor: MediaSourceCtor; managed: boolean } | null {
  const g = scope as { MediaSource?: MediaSourceCtor; ManagedMediaSource?: MediaSourceCtor };
  for (const [ctor, managed] of [[g.MediaSource, false], [g.ManagedMediaSource, true]] as const) {
    if (typeof ctor?.isTypeSupported === "function" && ctor.isTypeSupported("audio/mpeg")) return { ctor, managed };
  }
  return null;
}

/** Sumidero MSE: URL de objeto inmediata; los trozos se añaden en orden; cuota llena → espera a que el navegador libere lo ya reproducido. */
export function createMseSink({ createURL = (ms: MediaSource) => URL.createObjectURL(ms), revokeURL = (u: string) => URL.revokeObjectURL(u), quotaRetries = 120, quotaWaitMs = 500, mediaSource = MediaSource as MediaSourceCtor } = {}): StreamSink & { url: string; close(): void } {
  const ms = new mediaSource(); const url = createURL(ms);
  let sb: SourceBuffer | null = null; let closed = false; let pendingDuration: number | null = null;
  const opened = new Promise<void>((resolve) => ms.addEventListener("sourceopen", () => resolve(), { once: true }));
  const ready = opened.then(() => { if (closed) throw aborted(); sb = ms.addSourceBuffer("audio/mpeg"); if (pendingDuration) { try { ms.duration = pendingDuration; } catch { /* ignorar */ } } return sb; });
  const idle = (b: SourceBuffer) => (b.updating ? new Promise<void>((r) => b.addEventListener("updateend", () => r(), { once: true })) : Promise.resolve());
  async function appendOnce(b: SourceBuffer, bytes: Uint8Array) {
    await idle(b);
    await new Promise<void>((resolve, reject) => {
      const done = () => { b.removeEventListener("error", err); resolve(); };
      const err = () => { b.removeEventListener("updateend", done); reject(new Error("SourceBuffer append error")); };
      b.addEventListener("updateend", done, { once: true }); b.addEventListener("error", err, { once: true });
      try { b.appendBuffer(bytes as unknown as BufferSource); } catch (e) { b.removeEventListener("updateend", done); b.removeEventListener("error", err); reject(e); }
    });
  }
  return {
    url,
    setDuration(seconds: number) { if (sb && ms.readyState === "open" && !sb.updating) { try { ms.duration = seconds; } catch { /* ignorar */ } } else pendingDuration = seconds; },
    async append(bytes: Uint8Array) {
      const b = await ready;
      for (let attempt = 0; ; attempt++) {
        if (closed || ms.readyState !== "open") throw aborted();
        try { await appendOnce(b, bytes); return; } catch (e) {
          if ((e as { name?: string }).name !== "QuotaExceededError" || attempt >= quotaRetries) throw e;
          await sleep(quotaWaitMs); // el algoritmo de expulsión de MSE libera lo reproducido en el siguiente append
        }
      }
    },
    async end() { const b = await ready; await idle(b); if (ms.readyState === "open") ms.endOfStream(); },
    fail() { try { if (ms.readyState === "open") ms.endOfStream("decode"); } catch { /* ignorar */ } },
    close() { closed = true; try { if (ms.readyState === "open") ms.endOfStream(); } catch { /* ignorar */ } revokeURL(url); },
  };
}
