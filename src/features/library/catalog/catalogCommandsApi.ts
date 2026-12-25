// T13 — Cliente tipado de los comandos /catalog/v1 (CONTRATO C5/C6; T07 `delivered`; r4 §4/§6; api-manifest v5).
// Solo metadata y estado por HTTP: PATCH, trash/restore por lote ≤50, conjuntos de consulta, selección server-side (token/count/
// flags, CAS por selectionVersion), operaciones bulk/rename (crear, consultar) y detalle SQL de un beat.
// Nunca carga INDEX ni toca Telegram; las credenciales son la sesión Cloud existente. Errores estables como CatalogApiError.
import { CatalogApiError, type CatalogBeatDto, type CatalogSort, type CatalogState } from "./catalogApi";
import { validateBeatName } from "../../../lib/metadataValidation";
import { catalogHttpError, createCatalogHttp, readCatalogJson } from "./catalogHttp";
import type { PlaybackApi } from "./catalogPlaybackSession";

/** Valida el nombre ANTES de cualquier petición: se rechaza con un mensaje claro, nunca se recorta. El servidor repite la regla. */
export function assertBeatNameWithinLimit(name: unknown): void {
  if (typeof name !== "string") return;
  const r = validateBeatName(name);
  if (!r.valid) throw new CatalogApiError(400, "INPUT_INVALID", r.reason, { reason: "NAME_TOO_LONG", field: "name" });
}

export interface CatalogWriteHeaders { era: string; epoch: string }
export interface CatalogBeatFile {
  fileId: string; role: string; revision: string; filename: string | null; mime: string | null; sizeBytes: string; status: string;
  verified: boolean; slot: string | null; partCount: number; current: boolean;
}
export interface CatalogBeatDetail extends CatalogBeatDto {
  manualRank: string | null;
  /** Ola 4: the folder the beat is in (a beat lives in one), where the server has folders. */
  folder?: { folderId: string; name: string } | null;
  trash: { trashId: string; trashedAt: string; purgeAfter: string } | null;
  updatedAt: string;
  etag: string;
  authorityEra: string;
  epoch: string;
  revision: string;
  generationId: string;
}
export type CatalogMetadataPatch = Partial<{
  name: string; bpm: string; key: string; tags: string[]; rating: number; color: string | null; color2: string | null;
  crop: { x: number; y: number; w: number; h: number; unit: "ratio" } | null;
  /** Solo PATCH individual: `null` desvincula la portada (el archivo de Telegram no se toca). */
  artwork: null;
}>;
/** Lo que un lote cambia en todos sus beats. Los tags van aparte: en lote se añaden o se quitan, el servidor nunca reemplaza el conjunto. */
export type CatalogBulkPatch = Omit<CatalogMetadataPatch, "name" | "tags" | "artwork">;
export type CatalogBulkTagsOp = { op: "add" | "remove"; tags: string[] };
export type CatalogBeatSharing = { privacy: NonNullable<CatalogBeatDto["visibility"]> };
export interface CatalogPatchResult {
  profile?: { handle: string; created: true }; noop: boolean; beat: CatalogBeatDto | null; revision: string; eventSeq?: string;
  operationId: string; replay: boolean;
}
export interface CatalogVersionedItem { beatId: string; expectedVersion: string }
/** The shared beat to save: whose it is and, when it was opened from a link or a pack, that door's token; Ola 6: from a Cowork grant, its id. */
export interface CatalogCopyTarget { ownerId: string; beatId: string; doorToken?: string | null; grantId?: string | null }
export interface CatalogSavedCopy { beatId: string; copy: { sourceOwnerId: string; sourceBeatId: string; savedAt: string }; slots: string[]; replay: boolean }
/** Presets de metadatos del Publisher: un documento por biblioteca; `version` es la condición para guardar. */
export interface CatalogPublisherPresets { presets: Record<string, { title: string; description: string; tags: string }>; version: string }
/** Permisos de publicación del Publisher: cuándo se mandó a publicar cada beat, y el uso frente a los límites del plan (24 horas y 30 días). */
export interface CatalogPublishPermits { published: Record<string, string>; used: { day: number; month: number }; limits: { day: number; month: number } }
export interface CatalogBatchResult { items: Array<{ beatId: string; version: string }>; revision: string; operationId: string; replay: boolean }
export interface CatalogQuerySet {
  setId: string; status: "BUILDING" | "READY" | "STALE" | "FAILED" | "CANCELLED" | "RELEASED"; scope: string; baseRevision: string;
  memberCount: number; checkpointSeq: number; predicateHash: string; errorCode: string | null; created?: boolean;
}
export interface CatalogQuerySetQuery {
  state?: CatalogState; q?: string; includeTags?: string[]; excludeTags?: string[]; includeMode?: "any" | "all"; sort?: CatalogSort;
  /** Ola 4 */ folder?: string; loose?: "true";
}
export type CatalogSelectionStatus = "ACTIVE" | "FROZEN" | "CONFLICT" | "RELEASED";
export interface CatalogSelection {
  selectionId: string; setId: string; sort: CatalogSort; defaultSelected: boolean; selectionVersion: string; status: CatalogSelectionStatus;
  count: number; baseRevision: string; currentRevision?: string; stale?: boolean; flags?: Record<string, boolean>; replay?: boolean;
  created?: boolean;
}
export type CatalogSelectionOp =
  | { kind: "INCLUDE_IDS" | "EXCLUDE_IDS"; beatIds: string[] }
  | { kind: "INCLUDE_RANGE" | "EXCLUDE_RANGE"; fromBeatId: string; toBeatId: string }
  | { kind: "CLEAR" };
