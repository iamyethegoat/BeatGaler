// How the Drawer saves, the same for one beat and for several: what it hands over, the tags still being typed, and Enter.
import { useCallback, useEffect, useRef } from "react";
import { cleanTags, normalizeTag, validateTag } from "../../lib/metadataValidation";
import type { PlatformBeatEditFiles, PlatformCloudCommitProgress } from "../../platform/contracts";
import type { Beat } from "../../types";

export type BeatPrivacy = NonNullable<Beat["visibility"]>;
/** What «Edit N beats» changes in every selected beat: tags to add or to take off (never the whole set), stars and visibility. */
export interface BulkChange { tagsOp?: { op: "add" | "remove"; tags: string[] }; rating?: number; privacy?: BeatPrivacy }

type SaveProgress = (progress: PlatformCloudCommitProgress) => void;
export type WebDrawerSave = (request:
  | {
    kind: "edit"; original: Beat; updated: Beat; files: PlatformBeatEditFiles; artworkRemoved: boolean; onProgress: SaveProgress;
    /** The version the save must match (If-Match), when Edit knows it. */ expectedVersion?: string;
  }
  | { kind: "bulk"; change: BulkChange }
  | { kind: "review"; updated: Beat; onProgress: SaveProgress }
) => Promise<void> | void;

export const OFFLINE_SAVE = "Connect to the internet before saving changes. Offline mode is read-only.";
export const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** The confirmed tags and the one that was written without pressing Enter, which is saved too; or why that one is not a tag. */
export function tagsToSave(tags: string[], typed: string): { tags: string[]; error?: undefined } | { error: string } {
  if (!typed.trim()) return { tags: cleanTags(tags).tags };
  const check = validateTag(typed);
  if (check.valid === false) return { error: `Invalid tag — ${check.reason}` };
  const known = tags.map(normalizeTag).includes(check.normalized);
  return { tags: cleanTags(known ? tags : [...tags, check.normalized]).tags };
}

/** `save`, from its button or with Enter in any field (`enter`), one at a time: Enter arrives again before «Saving…» is drawn, and a
 *  second save would clash with the first. */
export function useDrawerSave(save: () => Promise<void>, enter: boolean): () => void {
  const latest = useRef(save);
  latest.current = save;
  const running = useRef(false);
  const run = useCallback(() => {
    if (running.current) return;
    running.current = true;
    void latest.current().finally(() => { running.current = false; });
  }, []);
  useEffect(() => {
    if (!enter) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Enter") return;
      const target = event.target as HTMLElement;
      if (target?.closest("[data-prevent-enter-save='true']")) return;
      if (target?.closest("textarea, button, a[href]")) return; // Enter is that button's or that link's
      event.preventDefault();
      run();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enter, run]);
  return run;
}
