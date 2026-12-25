// T08 / V04 — Store acotado de bloques del catálogo (plan B §§3, 5, 7; r4 §3). Un store por Workspace/cuenta.
//  - Bloques contiguos de hasta 240 DTO; máximo 6 residentes (1.440 DTO) y ≤ 12 MiB serializados; evicción solo en extremos
//    fuera de la protección (viewport + overscan); evicción ≠ eliminación (no emite eventos de borrado).
//  - Máximo 2 peticiones en vuelo (una por dirección); una promesa por cursor; queryGeneration/requestGeneration descartan
//    respuestas tardías aunque abort no las impida.
//  - Antes de publicar append/prepend se validan tenant, era, época, generación, revisión, hash de filtros, perfil de orden,
//    startOrdinal y continuidad de ordinales; un ID distinto para el mismo ordinal/revisión es STOP-INTEGRITY.
//  - 409 CURSOR_STALE → una recuperación automática por generación (recarga del primer bloque conservando filtros).
//  - Snapshots inmutables estables para useSyncExternalStore. Nunca toda la biblioteca; nunca re-sort/filtro local.
import type {
  CatalogApi, CatalogBeatDto, CatalogContext, CatalogContextResolution, CatalogLegacyPage, CatalogOrder, CatalogPage, CatalogQueryFilters,
  CatalogSort
} from "./catalogApi";
import { DEFAULT_FILTERS, filtersKey, isCatalogApiError } from "./catalogApi";
import { sleep } from "../../../lib/async";

const BLOCK_SIZE = 240;
export const MAX_BLOCKS = 6;
const MAX_RESIDENT_BYTES = 12 * 1024 * 1024;
export const MAX_INFLIGHT = 2;
const PREFETCH_VIEWPORTS_MIN = 1;
const PREFETCH_VIEWPORTS_MAX = 3;
const PREFETCH_VIEWPORTS_DEFAULT = 2;
const REFRESH_PAUSE_MS = 250;
const REFRESH_PAUSE_MAX_MS = 8_000;

type CatalogStoreStatus =
  | "idle" | "resolving" | "loading" | "ready" | "empty" | "no-results"
  | "reset_required" | "quarantined" | "unavailable" | "unauthenticated" | "offline" | "error" | "integrity";

interface CatalogBlock {
  startOrdinal: number;
  items: readonly CatalogBeatDto[];
  nextCursor: string | null;
  previousCursor: string | null;
  resumeCursor: string;
  bytes: number;
}
interface CatalogEdgeError { code: string; status: number | null; message: string; direction: "forward" | "backward" | "first" }
interface CatalogStoreMetrics {
  residentBlocks: number; residentItems: number; residentBytes: number;
  maxResidentBlocks: number; maxResidentItems: number; maxResidentBytes: number;
  inflight: number; maxInflight: number; requests: number; discardedLate: number; evictions: number; staleRecoveries: number; integrityStops: number;
}
export interface CatalogStoreSnapshot {
  status: CatalogStoreStatus;
  accountId: string | null;
  context: CatalogContext | null;
  filters: CatalogQueryFilters;
  sort: CatalogSort;
  order: CatalogOrder;
  queryKey: string;
  queryGeneration: number;
  revision: string | null;
  totalMatched: number | null;
  totalLibrary: number | null;
  blocks: readonly CatalogBlock[];
  firstOrdinal: number;            // primer ordinal residente (o 0)
  endOrdinal: number;              // último ordinal residente + 1
  hasBefore: boolean;
  hasAfter: boolean;
  loadingForward: boolean;
  loadingBackward: boolean;
  edgeError: CatalogEdgeError | null;
  staleReset: boolean;             // la última recarga fue por CURSOR_STALE (aviso UI)
  resumeCursor: string | null;     // cursor inclusivo del primer bloque residente (bgAnchor)
  legacy: { requestedOffset: number; resolution: "exact" | "last" | "empty"; resolvedOffset: number } | null;
  /** Bloque sembrado desde la copia local (catalogFirstBlockCache) y aún NO revalidado con PostgreSQL: la UI no debe permitir interacción. */
  provisional: boolean;
  /** The blocks on show belong to the previous query (another sort, filter or reload) while the first block of the current one
   *  loads: the Gallery keeps them in place instead of going empty, and swaps them in one go when the new block arrives. */
  previous: boolean;
  /** The filters of the query the blocks on show answer: `filters`, except while `previous` (then still the previous query's). What
   *  goes around the cards (a folder's head, the piles) follows these, so it changes in the same publish as the cards. */
  shownFilters: CatalogQueryFilters;
  metrics: CatalogStoreMetrics;
}

