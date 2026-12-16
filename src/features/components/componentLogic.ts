import { isBeatPlaybackBlocked } from "../playback/playbackReadiness.js";

export function beatCardPlaybackBlocked(
  beat: { cloud_status?: string | null },
  slotUpdating: boolean,
): boolean {
  return isBeatPlaybackBlocked(beat) || slotUpdating;
}

export type ReviewFooterInput = {
  mutationAllowed: boolean;
  saving: boolean;
  isBulk: boolean;
  /** Several beats: how many things there are to apply (tags, rating). */
  bulkFieldCount: number;
  bpmValid: boolean;
  keyValid: boolean;
  reviewCurrent?: number;
  reviewTotal?: number | null;
  hasOnSaveAll: boolean;
  pendingFileCount: number;
};

export function getReviewFooterState(input: ReviewFooterInput): {
  disabled: boolean;
  label: string;
  canSaveAll: boolean;
} {
  const hasReview = input.reviewCurrent !== undefined;
  const disabled =
    !input.mutationAllowed ||
    input.saving ||
    (input.isBulk ? input.bulkFieldCount === 0 : !input.bpmValid || !input.keyValid);

  const label = !input.mutationAllowed
    ? "Internet connection required"
    : input.saving
      ? "Saving…"
      : input.isBulk
        ? "Save"
        : hasReview
          ? input.reviewTotal === null || input.reviewTotal === undefined
            ? "Save"
            : input.reviewCurrent === input.reviewTotal
              ? "Save and finish"
              : "Save and next"
          : input.pendingFileCount > 0
            ? `Save changes (${input.pendingFileCount} file${input.pendingFileCount > 1 ? "s" : ""} pending)`
            : "Save changes";

  const canSaveAll =
    hasReview &&
    input.reviewTotal !== null &&
    input.reviewTotal !== undefined &&
    input.reviewCurrent! < input.reviewTotal &&
    input.hasOnSaveAll;

  return { disabled, label, canSaveAll };
}

export function reviewHeaderLabel(input: {
  reviewCurrent?: number;
  reviewTotal?: number | null;
  isBulk: boolean;
  selectedBeatsCount: number;
  isEdit: boolean;
}): string {
  if (input.reviewCurrent !== undefined) {
    return `Review beat ${input.reviewCurrent}${input.reviewTotal !== null && input.reviewTotal !== undefined ? ` of ${input.reviewTotal}` : ""}`;
  }
  if (input.isBulk) return `Edit ${input.selectedBeatsCount} beats`;
  return input.isEdit ? "Edit metadata" : "Beat detail";
}

export function playerToggleTitle(playing: boolean): "Play" | "Pause" {
  return playing ? "Pause" : "Play";
}

export function playerMetaLabel(key: string, bpm: string): string {
  return `${key || "Unknown Key"} • ${bpm || "--"} BPM`;
}
