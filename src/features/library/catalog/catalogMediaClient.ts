// T14/Ola 2 — Cliente de medios por referencia SQL (NATIVO r2.1 §8.6; TAREAS §T14.1–3; MATRIZ-V V06-B/D).
//  - `access(fileId)`: POST /files/:id/access → la clave BGE1 del archivo y, por parte, tamaños en claro y cifrado, hash de lo cifrado y la
//    referencia del objeto (cajón, mensaje y documento que fija PostgreSQL; nunca token de bot). La clave se importa UNA vez como CryptoKey no
//    exportable y la cadena se descarta; sin clave no hay acceso (nunca una lectura en claro). Caché de accesos por
//    `cacheKey = (user, epoch, beat, fileId, revision)`: se invalida por versión/época, no solo por id de beat.
//  - Todo lo que ve el reproductor y guardan las cachés (prefijos, audios recientes, portadas) son datos YA DESCIFRADOS y su tamaño es el tamaño
//    en claro (regla del propietario). Descifra el Worker de transporte; un objeto que no es el del catálogo (MEDIA_MISMATCH) o que no pasa BGE1
//    (DECRYPT_FAILED) es un error definitivo: no se repite en silencio.
//  - Media manager con refcount por consumidor (grid/player/editor): la URL de objeto solo se revoca cuando el refcount llega a 0; la
//    evicción de una tarjeta o de un DTO NUNCA revoca (el dueño del recurso es el consumidor, no la ventana).
//  - Descargas: todas las partes en orden; tamaño en claro verificado y, con la parte leída entera, hash de lo cifrado comparado con el de
//    PostgreSQL y atestiguado (BYTES). Rangos (streaming): el desplazamiento global se reparte por la suma de los tamaños en claro de las partes.
//  - Artwork perezoso: ≤4 descargas concurrentes, LRU por bytes (objetivo 32 MiB), nunca bloquea la Gallery. E79: la portada vigente se busca
//    primero en memoria y en la caché persistente (IndexedDB) por (cuenta, época, archivo, revisión) — sin petición al Cloud ni a Telegram —.
//    En la cola de descargas pasan antes las tarjetas montadas más recientemente (las que se ven tras un desplazamiento) y se descarta, con
//    AbortError, la que ya no espera nadie (todas las señales de quienes la pidieron, abortadas: p. ej. sus tarjetas salieron de la pantalla).
//  - Eventos autoritativos (reemplazo/trash/denegación) → `invalidate(beatId)`; cambio de cuenta/logout → `teardown()` libera todo.
//  - Arranque rápido del audio: una sola petición de concesión por archivo aunque la pidan a la vez Play y la precarga; el prefijo local
//    se lee en paralelo a la concesión cuando el manifiesto MAIN ya dio el hash del archivo, y solo se usa si la concesión confirma hash y
//    tamaño; `prefetch(fileId)` adelanta concesión y prefijo de la siguiente canción (el prefijo que no está en este navegador se lee de Telegram una vez, de fondo, y se guarda).
//  - Ola 6: `acquireGranted(grant)`/`grantedFile(grant)` leen con una concesión pedida en cada uso por quien llama (Inbox, una versión
//    anterior del historial, un beat de Cowork con su grantId): nunca la caché de concesiones, portadas ni MAIN.
import { CatalogApiError } from "./catalogApi";
import { catalogHttpError, createCatalogHttp, readCatalogJson } from "./catalogHttp";
import { notePlay } from "../../perf/perfMonitor";
import { DIRECT_UNAVAILABLE_MESSAGE, DIRECT_WAIT, type DirectPort, type DirectReadPriority, type DirectReadRef, type DirectReadResult } from "./catalogDirectTypes";
import { BGE1_SCHEME, cipherSizeOf, importFileKeyText } from "./catalogFileCipher";
import type { PrefixCache, PrefixEntry } from "./catalogPrefixCache";
import type { ArtworkCache } from "./catalogArtworkCache";
import type { MainManifest, MainPackApi, MainTicket } from "./catalogMainPack";
import { PREFIX_BYTES, createMseSink, feedStream, mp3MediaSource, type FeedResult, type StreamSink } from "./catalogStreamSource";
import { createMp3DurationProbe } from "../../audio/mp3PlayablePrefix";
import { abortError, trimOldest } from "../../../lib/async";

/** Parte de un archivo (§2.4): un mensaje de Telegram del slot. El navegador lee sus bytes de Telegram; el Cloud no los sirve. */
export interface MediaPart {
  partIndex: number; plainSize: number; cipherSize: number; /** SHA-256 de los bytes CIFRADOS guardados. */ cipherSha256: string | null;
  /** Documento y tamaño cifrado que fija PostgreSQL: si el mensaje no coincide, MEDIA_MISMATCH. */ documentId: string | null; chatId: string; messageId: number;
  /** El hash de los bytes recibidos de Telegram ya fue atestiguado. */ bytesVerified: boolean;
}
/** Cifrado de un objeto (§2.4/§2.5). En el cable la clave es base64url; en memoria, la CryptoKey no exportable. */
export interface MediaEncryption<K = CryptoKey> { scheme: typeof BGE1_SCHEME; keyId: string; key: K; parts: MediaPart[] }
/** Acceso del dueño a un archivo (§2.4), con la clave ya importada. Tamaños y hash del archivo, en claro. */
export interface MediaAccess {
  fileId: string; beatId: string; role: string; slotKey: string; revision: string; filename: string | null; mime: string | null;
  plainSize: number; plainSha256: string | null; cacheKey: string; epoch?: string; revisionLibrary?: string; ttlMs: number; encryption: MediaEncryption;
}
/** An access as Galer Cloud sends it (key still as text). The history and Cowork clients return it for `acquireGranted`/`grantedFile`. */
export type MediaAccessWire = Omit<MediaAccess, "encryption"> & { encryption: MediaEncryption<string> | null };
/** Asks Galer Cloud for a read grant right now (a shared beat, an earlier version, a beat shared to collaborate). */
export type MediaGrant = (signal: AbortSignal) => Promise<MediaAccessWire>;
/** Respuesta sin clave, con otro esquema o con tamaños incoherentes: nunca se lee nada en claro. */
const keyMissing = (reason: string) => new CatalogApiError(502, "FILE_KEY_MISSING", "Couldn't read the file from Galer Cloud. Try again later.", { reason });

