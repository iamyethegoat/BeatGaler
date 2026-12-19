// Ola 6 · Cowork — the words of the invite window, the Inbox rows and the /collab page, and of a refusal.
import { CatalogApiError } from "../../library/catalog/catalogHttp";
import { socialErrorText } from "../socialApi";

export type CoworkTargetKind = "BEAT" | "FOLDER";

/** What a collaborator may do (DISENO-OLA6 §2.3): everything on the current beat but what stays the owner's. */
export const COWORK_CAN = [
  "Change the name, BPM, key, tags, colours and crop",
  "Replace the audio, WAV, project and cover",
  "Download everything, the project too",
  "Keep a copy, even if you remove them later",
] as const;
export const COWORK_FOLDER_LATER = "All of it on every beat you add to this folder later";
export const COWORK_OWNER_ONLY = "Only you rate, see the history, restore, invite, move, publish, sell or delete.";

/** The Inbox row's note under an invitation. */
export const coworkInviteNote = (target: CoworkTargetKind) => `Collaborate on this ${target === "FOLDER" ? "folder" : "beat"} · edit and download`;

export const codeOf = (error: unknown) => (error instanceof CatalogApiError ? error.code : null);

export function coworkErrorText(error: unknown, name?: string): string {
  switch (codeOf(error)) {
    case "NOT_FRIENDS": return "You can only invite current friends.";
    case "COWORK_EXISTS": return `${name ?? "They"} ${name ? "is" : "are"} already invited.`;
    case "PLAN_REQUIRED": return "Your plan doesn't allow this right now.";
    case "VERSION_CONFLICT": return "This changed meanwhile. Try again.";
    case "NOT_FOUND": return "This is no longer available.";
    case "IDEMPOTENCY_MISMATCH": return "Close this window and start again.";
    default: return socialErrorText(error);
  }
}