interface CatalogQueryStoreOptions {
  api: CatalogApi;
  accountId: string;
  initialFilters?: CatalogQueryFilters;
  initialSort?: CatalogSort;
  blockSize?: number;
  maxBlocks?: number;
  maxBytes?: number;
  onIntegrity?: (detail: Record<string, unknown>) => void;
  /** Primer bloque (ordinal 0) recibido de PostgreSQL para la consulta vigente: permite guardar la copia local de arranque. */
  onFirstPage?: (page: CatalogPage, query: {
    filters: CatalogQueryFilters; sort: CatalogSort; order: CatalogOrder; queryKey: string
  }) => void;
}

/** Copia local del primer bloque ya validada contra la identidad (cuenta/vault/era/época/generación) y la consulta. */
interface CatalogSeed {
  filters: CatalogQueryFilters;
  sort: CatalogSort;
  order: CatalogOrder;
  revision: string;
  totalMatched: number | null;
  totalLibrary: number;
  page: Pick<CatalogPage, "items" | "startOrdinal" | "nextCursor" | "previousCursor" | "resumeCursor">;
}

const bytesOf = (items: readonly CatalogBeatDto[]): number => new TextEncoder().encode(JSON.stringify(items)).length;
/** Mismo contenido JSON (los DTO llegan del servidor como objetos nuevos en cada petición aunque nada haya cambiado). */
function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => sameData(x, b[i]));
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(b)) return false;
  const ka = Object.keys(a); const ob = b as Record<string, unknown>;
  return ka.length === Object.keys(ob).length && ka.every((k) => sameData((a as Record<string, unknown>)[k], ob[k]));
}
/** El estado de una Gallery sin tarjetas cuya petición falló. */
const failureStatus = (e: CatalogEdgeError | null): CatalogStoreStatus => (e?.code === "OFFLINE" ? "offline" : e?.status === 503 ? "unavailable" : "error");
const errorOf = (error: unknown, direction: CatalogEdgeError["direction"]): CatalogEdgeError =>
  isCatalogApiError(error) ? { code: error.code, status: error.status, message: error.message, direction }
    : {
      code: (error as { name?: string })?.name === "CatalogNetworkError" ? "OFFLINE" : "ERROR", status: null,
      message: error instanceof Error ? error.message : String(error), direction
    };

