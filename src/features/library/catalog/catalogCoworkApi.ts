// Ola 6 · W1 — client of Cowork, collaborating directly on a friend's original (/catalog/v1/cowork; ADR-0009, api-manifest v24).
// Surface for the UI slices:
//  - list(side, {cursor, limit, grantId})       → grants I gave ("mine") or got ("received"), pending ones included.
//  - invite(friendId, scope) / inviteLink(scope) → the owner invites a friend, or gets the one open link ("/collab#<token>") of a folder
//    (owner's decision 19-dic-2026: only folders; the server refuses a beat with 400 SCOPE_FOLDER_ONLY).
//  - sharedFolders()                            → the folders friends share with me, to draw next to mine (GET /cowork/folders).
//  - previewLink(token) / acceptLink(preview, token) → what a link opens, then accept it (the two become friends).
//  - accept / decline / leave / revoke / cancel(grant) → answer or close a grant; `grant` is a list item (its id, version, era, epoch).
//  - listBeats(grantId) / getBeat(grantId, beatId) → the owner's beats under a grant, with what an edit needs (coworkTarget(read)).
//  - patchBeat(target, beatId, …) / fileAccess(target, beatId, slotKey) → edit the owner's beat; read one of its files.
//  - rateBeat(target, beatId, rating)           → my own stars on it (owner's decision, 19-dic-2026: everyone rates for themselves; the
//    owner's rating never changes and the owner never sees mine). The reads give mine back as `myRating`.
//  - history(target)                            → the beat's version history through the grant (list, get, fileAccess, restore): I see,
//    download and restore earlier versions (owner's decision, 2026-12-19: who edits also restores; the owner's rating stays as it is).
//  Files of the owner's beat: createCatalogTransfer({…, target}) runs the same REPLACE on the grant (give createCatalogMutations its own
//  account key, e.g. `${account}:cowork:${grantId}`, so its pending operations never mix with the owner's); media.acquireGranted/grantedFile
//  read with `(signal) => fileAccess(target, beatId, slotKey, signal)`; saveCopy({ownerId, beatId, grantId}) keeps a copy.
// Who acts comes from the session and whose beat it is from the grant: every write names its library explicitly. Owner's commands
// (invite, link) use the signed-in library's era/epoch; everything on a grant uses the era/epoch of the OWNER's library, which the
// list, the preview and the beat reads give. Writes carry session CSRF, an Idempotency-Key (a retry repeats the same key and gets the
// same answer) and If-Match "<version>" of what they change (the grant, or the beat). Any refusal on someone else's grant (closed,
// revoked, never there, the owner's plan) is the same 404: the UI leaves that view. A beat changed meanwhile is 409 VERSION_CONFLICT,
// never retried here.
import { catalogHttpError, createCatalogHttp, readCatalogJson, type CatalogHttpOptions } from "./catalogHttp";
import { assertBeatNameWithinLimit, type CatalogMetadataPatch, type CatalogWriteHeaders } from "./catalogCommandsApi";
import type { MediaAccessWire } from "./catalogMediaClient";
import type { HistoryDetail, HistoryPage, HistoryRestoreResult } from "./catalogHistoryApi";

export type CoworkSide = "mine" | "received";
export type CoworkState = "PENDING" | "ACTIVE" | "CLOSED";
/** A grant on a beat or on a folder (all it holds now and later). `guestId` null: an invite link nobody accepted yet. `targetId`: always on the
 *  owner's side ("mine"); on the guest's, only once active. */
export interface CoworkGrant { grantId: string; state: "PENDING" | "ACTIVE"; version: string; ownerId: string; guestId: string | null; era: string; epoch: string; target: "BEAT" | "FOLDER"; name: string | null; targetId: string | null }
/** A grant to answer or close, as the list gives it. */
export type CoworkGrantRef = Pick<CoworkGrant, "grantId" | "version" | "era" | "epoch">;
export interface CoworkGrantResult { grantId: string; state: CoworkState; version: string; replay: boolean }
/** `path` null on a repeat once the link was accepted, cancelled or expired: there is nothing to copy any more. */
export interface CoworkInviteLink extends CoworkGrantResult { expiresAt: string; path: string | null }
/** `grantId` only once it is the caller's own active grant. `owner`: the owner's card (public handle or username). */
export interface CoworkLinkPreview { state: "PENDING" | "ACTIVE"; target: "BEAT" | "FOLDER"; name: string; ownerId: string; owner?: { userId: string; handle: string; displayName: string } | null; era: string; epoch: string; expiresAt: string; grantId: string | null;
  /** The signed-in viewer and the owner are friends already (accepting doesn't make them friends). Absent from older servers. */ alreadyFriends?: boolean }