/** Importa la clave de un objeto cifrado y valida sus partes (en orden, sin huecos, tamaño cifrado = cipherSizeOf(claro)). */
async function importMediaEncryption(wire: MediaEncryption<string> | null | undefined): Promise<MediaEncryption> {
  if (!wire || wire.scheme !== BGE1_SCHEME || typeof wire.key !== "string") throw keyMissing("NO_KEY");
  const parts = [...(wire.parts ?? [])].sort((a, b) => a.partIndex - b.partIndex);
  if (!parts.length || parts.some((p, i) => p.partIndex !== i || !Number.isSafeInteger(p.plainSize) || p.plainSize <= 0 || p.cipherSize !== cipherSizeOf(p.plainSize))) throw keyMissing("PARTS");
  return { scheme: BGE1_SCHEME, keyId: wire.keyId, key: await importFileKeyText(wire.key).catch(() => { throw keyMissing("KEY"); }), parts };
}
/** Referencia de lectura de una parte: objeto fijado por PostgreSQL (documento y tamaño cifrado) y su clave. */
const readRefOf = (enc: MediaEncryption, part: MediaPart, documentId: string, mime: string | null): DirectReadRef => ({
  chatId: part.chatId, messageId: part.messageId, documentId, size: part.cipherSize, mime,
  cipher: { key: enc.key, keyId: enc.keyId, partIndex: part.partIndex, partPlainSize: part.plainSize },
});
/** Manifiesto MAIN tal como llega del Cloud (§2.5): el documento MAIN es un objeto BGE1 con su propia clave. */
type MainManifestWire = Omit<MainManifest, "main"> & { main: { packId: string; version: string; plainSize: number; encryption: MediaEncryption<string> } | null };
export interface MediaLease { url: string; cacheKey: string; bytes: number; /** MIME del archivo, cuando se conoce (descarga del Inbox). */ mime?: string | null; release(): void }
export interface MediaClientMetrics { accesses: number; leasesActive: number; urlsAlive: number; urlsRevoked: number; artworkBytes: number; artworkEntries: number; artworkEvictions: number; /** Portadas servidas desde la caché persistente (sin red). */ artworkStored: number; /** Portadas leídas de Telegram. */ artworkDownloads: number; /** Descargas de portada en curso / esperando turno / descartadas porque ya no las esperaba nadie. */ artworkRunning: number; artworkQueued: number; artworkDropped: number; denied: number; hashMismatches: number; /** Lecturas con un objeto que no es el del catálogo o que no pasa BGE1 (definitivas). */ integrityFailures: number; directReads: number; directBytes: number; directFailures: number; bytesConfirmed: number; streams: number; prefixHits: number; prefixMisses: number; recentHits: number }

export interface CatalogMediaClientOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: () => string;
  token?: () => string | null;
  csrf?: () => string | null;
  headers: () => { era: string; epoch: string };
  accountId: () => string;
  timeoutMs?: number;
  artworkBudgetBytes?: number;
  artworkConcurrency?: number;
  grantSkewMs?: number;
  now?: () => number;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  /** Direct B: lectura navegador ← Telegram. E77: única vía de lectura de bytes; sin él (o sin sesión) las lecturas fallan con DIRECT_UNAVAILABLE. */
  direct?: DirectPort | null;
  /** E71: caché local de prefijos en claro (clave = cuenta + SHA-256 del archivo completo en claro). */
  prefixCache?: PrefixCache | null;
  /** E79: caché persistente de portadas originales. */
  artworkCache?: ArtworkCache | null;
  mseSupported?: () => boolean;
  createSink?: () => StreamSink & { url: string; close(): void };
  /** Audios completos recientes en memoria (Anterior/repetir sin red). */
  recentBudgetBytes?: number;
}
const MEDIA_DEFAULTS = Object.freeze({ artworkBudgetBytes: 32 * 1024 * 1024, artworkConcurrency: 4, grantSkewMs: 30_000, timeoutMs: 60_000 });
const artworkAborted = () => abortError("artwork no longer wanted");
interface ArtworkJob { key: string; /** Lote de montaje: los más recientes primero. */ batch: number; /** Peticiones que aún la esperan (una sin señal nunca deja de esperarla). */ waiting: number; promise: Promise<string> }
interface ObjectEntry { url: string; bytes: number; refs: Map<string, number>; cacheKey: string; beatId: string }
const WARM_MAX = 3; // prefijos precargados en memoria (siguiente canción y la que se está pidiendo)

