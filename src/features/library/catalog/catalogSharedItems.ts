// Ola 6 · mixed Gallery (owner's decision, 19-dic-2026): the beats friends share with me through an ACTIVE Cowork grant come in
// GET /beats MIXED with mine, each with `owner` and `grant` (cloud-server/catalog/cowork-gallery.js; api-manifest v22). A shared item's
// `id` is the OWNER's beatId and can equal one of mine, so here, where the page arrives, a shared item takes its key in this Gallery:
// `sharedItemKey(owner, beatId)`. Every place that keys by id (virtual rows, selection, caches, the playback queue) then keeps mine and
// theirs apart without knowing about Cowork; the owner's beatId stays in `ownerBeatId`. Mine never change: with Cowork off nothing here runs.
// What a shared item reaches always goes through its grant (/cowork/:grantId/…, /shared/:owner/…/access with grantId): never the
// owner's caches, my library's routes or my query sets (those are only mine, and answer 404/400 for a key they don't know).
import type { CatalogApi, CatalogBeatDto, CatalogPage } from "./catalogApi";
import type { CatalogCoworkApi, CoworkTarget } from "./catalogCoworkApi";
import type { CatalogMediaClient, MediaGrant, MediaLease } from "./catalogMediaClient";
import { abortError } from "../../../lib/async";

const PREFIX = "shared~";
/** The key of a shared beat in my Gallery. Never a beatId of mine (they never carry `~`). */
export const sharedItemKey = (ownerId: string, beatId: string) => `${PREFIX}${ownerId}~${beatId}`;
export const isSharedKey = (id: string | null | undefined): id is string => typeof id === "string" && id.startsWith(PREFIX);

/** Everything a shared beat's actions need: whose it is, the owner's beatId and the grant (with the OWNER's era/epoch). */
export interface SharedBeatRef { key: string; ownerId: string; beatId: string; handle: string; displayName: string; grantId: string; grantVersion: string; era: string; epoch: string; version: string; playbackFileId: string | null; artwork: { fileId: string; revision: string } | null }
const coworkTargetOf = (ref: SharedBeatRef): CoworkTarget => ({ grantId: ref.grantId, grantVersion: ref.grantVersion, ownerId: ref.ownerId, era: ref.era, epoch: ref.epoch });

/** A shared item as this Gallery keeps it: its key as `id` and MY stars on it (the server sends my personal rating, never the owner's;
 *  an older server sent null: none). Mine pass as they are. */
export function normalizeMixedItem(item: CatalogBeatDto): CatalogBeatDto {
  if (!item.owner || !item.grant || item.ownerBeatId !== undefined) return item;
  return { ...item, id: sharedItemKey(item.owner.userId, item.id), ownerBeatId: item.id, rating: item.rating ?? 0, shared: false, copy: null };
}
function sharedRefOf(item: CatalogBeatDto): SharedBeatRef | null {
  if (!item.owner || !item.grant || item.ownerBeatId === undefined) return null;
  return { key: item.id, ownerId: item.owner.userId, beatId: item.ownerBeatId, handle: item.owner.handle, displayName: item.owner.displayName || item.owner.handle,
    grantId: item.grant.grantId, grantVersion: item.grant.grantVersion, era: item.grant.era, epoch: item.grant.epoch, version: item.version,
    playbackFileId: item.playback?.fileId ?? null, artwork: item.artwork };
}

const REFS_MAX = 4096;
const ARTWORK_MAX = 160;
const ARTWORK_PARALLEL = 3;
const gone = () => Object.assign(new Error("This shared beat isn't available anymore."), { code: "SHARED_GONE" });