export type CatalogBulkKind = "BULK_PATCH" | "BULK_TRASH" | "BULK_RESTORE" | "TAG_RENAME";
export type CatalogBulkStatus = "QUEUED" | "RUNNING" | "CANCELLING" | "COMPLETED" | "PARTIAL" | "CONFLICT" | "CANCELLED" | "FAILED" | "BLOCKED";
export interface CatalogBulkProgress { total: number; confirmed: number; notExecuted: number; cancelled: number; conflictBatchSeq: string | number | null }
export interface CatalogBulkOperation {
  operationId: string; kind: CatalogBulkKind; status: CatalogBulkStatus; setId: string | null; selectionId: string | null;
  selectionVersion: string | null; expectedRevision: string | null; committedRevision: string | null; progress: CatalogBulkProgress;
  createdAt: string; updatedAt: string; completedAt: string | null; created?: boolean; replay?: boolean; batches?: unknown[];
  details?: unknown[];
}
export interface CatalogRenamePreview {
  from: string; to: string; countActive: number; countTrash: number; mergesInto: boolean; revision: string; epoch: string;
  authorityEra: string;
}
export type CatalogPurgeStatus = "ENUMERATING" | "DELETING" | "PURGED" | "PARTIAL" | "BLOCKED" | "CANCELLED";
export interface CatalogPurgeItem {
  beatId: string; status: "PENDING" | "ENUMERATED" | "DELETING" | "PURGED" | "BLOCKED"; blockReason: string | null; objectsTotal: number;
  objectsDeleted: number;
}
export interface CatalogPurgeOperation {
  operationId: string; purgeId: string; kind: "PURGE"; status: CatalogPurgeStatus; scope: "ALL_TRASH" | "ITEMS"; baseRevision: string;
  progress: { total: number; purged: number; blocked: number; pending: number; objects: Record<string, number> };
  /** E81: limpieza física en Telegram, en segundo plano (no afecta a la biblioteca). */
  cleanup?: { deleted: number; kept: number; rejected: number; uncertain: number; pending: number };
  items: CatalogPurgeItem[]; lastError: string | null; durable: true; created?: boolean; replay?: boolean;
}

export interface CatalogCommandsOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: () => string;
  token?: () => string | null;
  csrf?: () => string | null;
  headers: () => CatalogWriteHeaders;
  timeoutMs?: number;
}

export const BATCH_MAX = 50;

