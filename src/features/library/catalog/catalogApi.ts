// T08 — Cliente tipado de /catalog/v1 (CONTRATO C5, NATIVO r2.1 §3.3, api-manifest.json v2 `delivered`).
// Solo metadata por HTTP: nunca construye WebGalerCloudTransport ni toca Telegram/INDEX. Las credenciales son la sesión
// Cloud existente (bearer + cookie). Errores estables como CatalogApiError{status, code, detail}; nunca "lista vacía" ante error.
import { CatalogApiError, catalogHttpError, createCatalogHttp, readCatalogJson } from "./catalogHttp";

export type CatalogSort = "manual" | "rating" | "name" | "bpm";
/** Direction of a sort: "asc" is each sort's own order (Stars: best first); "desc" is its exact mirror. */
export type CatalogOrder = "asc" | "desc";
export type CatalogState = "ACTIVE" | "TRASH";
export type CatalogIncludeMode = "any" | "all";

export interface CatalogContext {
  authority: "POSTGRES";
  user_id: string;
  vault_id: string;
  authority_era: string;
  authority_epoch: string;
  revision: string;
  generation_id: string;
  generation_origin: string | null;
  migration_state: string;
  counts: { active: number; trash: number; purging: number; pending: number };
  restore_hold: boolean;
  cleanup_enabled: boolean;
  capabilities?: Record<string, boolean>;
  limits?: Record<string, number>;
}

export interface CatalogFileRef { fileId: string; revision: string }
export interface CatalogBeatDto {
  id: string;
  version: string;
  state: CatalogState | "PURGING";
  name: string;
  bpm: string;
  key: string;
  tags: string[];
  rating: number;
  color: string | null;
  color2: string | null;
  artwork: CatalogFileRef | null;
  playback: CatalogFileRef | null;
  hasArtwork: boolean;
  hasWav: boolean;
  hasStems: boolean;
  hasProject: boolean;
  fileCount: number;
  visibility?: "PUBLIC" | "PRIVATE";
  shared?: boolean;
  /** Ola 5: a saved copy of someone else's beat. Only the detail says where it came from (`source: null`: the author's account is gone). */
  copy?: { savedAt: string; sourceBeatId?: string; source?: { userId: string; handle: string } | null } | null;
  /** Ola 6 · mixed Gallery (only with Cowork): whose beat it is (null: mine) and the grant an edit of it goes through. A shared item comes
   *  with `id` = its key in this Gallery (catalogSharedItems) and `ownerBeatId` = the owner's beatId. */
  owner?: CatalogOwnerCard | null;
  grant?: CatalogItemGrant | null;
  ownerBeatId?: string;
}
/** The owner's public card (never an e-mail; no profile picture is served yet: ownerAvatar draws the initial). */
interface CatalogOwnerCard { userId: string; handle: string; displayName: string }
/** What a collaborator's edit of a shared beat names: the grant, its version and the era/epoch of the OWNER's library. */
interface CatalogItemGrant { grantId: string; grantVersion: string; era: string; epoch: string }

export interface CatalogPage {
  items: CatalogBeatDto[];
  authorityEra: string;
  epoch: string;
  revision: string;
  generationId: string;
  sortProfile: string;
  searchProfile: string;
  totalLibrary: number;
  totalMatched: number | null;
  startOrdinal: number;
  nextCursor: string | null;
  previousCursor: string | null;
  resumeCursor: string;
  /** Ola 6: shared beats I can see (only with Cowork). */
  totalShared?: number;
}
export interface CatalogLegacyPage extends CatalogPage {
  resolution: "exact" | "last" | "empty";
  resolvedOffset: number;
  requestedOffset: number;
  anchorOrdinal: number;
}
export interface CatalogFacet { key: string; label: string; count: number; representativeBeatId: string }
export interface CatalogFacetsPage { items: CatalogFacet[]; startOrdinal: number; totalFacets: number; nextCursor: string | null; revision: string; /** Ola 6 (only with Cowork, scope ACTIVE). */ sharedFacet?: CatalogSharedFacet | null }
/** Ola 6: the fixed «Shared» tag of the tag bar: how many shared beats I see; its filter is `shared: "only"`. */
interface CatalogSharedFacet { key: "SHARED"; label: string; count: number; fixed: true }

export interface CatalogQueryFilters {
  state: CatalogState;
  q: string;
  includeTags: readonly string[];
  excludeTags: readonly string[];
  includeMode: CatalogIncludeMode;
  /** Ola 4: only the beats of this folder (`fo-…`). Absent unless the server has folders. */
  folder?: string;
  /** Ola 4: only the beats outside every folder (the Gallery without a search or a tag). Never with `folder`. */
  loose?: boolean;
  /** Ola 6: only the beats friends share with me (the fixed «Shared» tag). Never with `folder` or `loose` (withFolderScope). */
  shared?: "only";
  /** Ola 6: with `shared`, only the beats of this grant: the shared folder that is open. */
  grant?: string;
}
export interface CatalogListRequest extends Partial<CatalogQueryFilters> {
  /** Ola 4: only the public (or only the private) beats. */
  visibility?: "PUBLIC" | "PRIVATE";
  sort?: CatalogSort;
  order?: CatalogOrder;
  limit?: number;
  includeTotal?: boolean;
  cursor?: string | null;
  edge?: "last" | null;
}