/** What a collaborator may change on the owner's beat: everything but the rating (theirs is personal: rateBeat). */
export type CoworkPatch = Omit<CatalogMetadataPatch, "rating">;
/** `myRating`: MY stars on it (0 none; never the owner's). Absent from older servers. */
export interface CoworkBeat { beatId: string; version: string; etag: string; metadata: Omit<CoworkPatch, "artwork">; myRating?: number; slots: Array<{ slotKey: string; role: string; filename: string | null }> }
/** The grant and the owner's library a read was made in: what every edit on it must name. */
export interface CoworkGrantHead { grantId: string; grantVersion: string; ownerId: string; era: string; epoch: string }
export interface CoworkBeatsPage extends CoworkGrantHead { items: CoworkBeat[]; next: string | null }
export interface CoworkBeatRead extends CoworkGrantHead { beat: CoworkBeat }
/** The explicit target of a write on someone else's beat. The editor, the transfer (REPLACE) and the media client take it as is. */
export type CoworkTarget = CoworkGrantHead;
export interface CoworkPatchResult { beatId: string; version: string; revision: string; noop: boolean; replay: boolean }

/** The target of edits from a read of the grant's beats (list or detail). */
export const coworkTarget = ({ grantId, grantVersion, ownerId, era, epoch }: CoworkGrantHead): CoworkTarget => ({ grantId, grantVersion, ownerId, era, epoch });

/** What a grant covers: a folder with everything it holds now and later (only folders are shared; older beat grants are still read). */
export type CoworkScope = { folderId: string };
/** The owner's public card. `avatar`: their profile picture, once the server serves one (none does yet); ownerAvatar draws the initial. */
interface CoworkOwnerCard { userId: string; handle: string; displayName: string; avatar?: string | null }
/** A folder shared with me, as its card next to mine shows it: its first covers (read through the grant) and its owner. */
export interface SharedFolder extends CoworkGrantHead { folderId: string; name: string; beatCount: number; covers: Array<{ beatId: string; artwork: { fileId: string; revision: string } | null }>; owner: CoworkOwnerCard }
interface Write { era: string; epoch: string; idempotencyKey: string; ifMatch?: string }

