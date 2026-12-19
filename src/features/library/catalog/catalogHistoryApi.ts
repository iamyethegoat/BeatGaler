// Ola 6 · W1 — client of a beat's version history (/catalog/v1/beats/:id/history; ADR-0009, api-manifest v21). Only the owner, on
// their own library: the session picks it. Surface for the UI slices:
//  - list(beatId, {cursor, limit})            → {currentVersion, currentActor, items, next}: newest first; versions may skip numbers.
//  - get(beatId, historyId)                   → one earlier state: its metadata and the files it had.
//  - fileAccess(beatId, historyId, slotKey)   → a read grant for one file of that state (give it to media.acquireGranted/grantedFile).
//  - restore(beatId, historyId, {currentVersion, idempotencyKey, keepCurrentName?}) → the beat's new version. 409 NAME_TAKEN: ask
//    again with keepCurrentName; 409 VERSION_CONFLICT: someone changed it, read it again (never retried here).
// Write policy as the other catalog clients: session CSRF, era/epoch of the library, Idempotency-Key (a retry repeats the same key)
// and If-Match "<current version>". Reads carry the epoch so a stale library answers 409 CATALOG_EPOCH_STALE instead of old data.
import { catalogHttpError, createCatalogHttp, readCatalogJson, type CatalogHttpOptions } from "./catalogHttp";
import type { CatalogMetadataPatch, CatalogWriteHeaders } from "./catalogCommandsApi";
import type { MediaAccessWire } from "./catalogMediaClient";

/** What the NEXT edit changed, going from this state to the one after it (cloud-server/catalog/history.js `change`): metadata fields
 *  and file positions (MASTER, ARTWORK, PROJECT, FILES:0…). So the newest entry's `changed` describes the current version, and an
 *  earlier state is described by its older neighbour's (BeatHistory). On a restore result: what the restore changed. */
export interface HistoryChanged { fields: string[]; slots: string[] }
/** `actor`: who made that state, or null when that account is gone. */
interface HistoryEntry { historyId: string; version: string; actor: string | null; archivedAt: string; changed: HistoryChanged }
/** `currentActor`: who made the current version, null when unknown (never edited since history began, or that account is gone). */
export interface HistoryPage { currentVersion: string; currentActor?: string | null; items: HistoryEntry[]; next: string | null }
export interface HistoryFile { slotKey: string; role: string; filename: string | null }
export interface HistoryDetail extends HistoryEntry { metadata: Omit<CatalogMetadataPatch, "artwork">; files: HistoryFile[] }
export interface HistoryRestoreResult { beatId: string; version: string; revision: string; changed: HistoryChanged; replay: boolean }

export function createCatalogHistoryApi(options: CatalogHttpOptions & { headers: () => CatalogWriteHeaders }) {
  const http = createCatalogHttp(options, 20_000);
  async function request<T>(method: "GET" | "POST", path: string, { body, idempotencyKey, ifMatch, signal }: { body?: unknown; idempotencyKey?: string; ifMatch?: string; signal?: AbortSignal } = {}): Promise<T> {
    const { era, epoch } = options.headers();
    const headers: Record<string, string> = { "X-Catalog-Epoch": epoch };
    if (method !== "GET") {
      const csrf = http.csrf();
      if (csrf) headers["X-BeatGaler-CSRF"] = csrf;
      headers["X-Catalog-Era"] = era;
      headers["Content-Type"] = "application/json";
    }
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    if (ifMatch) headers["If-Match"] = ifMatch;
    const response = await http.send(method, path, { headers, body, signal });
    const payload = await readCatalogJson(response);
    if (!response.ok) throw catalogHttpError(response, payload);
    return payload as T;
  }
  const of = (beatId: string, historyId?: string) => `/catalog/v1/beats/${encodeURIComponent(beatId)}/history${historyId ? `/${encodeURIComponent(historyId)}` : ""}`;
  return Object.freeze({
    list: (beatId: string, { cursor = null, limit }: { cursor?: string | null; limit?: number } = {}, signal?: AbortSignal) => {
      const p = new URLSearchParams();
      if (cursor) p.set("cursor", cursor);
      if (limit !== undefined) p.set("limit", String(limit));
      const q = p.toString();
      return request<HistoryPage>("GET", `${of(beatId)}${q ? `?${q}` : ""}`, { signal });
    },
    get: (beatId: string, historyId: string, signal?: AbortSignal) => request<HistoryDetail>("GET", of(beatId, historyId), { signal }),
    fileAccess: (beatId: string, historyId: string, slotKey: string, signal?: AbortSignal) =>
      request<MediaAccessWire>("POST", `${of(beatId, historyId)}/files/${encodeURIComponent(slotKey)}/access`, { body: {}, signal }),
    restore: (beatId: string, historyId: string, { currentVersion, idempotencyKey, keepCurrentName = false }: { currentVersion: string; idempotencyKey: string; keepCurrentName?: boolean }, signal?: AbortSignal) =>
      request<HistoryRestoreResult>("POST", `${of(beatId, historyId)}/restore`, { body: keepCurrentName ? { keepCurrentName: true } : {}, idempotencyKey, ifMatch: `"${currentVersion}"`, signal }),
  });
}
export type CatalogHistoryApi = ReturnType<typeof createCatalogHistoryApi>;
