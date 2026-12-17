// T08 / V05 — Navegación URL del catálogo (plan B §5.3 y §7; C12 §5.2 B-legacy). Sin pager POSTGRES ni location.assign.
//  - Parámetros: bgSort, bgOrder, bgQ, bgInclude/bgExclude (repetibles), bgMode, bgState, bgFolder (Ola 4: la carpeta abierta). La posición (resumeCursor opaco, largo) NO va en la URL: se guarda en
//    `history.state` de la entrada actual (sobrevive a recargar y a atrás/adelante en esa pestaña). `bgAnchor` en la URL solo se LEE (enlaces antiguos).
//  - bgPage legacy: parser actual (Number del primer parámetro, entero >= 0); inválido/negativo/fracción → 0;
//    entero no seguro → LEGACY_OFFSET_INVALID con acción «primera página»; cursor + bgPage o bgPage + filtros → INPUT_INVALID.
//  - history.replaceState con debounce (300 ms) al estabilizar; pushState solo para cambios deliberados; historial acotado (16).
import type { CatalogIncludeMode, CatalogOrder, CatalogQueryFilters, CatalogSort, CatalogState } from "./catalogApi";
import { DEFAULT_FILTERS } from "./catalogApi";

export const BG_ANCHOR = "bgAnchor";
export const BG_SORT = "bgSort";
export const BG_ORDER = "bgOrder";
export const BG_Q = "bgQ";
export const BG_INCLUDE = "bgInclude";
export const BG_EXCLUDE = "bgExclude";
export const BG_MODE = "bgMode";
export const BG_STATE = "bgState";
/** Ola 4: the open folder (`fo-…`). */
export const BG_FOLDER = "bgFolder";
const FOLDER_ID = /^fo-[0-9a-f-]{36}$/;
export const BG_PAGE_LEGACY = "bgPage";
export const HISTORY_LIMIT = 16;
export const REPLACE_DEBOUNCE_MS = 300;
export const LEGACY_UNRESOLVABLE_COPY = "This old link can't be opened at that position.";
export const LEGACY_GO_TO_START_ACTION = "Ir al inicio";

const SORTS: readonly CatalogSort[] = ["manual", "rating", "name", "bpm"];
const STATES: readonly CatalogState[] = ["ACTIVE", "TRASH"];

export interface CatalogNavigationState {
  filters: CatalogQueryFilters;
  sort: CatalogSort;
  order: CatalogOrder;
  anchor: string | null;
}

export type LegacyPageRequest =
  | { kind: "none" }
  | { kind: "offset"; offset: number; canonical: string }
  | { kind: "invalid"; reason: "LEGACY_OFFSET_INVALID" | "INPUT_INVALID"; action: "first-page" };

// Parser legacy conservado (webLibraryNavigation.ts:16): Number(primer parámetro), entero >= 0, resto → 0; admite 0xF0 y 1e9.
export function parseLegacyBgPage(search: string): LegacyPageRequest {
  const params = new URLSearchParams(search);
  const raw = params.get(BG_PAGE_LEGACY);
  if (raw === null) return { kind: "none" };
  if (params.has(BG_ANCHOR) || params.has(BG_Q) || params.has(BG_INCLUDE) || params.has(BG_EXCLUDE)) return { kind: "invalid", reason: "INPUT_INVALID", action: "first-page" };
  const n = Number(raw || 0);
  if (!Number.isInteger(n) || n < 0) return { kind: "offset", offset: 0, canonical: "0" };
  if (!Number.isSafeInteger(n)) return { kind: "invalid", reason: "LEGACY_OFFSET_INVALID", action: "first-page" };
  return { kind: "offset", offset: n, canonical: String(n) };
}

/** Ancla guardada en `history.state` por `createHistoryWriter` (null si no hay). */
export function anchorOfHistoryState(state: unknown): string | null {
  const a = state && typeof state === "object" ? (state as { anchor?: unknown }).anchor : null;
  return typeof a === "string" && a ? a : null;
}

export function readNavigationState(search: string, historyState: unknown = null): CatalogNavigationState {
  const p = new URLSearchParams(search);
  const sortRaw = p.get(BG_SORT);
  const stateRaw = p.get(BG_STATE);
  const modeRaw = p.get(BG_MODE);
  const folderRaw = p.get(BG_FOLDER);
  return {
    filters: {
      state: STATES.includes(stateRaw as CatalogState) ? (stateRaw as CatalogState) : DEFAULT_FILTERS.state,
      q: p.get(BG_Q) ?? "",
      includeTags: p.getAll(BG_INCLUDE),
      excludeTags: p.getAll(BG_EXCLUDE),
      includeMode: modeRaw === "all" ? "all" : ("any" as CatalogIncludeMode),
      ...(folderRaw && FOLDER_ID.test(folderRaw) ? { folder: folderRaw } : {}),
    },
    sort: SORTS.includes(sortRaw as CatalogSort) ? (sortRaw as CatalogSort) : "rating",
    order: p.get(BG_ORDER) === "desc" ? "desc" : "asc",
    anchor: p.get(BG_ANCHOR) ?? anchorOfHistoryState(historyState),
  };
}

