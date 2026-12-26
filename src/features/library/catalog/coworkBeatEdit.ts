// Edit on someone else's beat through a Cowork grant: what Edit takes for it (Drawer props `onWebSave`, `conflict`,
// `expectedVersion`). Same conflict window as the owner's own beats (EditConflict.tsx); the version history comes through the grant
// (useOwnerBeatEdit `shared`, restore included). Metadata: a PATCH on the grant with the owner's era/epoch, If-Match of the version read and a key
// repeated on a retry (catalogCoworkApi). The stars are MINE (owner's decision, 2026-12-19: everyone rates for themselves): they never go
// in the PATCH; a change of them is my own rateBeat, after the rest is saved, and the owner's rating never changes. Files and a new
// cover: the same REPLACE as the owner's, on the grant (/cowork/:grantId/operations, my own Direct session) through `files.replaceFor`; removing the cover goes in the PATCH. Without
// `files` (no Direct transport here) a change of files or cover is refused, saying so.
import type { Beat } from "../../../types";
import type { WebDrawerSave } from "../../../components/drawer/drawerSave";
import type { EditConflictPort } from "../../../components/EditConflict";
import { isEditConflict, markEditConflict } from "../../../lib/editConflict";
import { messageOf } from "../../../lib/errorCode";
import { defaultIdempotencyKey } from "../../../lib/idempotencyKey";
import { CatalogApiError } from "./catalogHttp";
import { coworkTarget, type CatalogCoworkApi, type CoworkBeat, type CoworkBeatRead, type CoworkPatch, type CoworkTarget } from "./catalogCoworkApi";
import { createCatalogMutations, metadataPatch, type CatalogMutations } from "./catalogMutations";
import { createCatalogTransfer, type CatalogTransferOptions } from "./catalogTransfer";
import type { CatalogCommandsApi } from "./catalogCommandsApi";
import { prepareCatalogFiles } from "./catalogFilePrep";
import { prepareProjectForBeat } from "./catalogProjectMerge";
import { dataUrlToFile } from "./catalogFileKinds";
import { pendingTransferNotice } from "./catalogBeatEditor";

const COWORK_FILES_LATER = "Files and the cover of a shared beat can't be changed from here yet. Your other changes are still here.";

/** Replaces files of the owner's beat through one grant (catalogMutations.replaceBeat on a transfer with `target`). */
export type CoworkReplace = CatalogMutations["replaceBeat"];
export interface CoworkFilesPort {
  /** A replace on the grant as it is now (its version changes when it is read again after a conflict). */
  replaceFor(target: CoworkTarget): CoworkReplace;
  /** The beat's current PROJECT, read through the grant: a DAW file joins it, as on the owner's own beats. */
  loadProject(): Promise<File | null>;
}

/**
 * One per account (createCatalogServices, only with Cowork and Direct): each grant gets its own mutations under
 * `${account}:cowork:${grantId}`, so its pending operations never mix with mine, and its commands reach nothing of my library (a replace
 * without files would be a PATCH there; the shared beat's PATCH goes through the grant instead).
 */
export function createCoworkReplacer({ transfer, accountId }: { transfer: Omit<CatalogTransferOptions, "target">; accountId: string }) {
  const refuse = () => Promise.reject(new Error("A shared beat changes only through its grant."));
  const noLibrary = new Proxy({}, { get: () => refuse }) as CatalogCommandsApi;
  return (target: CoworkTarget): CoworkReplace => createCatalogMutations({
    commands: noLibrary, transfer: createCatalogTransfer({ ...transfer, target }), accountId: () => `${accountId}:cowork:${target.grantId}`, prepareFiles: prepareCatalogFiles,
  }).replaceBeat;
}

/** The shared beat's metadata on the Beat Edit shows, with MY stars on it (everything else, like the cover, stays as shown). */
export function withCoworkMetadata(shown: Beat, beat: CoworkBeat): Beat {
  const m = beat.metadata;
  return { ...shown, ...(beat.myRating !== undefined && { rating: beat.myRating }), ...(m.name !== undefined && { name: m.name }), ...(m.bpm !== undefined && { bpm: m.bpm }), ...(m.key !== undefined && { key: m.key }),
    ...(m.tags !== undefined && { tags: [...m.tags] }), ...(m.color && { color: m.color }), ...(m.color2 && { color2: m.color2 }) };
}

const newCover = (original: Beat, updated: Beat) =>
  Boolean(updated.image_base64) && updated.image_base64 !== original.image_base64 && String(updated.image_base64).startsWith("data:");

