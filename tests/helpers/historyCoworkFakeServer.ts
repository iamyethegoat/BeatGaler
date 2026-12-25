// Doubles of the history and Cowork routes of /catalog/v1, as the server answers them (routes-cowork.js, history-media.js,
// history.js, cowork.js, cowork-reads.js, cowork-edits.js, cowork-ratings.js; api-manifest v24). Every other path goes on to `inner`; the operations of a
// grant (/cowork/:grantId/operations…) are checked here (grant, owner's era/epoch, If-Match, grantVersion) and then answered by `inner`
// as the owner's own /operations (pass createCatalogFakeCommands().fetchImpl to run a whole REPLACE).
// Rules kept: writes need CSRF, era/epoch of the library they change (409 CATALOG_ERA_MISMATCH / CATALOG_EPOCH_STALE), an
// Idempotency-Key (the same key and request → the same answer with replay:true; another request → 409 IDEMPOTENCY_MISMATCH) and a strong
// If-Match "N" (absent → 428, stale → 409 VERSION_CONFLICT). Anything on a grant that is not the caller's, closed or pending is the same 404.
import type { HistoryChanged, HistoryFile } from "../../src/features/library/catalog/catalogHistoryApi";
import type { CoworkBeat, CoworkState } from "../../src/features/library/catalog/catalogCoworkApi";

type Json = Record<string, unknown>;
export interface FakeLibrary { era: string; epoch: string }
export interface FakeSnapshot { historyId: string; version: number; actor: string | null; archivedAt: string; changed: HistoryChanged; metadata: Json; files: HistoryFile[] }
/** One of the viewer's own beats, with its earlier states (newest first or not: they are sorted). */
export interface FakeOwnBeat { beatId: string; version: number; metadata: Json; files: HistoryFile[]; history: FakeSnapshot[]; /** Who made the current version. */ currentActor?: string | null }
/** `beatIds`: what the grant reaches (a beat grant: its beat; a folder grant: the folder's beats now). `token`: an invite link's. */
export interface FakeGrant { grantId: string; ownerId: string; guestId: string | null; state: CoworkState; version: number; target: "BEAT" | "FOLDER"; targetId: string; name: string; beatIds: string[]; token?: string }
/** `history`: its earlier states, read by the collaborator through the grant (owner's decision, 2026-12-19). `myRating`: the viewer's own
 *  stars on it (0094; never the owner's `metadata.rating`). */
export interface FakeOwnerBeat { ownerId: string; beatId: string; version: number; metadata: Json; slots: CoworkBeat["slots"]; history?: FakeSnapshot[]; currentActor?: string | null; myRating?: number }
type FakeAccess = (read: { kind: "history" | "cowork"; ownerId: string; beatId: string; slotKey: string; historyId?: string }) => unknown | Promise<unknown>;
type ServerCall = { method: string; path: string; query: string; headers: Record<string, string>; body: Json | undefined };

export const historyId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const grantId = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const refuse = (status: number, code: string, detail: Json = {}) => json(status, { error: code, code, detail });
const notFound = () => refuse(404, "NOT_FOUND");
const page = <T>(all: T[], cursor: string | null, limit: number, keyOf: (x: T) => string) => {
  const after = cursor ? JSON.parse(Buffer.from(cursor, "base64url").toString()).after as string : null;
  const rest = after === null ? all : all.slice(all.findIndex((x) => keyOf(x) === after) + 1);
  const items = rest.slice(0, limit);
  return { items, next: rest.length > limit ? Buffer.from(JSON.stringify({ after: keyOf(items.at(-1)!) })).toString("base64url") : null };
};
const defaultAccess: FakeAccess = (read) => ({ fileId: `f-${read.beatId}-${read.slotKey}`, beatId: read.beatId, slotKey: read.slotKey, cacheKey: JSON.stringify(read), encryption: null });