export function createCatalogCoworkApi(options: CatalogHttpOptions & { headers: () => CatalogWriteHeaders }) {
  const http = createCatalogHttp(options, 20_000);
  async function request<T>(method: "GET" | "POST" | "PATCH", path: string, { body, write, signal, headers: extra }: { body?: unknown; write?: Write; signal?: AbortSignal; headers?: Record<string, string> } = {}): Promise<T> {
    const headers: Record<string, string> = { ...extra };
    if (method !== "GET") {
      const csrf = http.csrf();
      if (csrf) headers["X-BeatGaler-CSRF"] = csrf;
      headers["Content-Type"] = "application/json";
    }
    if (write) {
      headers["X-Catalog-Era"] = write.era; headers["X-Catalog-Epoch"] = write.epoch;
      headers["Idempotency-Key"] = write.idempotencyKey;
      if (write.ifMatch) headers["If-Match"] = write.ifMatch;
    }
    const response = await http.send(method, `/catalog/v1${path}`, { headers, body, signal });
    const payload = await readCatalogJson(response);
    if (!response.ok) throw catalogHttpError(response, payload);
    return payload as T;
  }
  const enc = encodeURIComponent;
  const own = (idempotencyKey: string): Write => ({ ...options.headers(), idempotencyKey });
  const query = (entries: Record<string, string | number | null | undefined>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(entries)) if (v !== null && v !== undefined) p.set(k, String(v));
    return p.toString();
  };
  const transition = (op: "accept" | "decline" | "leave" | "revoke" | "cancel") => (grant: CoworkGrantRef, idempotencyKey: string, signal?: AbortSignal) =>
    request<CoworkGrantResult>("POST", `/cowork/${enc(grant.grantId)}/${op}`, { body: {}, write: { era: grant.era, epoch: grant.epoch, idempotencyKey, ifMatch: `"${grant.version}"` }, signal });

  return Object.freeze({
    list: (side: CoworkSide, { cursor = null, limit, grantId = null }: { cursor?: string | null; limit?: number; grantId?: string | null } = {}, signal?: AbortSignal) =>
      request<{ items: CoworkGrant[]; next: string | null }>("GET", `/cowork?${query({ side, cursor, limit, grantId })}`, { signal }),
    /** The folders shared with me (active grants), next to mine in the Gallery. */
    sharedFolders: (signal?: AbortSignal) => request<{ items: SharedFolder[] }>("GET", "/cowork/folders", { signal }),
    /** The owner invites a friend to a folder; it expires in seven days. 409 NOT_FRIENDS or COWORK_EXISTS. */
    invite: (friendId: string, scope: CoworkScope, idempotencyKey: string, signal?: AbortSignal) =>
      request<CoworkGrantResult>("POST", "/cowork/invites", { body: { friendId, ...scope }, write: own(idempotencyKey), signal }),
    /** The one open invite link of a target, for one person; asking again gives the same link. */
    inviteLink: (scope: CoworkScope, idempotencyKey: string, signal?: AbortSignal) =>
      request<CoworkInviteLink>("POST", "/cowork/links", { body: scope, write: own(idempotencyKey), signal }),
    /** The token travels only in the body. 404: unknown, used, expired, cancelled, one's own or blocked, all alike. */
    previewLink: (token: string, signal?: AbortSignal) => request<CoworkLinkPreview>("POST", "/cowork/links/preview", { body: { token }, signal }),
    acceptLink: (preview: Pick<CoworkLinkPreview, "era" | "epoch">, token: string, idempotencyKey: string, signal?: AbortSignal) =>
      request<CoworkGrantResult>("POST", "/cowork/links/accept", { body: { token }, write: { era: preview.era, epoch: preview.epoch, idempotencyKey }, signal }),
    /** The guest's answers and exit. */
    accept: transition("accept"), decline: transition("decline"), leave: transition("leave"),
    /** The owner's: revoke an active grant, cancel a pending one or an open link. */
    revoke: transition("revoke"), cancel: transition("cancel"),
    listBeats: (grantId: string, { cursor = null, limit }: { cursor?: string | null; limit?: number } = {}, signal?: AbortSignal) => {
      const q = query({ cursor, limit });
      return request<CoworkBeatsPage>("GET", `/cowork/${enc(grantId)}/beats${q ? `?${q}` : ""}`, { signal });
    },
    getBeat: (grantId: string, beatId: string, signal?: AbortSignal) => request<CoworkBeatRead>("GET", `/cowork/${enc(grantId)}/beats/${enc(beatId)}`, { signal }),
    /** `expectedVersion`: the beat version that was read (its ETag). `artwork: null` removes the cover; the rating is not theirs. */
    patchBeat: (target: CoworkTarget, beatId: string, { expectedVersion, patch, idempotencyKey }: { expectedVersion: string; patch: CoworkPatch; idempotencyKey: string }, signal?: AbortSignal) => {
      assertBeatNameWithinLimit(patch.name);
      return request<CoworkPatchResult>("PATCH", `/cowork/${enc(target.grantId)}/beats/${enc(beatId)}`, { body: { grantVersion: target.grantVersion, patch },
        write: { era: target.era, epoch: target.epoch, idempotencyKey, ifMatch: `"${expectedVersion}"` }, signal });
    },
    /** My own stars on the owner's beat (0 clears them). Setting the same value again gives the same answer. */
    rateBeat: (target: Pick<CoworkTarget, "grantId">, beatId: string, rating: number, signal?: AbortSignal) =>
      request<{ beatId: string; ownerId: string; rating: number }>("PATCH", `/cowork/${enc(target.grantId)}/beats/${enc(beatId)}/rating`, { body: { rating }, signal }),
    /** The beat's version history through the grant, as BeatHistory reads it. `restore` is an order on the grant like patchBeat: the
     *  owner's era/epoch, the grant's version, If-Match of the beat's current version and a key repeated on a retry. */
    history: (target: Pick<CoworkTarget, "grantId" | "grantVersion" | "era" | "epoch">) => {
      const of = (beatId: string, historyId?: string) => `/cowork/${enc(target.grantId)}/beats/${enc(beatId)}/history${historyId ? `/${enc(historyId)}` : ""}`;
      const epoch = { "X-Catalog-Epoch": target.epoch };
      return Object.freeze({
        list: (beatId: string, { cursor = null, limit }: { cursor?: string | null; limit?: number } = {}, signal?: AbortSignal) => {
          const q = query({ cursor, limit });
          return request<HistoryPage>("GET", `${of(beatId)}${q ? `?${q}` : ""}`, { signal, headers: epoch });
        },
        get: (beatId: string, historyId: string, signal?: AbortSignal) => request<HistoryDetail>("GET", of(beatId, historyId), { signal, headers: epoch }),
        fileAccess: (beatId: string, historyId: string, slotKey: string, signal?: AbortSignal) =>
          request<MediaAccessWire>("POST", `${of(beatId, historyId)}/files/${enc(slotKey)}/access`, { body: {}, signal, headers: epoch }),
        restore: (beatId: string, historyId: string, { currentVersion, idempotencyKey, keepCurrentName = false }: { currentVersion: string; idempotencyKey: string; keepCurrentName?: boolean }, signal?: AbortSignal) =>
          request<HistoryRestoreResult>("POST", `${of(beatId, historyId)}/restore`, { body: { grantVersion: target.grantVersion, ...(keepCurrentName && { keepCurrentName: true }) },
            write: { era: target.era, epoch: target.epoch, idempotencyKey, ifMatch: `"${currentVersion}"` }, signal }),
      });
    },
    /** A read grant for one current file of the owner's beat (any slot), checked again on every call. */
    fileAccess: (target: Pick<CoworkTarget, "ownerId" | "grantId">, beatId: string, slotKey: string, signal?: AbortSignal) =>
      request<MediaAccessWire>("POST", `/shared/${enc(target.ownerId)}/beats/${enc(beatId)}/files/${enc(slotKey)}/access`, { body: { grantId: target.grantId }, signal }),
  });
}
export type CatalogCoworkApi = ReturnType<typeof createCatalogCoworkApi>;
