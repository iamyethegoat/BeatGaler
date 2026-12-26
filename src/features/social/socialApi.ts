// Client of /social/v1 (friends and the Inbox; cloud-server/social/api-manifest.json). The same session as the catalog:
// cookie + bearer, X-BeatGaler-CSRF on writes, Idempotency-Key where the manifest asks for one. Errors are CatalogApiError
// {status, code, detail}; a 429 carries detail.retryAfterMs (from the body or from Retry-After). Only what the Web uses today.
import { CatalogApiError, catalogHttpError, createCatalogHttp, readCatalogJson } from "../library/catalog/catalogHttp";
import type { CatalogHttpOptions } from "../library/catalog/catalogHttp";
import { defaultIdempotencyKey } from "../../lib/idempotencyKey";

/** Public photos are resolved via direct transport in People. */
export interface UserCard { userId: string; handle: string; displayName: string; line?: string;
  /** The order they joined BeatGaler: the first account is #0. */ number?: number | null }
export type Relationship = "SELF" | "NONE" | "FRIEND" | "OUTGOING" | "INCOMING" | "BLOCKED";
export interface InboxSummary { unread: number; pendingRequests: number; version: number }
export type SummaryFetch = { kind: "fresh"; summary: InboxSummary; etag: string | null } | { kind: "unchanged" };
/** A notice. `kind` stays a string: a kind the Web does not know is skipped, never an error. */
export interface Notification {
  seq: number; kind: string; actor: UserCard | null; count: number; unread: boolean; createdAt: string; updatedAt: string;
  subject: Record<string, unknown>; actions: string[];
  /** BEAT_RECEIVED: this recipient already has an active copy. */
  saved?: boolean;
}
export interface InboxPage { items: Notification[]; next: string | null }
export interface PersonItem { user: UserCard; relationship: Relationship; status: { text: string; expiresAt: string } | null; counts: { friends: number; beats?: number } }
export type PeopleFilter = "everyone" | "friends";
export type RequestResult = { state: "PENDING"; requestId: string } | { state: "ACCEPTED" };

const PREFIX = "/social/v1";

export function createSocialApi(options: CatalogHttpOptions = {}) {
  const http = createCatalogHttp(options, 15_000);

  async function send(method: string, path: string, init: { body?: unknown; idempotencyKey?: string; ifNoneMatch?: string | null; signal?: AbortSignal } = {}) {
    const headers: Record<string, string> = {};
    if (method !== "GET") {
      const csrf = http.csrf();
      if (csrf) headers["X-BeatGaler-CSRF"] = csrf;
    }
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    if (init.idempotencyKey) headers["Idempotency-Key"] = init.idempotencyKey;
    if (init.ifNoneMatch) headers["If-None-Match"] = init.ifNoneMatch;
    return http.send(method, `${PREFIX}${path}`, { headers, body: init.body, signal: init.signal });
  }
  async function json<T>(response: Response): Promise<T> {
    const payload = await readCatalogJson(response);
    if (!response.ok) throw socialError(response, payload);
    return payload as T;
  }
  const call = async <T>(method: string, path: string, init?: Parameters<typeof send>[2]) => json<T>(await send(method, path, init));
  const query = (params: Record<string, string | number | undefined>) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== "") search.set(key, String(value));
    const text = search.toString();
    return text ? `?${text}` : "";
  };

  return Object.freeze({
    /** The poll: 304 while nothing changed since `etag`. */
    async summary(etag: string | null, signal?: AbortSignal): Promise<SummaryFetch> {
      const response = await send("GET", "/inbox/summary", { ifNoneMatch: etag, signal });
      if (response.status === 304) return { kind: "unchanged" };
      const summary = await json<InboxSummary>(response);
      return { kind: "fresh", summary, etag: response.headers.get("ETag") };
    },
    inbox: (before?: string | null, limit = 50) => call<InboxPage>("GET", `/inbox${query({ before: before ?? undefined, limit })}`),
    markRead: (throughSeq: number) => call<{ unread: number; version: number }>("POST", "/inbox/read", { body: { throughSeq } }),
    async dismiss(seq: number): Promise<void> { await call("DELETE", `/inbox/${encodeURIComponent(String(seq))}`); },
    friends: (after?: string, signal?: AbortSignal) => call<{ items: { user: UserCard | null }[]; next: string | null }>("GET", `/friends${query({ after })}`, { signal }),
    people: (filter: PeopleFilter, q: string, signal?: AbortSignal, after?: string) => call<{ items: PersonItem[]; next: string | null }>("GET", `/people${query({ filter, q, after })}`, { signal }),
    relationship: (userId: string) => call<{ relationship: Relationship; requestId?: string }>("GET", `/relationship/${encodeURIComponent(userId)}`),
    requestFriend: (userId: string, idempotencyKey: string) => call<RequestResult>("POST", "/friends/requests", { body: { userId }, idempotencyKey }),
    accept: (requestId: string, idempotencyKey: string) => call<{ friend: { user: UserCard; since: string } }>("POST", `/friends/requests/${encodeURIComponent(requestId)}/accept`, { idempotencyKey }),
    decline: (requestId: string, idempotencyKey: string) => call<{ state: "DECLINED" }>("POST", `/friends/requests/${encodeURIComponent(requestId)}/decline`, { idempotencyKey }),
    cancel: (requestId: string, idempotencyKey: string) => call<{ state: "CANCELED" }>("POST", `/friends/requests/${encodeURIComponent(requestId)}/cancel`, { idempotencyKey }),
  });
}
export type SocialApi = ReturnType<typeof createSocialApi>;

