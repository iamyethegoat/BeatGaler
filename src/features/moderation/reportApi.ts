import { catalogHttpError, createCatalogHttp, readCatalogJson, type CatalogHttpOptions } from "../library/catalog/catalogHttp";
import type { CatalogWriteHeaders } from "../library/catalog/catalogCommandsApi";

export const REASONS = [
  ["COPYRIGHT", "Copyright"], ["IMPERSONATION", "Impersonation"], ["SEXUAL", "Sexual content"],
  ["HATE_OR_HARASSMENT", "Hate or harassment"], ["VIOLENCE", "Violence"], ["SPAM", "Spam"], ["OTHER", "Other"],
] as const;
export type ReportReason = typeof REASONS[number][0];
export type ReportTarget =
  | { kind: "BEAT"; beatId: string; handle: string }
  | { kind: "BEAT"; beatId: string; doorToken: string }
  | { kind: "FOLDER"; folderId: string; handle: string }
  | { kind: "PROFILE"; handle: string };
export type Evidence = { url: string; note?: string };
export interface ReportInput {
  target: ReportTarget;
  reason: ReportReason;
  details: string;
  evidence: Evidence[];
  sworn: boolean;
}
export interface AppealResult { appealId: string; state: "OPEN" | "UPHELD" | "REJECTED" }
export interface ModerationHold {
  holdId: string;
  targetKind: ReportTarget["kind"];
  targetId: string;
  reason: ReportReason | null;
  since: string;
  reportId: string | null;
  appealUntil: string | null;
  appeal: AppealResult | null;
}

export function createReportApi(options: CatalogHttpOptions & { headers?: () => CatalogWriteHeaders } = {}) {
  const http = createCatalogHttp(options, 20_000);

  async function request<T>(path: string, write?: { body: unknown; key: string; owner?: boolean }, signal?: AbortSignal): Promise<T> {
    const headers: Record<string, string> = {};
    if (write) {
      headers["Content-Type"] = "application/json";
      headers["Idempotency-Key"] = write.key;
      const csrf = http.csrf();
      if (csrf) headers["X-BeatGaler-CSRF"] = csrf;
      const authority = write.owner ? options.headers?.() : undefined;
      if (authority) {
        headers["X-Catalog-Era"] = authority.era;
        headers["X-Catalog-Epoch"] = authority.epoch;
      }
    }
    const response = await http.send(write ? "POST" : "GET", `/catalog/v1${path}`, { headers, body: write?.body, signal });
    const payload = await readCatalogJson(response);
    if (!response.ok) throw catalogHttpError(response, payload);
    return payload as T;
  }

  return Object.freeze({
    report: (body: ReportInput, key: string) => request<{ reportId: string; state: string }>("/public/reports", { body, key }),
    mine: (signal?: AbortSignal) => request<{ holds: ModerationHold[] }>("/moderation", undefined, signal),
    appeal: (reportId: string, body: { statement: string; evidence: Evidence[] }, key: string) =>
      request<AppealResult>(`/moderation/reports/${encodeURIComponent(reportId)}/appeal`, { body, key, owner: true }),
  });
}
export type ReportApi = ReturnType<typeof createReportApi>;

export function evidenceFrom(links: readonly string[]): Evidence[] | null {
  const evidence: Evidence[] = [];
  for (const value of links) {
    const url = value.trim();
    if (!url) continue;
    try {
      const parsed = new URL(url);
      if (url.length > 2048 || parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
      evidence.push({ url: parsed.href });
    } catch {
      return null;
    }
  }
  return new TextEncoder().encode(JSON.stringify(evidence.map(({ url }) => ({ url, note: "" })))).length <= 4096 ? evidence : null;
}
