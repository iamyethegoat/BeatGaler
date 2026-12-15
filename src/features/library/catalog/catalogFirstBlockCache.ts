// Arranque rápido (decisión del propietario 2026-11-17, opción A): copia local en IndexedDB del PRIMER bloque de metadatos (≤ 240 beats)
// de una consulta, para pintar la Gallery en cuanto GET /context confirma la autoridad, sin esperar al primer GET /beats.
// PostgreSQL sigue siendo la única autoridad: la copia solo se usa si coincide EXACTAMENTE con la cuenta confirmada por el servidor, el
// vault, la era, la época, la generación y la consulta (filtros + orden); se muestra como provisional (sin interacción) y se revalida
// siempre contra PostgreSQL. Cualquier fallo de almacenamiento (no disponible, cuota llena, datos corruptos) se trata como «sin copia».
import type { CatalogBeatDto, CatalogContext, CatalogPage } from "./catalogApi";
import { CATALOG_IDB_TIMEOUTS, createIdbConnection, resolveIdbFactory } from "./catalogIdb";

export const FIRST_BLOCK_CACHE_VERSION = 1;
export const FIRST_BLOCK_CACHE_DB = "beatgaler-catalog-first-block";
export const FIRST_BLOCK_CACHE_MAX_ITEMS = 240;
export const FIRST_BLOCK_CACHE_MAX_BYTES = 2 * 1024 * 1024;
export const FIRST_BLOCK_CACHE_MAX_ENTRIES_PER_ACCOUNT = 8;
export const FIRST_BLOCK_CACHE_MAX_ENTRIES = 24;

export interface FirstBlockIdentity { accountId: string; vaultId: string; era: string; epoch: string; generationId: string }
export interface FirstBlockEntry extends FirstBlockIdentity {
  v: typeof FIRST_BLOCK_CACHE_VERSION;
  key: string;
  queryKey: string;
  revision: string;
  savedAt: number;
  bytes: number;
  totalMatched: number | null;
  totalLibrary: number;
  page: Pick<CatalogPage, "items" | "startOrdinal" | "nextCursor" | "previousCursor" | "resumeCursor">;
}
export type FirstBlockWriteResult = { ok: true } | { ok: false; reason: "unavailable" | "too-large" | "quota" | "error" };

/** Almacén clave → registro. IndexedDB en el navegador; memoria en pruebas. */
export interface FirstBlockBackend {
  get(key: string): Promise<unknown>;
  put(entry: FirstBlockEntry): Promise<void>;
  delete(keys: string[]): Promise<void>;
  all(): Promise<unknown[]>;
  /** Solo las claves (sin leer los bloques de hasta 2 MiB). */
  keys(): Promise<string[]>;
  /** Fecha de guardado por clave, también sin leer los bloques (para podar las más antiguas). */
  savedAt(): Promise<Map<string, number>>;
}

export const identityOf = (accountId: string, ctx: Pick<CatalogContext, "user_id" | "vault_id" | "authority_era" | "authority_epoch" | "generation_id">): FirstBlockIdentity | null =>
  // La cuenta activa (confirmada por el Cloud) y la del contexto deben ser la misma: si no, no hay identidad segura y no se usa caché.
  accountId && ctx.user_id === accountId ? { accountId, vaultId: ctx.vault_id, era: ctx.authority_era, epoch: ctx.authority_epoch, generationId: ctx.generation_id } : null;

export const entryKey = (id: FirstBlockIdentity, queryKey: string): string => [id.accountId, id.vaultId, id.era, id.epoch, id.generationId, queryKey].join("\u0000");
/** Identidad desde la clave (los cinco primeros campos de `entryKey`). */
const identityOfKey = (key: string): FirstBlockIdentity => { const [accountId = "", vaultId = "", era = "", epoch = "", generationId = ""] = key.split("\u0000"); return { accountId, vaultId, era, epoch, generationId }; };
const sameIdentity = (a: FirstBlockIdentity, b: FirstBlockIdentity) => a.accountId === b.accountId && a.vaultId === b.vaultId && a.era === b.era && a.epoch === b.epoch && a.generationId === b.generationId;
const isStr = (v: unknown): v is string => typeof v === "string";

