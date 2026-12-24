// What the account's Gallery tells the funnel (features/analytics): that it was opened and how full it is, how far an import gets, and the
// first beat played. Only steps and counts by range: never a beat's name, its id or a file.
import { useEffect, useRef } from "react";
import { beatsRange, track } from "../../analytics/analytics";
import { roomFor, type BulkLimits, type BulkState } from "../../import/bulk/bulkImport";

export function useGalleryFunnel({ beats, adding, reviewId, playing, folder: { state: folder, limits } }: {
  /** The library's size once the server confirmed it; null until then. */
  beats: number | null;
  /** «Add beat» is open. */
  adding: boolean;
  /** The beat being reviewed before it is saved. */
  reviewId: string | null;
  playing: boolean;
  /** The folder being added, and the plan's limits. */
  folder: { state: Pick<BulkState, "phase" | "beats" | "used" | "added" | "remaining" | "full" | "error">; limits: BulkLimits | null };
}): void {
  const opened = useRef(false), played = useRef(false);
  useEffect(() => {
    if (beats === null || opened.current) return;
    opened.current = true;
    track("gallery_opened", { beats: beatsRange(beats) });
  }, [beats]);
  useEffect(() => { if (adding) track("add_opened", { place: "gallery" }); }, [adding]);
  useEffect(() => { if (reviewId) track("review_opened", { place: "gallery" }); }, [reviewId]);
  useEffect(() => {
    if (!playing || played.current) return;
    played.current = true;
    track("beat_played", { place: "gallery" });
  }, [playing]);
  // A folder: what was found and whether it fits in the plan, and how it ended.
  const { phase } = folder;
  useEffect(() => {
    if (phase === "ready" && !folder.error) track("folder_read", { found: beatsRange(folder.beats.length), fits: roomFor(folder, limits).fits });
    else if (phase === "done") track("folder_finished", { added: beatsRange(folder.added), missing: beatsRange(folder.remaining.length), full: folder.full });
  }, [phase]);
}