/** One per account (createCatalogServices, only with Cowork): the refs of the shared items seen, and the reads that go through their grant. */
export function createSharedItems({ cowork, media }: { cowork: CatalogCoworkApi; media: Pick<CatalogMediaClient, "acquireGranted" | "grantedFile"> }) {
  const refs = new Map<string, SharedBeatRef>();
  const remember = (item: CatalogBeatDto) => {
    const ref = sharedRefOf(item); if (!ref) return;
    refs.delete(ref.key); refs.set(ref.key, ref);
    if (refs.size > REFS_MAX) refs.delete(refs.keys().next().value as string);
  };
  const life = new AbortController(); // teardown stops every read of this account
  const grantOf = (ref: SharedBeatRef, slotKey: string): MediaGrant => (signal) => cowork.fileAccess(coworkTargetOf(ref), ref.beatId, slotKey, signal);
  const refOf = (key: string) => { const ref = refs.get(key); if (!ref) throw gone(); return ref; };

  // Covers: in memory only (never the owner's persistent cache), a few at a time, one read per cover however many cards wait for it.
  const covers = new Map<string, string>();
  /** A cover used again is the newest: past the limit goes the one not used for the longest time. */
  const kept = (cacheKey: string) => {
    const url = covers.get(cacheKey);
    if (url !== undefined) { covers.delete(cacheKey); covers.set(cacheKey, url); }
    return url;
  };
  const loading = new Map<string, Promise<string>>();
  let running = 0; const queue: Array<() => void> = [];
  const turn = () => new Promise<void>((resolve) => { if (running < ARTWORK_PARALLEL) { running++; resolve(); } else queue.push(() => { running++; resolve(); }); });
  const done = () => { running--; queue.shift()?.(); };
  async function readCover(grant: MediaGrant, cacheKey: string): Promise<string> {
    await turn();
    try {
      const { blob } = await media.grantedFile(grant, life.signal);
      const url = URL.createObjectURL(blob);
      covers.set(cacheKey, url);
      while (covers.size > ARTWORK_MAX) { const [k, v] = covers.entries().next().value as [string, string]; covers.delete(k); URL.revokeObjectURL(v); }
      return url;
    } finally { done(); loading.delete(cacheKey); }
  }

  return {
    /** The list as the Gallery reads it: shared items with their key; their refs remembered for what they reach later. */
    wrapApi(api: CatalogApi): CatalogApi {
      const listBeats: CatalogApi["listBeats"] = async (req, signal) => {
        const page: CatalogPage = await api.listBeats(req, signal);
        if (!page.items.some((item) => item.owner)) return page;
        const items = page.items.map(normalizeMixedItem);
        for (const item of items) remember(item);
        return { ...page, items };
      };
      return { ...api, listBeats };
    },
    remember,
    ref: (key: string) => refs.get(key) ?? null,
    /** The cover of a shared card (the key is the card's id). */
    async loadArtwork(ref: { fileId: string; revision: string }, key: string, { signal }: { signal?: AbortSignal } = {}): Promise<string> {
      const shared = refOf(key);
      const cacheKey = `${shared.ownerId}|${ref.fileId}|${ref.revision}`;
      const hit = kept(cacheKey); if (hit) return hit;
      if (signal?.aborted) throw abortError();
      let job = loading.get(cacheKey);
      if (!job) { job = readCover(grantOf(shared, "ARTWORK"), cacheKey); loading.set(cacheKey, job); }
      return job;
    },
    /** A cover on a shared folder's card (one of its first beats), through the folder's grant; the same cache as the cards'. */
    async loadFolderCover(folder: { ownerId: string; grantId: string }, beatId: string, ref: { fileId: string; revision: string }): Promise<string> {
      const cacheKey = `${folder.ownerId}|${ref.fileId}|${ref.revision}`;
      const hit = kept(cacheKey); if (hit) return hit;
      let job = loading.get(cacheKey);
      if (!job) { job = readCover((signal) => cowork.fileAccess(folder, beatId, "ARTWORK", signal), cacheKey); loading.set(cacheKey, job); }
      return job;
    },
    /** Audio for the Playbar, through the grant. */
    acquire: async (key: string): Promise<MediaLease> => media.acquireGranted(grantOf(refOf(key), "MASTER"), life.signal),
    playbackFile(key: string): { fileId: string; version: string } | null {
      const ref = refOf(key);
      return ref.playbackFileId ? { fileId: ref.playbackFileId, version: ref.version } : null;
    },
    /** Every current file of the beat (collaborators get them all): MASTER, WAV, PROJECT, stems; the cover goes inside the MP3. */
    async files(key: string, signal: AbortSignal = life.signal) {
      const ref = refOf(key);
      const read = await cowork.getBeat(ref.grantId, ref.beatId, signal);
      const fileOf = (slotKey: string) => media.grantedFile(grantOf(ref, slotKey), signal);
      return { ref, slots: read.beat.slots, fileOf };
    },
    teardown() {
      life.abort();
      for (const url of covers.values()) URL.revokeObjectURL(url);
      covers.clear(); loading.clear(); refs.clear(); queue.length = 0;
    },
  };
}
export type SharedItems = ReturnType<typeof createSharedItems>;