function validItem(it: unknown): it is CatalogBeatDto {
  const o = it as Record<string, unknown> | null;
  return Boolean(o) && isStr(o!.id) && o!.id !== "" && isStr(o!.version) && isStr(o!.name) && Array.isArray(o!.tags) && typeof o!.rating === "number";
}
/** Valida un registro leído del disco: estructura, versión, identidad exacta, tamaño y unicidad de IDs. */
export function validateEntry(raw: unknown, id: FirstBlockIdentity, queryKey: string): FirstBlockEntry | null {
  const e = raw as FirstBlockEntry | null;
  if (!e || typeof e !== "object" || e.v !== FIRST_BLOCK_CACHE_VERSION) return null;
  if (!sameIdentity(e, id) || e.queryKey !== queryKey || e.key !== entryKey(id, queryKey) || !isStr(e.revision)) return null;
  const p = e.page;
  if (!p || p.startOrdinal !== 0 || !Array.isArray(p.items) || p.items.length === 0 || p.items.length > FIRST_BLOCK_CACHE_MAX_ITEMS || !isStr(p.resumeCursor)) return null;
  const seen = new Set<string>();
  for (const it of p.items) { if (!validItem(it) || seen.has(it.id)) return null; seen.add(it.id); }
  return e;
}

const isQuota = (e: unknown) => { const n = (e as { name?: string })?.name; return n === "QuotaExceededError" || n === "NS_ERROR_DOM_QUOTA_REACHED"; };
const withTimeout = <T,>(p: Promise<T>, ms: number, fallback: T): Promise<T> => new Promise((resolve) => {
  const t = setTimeout(() => resolve(fallback), ms);
  p.then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(fallback); });
});

