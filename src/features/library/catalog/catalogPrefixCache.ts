// E71/Ola 2 — Caché local de prefijos de audio (los 2 primeros trozos BGE1 de cada MP3, 131.040 bytes), Documento Maestro §7.3.
// Guarda datos YA DESCIFRADOS (regla del propietario): el prefijo es la primera lectura del streaming, así que un acierto ahorra exactamente
// esa lectura y la siguiente empieza en un límite de trozo. Una entrada de otro tamaño (las de 128 KiB de antes) no se valida y se descarta.
// Clave = (cuenta, SHA-256 del archivo COMPLETO EN CLARO): direccionada por contenido, una versión nueva de un MP3 tiene otro hash y por tanto
// otra entrada; es imposible mezclar versiones o cuentas. Cada entrada guarda además el SHA-256 de sus propios bytes y el tamaño en claro del
// archivo; el reproductor vuelve a verificar el archivo entero mientras suena (SHA progresivo) y una discrepancia borra la entrada.
// Memoria y disco acotados: LRU por bytes (límite configurable); en memoria solo un índice pequeño, los bytes viven en IndexedDB.
// El índice se construye solo con las CLAVES (sin leer los bytes de cada entrada): las entradas de visitas anteriores cuentan como
// PREFIX_BYTES (el tamaño de casi todas) y como las menos usadas (más antiguas que cualquiera usada en esta visita).
// Fallos de IndexedDB (privado, cuota, bloqueo) = caché vacía: nunca bloquean la reproducción.
import { CATALOG_IDB_TIMEOUTS, IdbTimeoutError, createIdbConnection, evictLeastRecentlyUsed, resolveIdbFactory, safe } from "./catalogIdb";
import { PLAIN_CHUNK_BYTES } from "./catalogFileCipher";
import { Sha256 } from "./catalogSha256";

/** Bytes en claro de un prefijo: 2 trozos BGE1 (131.040). Igual que `PREFIX_BYTES` del servidor (prefix-packs.js). */
export const PREFIX_BYTES = 2 * PLAIN_CHUNK_BYTES;
export const PREFIX_CACHE_DEFAULTS = Object.freeze({ maxBytes: 256 * 1024 * 1024, timeouts: CATALOG_IDB_TIMEOUTS.prefix, dbName: "beatgaler-catalog-prefix", store: "prefixes" });

export interface PrefixEntry { account: string; fileSha256: string; fileSize: number; prefixSha256: string; bytes: Uint8Array; storedAt: number; lastUsed: number; source: "upload" | "pack" | "stream" }
export interface PrefixCacheMetrics { hits: number; misses: number; puts: number; evictions: number; rejected: number; bytes: number; entries: number }
export interface PrefixCache {
  get(account: string, fileSha256: string): Promise<PrefixEntry | null>;
  has(account: string, fileSha256: string): Promise<boolean>;
  /** Guarda un prefijo en claro de exactamente min(PREFIX_BYTES, fileSize) bytes; con `prefixSha256`, solo si coincide. Devuelve false si se rechaza. */
  put(input: { account: string; fileSha256: string; fileSize: number; bytes: Uint8Array; prefixSha256?: string | null; source: PrefixEntry["source"] }): Promise<boolean>;
  /** Desde los bytes ORIGINALES del archivo (subida/reemplazo): sin red. */
  putFromBlob(input: { account: string; fileSha256: string; blob: Blob }): Promise<boolean>;
  drop(account: string, fileSha256: string): Promise<void>;
  dropAccount(account: string): Promise<void>;
  keys(account: string): Promise<Set<string>>;
  /** Uso en este dispositivo de la cuenta (Settings, E80). */
  usage(account: string): Promise<{ entries: number; bytes: number }>;
  metrics: PrefixCacheMetrics;
  available: boolean;
}

const keyOf = (account: string, fileSha256: string) => `${account}|${fileSha256}`;
const SHA_RE = /^[0-9a-f]{64}$/;
/** Longitud exacta del prefijo de un archivo de `fileSize` bytes en claro. */
const prefixLengthOf = (fileSize: number) => Math.min(PREFIX_BYTES, fileSize);
// 131.040 bytes: ~1 ms en JavaScript, síncrono (sin saltos de bucle de eventos); se comprueba al guardar y al leer (nunca suena un prefijo dañado).
const hashOf = (b: Uint8Array) => new Sha256().update(b).digestHex();
const entryOfKey = (key: string) => { const cut = key.lastIndexOf("|"); return { key, size: PREFIX_BYTES, lastUsed: 0, account: key.slice(0, cut), fileSha256: key.slice(cut + 1) }; };

