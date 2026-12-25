import { createCatalogHttp, type CatalogHttpOptions, type LibraryEra } from "../library/catalog/catalogHttp";

import type { Evidence, ReportInput, ReportReason, ReportTarget } from "./reportForm";
export { evidenceFrom, REASONS } from "./reportForm";
export type { Evidence, ReportInput, ReportReason, ReportTarget } from "./reportForm";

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

export function createReportApi(options: CatalogHttpOptions & { headers?: () => LibraryEra } = {}) {
  const http = createCatalogHttp(options, 20_000);

  const request = <T>(path: string, write?: { body: unknown; key: string; owner?: boolean }, signal?: AbortSignal) =>
    http.json<T>(write ? "POST" : "GET", `/catalog/v1${path}`, { body: write?.body, signal, library: write?.owner ? options.headers : undefined,
      headers: { "Idempotency-Key": write?.key } }).then((reply) => reply.body);

  return Object.freeze({
    report: (body: ReportInput, key: string) => request<{ reportId: string; state: string }>("/public/reports", { body, key }),
    mine: (signal?: AbortSignal) => request<{ holds: ModerationHold[] }>("/moderation", undefined, signal),
    appeal: (reportId: string, body: { statement: string; evidence: Evidence[] }, key: string) =>
      request<AppealResult>(`/moderation/reports/${encodeURIComponent(reportId)}/appeal`, { body, key, owner: true }),
  });
}
export type ReportApi = ReturnType<typeof createReportApi>;
