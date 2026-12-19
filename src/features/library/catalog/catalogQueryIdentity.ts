// Identidades de consulta del catálogo Web. Cada variante es deliberada y NO equivale a las demás; no se unifican sin decisión (X50).
import type { CatalogOrder, CatalogQueryFilters, CatalogSort } from "./catalogApi";

/** Normalizada (q recortada y en minúsculas, tags sin duplicados y ordenados por bytes, con sort y, si es "desc", order): equivale al hash del servidor; clave del store y de la caché de primer bloque. */
export function filtersKey(f: CatalogQueryFilters, sort: CatalogSort, order: CatalogOrder = "asc"): string {
  const byBytes = (a: string, b: string) => (new TextEncoder().encode(a).join(",") < new TextEncoder().encode(b).join(",") ? -1 : 1);
  return JSON.stringify({ state: f.state, q: f.q.trim().toLowerCase(), includeMode: f.includeMode, include: [...new Set(f.includeTags)].sort(byBytes), exclude: [...new Set(f.excludeTags)].sort(byBytes), sort, ...(order === "desc" ? { order } : {}), ...folderScope(f), ...(f.shared ? { shared: f.shared } : {}), ...(f.shared && f.grant ? { grant: f.grant } : {}) });
}

/** Ola 4: the folder part of a query, present only when asked: a query without it keeps the key it always had. */
const folderScope = (f: CatalogQueryFilters): { folder?: string; loose?: true } => (f.folder ? { folder: f.folder } : f.loose ? { loose: true } : {});

/** Ola 4: what the Gallery shows where the server has folders (`folders`): an open folder shows its beats; without a search or a
 *  tag, the beats outside every folder (the folders are the piles before them); a search or a tag looks in the whole library.
 *  Without folders on the server the query never carries either. */
export function withFolderScope(f: CatalogQueryFilters, folders: boolean): CatalogQueryFilters {
  const { folder, loose: _loose, grant, ...base } = f;
  // Ola 6: the shared beats are in none of my folders; the server takes `shared` only without folder and loose, and `grant` (an open
  // shared folder) only with `shared`. The plain Gallery (loose) never mixes them: they live in their shared folder.
  const rest = base.shared && grant ? { ...base, grant } : base;
  if (!folders || rest.shared) return rest;
  if (folder) return { ...rest, folder };
  return rest.state === "ACTIVE" && !rest.q.trim() && rest.includeTags.length === 0 && rest.excludeTags.length === 0 ? { ...rest, loose: true } : rest;
}

/** The query of a result set (selection, playback) as the server reads it: the list's own parameters, so `loose` travels as text. */
export function querySetQueryOf(f: CatalogQueryFilters, sort: CatalogSort) {
  return { state: f.state, q: f.q, includeTags: [...f.includeTags], excludeTags: [...f.excludeTags], includeMode: f.includeMode, sort,
    ...(f.folder ? { folder: f.folder } : f.loose ? { loose: "true" as const } : {}) };
}

/** Conjunto de reproducción: JSON crudo de [filters, sort, revision]; distingue mayúsculas, orden/duplicados de tags y revisión, porque el servidor construye un conjunto por entrada literal.
 *  La dirección (order) no entra: el conjunto es el mismo en ambos sentidos; solo cambia cómo se recorre. */
export function playbackSetKey(q: { filters: CatalogQueryFilters; sort: CatalogSort; revision: string }): string {
  return JSON.stringify([q.filters, q.sort, q.revision]);
}

/** Disparador de reproducción: filtros crudos (con includeMode) sin sort ni revisión, que el efecto observa por separado. */
export function playbackFiltersKey({ q, includeTags, excludeTags, state, includeMode, folder, loose, shared, grant }: CatalogQueryFilters): string {
  return `${q}|${includeTags.join(",")}|${excludeTags.join(",")}|${state}|${includeMode}${folder ? `|${folder}` : loose ? "|loose" : ""}${shared ? "|shared" : ""}${shared && grant ? `|${grant}` : ""}`;
}

/** Comparación de filtros de la sesión de reproducción: JSON crudo de los filtros (orden de claves incluido), sin sort ni revisión. */
export function playbackFiltersIdentity(f: CatalogQueryFilters): string {
  return JSON.stringify(f);
}