// La clase vive en el núcleo HTTP (catalogHttp) y se reexporta aquí: es la misma clase para todos los clientes (instanceof estable).
export { CatalogApiError };
export const isCatalogApiError = (error: unknown): error is CatalogApiError => error instanceof CatalogApiError;

export type CatalogContextResolution =
  | { status: "ready"; context: CatalogContext; provisioned: boolean }
  | { status: "reset_required"; error: CatalogApiError }
  | { status: "quarantined"; error: CatalogApiError }
  | { status: "unavailable"; error: CatalogApiError }
  | { status: "unauthenticated"; error: CatalogApiError }
  | { status: "offline"; error: Error };

export interface CatalogApiOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: () => string;
  token?: () => string | null;
  csrf?: () => string | null;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 20_000;

function buildQuery(req: CatalogListRequest): string {
  const p = new URLSearchParams();
  if (req.state) p.set("state", req.state);
  if (req.sort) p.set("sort", req.sort);
  if (req.order === "desc") p.set("order", "desc");
  if (req.q) p.set("q", req.q);
  for (const t of req.includeTags ?? []) p.append("includeTag", t);
  for (const t of req.excludeTags ?? []) p.append("excludeTag", t);
  if (req.includeMode) p.set("includeMode", req.includeMode);
  if (req.folder) p.set("folder", req.folder);
  if (req.loose) p.set("loose", "true");
  if (req.visibility) p.set("visibility", req.visibility);
  if (req.shared) p.set("shared", req.shared);
  if (req.shared && req.grant) p.set("grant", req.grant);
  if (req.limit !== undefined) p.set("limit", String(req.limit));
  if (req.includeTotal) p.set("includeTotal", "true");
  if (req.cursor) p.set("cursor", req.cursor);
  if (req.edge) p.set("edge", req.edge);
  const s = p.toString();
  return s ? `?${s}` : "";
}

export function createCatalogApi(options: CatalogApiOptions = {}) {
  const http = createCatalogHttp(options, DEFAULT_TIMEOUT_MS);

  // Política: lecturas sin cabeceras de escritura; POST (provisión) con CSRF y Content-Type, sin era/época (aún no hay contexto).
  async function request<T>(method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const headers: Record<string, string> = {};
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
      const c = http.csrf();
      if (c) headers["X-BeatGaler-CSRF"] = c;
    }
    const response = await http.send(method, path, { headers, body, signal });
    const payload = await readCatalogJson(response);
    if (!response.ok) throw catalogHttpError(response, payload);
    return payload as T;
  }

  const api = {
    context: (signal?: AbortSignal) => request<CatalogContext>("GET", "/catalog/v1/context", undefined, signal),
    provision: (signal?: AbortSignal) => request<{ created: boolean; context: CatalogContext }>("POST", "/catalog/v1/library/provision", {}, signal),
    listBeats: (req: CatalogListRequest, signal?: AbortSignal) => request<CatalogPage>("GET", `/catalog/v1/beats${buildQuery(req)}`, undefined, signal),
    legacyNavigation: (offset: number, sort: CatalogSort, signal?: AbortSignal) => {
      if (!Number.isSafeInteger(offset) || offset < 0) throw new CatalogApiError(400, "LEGACY_OFFSET_INVALID", "legacy offset must be a safe non-negative integer", { action: "first-page" });
      return request<CatalogLegacyPage>("GET", `/catalog/v1/navigation/legacy?offset=${offset}&sort=${sort}&limit=240`, undefined, signal);
    },
    facets: (params: { scope?: CatalogState; q?: string; limit?: number; cursor?: string | null } = {}, signal?: AbortSignal) => {
      const p = new URLSearchParams();
      if (params.scope) p.set("scope", params.scope);
      if (params.q) p.set("q", params.q);
      if (params.limit !== undefined) p.set("limit", String(params.limit));
      if (params.cursor) p.set("cursor", params.cursor);
      const s = p.toString();
      return request<CatalogFacetsPage>("GET", `/catalog/v1/facets${s ? `?${s}` : ""}`, undefined, signal);
    },
    // NATIVO r2.1 §3.3: el cliente aprovisiona solo tras un 404, una vez. Ningún otro estado se aprovisiona ni cae a LEGACY.
    async resolveContext(signal?: AbortSignal): Promise<CatalogContextResolution> {
      const classify = (error: unknown): CatalogContextResolution => {
        if (isCatalogApiError(error)) {
          if (error.status === 401) return { status: "unauthenticated", error };
          if (error.code === "LIBRARY_RESET_REQUIRED") return { status: "reset_required", error };
          if (error.code === "VAULT_QUARANTINED") return { status: "quarantined", error };
          return { status: "unavailable", error };
        }
        return { status: "offline", error: error instanceof Error ? error : new Error(String(error)) };
      };
      try {
        return { status: "ready", context: await api.context(signal), provisioned: false };
      } catch (error) {
        if (isCatalogApiError(error) && error.code === "LIBRARY_NOT_PROVISIONED") {
          try {
            const r = await api.provision(signal);
            return { status: "ready", context: r.context, provisioned: r.created };
          } catch (inner) { return classify(inner); }
        }
        return classify(error);
      }
    },
  };
  return api;
}
export type CatalogApi = ReturnType<typeof createCatalogApi>;

export { filtersKey } from "./catalogQueryIdentity";
export const DEFAULT_FILTERS: CatalogQueryFilters = Object.freeze({ state: "ACTIVE", q: "", includeTags: [], excludeTags: [], includeMode: "any" });