export function createCatalogCommandsApi(options: CatalogCommandsOptions) {
  const http = createCatalogHttp(options, 20_000);

  // Política: toda escritura lleva CSRF, era/época del contexto y Content-Type; idempotencia e If-Match cuando el comando los aporta.
  async function request<T>(
    method: "GET" | "POST" | "PATCH" | "PUT", path: string,
    { body, signal, idempotencyKey, ifMatch }: { body?: unknown; signal?: AbortSignal; idempotencyKey?: string; ifMatch?: string | null } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (method !== "GET") {
      const c = http.csrf();
      if (c) headers["X-BeatGaler-CSRF"] = c;
      const h = options.headers();
      headers["X-Catalog-Era"] = h.era; headers["X-Catalog-Epoch"] = h.epoch;
      headers["Content-Type"] = "application/json";
    }
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    if (ifMatch) headers["If-Match"] = ifMatch;
    const response = await http.send(method, path, { headers, body, signal });
    const payload = await readCatalogJson(response);
    if (!response.ok) throw catalogHttpError(response, payload);
    return payload as T;
  }
  const enc = encodeURIComponent;

  return Object.freeze({
    /** Archivos visibles del beat (MASTER, WAV, PROJECT…): base de «Download». */
    listBeatFiles: async (beatId: string, signal?: AbortSignal) =>
      (await request<{ items: CatalogBeatFile[] }>("GET", `/catalog/v1/beats/${enc(beatId)}/files`, { signal })).items,
    getPublisherPresets: async (signal?: AbortSignal) => request<CatalogPublisherPresets>("GET", "/catalog/v1/publisher/presets", { signal }),
    /** Sustituye el documento entero si `expectedVersion` sigue vigente; si otro dispositivo guardó antes, 409 VERSION_CONFLICT. */
    putPublisherPresets: async (presets: CatalogPublisherPresets["presets"], expectedVersion: string, signal?: AbortSignal) =>
      request<CatalogPublisherPresets>("PUT", "/catalog/v1/publisher/presets", { body: { presets, expectedVersion }, signal }),
    getPublishPermits: async (signal?: AbortSignal) => request<CatalogPublishPermits>("GET", "/catalog/v1/publisher/permits", { signal }),
    /** Un permiso por beat, todos o ninguno; si el plan no da más, 409 PUBLISH_LIMIT. */
    grantPublishPermits: async (beatIds: string[], signal?: AbortSignal) =>
      request<CatalogPublishPermits>("POST", "/catalog/v1/publisher/permits", { body: { beatIds }, signal }),
    /** Ola 5: saves a copy of a beat someone shared with download allowed. `doorToken`: the link or pack it was opened from; `grantId`: the Cowork grant. */
    saveCopy: async ({ ownerId, beatId, doorToken, grantId }: CatalogCopyTarget, idempotencyKey: string, signal?: AbortSignal) =>
      request<CatalogSavedCopy>("POST", "/catalog/v1/copies", {
        body: { ownerId, beatId, ...(grantId ? { grantId } : doorToken ? { doorToken } : {}) }, idempotencyKey, signal,
      }),
    getBeat: async (beatId: string, signal?: AbortSignal) => request<CatalogBeatDetail>("GET", `/catalog/v1/beats/${enc(beatId)}`, { signal }),
    patchBeat: async (beatId: string, { ifMatch = null, idempotencyKey, ...body }: {
      expectedVersion: string; patch?: CatalogMetadataPatch; sharing?: CatalogBeatSharing; idempotencyKey: string; ifMatch?: string | null;
    }, signal?: AbortSignal) => {
      assertBeatNameWithinLimit(body.patch?.name);
      return request<CatalogPatchResult>("PATCH", `/catalog/v1/beats/${enc(beatId)}`, { body, idempotencyKey, ifMatch, signal });
    },
    trashBeats: async (items: CatalogVersionedItem[], idempotencyKey: string, signal?: AbortSignal) => {
      if (items.length > BATCH_MAX) throw new CatalogApiError(413, "PAYLOAD_TOO_LARGE", `trash batch exceeds ${BATCH_MAX} items`, { max: BATCH_MAX });
      return request<CatalogBatchResult>("POST", "/catalog/v1/beats/trash", { body: { items }, idempotencyKey, signal });
    },
    restoreBeats: async (items: CatalogVersionedItem[], idempotencyKey: string, signal?: AbortSignal) => {
      if (items.length > BATCH_MAX) throw new CatalogApiError(413, "PAYLOAD_TOO_LARGE", `restore batch exceeds ${BATCH_MAX} items`, { max: BATCH_MAX });
      return request<CatalogBatchResult>("POST", "/catalog/v1/beats/restore", { body: { items }, idempotencyKey, signal });
    },
    createQuerySet: async (query: CatalogQuerySetQuery, consumer: Record<string, unknown> = {}, signal?: AbortSignal) =>
      request<CatalogQuerySet>("POST", "/catalog/v1/query-sets", { body: { query, consumer }, signal }),
    getQuerySet: async (setId: string, signal?: AbortSignal) =>
      request<CatalogQuerySet>("GET", `/catalog/v1/query-sets/${enc(setId)}`, { signal }),
    createSelection: async (body: { setId: string; sort: CatalogSort; defaultSelected: boolean; consumerId: string }, signal?: AbortSignal) =>
      request<CatalogSelection>("POST", "/catalog/v1/selections", { body, signal }),
    getSelection: async (selectionId: string, beatIds: string[] = [], signal?: AbortSignal) => {
      const p = new URLSearchParams(); for (const id of beatIds) p.append("beatId", id);
      const s = p.toString();
      return request<CatalogSelection>("GET", `/catalog/v1/selections/${enc(selectionId)}${s ? `?${s}` : ""}`, { signal });
    },
    applySelectionOp: async (selectionId: string, { idempotencyKey, ...body }: {
      selectionVersion: string; op: CatalogSelectionOp; idempotencyKey: string;
    }, signal?: AbortSignal) =>
      request<CatalogSelection>("POST", `/catalog/v1/selections/${enc(selectionId)}/ops`, { body, idempotencyKey, signal }),
    releaseSelection: async (selectionId: string, signal?: AbortSignal) =>
      request<CatalogSelection>("POST", `/catalog/v1/selections/${enc(selectionId)}/release`, { body: {}, signal }),
    createBulkOperation: async ({ idempotencyKey, ...body }: {
      kind: Exclude<CatalogBulkKind, "TAG_RENAME">; selectionId: string; selectionVersion: string;
      patch?: CatalogBulkPatch; tagsOp?: CatalogBulkTagsOp; sharing?: CatalogBeatSharing; idempotencyKey: string;
    }, signal?: AbortSignal) =>
      request<CatalogBulkOperation>("POST", "/catalog/v1/operations", { body, idempotencyKey, signal }),
    getOperation: async (operationId: string, detailsAfter: string | null = null, signal?: AbortSignal) =>
      request<CatalogBulkOperation>("GET", `/catalog/v1/operations/${enc(operationId)}${detailsAfter ? `?detailsAfter=${enc(detailsAfter)}` : ""}`,
        { signal }),
    /** T15: purge durable (C9). 202 = intención aceptada; el estado se observa en GET /operations/:id; nunca es un éxito inmediato. */
    requestPurge: async ({ beatIds = null, idempotencyKey }: { beatIds?: string[] | null; idempotencyKey: string }, signal?: AbortSignal) =>
      request<CatalogPurgeOperation>("POST", "/catalog/v1/operations", {
        body: { kind: "PURGE", ...(beatIds ? { beatIds } : { scope: "ALL_TRASH" }) }, idempotencyKey, signal,
      }),
    getPurge: async (operationId: string, signal?: AbortSignal) =>
      request<CatalogPurgeOperation>("GET", `/catalog/v1/operations/${enc(operationId)}`, { signal }),
    renamePreview: async (from: string, to: string, signal?: AbortSignal) =>
      request<CatalogRenamePreview>("POST", "/catalog/v1/tags/rename/preview", { body: { from, to }, signal }),
    renameTag: async (from: string, to: string, idempotencyKey: string, signal?: AbortSignal) =>
      request<CatalogBulkOperation>("POST", "/catalog/v1/tags/rename", { body: { from, to }, idempotencyKey, signal }),
    // Comandos musicales del servidor (T14): rondas Shuffle y vecinos de orden, con el mismo transporte que el resto de comandos
    // (timeout, CatalogNetworkError, 401 → UNAUTHENTICATED). La idempotencia de next/consume viaja en el CUERPO (contrato de routes.js).
    startRound: async (input: Parameters<PlaybackApi["startRound"]>[0]) =>
      request<Awaited<ReturnType<PlaybackApi["startRound"]>>>("POST", "/catalog/v1/playback/rounds", { body: input }),
    nextInRound: async (input: Parameters<PlaybackApi["nextInRound"]>[0]) =>
      request<Awaited<ReturnType<PlaybackApi["nextInRound"]>>>("POST", `/catalog/v1/playback/rounds/${enc(input.roundId)}/next`, { body: input }),
    consumeInRound: async (input: Parameters<PlaybackApi["consumeInRound"]>[0]) =>
      request<Awaited<ReturnType<PlaybackApi["consumeInRound"]>>>("POST", `/catalog/v1/playback/rounds/${enc(input.roundId)}/consume`, { body: input }),
    releaseRound: async (roundId: string) => request<unknown>("POST", `/catalog/v1/playback/rounds/${enc(roundId)}/release`, { body: {} }),
    neighbor: async (input: Parameters<PlaybackApi["neighbor"]>[0]) => {
      const p = new URLSearchParams({ direction: input.direction, sort: input.sort });
      if (input.order === "desc") p.set("order", "desc");
      if (input.beatId) p.set("beatId", input.beatId);
      return request<Awaited<ReturnType<PlaybackApi["neighbor"]>>>("GET", `/catalog/v1/query-sets/${enc(input.setId)}/neighbor?${p}`);
    },
  });
}
export type CatalogCommandsApi = ReturnType<typeof createCatalogCommandsApi>;

/** Normalización visual de tags (trim+lower, versionada en Web; r4 §6). No cambia el filtro exacto de la Gallery. */
export const normalizeTagKey = (tag: string): string => tag.trim().toLowerCase();