export function createFirstBlockCache(options: { backend: FirstBlockBackend | null; now?: () => number; maxBytes?: number; readTimeoutMs?: number }) {
  const { backend } = options;
  const now = options.now ?? (() => Date.now());
  const maxBytes = options.maxBytes ?? FIRST_BLOCK_CACHE_MAX_BYTES;

  async function read(id: FirstBlockIdentity, queryKey: string): Promise<FirstBlockEntry | null> {
    if (!backend) return null;
    const key = entryKey(id, queryKey);
    // Una lectura lenta no puede retrasar el arranque normal: pasado el plazo se arranca sin copia.
    const raw = await withTimeout(backend.get(key), options.readTimeoutMs ?? CATALOG_IDB_TIMEOUTS.firstBlock.read, null);
    if (raw == null) return null;
    const entry = validateEntry(raw, id, queryKey);
    if (!entry) { await backend.delete([key]).catch(() => {}); return null; } // corrupto / de otra versión → se descarta
    return entry;
  }

  // Lectura anticipada: las copias de la cuenta se leen EN PARALELO a GET /context (solo datos locales, nada se muestra). Tras /context,
  // `pick` elige únicamente la de identidad y consulta exactas; así abrir IndexedDB no se suma al camino crítico (primera visita incluida).
  function candidates(accountId: string): Promise<unknown[]> {
    if (!backend) return Promise.resolve([]);
    return withTimeout(backend.all().then((all) => all.filter((e) => (e as FirstBlockEntry)?.accountId === accountId)), options.readTimeoutMs ?? CATALOG_IDB_TIMEOUTS.firstBlock.read, []);
  }
  async function pick(list: Promise<unknown[]> | unknown[], id: FirstBlockIdentity, queryKey: string): Promise<FirstBlockEntry | null> {
    const key = entryKey(id, queryKey);
    const raw = (await list).find((e) => (e as FirstBlockEntry)?.key === key);
    if (raw == null) return null;
    const entry = validateEntry(raw, id, queryKey);
    if (!entry) { await backend?.delete([key]).catch(() => {}); return null; }
    return entry;
  }

  async function prune(keepKey: string, accountId: string): Promise<void> {
    if (!backend) return;
    // Casi siempre no sobra ninguna copia: se cuentan las claves y solo si se pasa del límite se leen las fechas (nunca los bloques).
    const keys = (await backend.keys()).filter((k) => k !== keepKey);
    const own = (k: string) => identityOfKey(k).accountId === accountId;
    if (keys.length + 1 <= FIRST_BLOCK_CACHE_MAX_ENTRIES && keys.filter(own).length + 1 <= FIRST_BLOCK_CACHE_MAX_ENTRIES_PER_ACCOUNT) return;
    const savedAt = await backend.savedAt(); // una copia sin fecha (anterior a guardarla aparte) cuenta como la más antigua
    const byAge = keys.sort((a, b) => (savedAt.get(b) ?? 0) - (savedAt.get(a) ?? 0));
    const drop: string[] = [];
    let mine = 1, total = 1;
    for (const k of byAge) {
      if ((own(k) && mine >= FIRST_BLOCK_CACHE_MAX_ENTRIES_PER_ACCOUNT) || total >= FIRST_BLOCK_CACHE_MAX_ENTRIES) { drop.push(k); continue; }
      if (own(k)) mine++; total++;
    }
    if (drop.length) await backend.delete(drop);
  }

  async function write(id: FirstBlockIdentity, queryKey: string, page: CatalogPage): Promise<FirstBlockWriteResult> {
    if (!backend) return { ok: false, reason: "unavailable" };
    if (page.startOrdinal !== 0 || page.items.length === 0 || page.items.length > FIRST_BLOCK_CACHE_MAX_ITEMS) return { ok: false, reason: "too-large" };
    const items = page.items.slice();
    const bytes = new TextEncoder().encode(JSON.stringify(items)).length;
    if (bytes > maxBytes) return { ok: false, reason: "too-large" };
    const entry: FirstBlockEntry = {
      v: FIRST_BLOCK_CACHE_VERSION, ...id, key: entryKey(id, queryKey), queryKey, revision: page.revision, savedAt: now(), bytes,
      totalMatched: page.totalMatched, totalLibrary: page.totalLibrary,
      page: { items, startOrdinal: 0, nextCursor: page.nextCursor, previousCursor: page.previousCursor, resumeCursor: page.resumeCursor },
    };
    try { await backend.put(entry); }
    catch (e) {
      if (!isQuota(e)) return { ok: false, reason: "error" };
      // Cuota llena: se liberan TODAS las demás copias (son prescindibles) y se reintenta una sola vez.
      try { const others = (await backend.keys()).filter((k) => k !== entry.key); if (others.length) await backend.delete(others); await backend.put(entry); }
      catch (again) { return { ok: false, reason: isQuota(again) ? "quota" : "error" }; }
    }
    await prune(entry.key, id.accountId).catch(() => {});
    return { ok: true };
  }

  /** Borra las copias de la cuenta; con `keep`, conserva solo las de esa identidad exacta (vault/era/época/generación vigentes). */
  async function invalidateAccount(accountId: string, keep?: FirstBlockIdentity): Promise<number> {
    if (!backend) return 0;
    try {
      const drop = (await backend.keys()).filter((k) => { const id = identityOfKey(k); return id.accountId === accountId && (!keep || !sameIdentity(id, keep)); });
      if (drop.length) await backend.delete(drop);
      return drop.length;
    } catch { return 0; }
  }

  /** Borra las copias de la cuenta que contienen el beat (p. ej. tras quitar su portada): la siguiente visita no puede mostrar la antigua. */
  async function dropBeat(accountId: string, beatId: string): Promise<number> {
    if (!backend) return 0;
    try {
      // Solo se leen las copias de esta cuenta (por clave), no las de todas.
      const mine = (await backend.keys()).filter((k) => identityOfKey(k).accountId === accountId);
      const entries = await Promise.all(mine.map((k) => backend.get(k)));
      const drop = mine.filter((_, i) => { const e = entries[i] as FirstBlockEntry | undefined; return Boolean(e && typeof e === "object" && e.accountId === accountId && Array.isArray(e.page?.items) && e.page.items.some((it) => it?.id === beatId)); });
      if (drop.length) await backend.delete(drop);
      return drop.length;
    } catch { return 0; }
  }

  /** Settings (E80): copias de la cuenta en este dispositivo (número y bytes de metadatos guardados). */
  async function usage(accountId: string): Promise<{ entries: number; bytes: number }> {
    if (!backend) return { entries: 0, bytes: 0 };
    try {
      const mine = (await backend.all()).filter((e): e is FirstBlockEntry => Boolean(e && typeof e === "object" && (e as FirstBlockEntry).accountId === accountId));
      return { entries: mine.length, bytes: mine.reduce((n, e) => n + (Number.isFinite(e.bytes) ? e.bytes : 0), 0) };
    } catch { return { entries: 0, bytes: 0 }; }
  }

  return Object.freeze({ read, candidates, pick, write, invalidateAccount, dropBeat, usage, available: Boolean(backend) });
}
export type FirstBlockCache = ReturnType<typeof createFirstBlockCache>;

