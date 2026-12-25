// Client of the owner's sharing routes of /catalog/v1 (Quick Packs and single-beat links). Only metadata: the shared
// files are read by the visitor's page, never through here. Write policy as the other catalog clients: session CSRF,
// era/epoch of the context, Idempotency-Key on every command and If-Match on a change to a pack or link that exists.
import { createCatalogHttp, type CatalogHttpOptions, type LibraryEra } from "../library/catalog/catalogHttp";

export type PackExpiry = "7d" | "30d" | "never";
/** A Quick Pack sends several beats: it is made with 2 or more and never goes below 2 (the server says PACK_TOO_SMALL). One beat goes by
 *  its own link (Copy link). */
export const PACK_BEATS_MIN = 2;
/** A cover candidate with its current cover's reference (null: the beat has none), as folders send them. */
interface PackCover { beatId: string; artwork: { fileId: string; revision: string } | null }
export interface PackSummary { packId: string; title: string; state: "ON" | "OFF"; createdAt?: string; expiresAt: string | null; plays: number; downloads: number; saves: number; beatCount: number; coverBeatIds: string[];
  /** Sent by servers from 2026-12-19 on; an older one sends only `coverBeatIds`. */ covers?: PackCover[]; path: string; version: string }
interface PackBeat { beatId: string; position: number; name: string; bpm: string; key: string; color: string | null; color2: string | null; hasArtwork: boolean; artwork?: PackCover["artwork"] }
export interface Pack extends Omit<PackSummary, "state"> { state: "ON" | "OFF" | "EXPIRED"; createdAt: string; beats: PackBeat[] }
export interface ShareLink { linkId: string; beatId: string; state: "ON" | "OFF"; path: string; version: string }
export interface Shares { packs: PackSummary[]; links: ShareLink[]; sharedBeatIds: string[]; limits: { maxPacks: number; maxPackBeats: number; livePacks: number } }
/** Where the beats of a new pack come from: the ids themselves, or the server selection (Select All) as it is right now. */
export type PackSource = { beatIds: string[] } | { selection: { selectionId: string; selectionVersion: string } };
export interface NewPack { title: string; source: PackSource; expires: PackExpiry }
/** Every command carries its key; a retry of the same command repeats the same key. */
interface Command { idempotencyKey: string }
interface Change extends Command { expectedVersion: string }

export function createSharesApi(options: CatalogHttpOptions & { headers: () => LibraryEra }) {
  const http = createCatalogHttp(options, 20_000);
  const request = <T>(method: "GET" | "POST" | "PATCH", path: string, { body, idempotencyKey, expectedVersion, signal }: {
    body?: unknown; idempotencyKey?: string; expectedVersion?: string; signal?: AbortSignal;
  } = {}) => http.json<T>(method, `/catalog/v1${path}`, { body, signal, library: options.headers,
    headers: { "Idempotency-Key": idempotencyKey, "If-Match": expectedVersion && `"${expectedVersion}"` } }).then((reply) => reply.body);
  const pack = (id: string) => `/packs/${encodeURIComponent(id)}`;
  return Object.freeze({
    sendToFriend: (body: import("../social/send/sendToFriend").SendBody, idempotencyKey: string) =>
      request<{ recipients: number; replay: boolean }>("POST", "/inbox/send", { body, idempotencyKey }),
    getShares: (signal?: AbortSignal) => request<Shares>("GET", "/shares", { signal }),
    createPack: ({ title, source, expires, idempotencyKey }: NewPack & Command) =>
      request<{ pack: Pack; replay: boolean }>("POST", "/packs", { body: { title, ...source, expires }, idempotencyKey }),
    getPack: (packId: string, signal?: AbortSignal) => request<Pack>("GET", pack(packId), { signal }),
    updatePack: (packId: string, patch: { title?: string; linkOn?: boolean }, change: Change) =>
      request<{ pack: Pack }>("PATCH", pack(packId), { body: patch, ...change }),
    addPackBeats: (packId: string, add: string[], change: Change) => request<{ pack: Pack }>("POST", `${pack(packId)}/beats`, { body: { add }, ...change }),
    removePackBeats: (packId: string, remove: string[], change: Change) => request<{ pack: Pack }>("POST", `${pack(packId)}/beats/remove`, { body: { remove }, ...change }),
    deletePack: (packId: string, change: Change) => request<{ packId: string; deleted: true }>("POST", `${pack(packId)}/delete`, { body: {}, ...change }),
    /** Creates the beat's only link, or turns it on if it was off. */
    linkForBeat: (beatId: string, { idempotencyKey }: Command) =>
      request<{ link: ShareLink; created: boolean }>("POST", `/beats/${encodeURIComponent(beatId)}/link`, { body: {}, idempotencyKey }),
  });
}
export type SharesApi = ReturnType<typeof createSharesApi>;

/** The address the owner copies: the server gives the path; the page it opens is on this same site. */
export const shareUrl = (path: string) => `${window.location.origin}${path}`;
