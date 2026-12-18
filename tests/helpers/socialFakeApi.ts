// Double of /social/v1 checked against cloud-server/social/api-manifest.json: every request must be a route of the manifest, writes
// carry X-BeatGaler-CSRF and the routes marked idempotencyKey carry Idempotency-Key. Answers follow the manifest's shapes.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createSocialApi } from "../../src/features/social/socialApi";
import type { Notification, PersonItem, UserCard } from "../../src/features/social/socialApi";

interface ManifestEndpoint { method: string; path: string; idempotencyKey?: boolean }
const manifest = JSON.parse(readFileSync(path.resolve(process.cwd(), "cloud-server/social/api-manifest.json"), "utf8")) as { prefix: string; endpoints: ManifestEndpoint[] };
const routes = manifest.endpoints.map((endpoint) => ({ ...endpoint, pattern: new RegExp(`^${manifest.prefix}${endpoint.path.replace(/:[a-zA-Z]+/g, "[^/]+")}$`) }));

export const card = (handle: string, userId = `u-${handle}`): UserCard => ({ userId, handle, displayName: handle, avatar: null });
export const person = (handle: string, relationship: PersonItem["relationship"] = "NONE", friends = 3): PersonItem => ({ user: card(handle), relationship, status: null, counts: { friends } });
export const notice = (seq: number, kind: string, extra: Partial<Notification> = {}): Notification => ({
  seq, kind, actor: card("mika"), count: 1, unread: true, createdAt: "2026-12-16T10:00:00.000Z", updatedAt: "2026-12-16T10:00:00.000Z", subject: {}, actions: [], ...extra,
});

export interface SocialCall { method: string; path: string; query: URLSearchParams; headers: Record<string, string>; body: unknown }

export function createSocialFake({ csrf = "csrf-1" } = {}) {
  const state = {
    summary: { unread: 0, pendingRequests: 0, version: 1 },
    inbox: [] as Notification[],
    people: [] as PersonItem[],
    relationships: new Map<string, { relationship: PersonItem["relationship"]; requestId?: string }>(),
    /** Answer the next requests to these routes ("METHOD /path") with an error, once each. */
    fail: new Map<string, { status: number; code: string; headers?: Record<string, string>; detail?: Record<string, unknown> }>(),
    off: false,
  };
  const calls: SocialCall[] = [];
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

  async function fetchImpl(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const url = new URL(String(input), "http://galer.test");
    const method = (init.method ?? "GET").toUpperCase();
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([key, value]) => [key.toLowerCase(), value]));
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const call: SocialCall = { method, path: url.pathname, query: url.searchParams, headers, body };
    calls.push(call);
    const route = routes.find((item) => item.method === method && item.pattern.test(url.pathname));
    if (!route) throw new Error(`not in the manifest: ${method} ${url.pathname}`);
    if (method !== "GET" && headers["x-beatgaler-csrf"] !== csrf) throw new Error(`write without CSRF: ${method} ${url.pathname}`);
    if (route.idempotencyKey && !headers["idempotency-key"]) return json(428, { error: "Idempotency-Key header is required", code: "PRECONDITION_REQUIRED", detail: {} });
    if (state.off) return json(404, { error: "not found", code: "NOT_FOUND", detail: {} });
    const failure = state.fail.get(`${method} ${route.path}`);
    if (failure) { state.fail.delete(`${method} ${route.path}`); return json(failure.status, { error: failure.code, code: failure.code, detail: failure.detail ?? {} }, failure.headers); }
    switch (`${method} ${route.path}`) {
      case "GET /inbox/summary": {
        const { unread, pendingRequests, version } = state.summary;
        const etag = `W/"v${version}.${unread}.${pendingRequests}"`;
        return headers["if-none-match"] === etag ? new Response(null, { status: 304, headers: { ETag: etag } }) : json(200, state.summary, { ETag: etag });
      }
      case "GET /inbox": return json(200, { items: state.inbox.slice(0, Number(url.searchParams.get("limit") ?? 30)), next: null });
      case "POST /inbox/read": {
        for (const item of state.inbox) if (item.seq <= (body as { throughSeq: number }).throughSeq) item.unread = false;
        state.summary = { ...state.summary, unread: 0, version: state.summary.version + 1 };
        return json(200, { unread: 0, version: state.summary.version });
      }
      case "DELETE /inbox/:seq": state.inbox = state.inbox.filter((item) => String(item.seq) !== url.pathname.split("/").pop()); return new Response(null, { status: 204 });
      case "GET /friends": return json(200, { items: state.people.filter(item => item.relationship === "FRIEND"), next: null });
      case "GET /people": {
        const filter = url.searchParams.get("filter") ?? "everyone", q = url.searchParams.get("q") ?? "";
        const items = state.people.filter((item) => (filter === "everyone" || item.relationship === "FRIEND") && item.user.handle.includes(q));
        return json(200, { items, next: null });
      }
      case "GET /relationship/:userId": return json(200, state.relationships.get(url.pathname.split("/").pop()!) ?? { relationship: "NONE" });
      case "POST /friends/requests": return json(201, { requestId: `r-${(body as { userId: string }).userId}`, state: "PENDING", replay: false });
      case "POST /friends/requests/:id/accept": return json(200, { friend: { user: card("someone"), since: "2026-12-16T10:00:00.000Z" }, replay: false });
      case "POST /friends/requests/:id/decline": return json(200, { state: "DECLINED", replay: false });
      case "POST /friends/requests/:id/cancel": return json(200, { state: "CANCELED", replay: false });
      default: throw new Error(`the double does not answer ${method} ${route.path}`);
    }
  }
  const api = createSocialApi({ fetchImpl: fetchImpl as typeof fetch, baseUrl: () => "", token: () => null, csrf: () => csrf });
  return { state, calls, fetchImpl, api, callsTo: (method: string, pathname: string) => calls.filter((call) => call.method === method && call.path === `${manifest.prefix}${pathname}`) };
}
