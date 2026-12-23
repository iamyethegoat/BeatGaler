// Ola 8: client of /looks/v1, the layered BeatGaler profile picture (cloud-server/looks/api-manifest.json). Nobody uploads a photo: every
// account's picture is a silhouette over a background, with pieces it was given. Writes carry the session's CSRF, like /catalog/v1.
import { CatalogApiError, catalogHttpError, createCatalogHttp, readCatalogJson, type CatalogHttpOptions } from "../library/catalog/catalogHttp";

export type LookSlot = "BACKGROUND" | "SILHOUETTE" | "HEAD" | "NECK" | "EYES" | "HAT" | "EARS" | "STICKER" | "BORDER" | "TILT";
export type LookTab = "BACKGROUND" | "SILHOUETTE" | "HEAD" | "HAT" | "ACCESSORY" | "EXTRA";
export type LookAsset =
  | { kind: "COLOR"; color: string }
  | { kind: "GRADIENT"; angle: number; stops: string[] }
  | { kind: "SVG" | "IMAGE"; src: string; front?: string; tint?: "HEAD" }
  | { kind: "TILT"; degrees: number };
export interface LookLayer { slot: LookSlot; itemId: string; asset: LookAsset }
export interface LookPiece { id: string; slot: LookSlot; layer: LookTab; name: string; asset: LookAsset }
/** How a piece was won (0113), for its unlock screen: a goal (metric and target), this month's invites or the month's piece. */
export interface UnlockedBy { metric: "BEATS_UPLOADED" | "INVITES_JOINED" | "INVITES_PAID" | "INVITES_MONTH" | "SEASON" | string; target: number }
export interface OwnedPiece extends LookPiece { source: string; unlockedBy?: UnlockedBy | null; grantedAt: string; isNew: boolean }
export interface LockedGoal { milestoneId: string; metric: string; target: number; progress: number; resetsAt?: string; items: LookPiece[] }
export interface InviteState {
  handle: string | null; joined: number; month: string; joinedThisMonth: number; resetsAt: string;
  tiers: { target: number; item: LookPiece; owned: boolean }[];
  /** Came in with the link and do not count yet (0112: they count with a verified email and 5 beats uploaded). */
  pending?: number;
  /** Friends who subscribed, and the free months they earned you (one each, at most 12 a year). */
  paid?: number; monthsEarned?: number; qualify?: { verifiedEmail: boolean; beats: number };
}
export interface LooksMe {
  created: boolean; setup: "NONE" | "STARTED" | "DONE"; version: string; layers: LookLayer[]; equipped: Partial<Record<LookSlot, string>>;
  items: OwnedPiece[]; locked: LockedGoal[]; newCount: number; invite: InviteState | null;
}
export interface LooksPalette { tones: { tone: string; background: string; silhouette: string }[]; pieces: LookPiece[] }

/** The order the server draws in, back to front (look_slots in 0110). */
export const DRAW_ORDER: readonly LookSlot[] = ["BACKGROUND", "SILHOUETTE", "HEAD", "NECK", "EYES", "HAT", "EARS", "STICKER", "BORDER", "TILT"];
export const TAB_OF: Readonly<Record<LookSlot, LookTab>> = {
  BACKGROUND: "BACKGROUND", SILHOUETTE: "SILHOUETTE", HEAD: "HEAD", HAT: "HAT", NECK: "ACCESSORY", EYES: "ACCESSORY", EARS: "ACCESSORY",
  STICKER: "EXTRA", BORDER: "EXTRA", TILT: "EXTRA",
};
export const REQUIRED: readonly LookSlot[] = ["BACKGROUND", "SILHOUETTE"];

export function createLooksApi(options: CatalogHttpOptions) {
  const http = createCatalogHttp(options, 20_000);
  async function request<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const headers: Record<string, string> = {};
    if (method !== "GET") {
      const csrf = http.csrf();
      if (csrf) headers["X-BeatGaler-CSRF"] = csrf;
      headers["Content-Type"] = "application/json";
    }
    const response = await http.send(method, `/looks/v1${path}`, { headers, body: method === "GET" ? undefined : body ?? {}, signal });
    const payload = await readCatalogJson(response);
    if (!response.ok) throw catalogHttpError(response, payload);
    return payload as T;
  }
  return Object.freeze({
    me: (signal?: AbortSignal) => request<LooksMe>("GET", "/me", undefined, signal),
    /** «Create profile»: the server draws the picture once; again returns the same one. */
    start: () => request<LooksMe & { started: boolean }>("POST", "/me/start"),
    finish: () => request<{ setup: "DONE" }>("POST", "/me/finish"),
    /** changes: {SLOT: itemId | null}; version: the one this window read (409 LOOK_VERSION_CONFLICT if it changed). */
    equip: (version: string, changes: Partial<Record<LookSlot, string | null>>) =>
      request<{ version: string; layers: LookLayer[]; equipped: Partial<Record<LookSlot, string>> }>("PUT", "/me", { version, changes }),
    seen: () => request<{ seen: number }>("POST", "/me/seen"),
    claimInvite: (handle: string) => request<{ claimed: boolean; counted?: boolean; /** The free month a friend gets for joining with a link. */ freeMonth?: boolean }>("POST", "/me/invite", { handle }),
    palette: () => request<LooksPalette>("GET", "/palette"),
    users: (ids: readonly string[]) => request<{ looks: Record<string, { layers: LookLayer[] }> }>("GET", `/users?ids=${encodeURIComponent(ids.join(","))}`)
      .then((body) => body.looks),
  });
}
export type LooksApi = ReturnType<typeof createLooksApi>;

export const isLooksError = (error: unknown, code: string) => error instanceof CatalogApiError && error.code === code;

/** The colour the head is painted with: the silhouette's. Pieces with `tint: "HEAD"` take it too (hair, horns…). */
export function headPaint(layers: readonly LookLayer[]): string {
  const sil = layers.find((layer) => layer.slot === "SILHOUETTE")?.asset;
  return sil?.kind === "COLOR" ? sil.color : "#93A0A4";
}

/** What the picture would be with these pieces on: the equipped layers with `changes` applied, in drawing order. */
export function previewLayers(layers: readonly LookLayer[], changes: Partial<Record<LookSlot, LookPiece | null>>): LookLayer[] {
  const bySlot = new Map<LookSlot, LookLayer>(layers.map((layer) => [layer.slot, layer]));
  for (const [slot, piece] of Object.entries(changes) as [LookSlot, LookPiece | null][]) {
    if (piece) bySlot.set(slot, { slot, itemId: piece.id, asset: piece.asset });
    else bySlot.delete(slot);
  }
  return DRAW_ORDER.flatMap((slot) => (bySlot.has(slot) ? [bySlot.get(slot)!] : []));
}
