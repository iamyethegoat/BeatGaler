// Ola 6 · Edit on someone else's beat through a Cowork grant: what Edit takes for it (Drawer props `onWebSave`, `conflict`,
// `expectedVersion`). Same conflict window as the owner's own beats (EditConflict.tsx); no version history (the owner's alone).
// Metadata only: a PATCH on the grant with the owner's era/epoch, If-Match of the version read and a key repeated on a retry
// (catalogCoworkApi). The rating is the owner's, so it never travels. Files and cover go by the grant's REPLACE (catalogTransfer with
// `target`), which whoever opens Edit for shared beats wires; until then this save refuses them, saying so.
import type { Beat } from "../../../types";
import type { WebDrawerSave } from "../../../components/Drawer";
import type { EditConflictPort } from "../../../components/EditConflict";
import { markEditConflict } from "../../../lib/editConflict";
import { defaultIdempotencyKey } from "../../../lib/idempotencyKey";
import { CatalogApiError } from "./catalogHttp";
import { coworkTarget, type CatalogCoworkApi, type CoworkBeat, type CoworkBeatRead } from "./catalogCoworkApi";
import { metadataPatch } from "./catalogMutations";

const COWORK_FILES_LATER = "Files and the cover of a shared beat can't be changed from here yet. Your other changes are still here.";

/** The shared beat's metadata on the Beat Edit shows (everything else, like the cover, stays as shown). */
function withCoworkMetadata(shown: Beat, beat: CoworkBeat): Beat {
  const m = beat.metadata;
  return { ...shown, ...(m.name !== undefined && { name: m.name }), ...(m.bpm !== undefined && { bpm: m.bpm }), ...(m.key !== undefined && { key: m.key }),
    ...(m.tags !== undefined && { tags: [...m.tags] }), ...(m.color && { color: m.color }), ...(m.color2 && { color2: m.color2 }) };
}

export function createCoworkBeatEdit({ cowork, read, historyKept = false, newKey = defaultIdempotencyKey }: {
  cowork: Pick<CatalogCoworkApi, "getBeat" | "patchBeat">;
  /** The read that opened Edit (getBeat or one item of listBeats with its grant head). */
  read: CoworkBeatRead;
  /** The owner's history keeps the version a «Save mine» replaces (the server announces `history`). */
  historyKept?: boolean;
  newKey?: () => string;
}): { onWebSave: WebDrawerSave; conflict: EditConflictPort; expectedVersion: string } {
  let target = coworkTarget(read);
  let version = read.beat.version;
  const beatId = read.beat.beatId;
  const keys = new Map<string, string>(); // a retry of the same change repeats its key

  const onWebSave: WebDrawerSave = async (request) => {
    if (request.kind !== "edit") throw new Error("Only one shared beat is edited at a time.");
    const { original, updated, files } = request;
    if (Object.keys(files).length || (updated.image_base64 ?? null) !== (original.image_base64 ?? null)) throw new Error(COWORK_FILES_LATER);
    const { rating: _rating, ...patch } = metadataPatch(original, updated);
    if (Object.keys(patch).length === 0) return;
    const expectedVersion = request.expectedVersion ?? version;
    const attempt = JSON.stringify([target.grantId, target.grantVersion, expectedVersion, patch]);
    const idempotencyKey = keys.get(attempt) ?? newKey();
    keys.set(attempt, idempotencyKey);
    try {
      version = (await cowork.patchBeat(target, beatId, { expectedVersion, patch, idempotencyKey })).version;
    } catch (error) {
      // The beat (or the grant) changed meanwhile: Edit asks what to do; nothing is sent again by itself.
      if (error instanceof CatalogApiError && error.code === "VERSION_CONFLICT") throw markEditConflict(error);
      throw error;
    }
  };

  const conflict: EditConflictPort = {
    historyKept,
    async readCurrent(shown) {
      const now = await cowork.getBeat(target.grantId, beatId);
      target = coworkTarget(now);
      version = now.beat.version;
      return { beat: withCoworkMetadata(shown, now.beat), version: now.beat.version, savedBy: null };
    },
  };
  return { onWebSave, conflict, expectedVersion: read.beat.version };
}
