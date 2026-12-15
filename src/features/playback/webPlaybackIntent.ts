import { trimOldest } from "../../lib/async";

export interface WebPlaybackIntent {
  id: number;
  beatId: string;
}

type PreparedIntent = WebPlaybackIntent & { url: string };

let nextIntentId = 0;
let latestIntent: WebPlaybackIntent | null = null;
const preparedByUrl = new Map<string, PreparedIntent>();
const MAX_PREPARED_URLS = 64;

export function beginWebPlaybackIntent(beatId: string): WebPlaybackIntent {
  const intent = { id: ++nextIntentId, beatId: String(beatId || "").trim() };
  latestIntent = intent;
  return intent;
}

export function isCurrentWebPlaybackIntent(intent: WebPlaybackIntent): boolean {
  return latestIntent?.id === intent.id && latestIntent.beatId === intent.beatId;
}

export function rememberPreparedWebPlaybackUrl(url: string, intent: WebPlaybackIntent): void {
  const normalized = String(url || "").trim();
  if (!normalized) return;
  preparedByUrl.delete(normalized);
  preparedByUrl.set(normalized, { ...intent, url: normalized });
  trimOldest(preparedByUrl, MAX_PREPARED_URLS);
}

/** Read-only diagnostic lookup for HTMLAudioElement events. */
export function preparedWebPlaybackIntentIdForUrl(url: string): number | null {
  return preparedByUrl.get(String(url || "").trim())?.id ?? null;
}

export function supersededWebPlaybackUrl(intent: WebPlaybackIntent): string {
  const url = `beatgaler-superseded:${intent.id}`;
  rememberPreparedWebPlaybackUrl(url, intent);
  return url;
}

/**
 * Untracked URLs (for example, import previews) are accepted. A tracked Web URL
 * is accepted only for the latest Play intent.
 */
export function shouldAcceptWebPlaybackRequest(beatId: string, urls: readonly string[]): boolean {
  const tracked = urls.map(url => preparedByUrl.get(String(url || "").trim())).find(Boolean);
  if (!tracked) return true;
  return tracked.beatId === beatId && latestIntent?.id === tracked.id && latestIntent.beatId === beatId;
}

export function invalidateWebPlaybackIntentForBeat(beatId: string | null | undefined): void {
  const id = String(beatId || "").trim();
  if (!latestIntent || !id || latestIntent.beatId !== id) return;
  latestIntent = { id: ++nextIntentId, beatId: "" };
}

export function invalidateAllWebPlaybackIntents(): void {
  // Keep the bounded URL -> intent records so late Web URLs remain identifiable
  // as stale. Clearing them would make shared useAudio treat those URLs as
  // untracked sources and accept them again after logout/invalidation.
  latestIntent = { id: ++nextIntentId, beatId: "" };
}