/** What a REPLACE on the grant ended as: its new version, or the conflict window, or an error that says what happened. */
function versionOf(outcome: Awaited<ReturnType<CoworkReplace>>, name: string): string {
  if (outcome.status === "committed") return outcome.version;
  const error = "error" in outcome ? outcome.error : null;
  if (outcome.status === "conflict") throw markEditConflict(error ?? new CatalogApiError(409, "VERSION_CONFLICT", "The beat changed meanwhile.", {}));
  if (outcome.status === "uncertain" || outcome.status === "timeout" || outcome.status === "blocked") throw Object.assign(new Error(pendingTransferNotice(name)), { pending: true });
  throw new Error(`Not saved: ${(error?.message ?? `the upload ended as ${outcome.status}`).replace(/\.$/, "")}. Your changes are still here.`);
}

export function createCoworkBeatEdit({ cowork, read, historyKept = false, files = null, newKey = defaultIdempotencyKey }: {
  cowork: Pick<CatalogCoworkApi, "getBeat" | "patchBeat" | "rateBeat">;
  /** The read that opened Edit (getBeat or one item of listBeats with its grant head). */
  read: CoworkBeatRead;
  /** The owner's history keeps the version a «Save mine» replaces (the server announces `history`). */
  historyKept?: boolean;
  /** Files and cover through the grant; null: they can't be changed here. */
  files?: CoworkFilesPort | null;
  newKey?: () => string;
}): { onWebSave: WebDrawerSave; conflict: EditConflictPort; expectedVersion: string } {
  let target = coworkTarget(read);
  let version = read.beat.version;
  let hasProject = read.beat.slots.some((slot) => slot.role === "PROJECT");
  const beatId = read.beat.beatId;
  const keys = new Map<string, string>(); // a retry of the same change repeats its key

  async function patch(change: CoworkPatch, expectedVersion: string): Promise<string> {
    const attempt = JSON.stringify([target.grantId, target.grantVersion, expectedVersion, change]);
    const idempotencyKey = keys.get(attempt) ?? newKey();
    keys.set(attempt, idempotencyKey);
    try {
      return (await cowork.patchBeat(target, beatId, { expectedVersion, patch: change, idempotencyKey })).version;
    } catch (error) {
      // The beat (or the grant) changed meanwhile: Edit asks what to do; nothing is sent again by itself.
      if (error instanceof CatalogApiError && error.code === "VERSION_CONFLICT") throw markEditConflict(error);
      throw error;
    }
  }

  const onWebSave: WebDrawerSave = async (request) => {
    if (request.kind !== "edit") throw new Error("Only one shared beat is edited at a time.");
    const { original, files: picked, artworkRemoved, onProgress } = request;
    const stars = request.updated.rating !== original.rating ? request.updated.rating : null; // mine, apart from the owner's beat
    const updated: Beat = { ...request.updated, rating: original.rating };
    const cover = newCover(original, updated) ? dataUrlToFile(String(updated.image_base64), updated.name) : null;
    const anyFiles = Boolean(picked.MASTER || picked.WAV || picked.PROJECT || cover);
    if (anyFiles && !files) throw new Error(COWORK_FILES_LATER);
    const { rating: _rating, ...fields } = metadataPatch(original, updated);
    let expectedVersion = request.expectedVersion ?? version;
    const rate = async () => { if (stars !== null) await cowork.rateBeat(target, beatId, stars); };
    // Metadata alone, or with the cover removed: one PATCH. Files then go on top of the version it made, without the metadata again.
    if (artworkRemoved || !anyFiles) {
      const change: CoworkPatch = artworkRemoved ? { ...fields, artwork: null } : fields;
      if (Object.keys(change).length) version = expectedVersion = await patch(change, expectedVersion);
      if (!anyFiles) { await rate(); return; }
    }
    const name = updated.name.trim() || original.name;
    const project = picked.PROJECT ? await prepareProjectForBeat({ beatName: name, incoming: picked.PROJECT, hasProject, loadExisting: files!.loadProject }) : null;
    try {
      const outcome = await files!.replaceFor(target)({ beatId, expectedVersion, original: artworkRemoved ? updated : original, updated, onProgress,
        files: { master: picked.MASTER ?? null, wav: picked.WAV ?? null, project, artwork: cover } });
      version = versionOf(outcome, name);
    } catch (thrown) {
      // Refused when created (If-Match of the beat, or the grant's version): the same conflict window as a PATCH.
      const error = thrown instanceof CatalogApiError && thrown.code === "VERSION_CONFLICT" ? markEditConflict(thrown) : thrown;
      if (!artworkRemoved || isEditConflict(error)) throw error;
      throw Object.assign(new Error(`The cover was removed and the details were saved, but the files were not: ${messageOf(error)}`), { partial: true });
    }
    if (project) hasProject = true;
    await rate();
  };

  const conflict: EditConflictPort = {
    historyKept,
    async readCurrent(shown) {
      const now = await cowork.getBeat(target.grantId, beatId);
      target = coworkTarget(now);
      version = now.beat.version;
      hasProject = now.beat.slots.some((slot) => slot.role === "PROJECT");
      return { beat: withCoworkMetadata(shown, now.beat), version: now.beat.version, savedBy: null };
    },
  };
  return { onWebSave, conflict, expectedVersion: read.beat.version };
}
