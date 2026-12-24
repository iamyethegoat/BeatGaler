// Ola 4 · W5: client of the owner's profile (/catalog/v1/me/profile, DISENO-OLA4 §2.2 and §2.8, with the owner's decisions
// of §8). The @ is the account's X username when X is connected, and then it does not change; any other ends in the 4 numbers
// BeatGaler gave the account, which never change: only the name before them does, once every 30 days, and the old one is free at once. The profile is written with a precondition: `If-None-Match: *` the first time
// (it does not exist yet) and `If-Match: W/"p-<version>"` afterwards.
import { CatalogApiError, catalogHttpError, createCatalogHttp, readCatalogJson, type CatalogHttpOptions } from "../library/catalog/catalogHttp";
import type { CatalogWriteHeaders } from "../library/catalog/catalogCommandsApi";

export interface MyProfile {
  profileId: string; handle: string; line: string; colors: string[];
  /** The @ is the account's X username. */ xVerified: boolean; version: string;
  /** When the @ can change again; null: it can change now. */ handleChangeAvailableAt: string | null;
  publicBeats: number; publicFolders: number; /** Hidden from others after a report. */ held: boolean;
}
/** `profile` null: nothing was made public or edited yet. `suggestion`: the @ the account would get now. */
export interface MyProfileRead { profile: MyProfile | null; suggestion: string; etag?: string }

export function createMyProfileApi(options: CatalogHttpOptions & { headers: () => CatalogWriteHeaders }) {
  const http = createCatalogHttp(options, 20_000);
  async function request<T>(method: "GET" | "PUT", path: string, { body, headers = {}, signal }: { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<{ body: T; etag: string | null }> {
    const all: Record<string, string> = { ...headers };
    if (method !== "GET") {
      const csrf = http.csrf();
      if (csrf) all["X-BeatGaler-CSRF"] = csrf;
      const { era, epoch } = options.headers();
      all["X-Catalog-Era"] = era; all["X-Catalog-Epoch"] = epoch;
      all["Content-Type"] = "application/json";
    }
    const response = await http.send(method, `/catalog/v1/me/profile${path}`, { headers: all, body, signal });
    const payload = await readCatalogJson(response);
    if (!response.ok) throw catalogHttpError(response, payload);
    return { body: payload as T, etag: response.headers.get("ETag") };
  }
  return Object.freeze({
    getMine: async (signal?: AbortSignal) => {
      const { body, etag } = await request<MyProfileRead>("GET", "", { signal });
      return etag ? { ...body, etag } : body;
    },
    /** `expectedVersion` null: the profile does not exist yet and this creates it. A retry repeats the same key. */
    putMine: (patch: { handle?: string; line?: string; colors?: string[] }, { idempotencyKey, expectedVersion, etag }: { idempotencyKey: string; expectedVersion: string | null; etag?: string }) =>
      request<{ profile: MyProfile; created: boolean; replay: boolean }>("PUT", "", { body: patch,
        headers: { "Idempotency-Key": idempotencyKey, ...(expectedVersion === null ? { "If-None-Match": "*" } : { "If-Match": etag ?? `W/"p-${expectedVersion}"` }) } }).then(({ body, etag }) => etag ? { ...body, etag } : body),
    /** A hint for the form while the @ is being written; saving checks again. */
    checkHandle: (handle: string, signal?: AbortSignal) => request<{ handle: string; available: boolean }>("GET", `/handle-check?handle=${encodeURIComponent(handle)}`, { signal }).then(({ body }) => body),
  });
}
export type MyProfileApi = ReturnType<typeof createMyProfileApi>;

/** What the server refused, for the form. `retryAt`: when the @ can change again (HANDLE_CHANGE_COOLDOWN). */
export type ProfileRefusal =
  | { kind: "cooldown"; retryAt: string | null }
  | { kind: "taken" }
  | { kind: "digits" }
  /** The @ is the account's X username: it does not change. */
  | { kind: "locked" }
  | { kind: "format" }
  | { kind: "line" }
  | { kind: "held" }
  | { kind: "changed" }
  | { kind: "other" };
export function profileRefusalOf(error: unknown): ProfileRefusal {
  if (!(error instanceof CatalogApiError)) return { kind: "other" };
  const { code, detail, status } = error;
  if (code === "HANDLE_CHANGE_COOLDOWN") return { kind: "cooldown", retryAt: typeof detail.retryAt === "string" ? detail.retryAt : null };
  if (code === "HANDLE_UNAVAILABLE") return { kind: "taken" };
  if (code === "PROFILE_HELD") return { kind: "held" };
  if (status === 412 || status === 428 || code === "VERSION_CONFLICT") return { kind: "changed" };
  if (code === "INPUT_INVALID") return detail.reason === "HANDLE_DIGITS" ? { kind: "digits" } : detail.reason === "HANDLE_LOCKED" ? { kind: "locked" } : detail.reason === "HANDLE_FORMAT" ? { kind: "format" } : detail.reason === "LINE" ? { kind: "line" } : { kind: "other" };
  return { kind: "other" };
}

/** The address of a profile, as it is shown and copied. */
export const profileAddress = (handle: string) => `beatgaler.com/${handle}`;
