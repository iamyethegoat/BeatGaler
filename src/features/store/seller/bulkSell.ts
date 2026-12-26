// Puts many beats on sale: the store takes one beat at a time, so they go a few at once. A beat that cannot be sold never stops the rest.
import type { CatalogBeatDto } from "../../library/catalog/catalogApi";
import { CatalogApiError } from "../../library/catalog/catalogHttp";
import type { CatalogMutations } from "../../library/catalog/catalogMutations";
import type { ListingTiers, SaleOptions, SellerApi } from "./sellerApi";
import { beatsOf } from "../../../lib/words";

const AT_ONCE = 4;
export interface SaleBeat { id: string; version: string; public: boolean; copy: boolean; hasWav: boolean; hasStems: boolean }
export const saleBeat = (beat: CatalogBeatDto): SaleBeat =>
  ({ id: beat.id, version: beat.version, public: beat.visibility === "PUBLIC", copy: Boolean(beat.copy), hasWav: beat.hasWav, hasStems: beat.hasStems });
export interface BulkResult { sold: number; /** Kept private by their folder. */ inFolder: number; failed: number }

export async function sellBeats({ beats, tiers, options, api, mutations, onProgress, stopped = () => false }: {
  /** Mine and public, or private ones to make public first. */ beats: readonly SaleBeat[]; tiers: ListingTiers; options?: SaleOptions; api: Pick<SellerApi, "sell">; mutations: Pick<CatalogMutations, "patchBeat">;
  onProgress?: (done: number) => void; /** The window was closed: what is under way ends and nothing else starts. */ stopped?: () => boolean;
}): Promise<BulkResult> {
  const result: BulkResult = { sold: 0, inFolder: 0, failed: 0 };
  const queue = [...beats];
  let done = 0;
  const one = async (beat: SaleBeat) => {
    if (!beat.public) {
      const made = await mutations.patchBeat({ beatId: beat.id, expectedVersion: beat.version, sharing: { privacy: "PUBLIC" } });
      if (made.status !== "ok") {
        if ("code" in made.error && made.error.code === "FOLDER_CONTROLS_VISIBILITY") result.inFolder++; else result.failed++;
        return;
      }
    }
    try { await api.sell(beat.id, tiers, options); result.sold++; }
    catch (error) {
      if (error instanceof CatalogApiError && error.status === 401) throw error;
      result.failed++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, queue.length) }, async () => {
    while (queue.length && !stopped()) { await one(queue.shift()!); onProgress?.(++done); }
  }));
  return result;
}

export function bulkText({ sold, inFolder, failed }: BulkResult): string {
  const left = [inFolder ? `${beatsOf(inFolder)} in a private folder` : "", failed ? `${beatsOf(failed)} failed: try again` : ""].filter(Boolean).join(", ");
  return `${sold ? `${beatsOf(sold)} on sale` : "Nothing was put on sale"}${left ? `. Not on sale: ${left}` : ""}`;
}
