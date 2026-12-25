// Ola 4 · W2: client of the owner's folders (/catalog/v1/folders, DISENO-OLA4 §2.4 and §2.8). A beat lives in one folder:
// adding it to a folder takes it out of the one it was in. A folder's visibility is the visibility of all its beats.
// Write policy as the other catalog clients: session CSRF, era/epoch of the context and an Idempotency-Key on every
// command; a change to the folder itself (name, visibility, delete) also carries its version in If-Match (`W/"f-<v>"`).
// What is inside a folder is read by the Gallery's own list (GET /beats?folder=…), never through here.
import { createCatalogHttp, type CatalogHttpOptions, type LibraryEra } from "./catalogHttp";
import type { CatalogFileRef } from "./catalogApi";

export type FolderVisibility = "PRIVATE" | "PUBLIC";
/** `covers`: its first beats (at most 3), for the pile. */
export interface CatalogFolder { folderId: string; name: string; visibility: FolderVisibility; version: string; beatCount: number; covers: { beatId: string; artwork: CatalogFileRef | null }[]; createdAt: string }
/** Every command carries its key; a retry of the same command repeats the same key. */
interface Command { idempotencyKey: string }
interface Change extends Command { expectedVersion: string }

export function createCatalogFoldersApi(options: CatalogHttpOptions & { headers: () => LibraryEra }) {
  const http = createCatalogHttp(options, 20_000);
  const request = <T>(method: "GET" | "POST" | "PATCH", path: string, { body, idempotencyKey, expectedVersion, signal }: {
    body?: unknown; idempotencyKey?: string; expectedVersion?: string; signal?: AbortSignal;
  } = {}) => http.json<T>(method, `/catalog/v1/folders${path}`, { body, signal, library: options.headers,
    headers: { "Idempotency-Key": idempotencyKey, "If-Match": expectedVersion && `W/"f-${expectedVersion}"` } }).then((reply) => reply.body);
  const one = (folderId: string) => `/${encodeURIComponent(folderId)}`;
  return Object.freeze({
    list: (signal?: AbortSignal) => request<{ items: CatalogFolder[]; nextCursor: string | null }>("GET", "", { signal }),
    /** A new folder, already holding `beatIds`. */
    create: ({ name, beatIds, idempotencyKey }: { name: string; beatIds: string[] } & Command) =>
      request<{ folder: CatalogFolder; replay: boolean }>("POST", "", { body: { name, beatIds }, idempotencyKey }),
    update: (folderId: string, patch: { name?: string; visibility?: FolderVisibility }, change: Change) =>
      request<{ folder: CatalogFolder }>("PATCH", one(folderId), { body: patch, ...change }),
    /** The folder goes; its beats stay in the library. */
    remove: (folderId: string, change: Change) => request<{ deleted: true }>("POST", `${one(folderId)}/delete`, { body: {}, ...change }),
    addItems: (folderId: string, beatIds: string[], command: Command) =>
      request<{ folder: CatalogFolder; added: number }>("POST", `${one(folderId)}/items`, { body: { beatIds }, ...command }),
    removeItems: (folderId: string, beatIds: string[], command: Command) =>
      request<{ folder: CatalogFolder; removed: number }>("POST", `${one(folderId)}/items/remove`, { body: { beatIds }, ...command }),
  });
}
export type CatalogFoldersApi = ReturnType<typeof createCatalogFoldersApi>;

/** The most beats one command takes (FOLDER_BATCH_MAX). */
export const FOLDER_BATCH_MAX = 500;
