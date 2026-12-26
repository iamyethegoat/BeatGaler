import type { LookLayer } from "../looks/looksApi";
import type { PlanTag } from "./PlanTags";
import { ShareApiError, shareVisitor, type ShareApi, type ShareMediaAccess } from "../../share/shareApi";

export interface PublicProfile {
  handle: string;
  /** The order they joined BeatGaler: the first account is #1. */
  number?: number | null;
  line: string;
  colors: string[];
  xVerified: boolean;
  publicBeats: number;
  publicFolders: number;
  /** The owner's BeatGaler picture, where the server has pictures. */
  look?: { layers: LookLayer[] } | null;
  /** The owner's plan by name, where the server says it. */
  plan?: PlanTag | null;
}
export interface PublicBeat {
  beatId: string;
  name: string;
  bpm: number | null;
  key: string | null;
  tags: string[];
  color: string | null;
  color2: string | null;
  artwork: { revision: string } | null;
  publishedOn: string;
  price: null;
  owner: { handle: string };
}
export interface PublicFolder { folderId: string; name: string; beatCount: number; coverBeatIds: string[] }
interface Page<T> { items: T[]; nextCursor: string | null }
type SlotKey = "ARTWORK" | "MASTER";
interface AccessItem { beatId: string; slotKey: SlotKey }

export class PublicProfileError extends Error {
  constructor(readonly status: number) { super("Public profile request failed"); }
}

export function createPublicProfileApi(fetchImpl: typeof fetch = (...args) => fetch(...args)) {
  async function request<T>(handle: string, path: string, signal?: AbortSignal, payload?: object, retry = true, anonymous = false): Promise<T> {
    const response = await fetchImpl(`/beatgaler-api/catalog/v1/public/profiles/${encodeURIComponent(handle)}${path}`, {
      signal, credentials: anonymous ? "omit" : "same-origin", cache: "no-store",
      ...(payload ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), keepalive: path === "/session/stop" } : {}),
    });
    if (response.status === 401 && retry) return request<T>(handle, path, signal, payload, false, anonymous);
    if (!response.ok && anonymous) {
      const error = await response.json().catch(() => ({}));
      throw new ShareApiError(response.status, error?.code ?? "UNAVAILABLE", Number(response.headers.get("Retry-After")) * 1000 || null, error?.detail ?? {});
    }
    if (!response.ok) throw new PublicProfileError(response.status);
    return response.json();
  }
  const folderPath = (id: string) => `/folders/${encodeURIComponent(id)}`;
  return {
    visitor(handle: string, signal: AbortSignal): Pick<ShareApi, "session" | "stop" | "report" | "access"> {
      const visitor = shareVisitor();
      return {
        session: input => request(handle, "/session", signal, { visitor, ...input }, false, true),
        stop: sessionId => request(handle, "/session/stop", undefined, { visitor, sessionId }, false, true),
        report: (sessionId, retryAfterMs) => request(handle, "/session/report", signal, { visitor, sessionId, code: "FLOOD_WAIT", retryAfterMs }, false, true),
        access: async items => {
          const result = await request<{ items: (AccessItem & { access: ShareMediaAccess | null })[] }>(handle, "/access", signal, { items: items.map(({ beatId, slot }) => {
            if (slot !== "MASTER" && slot !== "ARTWORK") throw new Error("Unsupported slot");
            return { beatId, slotKey: slot };
          }) }, false, true);
          return { items: result.items.map(({ beatId, slotKey, access }) => ({ beatId, slot: slotKey, access })) };
        },
      };
    },
    profile: (handle: string, signal: AbortSignal) => request<{ profile: PublicProfile; viewer: { isOwner: boolean }; /** What this server has, as /context says it with a session. */ capabilities?: { store?: boolean } }>(handle, "", signal),
    tags: (handle: string, signal: AbortSignal) => request<{ tags: { label: string; count: number }[] }>(handle, "/tags", signal),
    folders: (handle: string, signal: AbortSignal) => request<Page<PublicFolder>>(handle, "/folders", signal),
    folder: (handle: string, id: string, signal: AbortSignal) => request<{ folder: PublicFolder }>(handle, folderPath(id), signal),
    beat: (handle: string, id: string, signal: AbortSignal) => request<{ beat: PublicBeat }>(handle, `/beats/${encodeURIComponent(id)}`, signal),
    beats(handle: string, scope: { folderId?: string; tag?: string; q?: string; cursor?: string }, signal: AbortSignal) {
      const query = new URLSearchParams({ limit: "60" });
      if (scope.tag) query.set("tag", scope.tag);
      if (scope.q) query.set("q", scope.q);
      if (scope.cursor) query.set("cursor", scope.cursor);
      return request<Page<PublicBeat>>(handle, `${scope.folderId ? folderPath(scope.folderId) : ""}/beats?${query}`, signal);
    },
    access: (handle: string, items: AccessItem[], signal: AbortSignal) =>
      request<{ items: (AccessItem & { access: ShareMediaAccess | null })[] }>(handle, "/access", signal, { items }),
  };
}

export type PublicProfileApi = ReturnType<typeof createPublicProfileApi>;
export interface PublicProfileRoute { handle: string; folderId?: string; beatId?: string }

// Mirror the server's handle rules without importing Cloud into the web chunk.
const reserved = new Set(("about account admin api app assets auth b beat beats beatgaler billing blog catalog cloud create docs download explore f folder folders galer gallery help home inbox l legal link links login logout me moderation p pack packs people plan plans privacy profile public readyz report root security settings share signup static store studio support system terms u user www x youtube").split(" "));

export function parsePublicProfileRoute(path: string): PublicProfileRoute | null {
  const match = /^\/([^/]+)(?:\/(f|b)\/([^/]+))?$/.exec(path);
  if (!match) return null;
  try {
    const handle = decodeURIComponent(match[1]).replace(/^@/, "").toLowerCase();
    if (!/^[a-z0-9_][a-z0-9._]{1,18}[a-z0-9_]$/.test(handle) || handle.includes("..") || reserved.has(handle)) return null;
    if (match[2] === "f" && !/^fo-[0-9a-f-]{36}$/.test(match[3])) return null;
    if (match[2] === "f") return { handle, folderId: match[3] };
    if (match[2] === "b") return { handle, beatId: decodeURIComponent(match[3]) };
    return { handle };
  } catch { return null; }
}

export function publicProfilePath({ handle, folderId, beatId }: PublicProfileRoute) {
  return `/${encodeURIComponent(handle)}${folderId ? `/f/${encodeURIComponent(folderId)}` : beatId ? `/b/${encodeURIComponent(beatId)}` : ""}`;
}
