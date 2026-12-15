// T14 — Cliente de medios por referencia SQL (NATIVO r2.1 §8.6; TAREAS §T14.1–3; MATRIZ-V V06-B/D).
//  - `access(fileId)`: POST /files/:id/access → concesiones opacas por parte (nunca chat/message/token de bot). Caché de concesiones por
//    `cacheKey = (user, epoch, beat, fileId, revision)`: se invalida por versión/época, no solo por id de beat.
//  - Media manager con refcount por consumidor (grid/player/editor): la URL de objeto solo se revoca cuando el refcount llega a 0; la
//    evicción de una tarjeta o de un DTO NUNCA revoca (el dueño del recurso es el consumidor, no la ventana).
//  - Descargas: todas las partes en orden, tamaño total y hash verificados cuando existen (sin comportamiento de "primera parte").
//  - Artwork perezoso: ≤4 descargas concurrentes, LRU por bytes (objetivo 32 MiB), nunca bloquea la Gallery. E79: la portada vigente se busca
//    primero en memoria y en la caché persistente (IndexedDB) por (cuenta, época, archivo, revisión) — sin petición al Cloud ni a Telegram —.
//    En la cola de descargas pasan antes las tarjetas montadas más recientemente (las que se ven tras un desplazamiento) y se descarta, con
//    AbortError, la que ya no espera nadie (todas las señales de quienes la pidieron, abortadas: p. ej. sus tarjetas salieron de la pantalla).
//  - Eventos autoritativos (reemplazo/trash/denegación) → `invalidate(beatId)`; cambio de cuenta/logout → `teardown()` libera todo.
//  - Arranque rápido del audio: una sola petición de concesión por archivo aunque la pidan a la vez Play y la precarga; el prefijo local
//    se lee en paralelo a la concesión cuando el manifiesto MAIN ya dio el hash del archivo, y solo se usa si la concesión confirma hash y
//    tamaño; `prefetch(fileId)` adelanta concesión y prefijo de la siguiente canción (sin Telegram ni arriendos).
import { CatalogApiError } from "./catalogApi";
import { catalogHttpError, createCatalogHttp, readCatalogJson } from "./catalogHttp";
import { sha256Digest } from "./catalogDigest";
import { notePlay } from "../../perf/perfMonitor";
import { DIRECT_UNAVAILABLE_MESSAGE, DIRECT_WAIT, type DirectPort, type DirectReadPriority, type DirectReadResult } from "./catalogDirectTypes";
import type { PrefixCache, PrefixEntry } from "./catalogPrefixCache";
import type { ArtworkCache } from "./catalogArtworkCache";
import type { MainManifest, MainPackApi, MainTicket } from "./catalogMainPack";
import { createMseSink, feedStream, mseSupportsMp3, type FeedResult, type StreamSink } from "./catalogStreamSource";
import { createMp3DurationProbe } from "../../audio/mp3PlayablePrefix";

