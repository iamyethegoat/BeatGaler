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
export type SubmitReport = (input: ReportInput, key: string) => Promise<{ reportId: string; state: string }>;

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