/** Discoverable handles are canonical. Friends can also have an account username in place of a public handle. */
export async function findDiscoverablePerson(api: SocialApi, handle: string, signal: AbortSignal) {
  let after: string | undefined;
  do {
    signal.throwIfAborted();
    const page = await api.people("everyone", handle, signal, after);
    const exact = page.items.find(person => person.user.handle === handle);
    if (exact) return exact;
    after = page.next ?? undefined;
  } while (after && after < handle);
}

let shared: SocialApi | null = null;
/** The client of the signed-in page (the default fetch, base and session). */
export const socialApi = (): SocialApi => (shared ??= createSocialApi());

function socialError(response: Response, payload: Record<string, unknown>): CatalogApiError {
  const detail = { ...((payload.detail as Record<string, unknown>) ?? {}) };
  const seconds = Number(response.headers.get("Retry-After"));
  if (response.status === 429 && typeof detail.retryAfterMs !== "number" && seconds > 0) detail.retryAfterMs = seconds * 1000;
  return catalogHttpError(response, payload, detail);
}

/** How long Galer Cloud asked to wait before trying again (0 when it did not say). */
export const retryAfterMs = (error: unknown): number => {
  const value = error instanceof CatalogApiError ? error.detail.retryAfterMs : undefined;
  return typeof value === "number" && value > 0 ? value : 0;
};

/** One key per action until it succeeds: a retry of the same action repeats its key, so Galer Cloud does it only once. */
export function actionKeys(make: () => string = defaultIdempotencyKey) {
  const keys = new Map<string, string>();
  return {
    key(action: string) { let key = keys.get(action); if (!key) { key = make(); keys.set(action, key); } return key; },
    done(action: string) { keys.delete(action); },
  };
}

/** The words shown for a failed social action. */
export function socialErrorText(error: unknown): string {
  const code = error instanceof CatalogApiError ? error.code : error instanceof Error && error.name === "CatalogNetworkError" ? "NETWORK" : "";
  switch (code) {
    case "NETWORK": return "Could not reach Galer Cloud. Try again.";
    case "RATE_LIMITED": return "Too many tries. Wait a moment and try again.";
    case "ACCOUNT_NOT_VERIFIED": return "Verify your email to add friends.";
    case "FRIEND_LIMIT": return "Friend limit reached (1,000).";
    case "USER_NOT_FOUND": case "NOT_FOUND": return "This is no longer available.";
    default: return "Something went wrong. Try again.";
  }
}
