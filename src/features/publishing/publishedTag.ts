// When a beat's video is up on YouTube, the beat gets BeatGaler's «YouTube» tag (owner's decision, 2026-12-19): a real tag, so the
// Gallery filters and searches by it like any other, and the owner takes it off like any other. A tag already there is left as it is.
// Without interface: PublisherPanel calls it once per published beat. A refusal (the beat changed meanwhile, the connection) is tried
// once more on the beat as it is now; after that the beat simply stays without the tag, the video is up all the same.
import type { CatalogBeatDto } from "../library/catalog/catalogApi";
import type { PatchOutcome } from "../library/catalog/catalogMutations";
import type { CatalogMetadataPatch } from "../library/catalog/catalogCommandsApi";
import { YOUTUBE_SYSTEM_TAG, withSystemTag } from "../../lib/systemTags";

export interface PublishedTagPort {
  getBeat(beatId: string): Promise<Pick<CatalogBeatDto, "tags" | "version">>;
  patchBeat(input: { beatId: string; expectedVersion: string; patch: CatalogMetadataPatch }): Promise<PatchOutcome>;
}

/** Adds «YouTube» to the beat's tags; true once the beat has it. */
export async function tagAsPublished(port: PublishedTagPort, beatId: string): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const beat = await port.getBeat(beatId).catch(() => null);
    if (!beat) return false;
    const tags = withSystemTag(beat.tags, YOUTUBE_SYSTEM_TAG);
    if (tags === beat.tags) return true;
    const outcome = await port.patchBeat({ beatId, expectedVersion: beat.version, patch: { tags: [...tags] } }).catch(() => null);
    if (outcome?.status === "ok") return true;
    if (outcome?.status !== "conflict") return false;
  }
  return false;
}