export function createCatalogQueryStore(options: CatalogQueryStoreOptions) {
  const { api, accountId } = options;
  const blockSize = options.blockSize ?? BLOCK_SIZE;
  const maxBlocks = options.maxBlocks ?? MAX_BLOCKS;
  const maxBytes = options.maxBytes ?? MAX_RESIDENT_BYTES;
  const listeners = new Set<() => void>();
  let generation = 0;
  let staleRecoveredInGeneration = false;
  let controller: AbortController | null = null;
  let inflight: { forward?: Promise<void>; backward?: Promise<void>; first?: Promise<void> } = {};
  let protectedRange: { start: number; end: number } = { start: 0, end: 0 }; // ordinales protegidos (viewport + overscan)
  let destroyed = false;
  const metrics: CatalogStoreMetrics = {
    residentBlocks: 0, residentItems: 0, residentBytes: 0, maxResidentBlocks: 0, maxResidentItems: 0, maxResidentBytes: 0, inflight: 0,
    maxInflight: 0, requests: 0, discardedLate: 0, evictions: 0, staleRecoveries: 0, integrityStops: 0
  };

  const base = (filters: CatalogQueryFilters, sort: CatalogSort, order: CatalogOrder): CatalogStoreSnapshot => ({
    status: "idle", accountId, context: null, filters, sort, order, queryKey: filtersKey(filters, sort, order),
    queryGeneration: generation, revision: null, totalMatched: null, totalLibrary: null,
    blocks: [], firstOrdinal: 0, endOrdinal: 0, hasBefore: false, hasAfter: false, loadingForward: false, loadingBackward: false,
    edgeError: null, staleReset: false, resumeCursor: null, legacy: null, provisional: false, previous: false, shownFilters: filters,
    metrics: { ...metrics },
  });
  let snapshot: CatalogStoreSnapshot = base(options.initialFilters ?? DEFAULT_FILTERS, options.initialSort ?? "rating", "asc");

  function publish(patch: Partial<CatalogStoreSnapshot>): void {
    if (destroyed) return;
    const blocks = patch.blocks ?? snapshot.blocks;
    metrics.residentBlocks = blocks.length;
    metrics.residentItems = blocks.reduce((n, b) => n + b.items.length, 0);
    metrics.residentBytes = blocks.reduce((n, b) => n + b.bytes, 0);
    metrics.maxResidentBlocks = Math.max(metrics.maxResidentBlocks, metrics.residentBlocks);
    metrics.maxResidentItems = Math.max(metrics.maxResidentItems, metrics.residentItems);
    metrics.maxResidentBytes = Math.max(metrics.maxResidentBytes, metrics.residentBytes);
    metrics.inflight = Object.values(inflight).filter(Boolean).length;
    metrics.maxInflight = Math.max(metrics.maxInflight, metrics.inflight);
    const first = blocks[0]; const last = blocks[blocks.length - 1];
    // The cards change hands only when blocks are published that are not the previous query's.
    const shownFilters = patch.blocks && !(patch.previous ?? snapshot.previous) ? patch.filters ?? snapshot.filters : snapshot.shownFilters;
    snapshot = {
      ...snapshot, ...patch, blocks, shownFilters,
      firstOrdinal: first ? first.startOrdinal : 0,
      endOrdinal: last ? last.startOrdinal + last.items.length : 0,
      hasBefore: first ? first.previousCursor !== null : false,
      hasAfter: last ? last.nextCursor !== null : false,
      resumeCursor: first ? first.resumeCursor : null,
      loadingForward: Boolean(inflight.forward), loadingBackward: Boolean(inflight.backward),
      metrics: { ...metrics },
    };
    for (const l of listeners) l();
  }

  // Validación de una página contra el contexto vigente antes de publicarla (V04 §11).
  function validatePage(page: CatalogPage, expectStart: number | null, direction: "forward" | "backward" | "first"): CatalogEdgeError | null {
    const ctx = snapshot.context;
    if (ctx
      && (page.authorityEra !== ctx.authority_era || page.epoch !== ctx.authority_epoch
        || page.generationId !== ctx.generation_id)) return {
          code: "CONTEXT_MISMATCH", status: null, message: "page belongs to another era/epoch/generation", direction
        };
    // Un bloque provisional (copia local) no fija revisión: la primera página de PostgreSQL lo sustituye aunque la revisión haya cambiado.
    // Tampoco una página «first»: sustituye a todos los bloques residentes (carga inicial o `refreshResident`), no se une a ellos.
    if (direction !== "first" && !snapshot.provisional && snapshot.revision !== null && page.revision !== snapshot.revision
      && snapshot.blocks.length > 0) return { code: "CURSOR_STALE", status: 409, message: "revision changed between blocks", direction };
    if (expectStart !== null && page.startOrdinal !== expectStart) return {
      code: "ORDINAL_GAP", status: null, message: `expected ordinal ${expectStart}, got ${page.startOrdinal}`, direction
    };
    if (page.items.length > blockSize) return {
      code: "BLOCK_TOO_LARGE", status: null, message: "server returned more than a block", direction
    };
    const ids = new Set<string>();
    for (const it of page.items) {
      if (ids.has(it.id)) return { code: "DUPLICATE_ID", status: null, message: `duplicate id ${it.id} in block`, direction };
      ids.add(it.id);
    }
    return null;
  }
  function integrityStop(detail: Record<string, unknown>): void {
    metrics.integrityStops++;
    options.onIntegrity?.(detail);
    publish({
      status: "integrity",
      edgeError: { code: "STOP_INTEGRITY", status: null, message: String(detail.message ?? "integrity violation"), direction: "first" }
    });
  }
  // Un DTO ya residente para el mismo ordinal debe ser el mismo ID (misma revisión): si no, STOP-INTEGRITY.
  function checkOverlap(page: CatalogPage): boolean {
    for (let k = 0; k < page.items.length; k++) {
      const existing = itemAt(page.startOrdinal + k);
      if (existing && existing.id !== page.items[k].id) {
        integrityStop({
          message: "different id for the same ordinal and revision", ordinal: page.startOrdinal + k, existing: existing.id,
          incoming: page.items[k].id
        });
        return false;
      }
    }
    return true;
  }
  // Un beat que ya estaba residente y no cambió conserva su objeto (una comparación por beat y petición): quien lo pinta compara por
  // identidad y no lo vuelve a dibujar tras una actualización en el sitio o la revalidación de la copia local.
  function toBlock(page: CatalogPage): CatalogBlock {
    const resident = new Map<string, CatalogBeatDto>();
    for (const b of snapshot.blocks) for (const it of b.items) resident.set(it.id, it);
    const items = page.items.map((it) => { const old = resident.get(it.id); return old && sameData(old, it) ? old : it; });
    return {
      startOrdinal: page.startOrdinal, items: Object.freeze(items), nextCursor: page.nextCursor, previousCursor: page.previousCursor,
      resumeCursor: page.resumeCursor, bytes: bytesOf(page.items)
    };
  }
  // Evicción solo en extremos, nunca dentro de la protección; libera referencias al confirmar (plan B §5).
  function evict(blocks: CatalogBlock[]): CatalogBlock[] {
    const out = blocks.slice();
    const over = () => out.length > maxBlocks || out.reduce((n, b) => n + b.bytes, 0) > maxBytes;
    while (out.length > 1 && over()) {
      const first = out[0]; const last = out[out.length - 1];
      const firstProtected = first.startOrdinal + first.items.length > protectedRange.start && first.startOrdinal < protectedRange.end;
      const lastProtected = last.startOrdinal + last.items.length > protectedRange.start && last.startOrdinal < protectedRange.end;
      if (firstProtected && lastProtected) break; // STOP-BUDGET: no se crece; el llamador decide
      // extremo más alejado de la protección
      const dFirst = protectedRange.start - (first.startOrdinal + first.items.length);
      const dLast = last.startOrdinal - protectedRange.end;
      if (!lastProtected && (firstProtected || dLast >= dFirst)) out.pop(); else out.shift();
      metrics.evictions++;
    }
    return out;
  }
  function itemAt(ordinal: number): CatalogBeatDto | null {
    for (const b of snapshot.blocks) if (ordinal >= b.startOrdinal && ordinal < b.startOrdinal + b.items.length) return b.items[ordinal - b.startOrdinal];
    return null;
  }

  async function run(
    direction: "forward" | "backward" | "first", gen: number,
    fn: (signal: AbortSignal) => Promise<CatalogPage>, apply: (page: CatalogPage) => void,
  ): Promise<void> {
    if (destroyed) return;
    if (inflight[direction]) return inflight[direction];
    if (Object.values(inflight).filter(Boolean).length >= MAX_INFLIGHT) return; // nunca una cola ilimitada
    const ctrl = controller ?? (controller = new AbortController());
    metrics.requests++;
    let self: Promise<void> | undefined;
    const p = (async () => {
      try {
        const page = await fn(ctrl.signal);
        if (destroyed || gen !== generation) { metrics.discardedLate++; return; } // respuesta tardía de otra generación: se descarta
        apply(page);
      } catch (error) {
        if (destroyed || gen !== generation || ctrl.signal.aborted) { metrics.discardedLate++; return; }
        if (isCatalogApiError(error) && error.code === "CURSOR_STALE") { await recoverFromStale(gen); return; }
        if (isCatalogApiError(error) && error.status === 401) {
          publish({ status: "unauthenticated", edgeError: errorOf(error, direction) });
          return;
        }
        const e = errorOf(error, direction);
        publish({ status: snapshot.blocks.length ? snapshot.status : failureStatus(e), edgeError: e });
      } finally {
        if (inflight[direction] === self) delete inflight[direction]; // una petición descartada no borra la marca de otra posterior
        if (!destroyed && gen === generation) publish({});
      }
    })();
    inflight[direction] = self = p;
    publish({});
    return p;
  }
  // Una recuperación automática por generación; conserva filtros y vuelve al primer bloque con aviso (plan B §7).
  async function recoverFromStale(gen: number): Promise<void> {
    if (gen !== generation) return;
    if (staleRecoveredInGeneration) {
      publish({
        status: "error",
        edgeError: { code: "CURSOR_STALE", status: 409, message: "revision changed again; reload required", direction: "first" }
      });
      return;
    }
    staleRecoveredInGeneration = true;
    metrics.staleRecoveries++;
    controller?.abort(); controller = null; inflight = {};
    publish({
      blocks: [], revision: null, totalMatched: null, staleReset: true, edgeError: null, status: "loading", provisional: false,
      previous: false
    });
    await loadFirst({ keepGeneration: true });
  }
  /** Sustituye los bloques residentes por `page` (y, en una actualización en el sitio, por las páginas contiguas que la siguen). */
  function applyFirst(page: CatalogPage, legacy: CatalogStoreSnapshot["legacy"] = null, cacheable = false, following: CatalogPage[] = []): void {
    let end = page.startOrdinal;
    for (const p of [page, ...following]) {
      const err = validatePage(p, p === page ? null : end, "first") ?? (p.revision !== page.revision
        ? { code: "REVISION_MIXED", message: "pages of one refresh belong to different revisions" }
        : null);
      if (err) { integrityStop({ message: err.message, code: err.code }); return; }
      end = p.startOrdinal + p.items.length;
    }
    const blocks = evict([page, ...following].map(toBlock));
    const status: CatalogStoreStatus = page.items.length === 0 ? (page.totalLibrary === 0 ? "empty" : "no-results") : "ready";
    publish({
      status, blocks, revision: page.revision, totalMatched: page.totalMatched, totalLibrary: page.totalLibrary, edgeError: null, legacy,
      provisional: false, previous: false
    });
    if (cacheable && page.startOrdinal === 0) {
      try {
        options.onFirstPage?.(page, { filters: snapshot.filters, sort: snapshot.sort, order: snapshot.order, queryKey: snapshot.queryKey });
      } catch { /* la copia local nunca rompe la Gallery */ }
    }
  }
  function listRequest(extra: { cursor?: string | null; edge?: "last" | null; includeTotal?: boolean }) {
    return {
      ...snapshot.filters, sort: snapshot.sort, order: snapshot.order, limit: blockSize, includeTotal: extra.includeTotal ?? true,
      cursor: extra.cursor ?? null, edge: extra.edge ?? null
    };
  }

  // ---------- API pública ----------
  async function resolve(): Promise<CatalogContextResolution> {
    publish({ status: "resolving" });
    const gen = generation;
    const r = await api.resolveContext();
    if (destroyed || gen !== generation) return r;
    if (r.status === "ready") publish({ context: r.context, status: "loading" });
    else publish({ status: r.status, edgeError: r.status === "offline" ? errorOf(r.error, "first") : errorOf(r.error, "first") });
    return r;
  }
  // A new query (sort, filter, folder, reload) keeps the confirmed cards of the previous one on show (`previous`) until its first block
  // arrives, and swaps them in one publish: the Gallery never goes empty for the length of a request (owner, 2026-12-19: «que no
  // desaparezcan»), so its height, the scrollbar and everything centred on the page stay put. If the new query fails, those cards go and
  // the normal error state shows: nothing of another query is ever presented as its result. A retry or a stale recovery starts empty.
  async function loadFirst(opts: { keepGeneration?: boolean } = {}): Promise<void> {
    if (!opts.keepGeneration) newGeneration();
    const gen = generation;
    const keep = !opts.keepGeneration && snapshot.blocks.length > 0 && !snapshot.provisional && snapshot.status === "ready";
    if (keep) publish({ status: "loading", legacy: null, previous: true });
    else publish({
      status: snapshot.context ? "loading" : snapshot.status, blocks: [], revision: null, totalMatched: null, legacy: null,
      provisional: false, previous: false
    });
    await run("first", gen, (signal) => api.listBeats(listRequest({}), signal), (page) => applyFirst(page, null, true));
    // Still showing the previous query's cards after the request: it failed (an update in place that took over keeps them until it lands).
    if (!destroyed && gen === generation && snapshot.previous && snapshot.edgeError) {
      publish({
        blocks: [], revision: null, totalMatched: null, previous: false,
        status: snapshot.status === "unauthenticated" || snapshot.status === "integrity"
          ? snapshot.status
          : failureStatus(snapshot.edgeError)
      });
    }
  }
  // Siembra la copia local (solo con el store recién creado y vacío). Queda `provisional` hasta `revalidate()`.
  function seedFirst(seed: CatalogSeed): boolean {
    if (destroyed || snapshot.blocks.length || (snapshot.status !== "idle" && snapshot.status !== "loading") || seed.page.startOrdinal !== 0
      || seed.page.items.length === 0
      || seed.page.items.length > blockSize) return false;
    const block: CatalogBlock = {
      startOrdinal: 0, items: Object.freeze(seed.page.items.slice()), nextCursor: seed.page.nextCursor,
      previousCursor: seed.page.previousCursor, resumeCursor: seed.page.resumeCursor, bytes: bytesOf(seed.page.items)
    };
    publish({
      status: "ready", filters: seed.filters, sort: seed.sort, order: seed.order,
      queryKey: filtersKey(seed.filters, seed.sort, seed.order), blocks: [block], revision: seed.revision,
      totalMatched: seed.totalMatched, totalLibrary: seed.totalLibrary, edgeError: null, legacy: null, provisional: true
    });
    return true;
  }
  // Revalida el bloque provisional con PostgreSQL SIN vaciar la Gallery: éxito → bloque vigente (cambie o no); error → se retira la copia y
  // se muestra el estado normal de error (nunca se presentan datos no confirmados como vigentes).
  // Idempotente: la composición la lanza al sembrar (en paralelo al primer render) y la Gallery la vuelve a pedir al montar → misma promesa.
  let seededRevalidation: Promise<void> | null = null;
  function revalidate(): Promise<void> {
    if (seededRevalidation) return seededRevalidation;
    if (!snapshot.provisional) return loadFirst();
    seededRevalidation = revalidateSeed();
    return seededRevalidation;
  }
  async function revalidateSeed(): Promise<void> {
    newGeneration();
    const gen = generation;
    await run("first", gen, (signal) => api.listBeats(listRequest({}), signal), (page) => applyFirst(page, null, true));
    if (!destroyed && gen === generation && snapshot.provisional) {
      publish({
        blocks: [], revision: null, totalMatched: null, totalLibrary: null, provisional: false,
        status: snapshot.status === "unauthenticated" || snapshot.status === "integrity"
          ? snapshot.status
          : failureStatus(snapshot.edgeError)
      });
    }
  }
  async function loadLast(): Promise<void> {
    newGeneration();
    const gen = generation;
    publish({ status: "loading", blocks: [], revision: null, totalMatched: null, legacy: null, previous: false });
    return run("first", gen, (signal) => api.listBeats(listRequest({ edge: "last" }), signal), (page) => applyFirst(page));
  }
  // Reapertura por resumeCursor (bgAnchor): misma ruta GET /beats; cursor ajeno/viejo → 400/409 manejados (stale → recuperación).
  async function loadResume(cursor: string): Promise<void> {
    newGeneration();
    const gen = generation;
    publish({ status: "loading", blocks: [], revision: null, totalMatched: null, legacy: null, previous: false });
    return run("first", gen, (signal) => api.listBeats(listRequest({ cursor }), signal), (page) => applyFirst(page));
  }
  // bgPage legacy → resolver §5.2 → bloque + ancla (una sola resolución por llegada). El resolver solo conoce el orden propio de cada sort ("asc").
  async function loadLegacy(offset: number): Promise<void> {
    newGeneration();
    const gen = generation;
    publish({
      status: "loading", blocks: [], revision: null, totalMatched: null, previous: false, filters: DEFAULT_FILTERS, order: "asc",
      queryKey: filtersKey(DEFAULT_FILTERS, snapshot.sort)
    });
    return run("first", gen, (signal) => api.legacyNavigation(offset, snapshot.sort, signal), (page) => {
      const lp = page as CatalogLegacyPage;
      applyFirst(lp, { requestedOffset: lp.requestedOffset, resolution: lp.resolution, resolvedOffset: lp.resolvedOffset });
    });
  }
  async function loadNext(): Promise<void> {
    const last = snapshot.blocks[snapshot.blocks.length - 1];
    if (!last || !last.nextCursor) return;
    const gen = generation; const cursor = last.nextCursor; const expect = last.startOrdinal + last.items.length;
    return run("forward", gen, (signal) => api.listBeats(listRequest({ cursor, includeTotal: false }), signal), (page) => {
      const err = validatePage(page, expect, "forward");
      if (err) {
        if (err.code === "CURSOR_STALE") { void recoverFromStale(gen); return; }
        integrityStop({ message: err.message, code: err.code });
        return;
      }
      if (!checkOverlap(page)) return;
      const blocks = evict([...snapshot.blocks, toBlock(page)]);
      publish({ blocks, totalMatched: page.totalMatched ?? snapshot.totalMatched, edgeError: null });
    });
  }
  async function loadPrevious(): Promise<void> {
    const first = snapshot.blocks[0];
    if (!first || !first.previousCursor) return;
    const gen = generation; const cursor = first.previousCursor;
    return run("backward", gen, (signal) => api.listBeats(listRequest({ cursor, includeTotal: false }), signal), (page) => {
      // "first" devuelve el bloque 0 completo (puede solapar): se deduplica por ordinal exacto.
      const overlapEnd = Math.min(page.startOrdinal + page.items.length, first.startOrdinal);
      const err = validatePage(page, null, "backward");
      if (err) {
        if (err.code === "CURSOR_STALE") { void recoverFromStale(gen); return; }
        integrityStop({ message: err.message, code: err.code });
        return;
      }
      if (!checkOverlap(page)) return;
      if (page.startOrdinal + page.items.length < first.startOrdinal) {
        integrityStop({ message: "gap between previous block and resident range", code: "ORDINAL_GAP" });
        return;
      }
      const trimmed: CatalogPage = { ...page, items: page.items.slice(0, Math.max(0, overlapEnd - page.startOrdinal)), nextCursor: null };
      if (trimmed.items.length === 0) {
        publish({ blocks: [{ ...first, previousCursor: page.previousCursor }, ...snapshot.blocks.slice(1)] });
        return;
      }
      const blocks = evict([toBlock(trimmed), ...snapshot.blocks]);
      publish({ blocks, edgeError: null });
    });
  }
  function retry(): Promise<void> {
    const e = snapshot.edgeError;
    publish({ edgeError: null });
    if (!e || e.direction === "first" || snapshot.blocks.length === 0) return loadFirst({ keepGeneration: true });
    return e.direction === "forward" ? loadNext() : loadPrevious();
  }
  // Protección y prefetch: el grid informa el rango de ordinales visibles+overscan y cuántos ordinales por viewport.
  function observeViewport(input: { firstOrdinal: number; lastOrdinal: number; perViewport: number; prefetchViewports?: number }): void {
    const pv = Math.min(PREFETCH_VIEWPORTS_MAX, Math.max(PREFETCH_VIEWPORTS_MIN, input.prefetchViewports ?? PREFETCH_VIEWPORTS_DEFAULT));
    protectedRange = { start: input.firstOrdinal, end: input.lastOrdinal + 1 };
    // Sin prefetch con cursores de la copia local ni con los que una actualización va a sustituir.
    if (snapshot.status !== "ready" || snapshot.provisional || refreshing) return;
    const lead = pv * Math.max(1, input.perViewport);
    if (snapshot.hasAfter && input.lastOrdinal + lead >= snapshot.endOrdinal) void loadNext();
    if (snapshot.hasBefore && input.firstOrdinal - lead < snapshot.firstOrdinal) void loadPrevious();
  }
  function setQuery(filters: CatalogQueryFilters, sort: CatalogSort = snapshot.sort, order: CatalogOrder = snapshot.order): Promise<void> {
    const key = filtersKey(filters, sort, order);
    if (key === snapshot.queryKey && snapshot.blocks.length) return Promise.resolve();
    publish({ filters, sort, order, queryKey: key });
    return loadFirst();
  }
  /** Each sort starts in its own order; `order` flips it. */
  function setSort(sort: CatalogSort, order: CatalogOrder = "asc"): Promise<void> { return setQuery(snapshot.filters, sort, order); }
  function newGeneration(): void {
    generation++;
    staleRecoveredInGeneration = false;
    controller?.abort(); controller = null; inflight = {};
    publish({ queryGeneration: generation, staleReset: false, edgeError: null });
  }
  // Cambio confirmado en la biblioteca (mutación propia o aviso del servidor). E79: actualización EN EL SITIO — los bloques residentes se vuelven a
  // pedir a PostgreSQL desde el inicio de la consulta vigente y se sustituyen de una vez al llegar. La Gallery no se vacía ni pierde el scroll: las
  // tarjetas que siguen existiendo permanecen y las nuevas aparecen ya en su posición según el orden y los filtros vigentes. Los cursores
  // anteriores se descartan con sus bloques. Un cambio que llega durante una actualización provoca otra al terminar (ninguno se pierde).
  let refreshing = false; let refreshAgain = false;
  function notifyLibraryChanged(): void {
    if (destroyed || snapshot.status === "idle" || snapshot.status === "resolving") return;
    if (snapshot.provisional) { void revalidate(); return; } // la copia local ya se está sustituyendo por el primer bloque de PostgreSQL
    if (refreshing) { refreshAgain = true; return; }
    refreshing = true;
    void refreshUntilSettled().finally(() => { refreshing = false; });
  }
  // Otro cambio a mitad obliga a repetir entera: la primera vez enseguida; si se repite, con pausas cada vez más largas.
  async function refreshUntilSettled(): Promise<void> {
    let interrupted = 0;
    do {
      refreshAgain = false;
      interrupted = (await refreshResident()) === "interrupted" ? interrupted + 1 : 0;
      if (interrupted > 1) await sleep(Math.min(REFRESH_PAUSE_MAX_MS, REFRESH_PAUSE_MS * 2 ** (interrupted - 2)));
    } while ((interrupted > 0 || refreshAgain) && !destroyed);
  }
  async function refreshResident(): Promise<"interrupted" | void> {
    const gen = generation;
    // Hasta dónde llegaba lo residente; si el inicio de la consulta ya no es residente (scroll muy profundo), solo el primer bloque.
    const targetEnd = snapshot.firstOrdinal === 0 ? snapshot.endOrdinal : 0;
    controller?.abort(); inflight = {}; // cargas de borde en vuelo: sus cursores quedan obsoletos
    const ctrl = (controller = new AbortController());
    const pages: CatalogPage[] = [];
    try {
      let cursor: string | null = null;
      do {
        metrics.requests++;
        const page: CatalogPage = await api.listBeats(listRequest({ cursor, includeTotal: cursor === null }), ctrl.signal);
        if (destroyed || gen !== generation) { metrics.discardedLate++; return; }
        if (pages.length && page.revision !== pages[0].revision) return "interrupted";
        pages.push(page); cursor = page.nextCursor;
      } while (cursor && pages.length < maxBlocks
        && pages[pages.length - 1].startOrdinal + pages[pages.length - 1].items.length < targetEnd);
    } catch (error) {
      if (destroyed || gen !== generation || ctrl.signal.aborted) { metrics.discardedLate++; return; }
      if (isCatalogApiError(error) && error.code === "CURSOR_STALE") return "interrupted";
      if (isCatalogApiError(error) && error.status === 401) {
        publish({ status: "unauthenticated", edgeError: errorOf(error, "first") });
        return;
      }
      // Las tarjetas de esta consulta se conservan (siguen siendo lo último confirmado). Sin ellas, o si son de la consulta anterior
      // (esta actualización había tomado el relevo de su carga), el estado de error normal.
      if (snapshot.blocks.length && !snapshot.previous) return;
      const e = errorOf(error, "first");
      publish({ blocks: [], revision: null, totalMatched: null, previous: false, status: failureStatus(e), edgeError: e });
      return;
    }
    applyFirst(pages[0], null, true, pages.slice(1));
  }
  function teardown(): void {
    controller?.abort(); controller = null; inflight = {};
    snapshot = { ...base(snapshot.filters, snapshot.sort, snapshot.order), status: "idle", metrics: { ...metrics } };
    for (const l of listeners) l(); // los consumidores ven el estado vacío antes de soltar las suscripciones
    destroyed = true;
    listeners.clear();
  }

  return Object.freeze({
    subscribe(listener: () => void): () => void { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => snapshot,
    /** true si el store arrancó desde la copia local (su revalidación sustituye a la carga inicial). */
    startedFromSeed: () => seededRevalidation !== null || snapshot.provisional,
    itemAt,
    resolve, loadFirst, seedFirst, revalidate, loadLast, loadResume, loadLegacy, loadNext, loadPrevious, retry, observeViewport,
    setQuery, setSort, notifyLibraryChanged, teardown,
    limits: Object.freeze({ blockSize, maxBlocks, maxBytes, maxInflight: MAX_INFLIGHT }),
  });
}
export type CatalogQueryStore = ReturnType<typeof createCatalogQueryStore>;