/** Una sola carga por clave mientras está en curso: quien la pide a la vez recibe la misma; al terminar se olvida (si nadie la sustituyó). */
function shareInFlight<K, V extends { promise: Promise<unknown> }>(map: Map<K, V>, key: K, start: () => V): V {
  const pending = map.get(key);
  if (pending) return pending;
  const created = start();
  map.set(key, created);
  const forget = () => { if (map.get(key) === created) map.delete(key); };
  created.promise.then(forget, forget);
  return created;
}

export function createCatalogMediaClient(options: CatalogMediaClientOptions) {
  const http = createCatalogHttp(options, MEDIA_DEFAULTS.timeoutMs);
  const now = options.now ?? (() => Date.now());
  const budget = options.artworkBudgetBytes ?? MEDIA_DEFAULTS.artworkBudgetBytes;
  const concurrency = options.artworkConcurrency ?? MEDIA_DEFAULTS.artworkConcurrency;
  const skew = options.grantSkewMs ?? MEDIA_DEFAULTS.grantSkewMs;
  const direct = options.direct ?? null;
  const createURL = options.createObjectURL ?? ((b: Blob) => URL.createObjectURL(b));
  const revokeURL = options.revokeObjectURL ?? ((u: string) => URL.revokeObjectURL(u));

  const artworkQueue: Array<{ job: ArtworkJob; start: () => void; drop: (error: Error) => void }> = [];
  const metrics: MediaClientMetrics = { accesses: 0, leasesActive: 0, urlsAlive: 0, urlsRevoked: 0, artworkBytes: 0, artworkEntries: 0, artworkEvictions: 0, artworkStored: 0, artworkDownloads: 0, artworkRunning: 0, get artworkQueued() { return artworkQueue.length; }, artworkDropped: 0, denied: 0, hashMismatches: 0, integrityFailures: 0, directReads: 0, directBytes: 0, directFailures: 0, bytesConfirmed: 0, streams: 0, prefixHits: 0, prefixMisses: 0, recentHits: 0 };
  const prefixCache = options.prefixCache ?? null;
  const recentBudget = options.recentBudgetBytes ?? 48 * 1024 * 1024;
  let account = options.accountId();
  const accessCache = new Map<string, { access: MediaAccess; expiresAt: number }>(); // fileId → concesión vigente
  const accessLoading = new Map<string, { promise: Promise<MediaAccess> }>(); // fileId → petición de concesión en curso (compartida)
  const knownSha = new Map<string, string>(); // fileId → SHA-256 del archivo según el manifiesto MAIN (PostgreSQL): clave del prefijo local antes de la concesión
  const objects = new Map<string, ObjectEntry>(); // cacheKey → URL de objeto + refcount por consumidor
  const inflight = new Map<string, { promise: Promise<ObjectEntry> }>(); // cacheKey → descarga en curso (compartida)
  const artwork = new Map<string, { url: string; bytes: number; beatId: string }>(); // LRU por clave de portada
  const artworkCache = options.artworkCache ?? null;
  const artworkLoading = new Map<string, ArtworkJob>(); // clave de portada → carga en curso (compartida)
  // Las tarjetas montadas en el mismo render comparten lote (orden de la rejilla); un render posterior es un lote más reciente.
  let mountBatch = 0; let batchOpen = false;
  const currentBatch = () => { if (!batchOpen) { batchOpen = true; queueMicrotask(() => { batchOpen = false; mountBatch++; }); } return mountBatch; };

  const assertAccount = () => { if (options.accountId() !== account) throw Object.assign(new Error("media client belongs to another account"), { code: "ACCOUNT_CHANGED" }); };
  // Solo METADATOS (JSON): el Cloud no sirve bytes de archivos.
  // Política: POST con CSRF y era/época; Content-Type solo si hay cuerpo. Éxito con JSON estricto; un 403 cuenta como denegado.
  async function request<T>(method: "POST" | "GET", path: string, { signal, body }: { signal?: AbortSignal; body?: unknown } = {}): Promise<{ status: number; json: T | null }> {
    const headers: Record<string, string> = {};
    if (method === "POST") { const c = http.csrf(); if (c) headers["X-BeatGaler-CSRF"] = c; const h = options.headers(); headers["X-Catalog-Era"] = h.era; headers["X-Catalog-Epoch"] = h.epoch; }
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await http.send(method, path, { headers, body, signal });
    if (!response.ok) {
      const payload = await readCatalogJson(response);
      if (response.status === 403) metrics.denied++;
      throw catalogHttpError(response, payload);
    }
    return { status: response.status, json: (await response.json()) as T };
  }

  /** Autorización, clave y referencias de un archivo (una petición por archivo mientras no caduque; invalidada por versión/época en el servidor). */
  async function access(fileId: string, { signal, force = false }: { signal?: AbortSignal; force?: boolean } = {}): Promise<MediaAccess> {
    assertAccount();
    const hit = accessCache.get(fileId);
    if (!force && hit && hit.expiresAt - skew > now()) return hit.access;
    if (force) accessLoading.delete(fileId);
    const load = async () => {
      metrics.accesses++;
      const wire = (await request<MediaAccessWire>("POST", `/catalog/v1/files/${encodeURIComponent(fileId)}/access`, { signal })).json!;
      // La clave se importa una sola vez (CryptoKey no exportable) y la cadena base64url se descarta con la respuesta.
      const a: MediaAccess = { ...wire, encryption: await importMediaEncryption(wire.encryption) };
      if (a.plainSize !== a.encryption.parts.reduce((n, p) => n + p.plainSize, 0)) throw keyMissing("PLAIN_SIZE");
      accessCache.set(fileId, { access: a, expiresAt: now() + a.ttlMs });
      return a;
    };
    // Play/Next llega mientras la precarga pide la misma concesión: una sola petición. Una con señal propia aprovecha la que ya esté en
    // curso, pero la suya no se comparte (su cancelación no afectaría a otros).
    return signal ? accessLoading.get(fileId)?.promise ?? load() : shareInFlight(accessLoading, fileId, () => ({ promise: load() })).promise;
  }
  const unavailable = (reason: string) => new CatalogApiError(503, "DIRECT_UNAVAILABLE", DIRECT_UNAVAILABLE_MESSAGE, { reason });
  /** Fallo de lectura: el objeto no es el del catálogo o no pasa BGE1 → definitivo (nunca se repite en silencio); lo demás, reintentable. */
  function readFailure(error: unknown, part: MediaPart): CatalogApiError {
    const code = String((error as { code?: unknown } | null)?.code ?? "");
    if (code !== "MEDIA_MISMATCH" && code !== "DECRYPT_FAILED") return new CatalogApiError(502, "MEDIA_UNAVAILABLE", "Couldn't read the file from Galer Cloud. Try again.", { reason: "DIRECT_READ_FAILED" });
    metrics.integrityFailures++;
    return new CatalogApiError(502, code, "This file in Galer Cloud failed its integrity check, so it wasn't used.", { partIndex: part.partIndex });
  }
  /**
   * E77/Ola 2 — ÚNICA vía de lectura de bytes: navegador ← Telegram (Direct B). Rango EN CLARO de una parte; el Worker lee trozos BGE1 enteros,
   * comprueba que el mensaje es el documento y el tamaño cifrado que fija PostgreSQL, descifra y, con `wantHash` y la parte entera, da el SHA-256
   * de los bytes CIFRADOS recibidos. Sin sesión directa en el plazo, o si la lectura falla, se devuelve un error claro; el Cloud nunca sirve bytes.
   */
  async function readDirect(a: MediaAccess, part: MediaPart, offset: number, length: number, wantHash: boolean, signal?: AbortSignal, priority: DirectReadPriority = "background"): Promise<DirectReadResult> {
    if (!direct) throw unavailable("NO_DIRECT");
    if (!part.documentId) throw unavailable("NO_REFERENCE");
    if (!(await direct.ready(signal, { maxWaitMs: DIRECT_WAIT.readMs }))) throw unavailable("SESSION_NOT_READY");
    try {
      const out = await direct.read(readRefOf(a.encryption, part, part.documentId, a.mime), { offset, length, hash: wantHash, signal, priority });
      metrics.directReads++; metrics.directBytes += out.bytes?.byteLength ?? out.blob.size; // `blob` puede ser perezoso: no se crea solo para medir
      return out;
    } catch (error) {
      if (signal?.aborted) throw error;
      metrics.directFailures++;
      throw readFailure(error, part);
    }
  }
  /** E70 (D4): atestigua en PostgreSQL que los bytes CIFRADOS recibidos de Telegram tienen el hash declarado (no bloquea la descarga). */
  function confirmBytes(fileId: string, part: MediaPart): void {
    if (part.bytesVerified || !part.cipherSha256) return;
    void request<unknown>("POST", `/catalog/v1/files/${encodeURIComponent(fileId)}/parts/${part.partIndex}/bytes`, { body: { sha256: part.cipherSha256, size: part.cipherSize } })
      .then(() => { metrics.bytesConfirmed++; part.bytesVerified = true; }).catch(() => { /* informativo: no afecta a la descarga */ });
  }
  /**
   * Archivo completo en claro: todas las partes en orden. Cada parte se lee entera y el Worker calcula, en la misma pasada, el SHA-256 de los
   * bytes CIFRADOS que llegan: si no es el de PostgreSQL, MEDIA_HASH_MISMATCH; si lo es, se atestigua (BYTES). Sin ese resumen (Worker reiniciado
   * entre bloques) la integridad la da BGE1: cada trozo está autenticado con su posición y el tamaño de la parte.
   */
  async function downloadFile(fileId: string, { signal, priority }: { signal?: AbortSignal; priority?: DirectReadPriority } = {}): Promise<{ blob: Blob; access: MediaAccess }> {
    return readFile(await access(fileId, { signal }), fileId, signal, priority);
  }

  async function readFile(a: MediaAccess, fileId: string | null, signal?: AbortSignal, priority?: DirectReadPriority) {
    const blobs: Blob[] = [];
    for (const p of a.encryption.parts) {
      const d = await readDirect(a, p, 0, p.plainSize, true, signal, priority);
      if (d.blob.size !== p.plainSize) throw new CatalogApiError(502, "MEDIA_SIZE_MISMATCH", `part ${p.partIndex} returned ${d.blob.size} bytes, expected ${p.plainSize}`, { partIndex: p.partIndex, expected: p.plainSize, received: d.blob.size });
      if (d.sha256 && p.cipherSha256) {
        if (d.sha256 !== p.cipherSha256) { metrics.hashMismatches++; throw new CatalogApiError(502, "MEDIA_HASH_MISMATCH", `part ${p.partIndex} hash differs`, { partIndex: p.partIndex }); }
        if (fileId) confirmBytes(fileId, p);
      }
      blobs.push(d.blob);
    }
    return { blob: new Blob(blobs, { type: a.mime ?? "application/octet-stream" }), access: a };
  }

  // ---- media manager: URL de objeto con refcount por consumidor; liberación solo con refcount 0 ----
  async function acquire(fileId: string, consumer: string, { signal }: { signal?: AbortSignal } = {}): Promise<MediaLease> {
    const a = await access(fileId, { signal });
    const download = async (): Promise<ObjectEntry> => {
      const { blob } = await downloadFile(fileId, { signal, priority: "audio" });
      assertAccount();
      const existing = objects.get(a.cacheKey); if (existing) return existing;
      const created: ObjectEntry = { url: createURL(blob), bytes: blob.size, refs: new Map(), cacheKey: a.cacheKey, beatId: a.beatId };
      objects.set(a.cacheKey, created); metrics.urlsAlive++;
      return created;
    };
    const e = objects.get(a.cacheKey) ?? await shareInFlight(inflight, a.cacheKey, () => ({ promise: download() })).promise;
    e.refs.set(consumer, (e.refs.get(consumer) ?? 0) + 1); metrics.leasesActive++;
    let released = false;
    return { url: e.url, cacheKey: e.cacheKey, bytes: e.bytes, release() { if (released) return; released = true; metrics.leasesActive--; const n = (e.refs.get(consumer) ?? 1) - 1; if (n <= 0) e.refs.delete(consumer); else e.refs.set(consumer, n); maybeRevoke(e.cacheKey); } };
  }
  // ---- E71: streaming MSE + caché de prefijos ----
  // Rango [offset, offset+length) del archivo EN CLARO, leído de Telegram por Direct B. El desplazamiento global se reparte por la suma de los
  // tamaños en claro de las partes (lo habitual es una sola parte: sus bytes llegan sin copiar).
  async function readPlainRange(a: MediaAccess, offset: number, length: number, signal: AbortSignal | undefined, priority: DirectReadPriority): Promise<Uint8Array> {
    const pieces: Uint8Array[] = []; let base = 0;
    for (const p of a.encryption.parts) {
      const from = Math.max(offset, base); const to = Math.min(offset + length, base + p.plainSize);
      if (from < to) { const out = await readDirect(a, p, from - base, to - from, false, signal, priority); pieces.push(out.bytes ?? new Uint8Array(await out.blob.arrayBuffer())); }
      base += p.plainSize;
    }
    if (pieces.length === 1) return pieces[0];
    const all = new Uint8Array(pieces.reduce((n, b) => n + b.byteLength, 0)); let at = 0;
    for (const b of pieces) { all.set(b, at); at += b.byteLength; }
    return all;
  }
  // Últimos audios completos y verificados de la sesión (Anterior / repetir sin red), acotados por bytes. Datos en claro.
  const recent = new Map<string, { blob: Blob; at: number }>(); let recentBytes = 0;
  const rememberRecent = (key: string, blob: Blob) => {
    if (blob.size > recentBudget) return;
    const prev = recent.get(key); if (prev) { recentBytes -= prev.blob.size; recent.delete(key); }
    recent.set(key, { blob, at: now() }); recentBytes += blob.size;
    while (recentBytes > recentBudget && recent.size > 1) { const [k, v] = recent.entries().next().value as [string, { blob: Blob }]; recent.delete(k); recentBytes -= v.blob.size; }
  };
  /**
   * Fuente de audio para la Playbar: si el navegador admite MSE `audio/mpeg` y el archivo es un MP3, devuelve una URL inmediata y alimenta el
   * SourceBuffer en segundo plano (prefijo local primero, luego el resto por rangos de trozos enteros). Si no, la descarga completa de siempre.
   * Lo que ve el reproductor es el archivo en claro (tamaño y hash en claro). La liberación del arriendo cancela la alimentación: una respuesta
   * antigua nunca llega al audio nuevo (cada fuente tiene su propio MediaSource).
   */
  async function acquireStream(fileId: string, consumer: string, { signal }: { signal?: AbortSignal } = {}): Promise<MediaLease & { stream?: Promise<FeedResult> }> {
    const note = notePlay(); // latencia de la reproducción para el informe de rendimiento
    const hinted = knownSha.get(fileId); if (hinted) warmPrefix(hinted); // el prefijo local se lee mientras llega la concesión
    const a = await access(fileId, { signal }).catch((error) => { note.set({ error: String((error as { code?: string })?.code ?? "ACCESS_FAILED") }); throw error; });
    return streamGrant(a, note, signal, () => acquire(fileId, consumer, { signal }));
  }

  // A file read with a grant asked for on every play or download, even if this browser still has the audio in memory: someone else's beat
  // (Inbox, Cowork) or an earlier version of one's own. Nothing of it enters the access cache, the artwork cache or the prefix MAIN.
  async function grantedAccess(grant: MediaGrant, signal: AbortSignal): Promise<MediaAccess> {
    assertAccount();
    const wire = await grant(signal);
    assertAccount();
    const a = { ...wire, encryption: await importMediaEncryption(wire.encryption) };
    if (a.plainSize !== a.encryption.parts.reduce((n, p) => n + p.plainSize, 0)) throw keyMissing("PLAIN_SIZE");
    return a;
  }
  /** Audio for the Playbar from a grant (streamed when it can be, else read whole). */
  async function acquireGranted(grant: MediaGrant, signal: AbortSignal) {
    const note = notePlay();
    const a = await grantedAccess(grant, signal);
    return streamGrant(a, note, signal, async () => {
      const { blob } = await readFile(a, null, signal, "audio");
      const url = createURL(blob);
      return { url, cacheKey: a.cacheKey, bytes: blob.size, mime: a.mime, release: () => revokeURL(url) };
    });
  }
  /** The whole file of a grant, read and checked part by part (for a download or a cover). */
  async function grantedFile(grant: MediaGrant, signal: AbortSignal): Promise<{ blob: Blob; mime: string | null }> {
    const a = await grantedAccess(grant, signal);
    const { blob } = await readFile(a, null, signal, "audio"); // someone is waiting for it
    return { blob, mime: a.mime ?? null };
  }
  // Inbox (a beat a friend sent). A visitor only reads the MP3 (MASTER) and its cover (ARTWORK); stems and project are for whoever bought
  // them, and Galer Cloud answers 404 for them.
  const inboxGrant = (ownerId: string, beatId: string, slot: "MASTER" | "ARTWORK"): MediaGrant => async (signal) =>
    (await request<MediaAccessWire>("POST", `/catalog/v1/shared/${encodeURIComponent(ownerId)}/beats/${encodeURIComponent(beatId)}/files/${slot}/access`, { signal, body: {} })).json!;
  const acquireInbox = (ownerId: string, beatId: string, signal: AbortSignal) => acquireGranted(inboxGrant(ownerId, beatId, "MASTER"), signal);
  /** The whole file of a received beat, read and checked part by part (for a download). */
  const inboxFile = (ownerId: string, beatId: string, slot: "MASTER" | "ARTWORK", signal: AbortSignal) => grantedFile(inboxGrant(ownerId, beatId, slot), signal);

  /** MP3 en un navegador con MSE (`MediaSource`, o `ManagedMediaSource` en iPhone): suena por streaming desde el prefijo. */
  const streams = (a: MediaAccess) => (/^audio\/(mpeg|mp3)$/i.test(a.mime ?? "") || /\.mp3$/i.test(a.filename ?? "")) && (options.mseSupported ?? (() => mp3MediaSource() !== null))();
  async function streamGrant(a: MediaAccess, note: ReturnType<typeof notePlay>, signal: AbortSignal | undefined,
    fallback: () => Promise<MediaLease>): Promise<MediaLease & { stream?: Promise<FeedResult> }> {
    note.set({ beat: a.beatId, accessMs: note.elapsed() });
    const kept = recent.get(a.cacheKey);
    if (kept) { note.set({ mode: "recent" }); recent.delete(a.cacheKey); recent.set(a.cacheKey, kept); metrics.recentHits++; const url = createURL(kept.blob); let done = false; return { url, cacheKey: a.cacheKey, bytes: kept.blob.size, release() { if (done) return; done = true; revokeURL(url); } }; }
    if (!streams(a)) { note.set({ mode: "full" }); return fallback(); }
    const sha = a.plainSha256; const size = a.plainSize;
    if (sha) await prefixLoading.get(sha)?.promise; // la precarga ya lo está leyendo: se espera en vez de pedirlo otra vez
    const prefix = sha ? await takePrefix(sha, size) : null; // solo el del hash y tamaño que confirma la concesión
    note.set({ mode: "stream", prefix: prefix ? "hit" : sha ? "miss" : "none" });
    let firstAppendMs: number | undefined;
    const sink = (options.createSink ?? createMseSink)();
    const controller = new AbortController(); const stop = () => controller.abort(); signal?.addEventListener("abort", stop, { once: true });
    metrics.streams++; if (prefix) metrics.prefixHits++; else metrics.prefixMisses++;
    const stream = feedStream({
      size, fileSha256: sha, prefix, sink, signal: controller.signal, read: (off, len, sg) => readPlainRange(a, off, len, sg, "audio"), durationOf: createMp3DurationProbe(size), // lo que va a sonar: carriles reservados
      onProgress: () => { if (firstAppendMs === undefined) note.set({ firstAppendMs: firstAppendMs = note.elapsed() }); },
      onPrefix: (head) => { if (sha && prefixCache) void prefixCache.put({ account, fileSha256: sha, fileSize: size, bytes: head, source: "stream" }).catch(() => {}); },
      // Lecturas por rangos: no hay resumen de lo cifrado que atestiguar (BGE1 ya autenticó cada trozo); el hash en claro protege el prefijo local.
      onIntegrity: (ok) => { if (!ok) { metrics.hashMismatches++; if (sha && prefixCache) void prefixCache.drop(account, sha).catch(() => {}); } },
      // Archivo completo y verificado → memoria reciente (Anterior/repetir sin red), si cabe.
      onFile: size <= recentBudget ? (bytes) => rememberRecent(a.cacheKey, new Blob([bytes as BlobPart], { type: a.mime ?? "audio/mpeg" })) : undefined,
    });
    stream.catch(() => {}); // el llamador puede no esperar la alimentación: su fallo ya llega al audio por el sumidero
    let released = false;
    return { url: sink.url, cacheKey: a.cacheKey, bytes: size, stream, release() { if (released) return; released = true; stop(); signal?.removeEventListener("abort", stop); sink.close(); } };
  }
  // Prefijos locales ya leídos (o en lectura) para la canción que viene: hash del archivo → entrada de la caché. Pocas y pequeñas (2 trozos).
  const warm = new Map<string, Promise<PrefixEntry | null>>();
  function warmPrefix(sha: string): void {
    if (!prefixCache || warm.has(sha)) return;
    const p = prefixCache.get(account, sha).catch(() => null);
    warm.set(sha, p);
    void p.then((hit) => { if (!hit && warm.get(sha) === p) warm.delete(sha); }); // una ausencia no se recuerda: el MAIN o el streaming pueden traerlo luego
    trimOldest(warm, WARM_MAX);
  }
  async function takePrefix(sha: string, size: number): Promise<Uint8Array | null> {
    warmPrefix(sha);
    const p = warm.get(sha); warm.delete(sha);
    const hit = p ? await p : null;
    return hit && hit.fileSize === size ? hit.bytes : null;
  }
  const prefixLoading = new Map<string, { promise: Promise<void> }>(); // hash del archivo → lectura de su prefijo en curso (precarga)
  /**
   * Precarga de la siguiente canción (Next sin esperas): concesión (con su clave ya importada) y prefijo en memoria. El prefijo que no está en
   * este navegador se lee de Telegram una sola vez, de fondo, y se guarda como el del streaming; un fallo no importa (Next lo leerá).
   */
  async function prefetch(fileId: string): Promise<void> {
    const hinted = knownSha.get(fileId); if (hinted) warmPrefix(hinted);
    const a = await access(fileId);
    const sha = a.plainSha256;
    if (!sha || !prefixCache || recent.has(a.cacheKey) || !streams(a)) return;
    await shareInFlight(prefixLoading, sha, () => ({ promise: (async () => {
      warmPrefix(sha);
      if ((await warm.get(sha))?.fileSize === a.plainSize) return;
      const bytes = await readPlainRange(a, 0, Math.min(PREFIX_BYTES, a.plainSize), undefined, "background");
      if (!(await prefixCache.put({ account, fileSha256: sha, fileSize: a.plainSize, bytes, source: "stream" }).catch(() => false))) return;
      warm.delete(sha); warmPrefix(sha);
    })().catch(() => {}) })).promise;
  }
  // E75/Ola 2 — MAIN de prefijos: llamadas de METADATOS (manifiesto, ticket, publicación, cancelación) y la lectura del prefijo de un pendiente.
  // Los bytes van navegador ↔ Telegram. La clave del MAIN llega con el manifiesto y se importa aquí, como la de un archivo.
  const mainPack: MainPackApi = {
    manifest: async (signal) => {
      const wire = (await request<MainManifestWire>("GET", "/catalog/v1/prefix-packs/manifest", { signal })).json!;
      for (const e of [...wire.entries, ...wire.pending]) knownSha.set(e.fileId, e.fileSha256);
      if (!wire.main) return { ...wire, main: null };
      const { packId, version, plainSize, encryption } = wire.main;
      const enc = await importMediaEncryption(encryption);
      const part = enc.parts[0];
      return { ...wire, main: { packId, version, plainSize, ref: part.documentId ? readRefOf(enc, part, part.documentId, "application/octet-stream") : null } };
    },
    prefix: async (fileId, signal) => {
      const a = await access(fileId, { signal });
      return { fileSha256: a.plainSha256, fileSize: a.plainSize, bytes: await readPlainRange(a, 0, Math.min(PREFIX_BYTES, a.plainSize), signal, "background") };
    },
    begin: async (body, signal) => (await request<MainTicket>("POST", "/catalog/v1/prefix-packs/main", { body, signal })).json!,
    publish: async (packId, receipt, signal) => (await request<{ packId: string; version: string }>("POST", `/catalog/v1/prefix-packs/main/${encodeURIComponent(packId)}/publish`, { body: { receipt }, signal })).json!,
    cancel: async (packId, code, signal) => (await request<unknown>("POST", `/catalog/v1/prefix-packs/main/${encodeURIComponent(packId)}/cancel`, { body: { code }, signal })).json,
  };

  const refcount = (cacheKey: string) => { const e = objects.get(cacheKey); return e ? [...e.refs.values()].reduce((n, v) => n + v, 0) : 0; };
  function maybeRevoke(cacheKey: string) {
    const e = objects.get(cacheKey); if (!e || refcount(cacheKey) > 0) return;
    objects.delete(cacheKey); revokeURL(e.url); metrics.urlsAlive--; metrics.urlsRevoked++;
  }

  // ---- artwork perezoso: concurrencia 4 y LRU por bytes ----
  const slot = (job: ArtworkJob) => new Promise<void>((resolve, reject) => {
    if (metrics.artworkRunning < concurrency) { metrics.artworkRunning++; resolve(); return; }
    artworkQueue.push({ job, start: () => { metrics.artworkRunning++; resolve(); }, drop: reject });
  });
  /** Siguiente turno: fuera las portadas que ya no espera nadie; entre las demás, la del lote de montaje más reciente (en orden de rejilla). */
  function pump(): void {
    for (let i = artworkQueue.length - 1; i >= 0; i--) {
      const { job, drop } = artworkQueue[i];
      if (job.waiting > 0) continue;
      artworkQueue.splice(i, 1);
      if (artworkLoading.get(job.key) === job) artworkLoading.delete(job.key); // volver a pedirla inicia otra carga
      metrics.artworkDropped++; drop(artworkAborted());
    }
    while (metrics.artworkRunning < concurrency && artworkQueue.length) {
      let pick = 0;
      for (let i = 1; i < artworkQueue.length; i++) if (artworkQueue[i].job.batch > artworkQueue[pick].job.batch) pick = i;
      artworkQueue.splice(pick, 1)[0].start();
    }
  }
  const freeSlot = () => { metrics.artworkRunning = Math.max(0, metrics.artworkRunning - 1); pump(); };
  /**
   * Portada vigente de un beat (la referencia viene del DTO de PostgreSQL). Orden: memoria → caché persistente → Telegram. Las dos primeras no
   * hacen ninguna petición; la lectura de Telegram (verificada) se guarda para la próxima carga de la Gallery. Una portada reemplazada llega con
   * otra referencia (otra clave); una desvinculada no llega: nunca se sirve una versión anterior.
   * `signal`: se aborta cuando quien la pide deja de esperarla (su tarjeta sale de la pantalla). Si ya no la espera nadie y aún no tenía turno,
   * se descarta sin descargarla (AbortError). Sin señal, se espera siempre.
   */
  async function loadArtwork(ref: { fileId: string; revision: string }, beatId: string, { signal }: { signal?: AbortSignal } = {}): Promise<string> {
    assertAccount();
    const key = `${account}|${options.headers().epoch}|${ref.fileId}|${ref.revision}`;
    const hit = artwork.get(key);
    if (hit) { artwork.delete(key); artwork.set(key, hit); return hit.url; }
    if (signal?.aborted) throw artworkAborted();
    const job = shareInFlight(artworkLoading, key, () => { const created = { key, batch: 0, waiting: 0 } as ArtworkJob; created.promise = fetchArtwork(key, ref, beatId, created); return created; });
    job.batch = currentBatch(); // pedida otra vez (tarjeta que vuelve a la pantalla): pasa delante
    job.waiting++;
    signal?.addEventListener("abort", () => { job.waiting--; pump(); }, { once: true });
    return job.promise;
  }
  async function fetchArtwork(key: string, ref: { fileId: string; revision: string }, beatId: string, job: ArtworkJob): Promise<string> {
    const owner = account;
    let blob = artworkCache ? await artworkCache.get(key).catch(() => null) : null;
    if (blob) metrics.artworkStored++;
    else {
      await slot(job);
      try {
        if ((await access(ref.fileId)).revision !== ref.revision) await access(ref.fileId, { force: true }); // concesión en memoria de otra revisión: se renueva
        const r = await downloadFile(ref.fileId); blob = r.blob; metrics.artworkDownloads++;
        // Solo se conserva lo que corresponde exactamente a la referencia pedida (misma revisión que confirmó el servidor).
        if (artworkCache && r.access.revision === ref.revision && options.accountId() === owner) void artworkCache.put({ key, account: owner, beatId, blob }).catch(() => false);
      } finally { freeSlot(); }
    }
    assertAccount();
    const url = createURL(blob);
    artwork.set(key, { url, bytes: blob.size, beatId }); metrics.artworkBytes += blob.size;
    while (metrics.artworkBytes > budget && artwork.size > 1) { const [k, v] = artwork.entries().next().value as [string, { url: string; bytes: number; beatId: string }]; artwork.delete(k); revokeURL(v.url); metrics.artworkBytes -= v.bytes; metrics.artworkEvictions++; }
    metrics.artworkEntries = artwork.size;
    return url;
  }

  /** Evento autoritativo (reemplazo, trash, denegación, portada desvinculada): olvida concesiones y artwork del beat — también en disco —; las URLs arrendadas siguen hasta refcount 0. */
  function invalidate(beatId: string): void {
    for (const [k, v] of accessCache) if (v.access.beatId === beatId) accessCache.delete(k);
    for (const [k, v] of artwork) if (v.beatId === beatId) { artwork.delete(k); revokeURL(v.url); metrics.artworkBytes -= v.bytes; }
    metrics.artworkEntries = artwork.size;
    if (artworkCache) void artworkCache.dropBeat(account, beatId).catch(() => {});
  }
  /** Logout / cambio de cuenta: todo se libera; nada de otra cuenta sobrevive. */
  function teardown(): void {
    for (const e of objects.values()) { revokeURL(e.url); metrics.urlsRevoked++; }
    for (const v of artwork.values()) revokeURL(v.url);
    for (const waiting of artworkQueue.splice(0)) waiting.drop(artworkAborted());
    objects.clear(); artwork.clear(); artworkLoading.clear(); accessCache.clear(); accessLoading.clear(); knownSha.clear(); warm.clear(); prefixLoading.clear(); inflight.clear();
    metrics.artworkRunning = 0;
    metrics.urlsAlive = 0; metrics.leasesActive = 0; metrics.artworkBytes = 0; metrics.artworkEntries = 0;
    account = options.accountId();
  }

  return Object.freeze({ acquireInbox, inboxFile, acquireGranted, grantedFile, access, downloadFile, acquire, acquireStream, prefetch, mainPack, refcount, loadArtwork, invalidate, teardown, metrics });
}
export type CatalogMediaClient = ReturnType<typeof createCatalogMediaClient>;