// ---------- backends ----------
export function memoryFirstBlockBackend(): FirstBlockBackend & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>();
  return {
    map,
    get: async (k) => (map.has(k) ? structuredClone(map.get(k)) : undefined),
    put: async (e) => { map.set(e.key, structuredClone(e)); },
    delete: async (keys) => { for (const k of keys) map.delete(k); },
    all: async () => [...map.values()].map((v) => structuredClone(v)),
    keys: async () => [...map.keys()],
    savedAt: async () => new Map([...map].map(([k, v]) => [k, Number((v as FirstBlockEntry | null)?.savedAt) || 0])),
  };
}

export function indexedDbFirstBlockBackend(factory?: IDBFactory | null): FirstBlockBackend | null {
  const idb = resolveIdbFactory(factory);
  if (!idb) return null;
  // Un open() fallido se reintenta y onversionchange cierra la conexión. v2 añade `meta` (clave → savedAt), escrita y borrada en la misma
  // transacción que `entries`; las copias de v1 no tienen fecha y son las primeras en podarse.
  const conn = createIdbConnection({ factory: idb, name: FIRST_BLOCK_CACHE_DB, version: 2, stores: [{ name: "entries", keyPath: "key" }, { name: "meta", keyPath: "key" }], settle: "transaction", retryOpen: true, closeOnVersionChange: true, timeouts: CATALOG_IDB_TIMEOUTS.firstBlock });
  const run = <T,>(mode: IDBTransactionMode, store: "entries" | "meta", fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> => conn.run<T>(mode, [store], (t) => fn(t.objectStore(store)));
  const write = (fn: (entries: IDBObjectStore, meta: IDBObjectStore) => void) => conn.run("readwrite", ["entries", "meta"], (t) => { fn(t.objectStore("entries"), t.objectStore("meta")); });
  return {
    get: (k) => run("readonly", "entries", (s) => s.get(k)),
    put: async (e) => { await write((entries, meta) => { entries.put(e); meta.put({ key: e.key, savedAt: e.savedAt }); }); },
    delete: async (keys) => { if (keys.length) await write((entries, meta) => { for (const k of keys) { entries.delete(k); meta.delete(k); } }); },
    all: async () => (await run<unknown[]>("readonly", "entries", (s) => s.getAll())) ?? [],
    keys: async () => ((await run<IDBValidKey[]>("readonly", "entries", (s) => s.getAllKeys())) ?? []).map(String),
    savedAt: async () => new Map(((await run<Array<{ key: string; savedAt: number }>>("readonly", "meta", (s) => s.getAll())) ?? []).map((m) => [m.key, m.savedAt])),
  };
}

let shared: FirstBlockCache | null = null;
/** Caché compartida del navegador (IndexedDB); `available: false` si el entorno no la tiene. */
export function browserFirstBlockCache(): FirstBlockCache {
  if (!shared) { let backend: FirstBlockBackend | null = null; try { backend = indexedDbFirstBlockBackend(); } catch { backend = null; } shared = createFirstBlockCache({ backend }); }
  return shared;
}