export function historyCoworkServer(inner: typeof fetch = async () => notFound(), { viewerId = "u-me", libraries = {} as Record<string, FakeLibrary>, beats = [] as FakeOwnBeat[], grants = [] as FakeGrant[],
  ownerBeats = [] as FakeOwnerBeat[], friends = [] as string[], takenNames = [] as string[], access = defaultAccess } = {}) {
  const calls: ServerCall[] = [];
  const state = { beats, grants, ownerBeats, friends, takenNames, revision: 100, nextGrant: grants.length + 1, nextHistory: 1000 };
  const done = new Map<string, { hash: string; result: Json }>();
  const library = (owner: string) => libraries[owner] ?? { era: `era-${owner}`, epoch: "1" };
  const metaOf = (m: Json) => Object.fromEntries(Object.entries(m).filter(([k]) => k !== "rating"));

  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://galer.test");
    const path = url.pathname.replace(/^.*?\/catalog\/v1/, "");
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) as Json : undefined;
    const shared = /^\/shared\/([^/]+)\/beats\/([^/]+)\/files\/([^/]+)\/access$/.exec(path);
    if (!/^\/(beats\/[^/]+\/history|cowork)(\/|$)/.test(path) && !(shared && body?.grantId)) return inner(input, init);
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    calls.push({ method, path, query: url.search, headers, body });
    if (method !== "GET" && !headers["x-beatgaler-csrf"]) return refuse(403, "CSRF_REQUIRED");
    const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return refuse(400, "INPUT_INVALID", { reason: "LIMIT" });
    const cursor = url.searchParams.get("cursor");

    // ---- the checks every write makes, in the server's order ----
    const inLibrary = (owner: string): Response | null => {
      const lib = library(owner);
      if (!headers["x-catalog-era"] || !headers["x-catalog-epoch"]) return refuse(428, "PRECONDITION_REQUIRED");
      if (headers["x-catalog-era"] !== lib.era) return refuse(409, "CATALOG_ERA_MISMATCH");
      return headers["x-catalog-epoch"] !== lib.epoch ? refuse(409, "CATALOG_EPOCH_STALE") : null;
    };
    const ifMatch = (current: number): Response | null => {
      const raw = headers["if-match"];
      if (!raw) return refuse(428, "PRECONDITION_REQUIRED");
      const v = /^"([1-9][0-9]*)"$/.exec(raw)?.[1];
      if (!v) return refuse(400, "INPUT_INVALID", { reason: "IF_MATCH_MISMATCH" });
      return Number(v) !== current ? refuse(409, "VERSION_CONFLICT", { current_version: String(current) }) : null;
    };
    type Effect = { result: Json; status?: number; etag?: number };
    const once = (owner: string, apply: () => Response | Effect): Response => {
      const refused = inLibrary(owner); if (refused) return refused;
      const key = headers["idempotency-key"]; if (!key) return refuse(428, "PRECONDITION_REQUIRED");
      const hash = JSON.stringify([method, path, body ?? null, headers["if-match"] ?? null]);
      const prior = done.get(`${viewerId}|${key}`);
      if (prior) return prior.hash === hash ? json(200, { ...prior.result, replay: true }) : refuse(409, "IDEMPOTENCY_MISMATCH");
      const effect = apply();
      if (effect instanceof Response) return effect;
      done.set(`${viewerId}|${key}`, { hash, result: effect.result });
      return json(effect.status ?? 200, { ...effect.result, replay: false }, effect.etag === undefined ? {} : { ETag: `"${effect.etag}"` });
    };
    // The owner sees the target of their own pending grants; a guest only once active.
    const dtoOfGrant = (g: FakeGrant) => ({ grantId: g.grantId, state: g.state, version: String(g.version), ownerId: g.ownerId, guestId: g.guestId, ...library(g.ownerId), target: g.target, name: g.name, targetId: g.state === "ACTIVE" || g.ownerId === viewerId ? g.targetId : null });
    const result = (g: FakeGrant) => ({ grantId: g.grantId, state: g.state, version: String(g.version) });

    // ---- history: only the viewer's own beats ----
    let m = /^\/beats\/([^/]+)\/history(?:\/([^/]+))?(\/.*)?$/.exec(path);
    if (m) {
      const beat = state.beats.find((b) => b.beatId === decodeURIComponent(m![1]));
      if (!beat) return notFound();
      if (method === "GET" && headers["x-catalog-epoch"] && headers["x-catalog-epoch"] !== library(viewerId).epoch) return refuse(409, "CATALOG_EPOCH_STALE");
      const snapshots = [...beat.history].sort((a, b) => b.version - a.version);
      const summary = ({ historyId, version, actor, archivedAt, changed }: FakeSnapshot) => ({ historyId, version: String(version), actor, archivedAt, changed });
      if (!m[2]) return method === "GET" ? json(200, { currentVersion: String(beat.version), currentActor: beat.currentActor ?? null, ...page(snapshots.map(summary), cursor, limit, (s) => s.historyId) }, { ETag: `"${beat.version}"` }) : notFound();
      const snap = snapshots.find((s) => s.historyId === decodeURIComponent(m![2]));
      if (!snap) return notFound();
      if (method === "GET" && !m[3]) return json(200, { ...summary(snap), metadata: snap.metadata, files: snap.files });
      const file = /^\/files\/([^/]+)\/access$/.exec(m[3] ?? "");
      if (method === "POST" && file) {
        const slotKey = decodeURIComponent(file[1]);
        return snap.files.some((f) => f.slotKey === slotKey) ? json(201, await access({ kind: "history", ownerId: viewerId, beatId: beat.beatId, slotKey, historyId: snap.historyId })) : notFound();
      }
      if (method !== "POST" || m[3] !== "/restore") return notFound();
      return once(viewerId, () => {
        const stale = ifMatch(beat.version); if (stale) return stale;
        const metadata: Json = { ...snap.metadata, ...(body?.keepCurrentName === true && { name: beat.metadata.name }) };
        if (body?.keepCurrentName !== true && metadata.name !== beat.metadata.name && state.takenNames.includes(String(metadata.name))) return refuse(409, "NAME_TAKEN");
        const fields = [...new Set([...Object.keys(metadata), ...Object.keys(beat.metadata)])].filter((k) => JSON.stringify(metadata[k]) !== JSON.stringify(beat.metadata[k])).sort();
        const slots = [...new Set([...snap.files, ...beat.files].map((f) => f.slotKey))].filter((k) => JSON.stringify(snap.files.find((f) => f.slotKey === k)) !== JSON.stringify(beat.files.find((f) => f.slotKey === k))).sort();
        beat.history.push({ historyId: historyId(state.nextHistory++), version: beat.version, actor: viewerId, archivedAt: "2026-12-19T00:00:00.000Z", changed: { fields, slots }, metadata: beat.metadata, files: beat.files });
        Object.assign(beat, { metadata, files: [...snap.files], version: beat.version + 1, currentActor: viewerId });
        return { result: { beatId: beat.beatId, version: String(beat.version), revision: String(++state.revision), changed: { fields, slots } }, etag: beat.version };
      });
    }

    // ---- Cowork: grants ----
    if (path === "/cowork" && method === "GET") {
      const side = url.searchParams.get("side");
      if (side !== "mine" && side !== "received") return refuse(400, "INPUT_INVALID", { reason: "COWORK_LIST" });
      const only = url.searchParams.get("grantId");
      const mine = state.grants.filter((g) => g.state !== "CLOSED" && (side === "mine" ? g.ownerId === viewerId : g.guestId === viewerId) && (!only || g.grantId === only));
      return json(200, page(mine.sort((a, b) => (a.grantId < b.grantId ? -1 : 1)).map(dtoOfGrant), cursor, limit, (g) => g.grantId));
    }
    // The folders shared with me (cowork-gallery.listSharedFolders): active folder grants, by name, with their first covers and the owner's card.
    if (path === "/cowork/folders" && method === "GET") {
      const card = (ownerId: string) => ({ userId: ownerId, handle: ownerId.replace(/^u-/, ""), displayName: ownerId.replace(/^u-/, "").replace(/^./, (c) => c.toUpperCase()) });
      const items = state.grants.filter((x) => x.state === "ACTIVE" && x.guestId === viewerId && x.target === "FOLDER").sort((a, b) => (a.name < b.name ? -1 : 1)).map((x) => ({
        grantId: x.grantId, grantVersion: String(x.version), ownerId: x.ownerId, ...library(x.ownerId), folderId: x.targetId, name: x.name, beatCount: x.beatIds.length,
        covers: x.beatIds.slice(0, 3).map((beatId) => ({ beatId, artwork: state.ownerBeats.find((b) => b.ownerId === x.ownerId && b.beatId === beatId)?.slots.some((s) => s.slotKey === "ARTWORK") ? { fileId: `art-${beatId}`, revision: "1" } : null })),
        owner: card(x.ownerId) }));
      return json(200, { items });
    }
    if ((path === "/cowork/invites" || path === "/cowork/links") && method === "POST") {
      const targetId = String(body?.beatId ?? body?.folderId ?? "");
      if (!targetId || (body?.beatId !== undefined) === (body?.folderId !== undefined)) return refuse(400, "INPUT_INVALID", { reason: "COWORK_TARGET" });
      if (body?.beatId !== undefined) return refuse(400, "INPUT_INVALID", { reason: "SCOPE_FOLDER_ONLY" }); // only folders are shared (19-dic-2026)
      const guestId = path === "/cowork/invites" ? String(body?.friendId) : null;
      return once(viewerId, () => {
        if (guestId !== null && !state.friends.includes(guestId)) return refuse(409, "NOT_FRIENDS");
        const open = state.grants.find((g) => g.ownerId === viewerId && g.targetId === targetId && g.guestId === guestId && g.state !== "CLOSED");
        if (open && guestId !== null) return refuse(409, "COWORK_EXISTS");
        const n = state.nextGrant++;
        const g: FakeGrant = open ?? { grantId: grantId(n), ownerId: viewerId, guestId, state: "PENDING", version: 1, target: body?.beatId ? "BEAT" : "FOLDER", targetId,
          name: String(state.beats.find((b) => b.beatId === targetId)?.metadata.name ?? "Folder"), beatIds: body?.beatId ? [targetId] : [], ...(guestId === null && { token: `tok-${n}` }) };
        if (!open) state.grants.push(g);
        return { result: guestId === null ? { ...result(g), expiresAt: "2026-12-26T00:00:00.000Z", path: `/collab#${g.token}` } : result(g), status: 201 };
      });
    }
    if (path === "/cowork/links/preview" || path === "/cowork/links/accept") {
      const g = state.grants.find((x) => x.token !== undefined && x.token === body?.token && x.ownerId !== viewerId
        && ((x.state === "PENDING" && x.guestId === null) || (x.state === "ACTIVE" && x.guestId === viewerId)));
      if (!g) return notFound();
      if (path.endsWith("/preview")) return json(200, { state: g.state, target: g.target, name: g.name, ownerId: g.ownerId, owner: { userId: g.ownerId, handle: g.ownerId.replace(/^u-/, ""), displayName: g.ownerId.replace(/^u-/, "") }, ...library(g.ownerId), expiresAt: "2026-12-26T00:00:00.000Z", grantId: g.state === "ACTIVE" ? g.grantId : null, alreadyFriends: state.friends.includes(g.ownerId) });
      return once(g.ownerId, () => {
        if (g.state === "PENDING") { Object.assign(g, { state: "ACTIVE", guestId: viewerId, version: g.version + 1 }); if (!state.friends.includes(g.ownerId)) state.friends.push(g.ownerId); }
        return { result: result(g) };
      });
    }
    m = /^\/cowork\/([^/]+)(?:\/(.*))?$/.exec(path);
    const g = state.grants.find((x) => x.grantId === (shared ? body?.grantId : m && decodeURIComponent(m[1])));
    const action = m?.[2] ?? "";
    const op = /^(accept|decline|leave|revoke|cancel)$/.exec(action)?.[1];
    if (op && method === "POST") {
      const owner = op === "revoke" || op === "cancel";
      if (!g || (owner ? g.ownerId !== viewerId : g.guestId !== viewerId)) return notFound();
      return once(g.ownerId, () => {
        const stale = ifMatch(g.version); if (stale) return stale;
        const allowed = g.state === "PENDING" ? ["accept", "decline", "cancel", "revoke"] : g.state === "ACTIVE" ? ["leave", "revoke"] : [];
        if (!allowed.includes(op)) return notFound();
        Object.assign(g, { state: op === "accept" ? "ACTIVE" : "CLOSED", version: g.version + 1 });
        return { result: result(g) };
      });
    }

    // ---- Cowork: the owner's beats under an active grant received by the viewer ----
    if (!g || g.state !== "ACTIVE" || g.guestId !== viewerId) return notFound();
    const head = { grantId: g.grantId, grantVersion: String(g.version), ownerId: g.ownerId, ...library(g.ownerId) };
    const reachable = state.ownerBeats.filter((b) => b.ownerId === g.ownerId && g.beatIds.includes(b.beatId)).sort((a, b) => (a.beatId < b.beatId ? -1 : 1));
    const dto = (b: FakeOwnerBeat) => ({ beatId: b.beatId, version: String(b.version), etag: `"${b.version}"`, metadata: metaOf(b.metadata), myRating: b.myRating ?? 0, slots: b.slots });
    if (shared) {
      const beat = reachable.find((b) => b.ownerId === decodeURIComponent(shared[1]) && b.beatId === decodeURIComponent(shared[2]));
      const slotKey = decodeURIComponent(shared[3]);
      return beat?.slots.some((s) => s.slotKey === slotKey) ? json(201, await access({ kind: "cowork", ownerId: g.ownerId, beatId: beat.beatId, slotKey })) : notFound();
    }
    if (action === "beats" && method === "GET") return json(200, { ...head, ...page(reachable.map(dto), cursor, limit, (b) => b.beatId) });
    // The beat's history through the grant: the same answers as the owner's; a restore is an order on the grant (owner's era/epoch,
    // If-Match, grantVersion) that brings back everything but the owner's rating (history.DELEGATED_KEEPS), with me as its author.
    const seen = /^beats\/([^/]+)\/history(?:\/([^/]+))?(\/.*)?$/.exec(action);
    if (seen) {
      const beat = reachable.find((b) => b.beatId === decodeURIComponent(seen[1]));
      if (!beat) return notFound();
      const snapshots = [...(beat.history ?? [])].sort((a, b) => b.version - a.version);
      const summary = ({ historyId, version, actor, archivedAt, changed }: FakeSnapshot) => ({ historyId, version: String(version), actor, archivedAt, changed });
      if (!seen[2]) return method === "GET" ? json(200, { currentVersion: String(beat.version), currentActor: beat.currentActor ?? null, ...page(snapshots.map(summary), cursor, limit, (x) => x.historyId) }, { ETag: `"${beat.version}"` }) : notFound();
      const snap = snapshots.find((x) => x.historyId === decodeURIComponent(seen[2]));
      if (!snap) return notFound();
      if (method === "GET" && !seen[3]) return json(200, { ...summary(snap), metadata: snap.metadata, files: snap.files });
      const file = /^\/files\/([^/]+)\/access$/.exec(seen[3] ?? "");
      if (method === "POST" && file) {
        const slotKey = decodeURIComponent(file[1]);
        return snap.files.some((f) => f.slotKey === slotKey) ? json(201, await access({ kind: "history", ownerId: g.ownerId, beatId: beat.beatId, slotKey, historyId: snap.historyId })) : notFound();
      }
      if (method !== "POST" || seen[3] !== "/restore") return notFound();
      return once(g.ownerId, () => {
        const stale = ifMatch(beat.version); if (stale) return stale;
        if (body?.grantVersion !== String(g.version)) return refuse(409, "VERSION_CONFLICT", { grant: true });
        const { rating: _theirs, ...saved } = snap.metadata;
        const metadata: Json = { ...saved, ...(beat.metadata.rating !== undefined && { rating: beat.metadata.rating }), ...(body?.keepCurrentName === true && { name: beat.metadata.name }) };
        const fields = [...new Set([...Object.keys(metadata), ...Object.keys(beat.metadata)])].filter((k) => JSON.stringify(metadata[k]) !== JSON.stringify(beat.metadata[k])).sort();
        beat.history = [...(beat.history ?? []), { historyId: historyId(state.nextHistory++), version: beat.version, actor: beat.currentActor ?? null, archivedAt: "2026-12-19T00:00:00.000Z", changed: { fields, slots: [] }, metadata: beat.metadata, files: beat.slots }];
        Object.assign(beat, { metadata, version: beat.version + 1, currentActor: viewerId });
        return { result: { beatId: beat.beatId, version: String(beat.version), revision: String(++state.revision), changed: { fields, slots: [] } }, etag: beat.version };
      });
    }
    // My own stars on the owner's beat: an absolute value, nothing of the owner's changes.
    const stars = /^beats\/([^/]+)\/rating$/.exec(action);
    if (stars && method === "PATCH") {
      const beat = reachable.find((b) => b.beatId === decodeURIComponent(stars[1]));
      if (!beat) return notFound();
      const rating = body?.rating;
      if (!Number.isInteger(rating) || (rating as number) < 0 || (rating as number) > 255) return refuse(400, "INPUT_INVALID", { reason: "RATING" });
      beat.myRating = rating as number;
      return json(200, { beatId: beat.beatId, ownerId: g.ownerId, rating });
    }
    const beatPath = /^beats\/([^/]+)$/.exec(action);
    if (beatPath) {
      const beat = reachable.find((b) => b.beatId === decodeURIComponent(beatPath[1]));
      if (!beat) return notFound();
      if (method === "GET") return json(200, { ...head, beat: dto(beat) }, { ETag: `"${beat.version}"` });
      if (method !== "PATCH") return notFound();
      const patch = (body?.patch ?? {}) as Json;
      if ("rating" in patch) return refuse(400, "INPUT_INVALID", { reason: "COWORK_PATCH_FIELD" });
      return once(g.ownerId, () => {
        const stale = ifMatch(beat.version); if (stale) return stale;
        if (body?.grantVersion !== String(g.version)) return refuse(409, "VERSION_CONFLICT", { grant: true });
        Object.assign(beat.metadata, patch); beat.version++;
        return { result: { beatId: beat.beatId, version: String(beat.version), revision: String(++state.revision), noop: false }, etag: beat.version };
      });
    }
    // The grant's operations: checked here, then answered by `inner` as the owner's /operations (its own idempotency and sending rules).
    if (/^operations(\/|$)/.test(action)) {
      const refused = inLibrary(g.ownerId); if (refused) return refused;
      if (action === "operations" && method === "POST") {
        const beat = reachable.find((b) => b.beatId === body?.beatId);
        if (!beat) return notFound();
        const stale = ifMatch(beat.version); if (stale) return stale;
        if (body?.grantVersion !== String(g.version)) return refuse(409, "VERSION_CONFLICT", { grant: true });
      }
      const { grantVersion: _grantVersion, ...rest } = body ?? {};
      const forwarded = new URL(url.href.replace(`/cowork/${m![1]}/operations`, "/operations"));
      return inner(forwarded.href, { ...init, ...(body && { body: JSON.stringify(rest) }) });
    }
    return notFound();
  }) as typeof fetch;
  return { fetchImpl, calls, state };
}