export interface MediaPartGrant { partIndex: number; size: number; sha256: string | null; hashVerified: boolean; verificationLevel: "PROVIDER" | "BYTES" | null; /** El hash de los bytes recibidos de Telegram ya fue atestiguado. */ bytesVerified?: boolean; /** E77: referencia directa (chat y mensaje); el navegador lee los bytes de Telegram, el Cloud no los sirve. */ direct?: { chatId: string; messageId: number } }
export interface MediaAccess { fileId: string; beatId: string; role: string; slotKey: string; revision: string; filename: string | null; mime: string | null; sizeBytes: number; partsTotalBytes: number; sha256: string | null; declaredSha256: string | null; cacheKey: string; epoch: string; parts: MediaPartGrant[]; ttlMs: number }
export interface MediaLease { url: string; cacheKey: string; bytes: number; release(): void }
export interface MediaProgress { loadedBytes: number; totalBytes: number; part: number; parts: number }
export interface MediaClientMetrics { accesses: number; leasesActive: number; urlsAlive: number; urlsRevoked: number; artworkBytes: number; artworkEntries: number; artworkEvictions: number; /** Portadas servidas desde la caché persistente (sin red). */ artworkStored: number; /** Portadas leídas de Telegram. */ artworkDownloads: number; /** Descargas de portada en curso / esperando turno / descartadas porque ya no las esperaba nadie. */ artworkRunning: number; artworkQueued: number; artworkDropped: number; denied: number; hashMismatches: number; directReads: number; directBytes: number; directFailures: number; bytesConfirmed: number; streams: number; prefixHits: number; prefixMisses: number; recentHits: number }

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
  /** E71: caché local de prefijos (clave = cuenta + SHA-256 del archivo completo). */
  prefixCache?: PrefixCache | null;
  /** E79: caché persistente de portadas originales. */
  artworkCache?: ArtworkCache | null;
  mseSupported?: () => boolean;
  createSink?: () => StreamSink & { url: string; close(): void };
  /** Audios completos recientes en memoria (Anterior/repetir sin red). */
  recentBudgetBytes?: number;
}
export const MEDIA_DEFAULTS = Object.freeze({ artworkBudgetBytes: 32 * 1024 * 1024, artworkConcurrency: 4, grantSkewMs: 30_000, timeoutMs: 60_000 });
const artworkAborted = () => Object.assign(new Error("artwork no longer wanted"), { name: "AbortError" });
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
  const metrics: MediaClientMetrics = { accesses: 0, leasesActive: 0, urlsAlive: 0, urlsRevoked: 0, artworkBytes: 0, artworkEntries: 0, artworkEvictions: 0, artworkStored: 0, artworkDownloads: 0, artworkRunning: 0, get artworkQueued() { return artworkQueue.length; }, artworkDropped: 0, denied: 0, hashMismatches: 0, directReads: 0, directBytes: 0, directFailures: 0, bytesConfirmed: 0, streams: 0, prefixHits: 0, prefixMisses: 0, recentHits: 0 };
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

  /** Autorización y referencias de un archivo (una petición por archivo mientras no caduque; invalidada por versión/época en el servidor). */
  async function access(fileId: string, { signal, force = false }: { signal?: AbortSignal; force?: boolean } = {}): Promise<MediaAccess> {
    assertAccount();
    const hit = accessCache.get(fileId);
    if (!force && hit && hit.expiresAt - skew > now()) return hit.access;
    if (force) accessLoading.delete(fileId);
    const load = () => {
      metrics.accesses++;
      return request<MediaAccess>("POST", `/catalog/v1/files/${encodeURIComponent(fileId)}/access`, { signal }).then((r) => {
        const a = r.json!;
        accessCache.set(fileId, { access: a, expiresAt: now() + a.ttlMs });
        return a;
      });
    };
    // Play/Next llega mientras la precarga pide la misma concesión: una sola petición. Una con señal propia aprovecha la que ya esté en
    // curso, pero la suya no se comparte (su cancelación no afectaría a otros).
    return signal ? accessLoading.get(fileId)?.promise ?? load() : shareInFlight(accessLoading, fileId, () => ({ promise: load() })).promise;
  }
  /** `bytes=a-b` → desplazamiento y longitud (un solo rango). */
  function parseByteRange(range: string | null | undefined, size: number): { offset: number; length: number } {
    if (range == null) return { offset: 0, length: size };
    const m = /^bytes=(\d+)-(\d*)$/.exec(range.trim());
    const start = m ? Number(m[1]) : NaN; const end = m ? (m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1)) : NaN;
    if (!Number.isSafeInteger(start) || !(start <= end)) throw new CatalogApiError(416, "RANGE_NOT_SATISFIABLE", "byte range is not supported", { range });
    return { offset: start, length: end - start + 1 };
  }
  const unavailable = (reason: string) => new CatalogApiError(503, "DIRECT_UNAVAILABLE", DIRECT_UNAVAILABLE_MESSAGE, { reason });
  /**
   * E77 — ÚNICA vía de lectura de bytes: navegador ← Telegram (Direct B). Sin sesión directa en el plazo, o si la lectura falla, se devuelve un
   * error claro; el Cloud nunca sirve bytes. El SHA-256 se calcula sobre los bytes recibidos durante esta misma lectura.
   */
  async function readDirect(part: MediaPartGrant, offset: number, length: number, wantHash: boolean, signal?: AbortSignal, priority: DirectReadPriority = "background"): Promise<DirectReadResult> {
    if (!direct) throw unavailable("NO_DIRECT");
    if (!part.direct) throw unavailable("NO_REFERENCE");
    if (!(await direct.ready(signal, { maxWaitMs: DIRECT_WAIT.readMs }))) throw unavailable("SESSION_NOT_READY");
    try {
      const out = await direct.read({ chatId: part.direct.chatId, messageId: part.direct.messageId, size: part.size }, { offset, length, hash: wantHash, signal, priority });
      metrics.directReads++; metrics.directBytes += out.bytes?.byteLength ?? out.blob.size; // `blob` puede ser perezoso: no se crea solo para medir
      return out;
    } catch (error) {
      if (signal?.aborted) throw error;
      metrics.directFailures++;
      throw new CatalogApiError(502, "MEDIA_UNAVAILABLE", "Couldn't read the file from Galer Cloud. Try again.", { reason: "DIRECT_READ_FAILED" });
    }
  }
  /** Bytes de una parte (opcionalmente un rango). */
  async function fetchPart(part: MediaPartGrant, { range = null, signal }: { range?: string | null; signal?: AbortSignal } = {}): Promise<Blob> {
    assertAccount();
    const r = parseByteRange(range, part.size);
    return (await readDirect(part, r.offset, r.length, false, signal)).blob;
  }
  /** E70 (D4): atestigua en PostgreSQL que los bytes recibidos de Telegram tienen el hash declarado (no bloquea la descarga). */
  function confirmBytes(fileId: string, part: MediaPartGrant, sha256: string): void {
    if (part.bytesVerified) return;
    void request<unknown>("POST", `/catalog/v1/files/${encodeURIComponent(fileId)}/parts/${part.partIndex}/bytes`, { body: { sha256, size: part.size } })
      .then(() => { metrics.bytesConfirmed++; part.bytesVerified = true; }).catch(() => { /* informativo: no afecta a la descarga */ });
  }
  /** Archivo completo: todas las partes en orden; verifica tamaño total y hash (archivo o por parte) cuando existe. */
  async function downloadFile(fileId: string, { onProgress, signal, priority }: { onProgress?: (p: MediaProgress) => void; signal?: AbortSignal; priority?: DirectReadPriority } = {}): Promise<{ blob: Blob; access: MediaAccess; verified: "BYTES" | "SIZE" }> {
    const a = await access(fileId, { signal });
    const parts = [...a.parts].sort((x, y) => x.partIndex - y.partIndex);
    const blobs: Blob[] = []; let loaded = 0; let partHashes = true;
    let singleHash: string | null = null; // hash de la única parte, ya calculado: el del archivo no se vuelve a recorrer
    for (const p of parts) {
      // El hash se calcula SOBRE LOS BYTES QUE LLEGAN de Telegram (una sola pasada, en el transporte) y se atestigua en PostgreSQL. Si el
      // puerto no lo da, se calcula aquí con WebCrypto (nativo, sin bloquear la página) y no se atestigua.
      const d = await readDirect(p, 0, p.size, true, signal, priority);
      const b = d.blob;
      if (b.size !== p.size) throw new CatalogApiError(502, "MEDIA_SIZE_MISMATCH", `part ${p.partIndex} returned ${b.size} bytes, expected ${p.size}`, { partIndex: p.partIndex, expected: p.size, received: b.size });
      if (p.sha256) {
        const h = d.sha256 ?? await sha256Digest(d.bytes ?? b);
        if (h !== p.sha256) { metrics.hashMismatches++; throw new CatalogApiError(502, "MEDIA_HASH_MISMATCH", `part ${p.partIndex} hash differs`, { partIndex: p.partIndex }); }
        if (d.sha256) confirmBytes(fileId, p, h);
        if (parts.length === 1) singleHash = h;
      } else partHashes = false;
      blobs.push(b); loaded += b.size; onProgress?.({ loadedBytes: loaded, totalBytes: a.partsTotalBytes, part: p.partIndex + 1, parts: parts.length });
    }
    const blob = new Blob(blobs, { type: a.mime ?? "application/octet-stream" });
    if (blob.size !== a.partsTotalBytes) throw new CatalogApiError(502, "MEDIA_SIZE_MISMATCH", "assembled size differs from the declared total", { expected: a.partsTotalBytes, received: blob.size });
    let verified: "BYTES" | "SIZE" = partHashes ? "BYTES" : "SIZE";
    if (a.sha256) {
      const h = singleHash ?? await sha256Digest(blob);
      if (h !== a.sha256) { metrics.hashMismatches++; throw new CatalogApiError(502, "MEDIA_HASH_MISMATCH", "file hash differs from the verified hash", {}); }
      verified = "BYTES";
    }
    return { blob, access: a, verified };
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
  // Rango [offset, offset+length) del archivo, leído de Telegram por Direct B.
  async function readFileRange(a: MediaAccess, offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    const out = await readDirect(a.parts[0], offset, length, false, signal, "audio"); // lo que va a sonar: carriles reservados
    return out.bytes ?? new Uint8Array(await out.blob.arrayBuffer());
  }
  // Últimos audios completos y verificados de la sesión (Anterior / repetir sin red), acotados por bytes.
  const recent = new Map<string, { blob: Blob; at: number }>(); let recentBytes = 0;
  const rememberRecent = (key: string, blob: Blob) => {
    if (blob.size > recentBudget) return;
    const prev = recent.get(key); if (prev) { recentBytes -= prev.blob.size; recent.delete(key); }
    recent.set(key, { blob, at: now() }); recentBytes += blob.size;
    while (recentBytes > recentBudget && recent.size > 1) { const [k, v] = recent.entries().next().value as [string, { blob: Blob }]; recent.delete(k); recentBytes -= v.blob.size; }
  };
  /**
   * Fuente de audio para la Playbar: si el navegador admite MSE `audio/mpeg` y el archivo es un MP3 de una parte, devuelve una URL inmediata y
   * alimenta el SourceBuffer en segundo plano (prefijo local primero, luego el resto por rangos). Si no, la descarga completa de siempre.
   * La liberación del arriendo cancela la alimentación: una respuesta antigua nunca llega al audio nuevo (cada fuente tiene su propio MediaSource).
   */
  async function acquireStream(fileId: string, consumer: string, { signal }: { signal?: AbortSignal } = {}): Promise<MediaLease & { stream?: Promise<FeedResult> }> {
    const note = notePlay(); // latencia de la reproducción para el informe de rendimiento
    const hinted = knownSha.get(fileId); if (hinted) warmPrefix(hinted); // el prefijo local se lee mientras llega la concesión
    const a = await access(fileId, { signal }).catch((error) => { note.set({ error: String((error as { code?: string })?.code ?? "ACCESS_FAILED") }); throw error; });
    note.set({ beat: a.beatId, accessMs: note.elapsed() });
    const isMp3 = /^audio\/(mpeg|mp3)$/i.test(a.mime ?? "") || /\.mp3$/i.test(a.filename ?? "");
    const kept = recent.get(a.cacheKey);
    if (kept) { note.set({ mode: "recent" }); recent.delete(a.cacheKey); recent.set(a.cacheKey, kept); metrics.recentHits++; const url = createURL(kept.blob); let done = false; return { url, cacheKey: a.cacheKey, bytes: kept.blob.size, release() { if (done) return; done = true; revokeURL(url); } }; }
    if (!isMp3 || a.parts.length !== 1 || !(options.mseSupported ?? mseSupportsMp3)()) { note.set({ mode: "full" }); return acquire(fileId, consumer, { signal }); }
    const sha = a.declaredSha256 ?? a.sha256 ?? null;
    const prefix = sha ? await takePrefix(sha, a.sizeBytes) : null; // solo el del hash y tamaño que confirma la concesión
    note.set({ mode: "stream", prefix: prefix ? "hit" : sha ? "miss" : "none" });
    let firstAppendMs: number | undefined;
    const sink = (options.createSink ?? createMseSink)();
    const controller = new AbortController(); const stop = () => controller.abort(); signal?.addEventListener("abort", stop, { once: true });
    metrics.streams++; if (prefix) metrics.prefixHits++; else metrics.prefixMisses++;
    const stream = feedStream({
      size: a.sizeBytes, fileSha256: sha, prefix, sink, signal: controller.signal, read: (off, len, sg) => readFileRange(a, off, len, sg), durationOf: createMp3DurationProbe(a.sizeBytes),
      onProgress: () => { if (firstAppendMs === undefined) note.set({ firstAppendMs: firstAppendMs = note.elapsed() }); },
      onPrefix: (head) => { if (sha && prefixCache) void prefixCache.put({ account, fileSha256: sha, fileSize: a.sizeBytes, bytes: head, source: "stream" }).catch(() => {}); },
      onIntegrity: (ok) => { if (!ok) { metrics.hashMismatches++; if (sha && prefixCache) void prefixCache.drop(account, sha).catch(() => {}); } else if (sha) confirmBytes(fileId, a.parts[0], sha); },
      // Archivo completo y verificado → memoria reciente (Anterior/repetir sin red), si cabe.
      onFile: a.sizeBytes <= recentBudget ? (bytes) => rememberRecent(a.cacheKey, new Blob([bytes as BlobPart], { type: a.mime ?? "audio/mpeg" })) : undefined,
    });
    stream.catch(() => {}); // el llamador puede no esperar la alimentación: su fallo ya llega al audio por el sumidero
    let released = false;
    return { url: sink.url, cacheKey: a.cacheKey, bytes: a.sizeBytes, stream, release() { if (released) return; released = true; stop(); signal?.removeEventListener("abort", stop); sink.close(); } };
  }
  // Prefijos locales ya leídos (o en lectura) para la canción que viene: hash del archivo → entrada de la caché. Pocas y pequeñas (128 KiB).
  const warm = new Map<string, Promise<PrefixEntry | null>>();
  function warmPrefix(sha: string): void {
    if (!prefixCache || warm.has(sha)) return;
    const p = prefixCache.get(account, sha).catch(() => null);
    warm.set(sha, p);
    void p.then((hit) => { if (!hit && warm.get(sha) === p) warm.delete(sha); }); // una ausencia no se recuerda: el MAIN o el streaming pueden traerlo luego
    if (warm.size > WARM_MAX) warm.delete(warm.keys().next().value as string);
  }
  async function takePrefix(sha: string, size: number): Promise<Uint8Array | null> {
    warmPrefix(sha);
    const p = warm.get(sha); warm.delete(sha);
    const hit = p ? await p : null;
    return hit && hit.fileSize === size ? hit.bytes : null;
  }
  /** Precarga de la siguiente canción (Next sin esperas): concesión y prefijo local en memoria. Sin lecturas de Telegram ni arriendos. */
  async function prefetch(fileId: string): Promise<void> {
    const hinted = knownSha.get(fileId); if (hinted) warmPrefix(hinted);
    const a = await access(fileId);
    const sha = a.declaredSha256 ?? a.sha256 ?? null;
    if (sha && !recent.has(a.cacheKey)) warmPrefix(sha);
  }
  // E75 — MAIN de prefijos: llamadas de METADATOS (manifiesto, ticket, publicación, cancelación). Los bytes van navegador ↔ Telegram.
  const mainPack: MainPackApi = {
    manifest: async (signal) => {
      const m = (await request<MainManifest>("GET", "/catalog/v1/prefix-packs/manifest", { signal })).json!;
      for (const e of [...m.entries, ...m.pending]) knownSha.set(e.fileId, e.fileSha256);
      return m;
    },
    begin: async (body, signal) => (await request<MainTicket>("POST", "/catalog/v1/prefix-packs/main", { body, signal })).json!,
    publish: async (packId, receipt, signal) => (await request<{ packId: string; version: string }>("POST", `/catalog/v1/prefix-packs/main/${encodeURIComponent(packId)}/publish`, { body: { receipt }, signal })).json!,
    cancel: async (packId, code, signal) => (await request<unknown>("POST", `/catalog/v1/prefix-packs/main/${encodeURIComponent(packId)}/cancel`, { body: { code }, signal })).json,
  };

  function maybeRevoke(cacheKey: string) {
    const e = objects.get(cacheKey); if (!e) return;
    const total = [...e.refs.values()].reduce((n, v) => n + v, 0);
    if (total > 0) return;
    objects.delete(cacheKey); revokeURL(e.url); metrics.urlsAlive--; metrics.urlsRevoked++;
  }
  const refcount = (cacheKey: string) => { const e = objects.get(cacheKey); return e ? [...e.refs.values()].reduce((n, v) => n + v, 0) : 0; };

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
    objects.clear(); artwork.clear(); artworkLoading.clear(); accessCache.clear(); accessLoading.clear(); knownSha.clear(); warm.clear(); inflight.clear();
    metrics.artworkRunning = 0;
    metrics.urlsAlive = 0; metrics.leasesActive = 0; metrics.artworkBytes = 0; metrics.artworkEntries = 0;
    account = options.accountId();
  }

  return Object.freeze({ access, fetchPart, downloadFile, acquire, acquireStream, prefetch, mainPack, refcount, loadArtwork, invalidate, teardown, metrics, limits: Object.freeze({ budget, concurrency, skew }) });
}
export type CatalogMediaClient = ReturnType<typeof createCatalogMediaClient>;