export function buildGalleryUrl(href: string, state: CatalogNavigationState): string {
  const url = new URL(href);
  url.pathname = "/gallery";
  const keep = new URLSearchParams();
  for (const [k, v] of url.searchParams) if (![BG_ANCHOR, BG_SORT, BG_ORDER, BG_Q, BG_INCLUDE, BG_EXCLUDE, BG_MODE, BG_STATE, BG_FOLDER, BG_PAGE_LEGACY].includes(k)) keep.append(k, v);
  if (state.sort !== "rating") keep.set(BG_SORT, state.sort);
  if (state.order === "desc") keep.set(BG_ORDER, state.order);
  if (state.filters.state !== "ACTIVE") keep.set(BG_STATE, state.filters.state);
  if (state.filters.q) keep.set(BG_Q, state.filters.q);
  for (const t of state.filters.includeTags) keep.append(BG_INCLUDE, t);
  for (const t of state.filters.excludeTags) keep.append(BG_EXCLUDE, t);
  if (state.filters.includeMode !== "any") keep.set(BG_MODE, state.filters.includeMode);
  if (state.filters.folder) keep.set(BG_FOLDER, state.filters.folder);
  url.search = keep.toString() ? `?${keep.toString()}` : "";
  return url.toString();
}

export interface HistoryLike {
  replaceState(data: unknown, unused: string, url?: string | null): void;
  pushState(data: unknown, unused: string, url?: string | null): void;
}
export interface HistoryWriterOptions {
  history?: HistoryLike;
  currentHref?: () => string;
  debounceMs?: number;
  setTimeoutImpl?: (fn: () => void, ms: number) => number;
  clearTimeoutImpl?: (id: number) => void;
}
// Escritor de historial acotado: replaceState con debounce para anclas que se estabilizan; pushState para cambios deliberados.
export function createHistoryWriter(options: HistoryWriterOptions = {}) {
  const history = options.history ?? (typeof window !== "undefined" ? window.history : null);
  const currentHref = options.currentHref ?? (() => (typeof window !== "undefined" ? window.location.href : "https://beatgaler.invalid/gallery"));
  const debounceMs = options.debounceMs ?? REPLACE_DEBOUNCE_MS;
  const setT = options.setTimeoutImpl ?? ((fn, ms) => (typeof window !== "undefined" ? window.setTimeout(fn, ms) : (setTimeout(fn, ms) as unknown as number)));
  const clearT = options.clearTimeoutImpl ?? ((id) => (typeof window !== "undefined" ? window.clearTimeout(id) : clearTimeout(id as unknown as NodeJS.Timeout)));
  const entries: string[] = [];
  let lastAnchor: string | null | undefined; // undefined = aún no escrito (la primera escritura también limpia un bgAnchor antiguo de la URL)
  let pending: number | null = null;
  let replaceCount = 0; let pushCount = 0;
  const remember = (url: string) => { entries.push(url); while (entries.length > HISTORY_LIMIT) entries.shift(); };
  return {
    // Ancla estabilizada: reemplaza la entrada actual (la URL solo lleva filtros/orden; el ancla va en history.state), sin crear historial por bloque.
    replaceAnchor(state: CatalogNavigationState): void {
      if (pending !== null) clearT(pending);
      pending = setT(() => {
        pending = null;
        const url = buildGalleryUrl(currentHref(), state);
        if (url === currentHref() && state.anchor === lastAnchor) return;
        history?.replaceState({ catalog: true, anchor: state.anchor }, "", url);
        lastAnchor = state.anchor;
        replaceCount++;
      }, debounceMs);
    },
    // Cambio deliberado de query/detalle: una entrada nueva.
    pushQuery(state: CatalogNavigationState): void {
      if (pending !== null) { clearT(pending); pending = null; }
      const url = buildGalleryUrl(currentHref(), { ...state, anchor: null });
      history?.pushState({ catalog: true, anchor: null }, "", url);
      lastAnchor = null;
      remember(url);
      pushCount++;
    },
    cancelPending(): void { if (pending !== null) { clearT(pending); pending = null; } },
    entries: () => entries.slice(),
    counters: () => ({ replaceCount, pushCount, pendingReplace: pending !== null }),
  };
}