/** Índice en memoria (sin bytes): tamaño + último uso por clave. */
interface IndexEntry { size: number; lastUsed: number; account: string; fileSha256: string }
type IndexMap = Map<string, IndexEntry>;
interface Backend {
  get(key: string): Promise<PrefixEntry | null>;
  set(key: string, value: PrefixEntry): Promise<void>;
  delete(key: string): Promise<void>;
  index(): Promise<Array<IndexEntry & { key: string }>>;
}

function memoryBackend(): Backend {
  const m = new Map<string, PrefixEntry>();
  return {
    async get(k) { return m.get(k) ?? null; },
    async set(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
    async index() { return [...m.entries()].map(([key, v]) => ({ key, size: v.bytes.byteLength, lastUsed: v.lastUsed, account: v.account, fileSha256: v.fileSha256 })); },
  };
}

function indexedDbBackend(factory: IDBFactory | null, dbName: string, store: string): Backend | null {
  if (!factory) return null;
  // El rechazo de open() queda cacheado y no hay onversionchange. Las claves son fuera de línea (`cuenta|sha`).
  const conn = createIdbConnection({ factory, name: dbName, version: 1, stores: [{ name: store }], settle: "request", retryOpen: false, closeOnVersionChange: false, timeouts: CATALOG_IDB_TIMEOUTS.prefix });
  const run = <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => conn.run<T>(mode, [store], (t) => fn(t.objectStore(store))) as Promise<T>;
  return {
    async get(k) { const v = await run<PrefixEntry | undefined>("readonly", (s) => s.get(k) as IDBRequest<PrefixEntry | undefined>); return v ? { ...v, bytes: new Uint8Array(v.bytes) } : null; },
    async set(k, v) { await conn.run("readwrite", [store], (t) => t.objectStore(store).put(v, k), "transaction"); },
    async delete(k) { await run("readwrite", (s) => s.delete(k)); },
    async index() {
      const keys = await conn.run<IDBValidKey[]>("readonly", [store], (t) => t.objectStore(store).getAllKeys(), "request", CATALOG_IDB_TIMEOUTS.prefix.index);
      return (keys ?? []).map((k) => entryOfKey(String(k)));
    },
  };
}

export function createPrefixCache(options: { maxBytes?: number; backend?: "memory" | "indexeddb"; now?: () => number; dbName?: string; /** IDBFactory inyectable (pruebas); por defecto el global. */ idb?: IDBFactory | null } = {}): PrefixCache {
  const maxBytes = options.maxBytes ?? PREFIX_CACHE_DEFAULTS.maxBytes;
  const now = options.now ?? (() => Date.now());
  const idb = options.backend === "memory" ? null : indexedDbBackend(resolveIdbFactory(options.idb), options.dbName ?? PREFIX_CACHE_DEFAULTS.dbName, PREFIX_CACHE_DEFAULTS.store);
  let backend: Backend = idb ?? memoryBackend();
  let broken = false;
  const metrics: PrefixCacheMetrics = { hits: 0, misses: 0, puts: 0, evictions: 0, rejected: 0, bytes: 0, entries: 0 };
  let index: IndexMap | null = null; // cargado perezosamente una vez
  let loading: Promise<IndexMap> | null = null; // una sola carga en curso, compartida por todas las llamadas
  const loadIndex = (): Promise<IndexMap> => {
    if (index) return Promise.resolve(index);
    return loading ??= (async (): Promise<IndexMap> => {
      try {
        index = new Map((await backend.index()).map((e) => [e.key, e]));
      } catch (e) {
        // Un plazo vencido no apaga la caché ni la pasa a memoria: esta llamada ve un índice vacío y la siguiente vuelve a intentar.
        if (e instanceof IdbTimeoutError) return new Map();
        broken = true;
        backend = memoryBackend();
        index = new Map();
      } finally { loading = null; }
      metrics.entries = index.size; metrics.bytes = [...index.values()].reduce((n, e) => n + e.size, 0);
      return index;
    })();
  };

  async function evict(): Promise<void> {
    const idx = await loadIndex();
    if (metrics.bytes <= maxBytes) return;
    metrics.evictions += await evictLeastRecentlyUsed(idx.entries(), { totalBytes: () => metrics.bytes, maxBytes, evict: async (k, e) => { await safe(() => backend.delete(k), undefined); idx.delete(k); metrics.bytes -= e.size; } });
    metrics.entries = idx.size;
  }

  async function get(account: string, fileSha256: string): Promise<PrefixEntry | null> {
    if (!account || !SHA_RE.test(fileSha256)) return null;
    const k = keyOf(account, fileSha256);
    const v = await safe(() => backend.get(k), null);
    if (!v || v.account !== account || v.fileSha256 !== fileSha256 || v.bytes.byteLength !== prefixLengthOf(v.fileSize) || hashOf(v.bytes) !== v.prefixSha256) { if (v) await drop(account, fileSha256); metrics.misses++; return null; }
    metrics.hits++;
    // Un acierto no espera el índice: el último uso se anota cuando el índice esté (carga compartida, con su propio plazo).
    const used = now(); void loadIndex().then((idx) => { const e = idx.get(k); if (e) e.lastUsed = used; });
    return v;
  }
  async function put(input: { account: string; fileSha256: string; fileSize: number; bytes: Uint8Array; prefixSha256?: string | null; source: PrefixEntry["source"] }): Promise<boolean> {
    const { account, fileSha256, fileSize, source } = input;
    const bytes = input.bytes.slice(); // copia propia: quien llama puede reutilizar su búfer
    const own = hashOf(bytes);
    if (!account || !SHA_RE.test(fileSha256) || !Number.isSafeInteger(fileSize) || fileSize <= 0 || bytes.byteLength !== prefixLengthOf(fileSize) || (input.prefixSha256 && input.prefixSha256 !== own)) { metrics.rejected++; return false; }
    const k = keyOf(account, fileSha256);
    const entry: PrefixEntry = { account, fileSha256, fileSize, prefixSha256: own, bytes, storedAt: now(), lastUsed: now(), source };
    const idx = await loadIndex();
    const ok = await safe(async () => { await backend.set(k, entry); return true; }, false);
    if (!ok) { metrics.rejected++; return false; }
    const prev = idx.get(k); if (prev) metrics.bytes -= prev.size;
    idx.set(k, { size: bytes.byteLength, lastUsed: entry.lastUsed, account, fileSha256 }); metrics.bytes += bytes.byteLength; metrics.entries = idx.size; metrics.puts++;
    await evict();
    return true;
  }
  async function putFromBlob({ account, fileSha256, blob }: { account: string; fileSha256: string; blob: Blob }): Promise<boolean> {
    const head = blob.slice(0, Math.min(PREFIX_BYTES, blob.size));
    const buf = typeof head.arrayBuffer === "function" ? await head.arrayBuffer() : await new Response(head).arrayBuffer();
    return put({ account, fileSha256, fileSize: blob.size, bytes: new Uint8Array(buf), source: "upload" });
  }
  async function drop(account: string, fileSha256: string): Promise<void> {
    const k = keyOf(account, fileSha256); const idx = await loadIndex();
    await safe(() => backend.delete(k), undefined);
    const e = idx.get(k); if (e) { idx.delete(k); metrics.bytes -= e.size; metrics.entries = idx.size; }
  }
  async function dropAccount(account: string): Promise<void> { const idx = await loadIndex(); for (const e of [...idx.values()]) if (e.account === account) await drop(account, e.fileSha256); }
  async function keys(account: string): Promise<Set<string>> { const idx = await loadIndex(); return new Set([...idx.values()].filter((e) => e.account === account).map((e) => e.fileSha256)); }
  async function usage(account: string): Promise<{ entries: number; bytes: number }> { const idx = await loadIndex(); let entries = 0, bytes = 0; for (const e of idx.values()) if (e.account === account) { entries++; bytes += e.size; } return { entries, bytes }; }
  async function has(account: string, fileSha256: string): Promise<boolean> { const idx = await loadIndex(); return idx.has(keyOf(account, fileSha256)); }

  return { get, has, put, putFromBlob, drop, dropAccount, keys, usage, metrics, get available() { return !broken; } } as PrefixCache;
}
