// Ola 4 — doubles of the owner's folder and profile routes of /catalog/v1, following the frozen contract (DISENO-OLA4 §2.2,
// §2.4 and §2.8 with the owner's decisions of §8; the server's own modules are cloud-server/catalog/folders.js and
// profiles.js). Every other path goes on to `inner`. A beat lives in one folder; a folder's visibility is its beats'.
import type { CatalogApi, CatalogListRequest } from "../../src/features/library/catalog/catalogApi";
import type { CatalogFolder } from "../../src/features/library/catalog/catalogFoldersApi";
import type { MyProfile } from "../../src/features/profile/myProfileApi";

export type Call = { method: string; path: string; query: string; headers: Record<string, string>; body: Record<string, unknown> | undefined };
export const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const refuse = (status: number, code: string, detail: Record<string, unknown> = {}) => json(status, { error: code, code, detail });
export const folderId = (n: number) => `fo-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const WRITE = ["Idempotency-Key", "X-Catalog-Era", "X-Catalog-Epoch"];

export interface FakeFolder { folderId: string; name: string; visibility: "PRIVATE" | "PUBLIC"; version: number; beatIds: string[] }
export const profileOf = (patch: Partial<MyProfile> = {}): MyProfile => ({ profileId: "pf-00000000-0000-4000-8000-000000000001", handle: "purp4821", line: "Producer · Mexico City", colors: [], image: null,
  xVerified: false, version: "3", handleChangeAvailableAt: null, publicBeats: 0, publicFolders: 0, held: false, ...patch });

export function ola4Server(inner: typeof fetch = async () => json(404, {}), { folders = [] as FakeFolder[], profile = null as MyProfile | null, suggestion = "purp4821", taken = [] as string[],
  putRefusal = null as Response | null, createRefusal = null as Response | null } = {}) {
  const calls: Call[] = [];
  const state = { folders: folders.map((f) => ({ ...f, beatIds: [...f.beatIds] })), profile, next: folders.length + 1, putRefusal, createRefusal };
  const dto = (f: FakeFolder): CatalogFolder => ({ folderId: f.folderId, name: f.name, visibility: f.visibility, version: String(f.version), beatCount: f.beatIds.length,
    covers: f.beatIds.slice(0, 3).map((beatId) => ({ beatId, artwork: null })), createdAt: "2026-12-16T00:00:00.000Z" });
  const put = (target: FakeFolder, ids: string[]) => {
    let added = 0;
    for (const id of ids) {
      if (target.beatIds.includes(id)) continue;
      for (const other of state.folders) other.beatIds = other.beatIds.filter((one) => one !== id);
      target.beatIds.push(id); added++;
    }
    return added;
  };
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api/, "");
    if (!/^\/catalog\/v1\/(folders|me\/profile)(\/|$)/.test(path)) return inner(input, init);
    const method = init.method ?? "GET";
    const headers = { ...(init.headers as Record<string, string>) };
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    calls.push({ method, path, query: url.search, headers, body });
    if (method !== "GET" && WRITE.some((name) => !headers[name])) return refuse(428, "PRECONDITION_REQUIRED");

    if (path === "/catalog/v1/me/profile/handle-check") {
      const handle = url.searchParams.get("handle") ?? "";
      if (!/[0-9]{4}$/.test(handle)) return refuse(400, "INPUT_INVALID", { reason: "HANDLE_DIGITS", digits: 4 });
      return json(200, { handle, available: !taken.includes(handle) });
    }
    if (path === "/catalog/v1/me/profile") {
      if (method === "GET") return json(200, { profile: state.profile, suggestion });
      if (state.putRefusal) return state.putRefusal.clone();
      const create = headers["If-None-Match"] === "*";
      if (!create && !headers["If-Match"]) return refuse(428, "PRECONDITION_REQUIRED");
      if (create ? state.profile !== null : !state.profile || headers["If-Match"] !== `W/"p-${state.profile.version}"`) return refuse(409, "VERSION_CONFLICT", { current_version: state.profile?.version ?? null });
      if (typeof body!.handle === "string" && taken.includes(body!.handle)) return refuse(409, "HANDLE_UNAVAILABLE");
      const before = state.profile ?? profileOf({ handle: suggestion, line: "", version: "0" });
      state.profile = { ...before, handle: (body!.handle as string | undefined) ?? before.handle, line: (body!.line as string | undefined) ?? before.line, version: String(Number(before.version) + 1) };
      return json(create ? 201 : 200, { profile: state.profile, created: create, replay: false });
    }

    if (path === "/catalog/v1/folders") {
      if (method === "GET") return json(200, { items: state.folders.map(dto), nextCursor: null });
      if (state.createRefusal) return state.createRefusal.clone();
      if (state.folders.some((f) => f.name.toLowerCase() === String(body!.name).toLowerCase())) return refuse(409, "FOLDER_NAME_TAKEN");
      const created: FakeFolder = { folderId: folderId(state.next++), name: String(body!.name), visibility: "PRIVATE", version: 1, beatIds: [] };
      state.folders.unshift(created); put(created, (body!.beatIds as string[] | undefined) ?? []);
      return json(201, { folder: dto(created), replay: false });
    }
    const [, id, ...rest] = path.slice("/catalog/v1/folders".length).split("/");
    const target = state.folders.find((f) => f.folderId === decodeURIComponent(id));
    if (!target) return refuse(404, "NOT_FOUND");
    const action = rest.join("/");
    const versioned = () => headers["If-Match"] === `W/"f-${target.version}"`;
    if (method === "PATCH" && action === "") {
      if (!headers["If-Match"]) return refuse(428, "PRECONDITION_REQUIRED");
      if (!versioned()) return refuse(409, "VERSION_CONFLICT");
      if (typeof body!.name === "string" && state.folders.some((f) => f !== target && f.name.toLowerCase() === String(body!.name).toLowerCase())) return refuse(409, "FOLDER_NAME_TAKEN");
      Object.assign(target, body, { version: target.version + 1 });
      if (body!.visibility === "PUBLIC") state.profile ??= profileOf({ handle: suggestion, publicFolders: 1 });
      return json(200, { folder: dto(target) });
    }
    if (method === "POST" && action === "delete") {
      if (!versioned()) return refuse(headers["If-Match"] ? 409 : 428, headers["If-Match"] ? "VERSION_CONFLICT" : "PRECONDITION_REQUIRED");
      state.folders = state.folders.filter((f) => f !== target);
      return json(200, { deleted: true });
    }
    if (method === "POST" && action === "items") return json(200, { added: put(target, body!.beatIds as string[]), folder: dto(target) });
    if (method === "POST" && action === "items/remove") {
      const before = target.beatIds.length;
      target.beatIds = target.beatIds.filter((one) => !(body!.beatIds as string[]).includes(one));
      return json(200, { removed: before - target.beatIds.length, folder: dto(target) });
    }
    return refuse(404, "NOT_FOUND");
  }) as typeof fetch;

  /** The catalog's list in front of the folders: `folder=` and `loose=true` as the server filters them (GET /beats). */
  const withFolders = <T extends Pick<CatalogApi, "listBeats">>(api: T) => {
    const lists: CatalogListRequest[] = [];
    const inFolder = (beatId: string) => state.folders.find((f) => f.beatIds.includes(beatId)) ?? null;
    const listBeats: CatalogApi["listBeats"] = async (req, signal) => {
      lists.push(req);
      const page = await api.listBeats(req, signal);
      const items = page.items.filter((item) => (req.folder ? inFolder(item.id)?.folderId === req.folder : req.loose ? !inFolder(item.id) : true));
      return { ...page, items, totalMatched: page.totalMatched === null ? null : items.length };
    };
    return { api: { ...api, listBeats } as T, lists };
  };
  const of = (method: string, path: string) => calls.filter((call) => call.method === method && call.path === `/catalog/v1${path}`);
  return { fetchImpl, calls, state, of, withFolders };
}
