import type { Beat } from "../../../types";
import type { WebDrawerSave } from "../../../components/Drawer";
import type { PlatformBeatEditFiles, PlatformCloudCommitProgress } from "../../../platform/contracts";
import type { ArtworkDropSource } from "../../dragdrop/browserArtwork";
import { fetchInternetArtworkDataUrl } from "../../artwork/internetArtwork";
import { artworkFromDataUrl, dataUrlToFile, EXT_BY_MIME } from "./catalogFileKinds";
import { classifyDroppedAudio, SUPPORTED_ARTWORK_MIME, type DroppedAudioKind } from "./catalogDropKinds";
import type { CatalogBeatDto } from "./catalogApi";
import type { CatalogBeatDetail, CatalogVersionedItem } from "./catalogCommandsApi";
import { beatFromCatalogDetail, metadataPatch, type CatalogMutations, type PatchOutcome, type TransferOutcome } from "./catalogMutations";
import { prepareProjectForBeat } from "./catalogProjectMerge";
import { errorNotice, progressNotice, successNotice, type Notice } from "../../../lib/notice";
import { coverFileForUpload } from "../../../lib/coverImage";
import { COPY_READ_ONLY_TEXT, createGalleryCopies, type GalleryCopiesPorts } from "./catalogCopies";
import { markEditConflict } from "../../../lib/editConflict";

type PendingReason = "uncertain" | "blocked" | "timeout";
type RejectedReason = "conflict" | "error" | "failed" | "canceled" | "name-taken";
type Rejection = { reading: "rejected"; why: RejectedReason; status: "conflict" | "error" | "failed" | "canceled"; error: unknown };
type Reading =
  | { reading: "success"; status: "committed" | "ok" }
  | { reading: "pending"; why: PendingReason; error: unknown }
  | Rejection;

type EditFailure =
  | { reading: "pending"; why: PendingReason; message: string; partial?: boolean }
  | { reading: "rejected"; why: RejectedReason; message: string; partial?: boolean; originalError?: { value: unknown } };
type EditSuccess = { reading: "success"; status: "committed" | "ok"; artworkRemoved: boolean };
type DropSuccess = EditSuccess & { message: string };
type AudioSuccess = DropSuccess & { kind: DroppedAudioKind; replacedExisting: boolean };
type NotStarted = { reading: "not-started"; why: "cancelled" | "unsupported" };
export type EditResult =
  | (EditSuccess & { message?: string; kind?: DroppedAudioKind; replacedExisting?: boolean })
  | EditFailure
  | NotStarted;

type Detail = CatalogBeatDto & Partial<CatalogBeatDetail>;
type ReplacePort = Pick<CatalogMutations, "getBeat" | "replaceBeat">;
type DrawerPort = ReplacePort & Pick<CatalogMutations, "patchBeat">;
export interface DrawerSaveInput {
  original: Beat;
  updated: Beat;
  files: PlatformBeatEditFiles;
  artworkRemoved: boolean;
  onProgress?: (p: PlatformCloudCommitProgress) => void;
  /** Ola 6 · conflict B: «Save mine» after a conflict saves on top of the version read again, never on the one the gallery still holds. */
  expectedVersion?: string;
}
export interface DrawerSaveDeps {
  mutations: DrawerPort;
  knownDto: (beatId: string) => Detail | undefined;
  loadProject: (beatId: string) => Promise<File | null>;
  dataUrlToFile?: (dataUrl: string, name: string) => File | null;
  errorMessage: (error: unknown) => string;
}
interface AudioEditOptions {
  confirm: (o: { title: string; message: string; confirmLabel: string }) => Promise<boolean>;
  onStart?: () => void;
  onProgress?: (text: string) => void;
}
export interface BeatEditor {
  saveDrawer(input: DrawerSaveInput | { mode: "manual"; updated: Beat }): Promise<EditResult>;
  replaceAudio(beatId: string, file: File, options: AudioEditOptions): Promise<EditResult>;
  replaceArtwork(beatId: string, sources: ArtworkDropSource[] | Promise<ArtworkDropSource[]>): Promise<EditResult>;
  trash(items: CatalogVersionedItem[]): Promise<EditResult>;
}

const errorText = (error: unknown): string => String((error as { message?: unknown })?.message ?? error);
const unreadableBeat = (error: unknown): string => `Couldn't read the beat: ${errorText(error)}`;
const isNameTaken = (error: unknown) => (error as { code?: unknown })?.code === "NAME_TAKEN";

/** Una transferencia pendiente puede confirmarse y nunca se reenvía. */
export function readOutcome(outcome: { thrown: unknown }): Rejection;
export function readOutcome(outcome: TransferOutcome | PatchOutcome | { thrown: unknown }): Reading;
export function readOutcome(outcome: TransferOutcome | PatchOutcome | { thrown: unknown }): Reading {
  if ("thrown" in outcome) {
    const error = outcome.thrown;
    return { reading: "rejected", status: "error", why: isNameTaken(error) ? "name-taken" : "error", error };
  }
  const { status } = outcome;
  const error = "error" in outcome ? outcome.error : undefined;
  switch (status) {
    case "committed":
    case "ok":
      return { reading: "success", status };
    case "uncertain":
    case "blocked":
    case "timeout":
      return { reading: "pending", why: status, error };
    case "conflict":
      return { reading: "rejected", status, why: status, error };
    case "error":
    case "failed":
    case "canceled":
      return { reading: "rejected", status, why: isNameTaken(error) ? "name-taken" : status, error };
  }
}

function editFailure(result: Exclude<Reading, { reading: "success" }>, message: string): EditFailure {
  if (result.reading === "pending") return { reading: "pending", why: result.why, message };
  return { reading: "rejected", why: result.why, message };
}

function thrownFailure(error: unknown, message = errorText(error), preserveError = false): EditFailure {
  const result = readOutcome({ thrown: error });
  return {
    reading: result.reading, why: result.why, message,
    ...(preserveError ? { originalError: { value: error } } : {}),
  };
}

function versionedDetail(detail: Detail) {
  return { beatId: detail.id, expectedVersion: detail.version, original: beatFromCatalogDetail(detail, null) };
}

const dropMessages = {
  audio: {
    conflict: "This beat changed on another device; nothing was replaced. Try again.",
    pending: "The replacement is still being confirmed; don't repeat it. The file will update if it was received.",
    current: "the beat keeps its current file.",
  },
  artwork: {
    conflict: "This beat changed on another device; the artwork was not changed. Try again.",
    pending: "The change is still being confirmed; don't repeat it. The artwork will update if it was received.",
    current: "the beat keeps its current artwork.",
  },
};

function readDrop(outcome: TransferOutcome | PatchOutcome, intent: keyof typeof dropMessages): EditSuccess | EditFailure {
  const result = readOutcome(outcome);
  const text = dropMessages[intent];
  if (result.reading === "pending") return editFailure(result, text.pending);
  // Un PATCH no confirma que se reemplazó el archivo soltado.
  if (result.reading === "success") return result.status === "committed"
    ? { ...result, artworkRemoved: false }
    : { reading: "rejected", why: "failed", message: `The operation ended as ${result.status}; ${text.current}` };
  return editFailure(result, result.status === "conflict" ? text.conflict : `The operation ended as ${result.status}; ${text.current}`);
}

async function editDroppedAudio(
  mutations: ReplacePort, beatId: string, file: File, { confirm, onStart, onProgress }: AudioEditOptions,
  loadProject?: DrawerSaveDeps["loadProject"],
): Promise<AudioSuccess | EditFailure | NotStarted> {
  const kind = classifyDroppedAudio(file);
  if (!kind) return { reading: "not-started", why: "unsupported" };
  let detail;
  try { detail = await mutations.getBeat(beatId); }
  catch (e) { return thrownFailure(e, unreadableBeat(e)); }
  const hadWav = Boolean(detail.hasWav);
  const replacing = kind === "MP3" || (kind === "WAV" ? hadWav : Boolean(detail.hasProject));
  const ok = await confirm({
    title: kind === "MP3" ? "Replace MP3?" : kind === "PROJECT" ? (replacing ? "Replace project?" : "Add project?") : hadWav ? "Replace WAV?" : "Add WAV?",
    message: kind === "MP3"
      ? `Replace the MP3 of “${detail.name}” with “${file.name}”? The current file is kept until the new one is saved.`
      : kind === "PROJECT"
        ? (replacing ? `Replace the project of “${detail.name}” with “${file.name}”? The current file is kept until the new one is saved.` : `Add “${file.name}” as the project of “${detail.name}”?`)
        : hadWav
          ? `Replace the WAV of “${detail.name}” with “${file.name}”? The current file is kept until the new one is saved.`
          : `Add “${file.name}” as the WAV of “${detail.name}”?`,
    confirmLabel: replacing ? "Replace" : "Add",
  });
  if (!ok) return { reading: "not-started", why: "cancelled" };
  onStart?.();
  const target = versionedDetail(detail);
  try {
    const project = kind === "PROJECT" ? await prepareProjectForBeat({
      beatName: detail.name, incoming: file, hasProject: Boolean(detail.hasProject),
      loadExisting: () => loadProject?.(beatId) ?? Promise.resolve(null),
    }) : null;
    const outcome = await mutations.replaceBeat({
      ...target, beatId, updated: target.original,
      files: kind === "WAV" ? { wav: file } : kind === "PROJECT" ? { project } : { master: file },
      onProgress: (p) => onProgress?.(`${p.stage} ${Math.round((p.uploadedBytes / Math.max(1, p.totalBytes)) * 100)}%`),
    });
    const result = readDrop(outcome, "audio");
    if (result.reading !== "success") return result;
    const message = kind === "MP3" ? "MP3 replaced."
      : kind === "PROJECT" ? (replacing ? "PROJECT replaced." : "PROJECT added.")
      : replacing ? "WAV replaced." : "WAV added.";
    return { ...result, kind, replacedExisting: replacing, message };
  } catch (e) { return thrownFailure(e); }
}

async function editArtworkFile(mutations: ReplacePort, beatId: string, file: File): Promise<DropSuccess | EditFailure> {
  let detail;
  try { detail = await mutations.getBeat(beatId); }
  catch (e) { return thrownFailure(e, unreadableBeat(e)); }
  const target = versionedDetail(detail);
  try {
    const outcome = await mutations.replaceBeat({ ...target, beatId, updated: target.original, files: { artwork: file } });
    const result = readDrop(outcome, "artwork");
    return result.reading === "success" ? { ...result, message: "Artwork updated." } : result;
  } catch (e) { return thrownFailure(e); }
}

const MIME_BY_EXT: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", bmp: "image/bmp", gif: "image/gif", avif: "image/avif" };
/** Archivo de imagen con tipo MIME explícito y compatible; null si no lo es. */
export function normalizeArtworkFile(file: File): File | null {
  const ext = /\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase() ?? "";
  const type = (file.type || MIME_BY_EXT[ext] || "").toLowerCase();
  if (!SUPPORTED_ARTWORK_MIME.has(type)) return null;
  return file.type === type ? file : new File([file], file.name || `artwork.${EXT_BY_MIME[type]}`, { type });
}

/** Primera fuente utilizable (archivo local o URL de una página); un fallo de una no impide probar la siguiente. */
export async function resolveArtworkFile(sources: ArtworkDropSource[]): Promise<File> {
  const errors: string[] = [];
  for (const source of sources) {
    try {
      const file = source.kind === "file" ? normalizeArtworkFile(source.file) : artworkFromDataUrl(/^data:image\//i.test(source.url) ? source.url : await fetchInternetArtworkDataUrl(source.url));
      if (file && file.size > 0) return file;
      errors.push(`${source.kind}: unsupported image format`);
    } catch (e) { errors.push(`${source.kind}: ${errorText(e)}`); }
  }
  throw new Error(errors.length ? errors.join(" | ") : "No usable image was found in what you dropped.");
}

/** Transferencia retenida que aún puede confirmarse (RECONCILE / tiempo agotado): nunca se reenvía. */
export const pendingTransferNotice = (name: string) => `The upload of "${name}" is still being confirmed. Nothing is resent or deleted: the beat will appear if it was received; otherwise you'll be told.`;

const drawerConflict = "This beat changed on another device. Your changes are still here: review them and save again.";
const artworkChanged = (shown: Beat, updated: Beat) =>
  Boolean(updated.image_base64) && updated.image_base64 !== shown.image_base64 && String(updated.image_base64).startsWith("data:");

function readDrawer(outcome: TransferOutcome | PatchOutcome, errorMessage: DrawerSaveDeps["errorMessage"], name: string, manual = false): EditSuccess | EditFailure {
  const result = readOutcome(outcome);
  if (result.reading === "success") return { ...result, artworkRemoved: false };
  if (result.reading === "pending") return editFailure(result, manual
    ? isNameTaken(result.error) ? errorMessage(result.error) : `The operation ended as ${result.why}; the server keeps the result.`
    : pendingTransferNotice(name));
  if (result.status === "conflict") return editFailure(result, drawerConflict);
  if (result.status === "error" || (manual && result.why === "name-taken")) return editFailure(result, errorMessage(result.error));
  if (manual) return editFailure(result, `The operation ended as ${result.status}; the server keeps the result.`);
  return editFailure(result, `Not saved: ${result.error ? errorMessage(result.error) : `the operation ended as ${result.status}`}. Your changes are still here.`);
}

async function saveFiles(deps: DrawerSaveDeps, detail: Detail, { original: shown, updated, files, onProgress }: DrawerSaveInput): Promise<EditSuccess | EditFailure> {
  const target = versionedDetail(detail);
  const project = files.PROJECT ? await prepareProjectForBeat({
    beatName: detail.name, incoming: files.PROJECT, hasProject: Boolean(detail.hasProject), loadExisting: () => deps.loadProject(detail.id),
  }) : null;
  let outcome;
  try {
    outcome = await deps.mutations.replaceBeat({
      ...target, updated, onProgress, files: {
        master: files.MASTER ?? null, wav: files.WAV ?? null, project,
        artwork: artworkChanged(shown, updated) ? (deps.dataUrlToFile ?? dataUrlToFile)(String(updated.image_base64), updated.name) : null,
      },
    });
  } catch (e) { return thrownFailure(e, deps.errorMessage(e)); }
  return readDrawer(outcome, deps.errorMessage, updated.name);
}

async function editDrawer(deps: DrawerSaveDeps, input: DrawerSaveInput | { mode: "manual"; updated: Beat }): Promise<EditSuccess | EditFailure> {
  const { updated } = input;
  try {
    const known = deps.knownDto(updated.id);
    if ("mode" in input) {
      if (!known) return thrownFailure(new Error("This beat is no longer loaded; open it again."));
      const { original, ...target } = versionedDetail(known);
      const outcome = artworkChanged(original, updated)
        ? await deps.mutations.replaceBeat({ ...target, original, updated, files: { artwork: dataUrlToFile(String(updated.image_base64), updated.name) } })
        : await deps.mutations.patchBeat({ ...target, patch: metadataPatch(original, updated) });
      return readDrawer(outcome, deps.errorMessage, updated.name, true);
    }

    const detail = input.expectedVersion !== undefined ? { ...await deps.mutations.getBeat(updated.id), version: input.expectedVersion } : known ?? await deps.mutations.getBeat(updated.id);
    if (!input.artworkRemoved) return await saveFiles(deps, detail, input);

    // Portada y metadatos viajan en el mismo PATCH. Los archivos usan la versión ya confirmada.
    const { original, ...target } = versionedDetail(detail);
    const patch = await deps.mutations.patchBeat({ ...target, patch: { ...metadataPatch(original, updated), artwork: null } });
    const first = readDrawer(patch, deps.errorMessage, updated.name);
    if (first.reading !== "success") return first;
    const { MASTER, WAV, PROJECT } = input.files;
    if (!MASTER && !WAV && !PROJECT) return { ...first, artworkRemoved: true };

    let second;
    try {
      const confirmed = await deps.mutations.getBeat(detail.id);
      second = await saveFiles(deps, confirmed, { ...input, updated: { ...updated, image_base64: null } });
    } catch (e) { second = thrownFailure(e); }
    if (second.reading === "success") return { ...second, status: "committed", artworkRemoved: true };
    return { ...second, partial: true, message: `The artwork was removed and the details were saved, but the files were not: ${second.message}` };
  } catch (e) { return thrownFailure(e, errorText(e), true); }
}

export function drawerEditError(result: Exclude<EditResult, { reading: "success" }>, manual = false): unknown {
  if (result.reading === "not-started") return new Error(result.why);
  if (result.reading === "rejected" && result.originalError) return result.originalError.value;
  const error = new Error(result.message);
  if (manual) return error;
  if (result.partial) return Object.assign(error, { partial: true, pending: result.reading === "pending" || undefined });
  if (result.reading === "pending") return Object.assign(error, { pending: true });
  return result.why === "conflict" ? markEditConflict(error) : error;
}

export function createBeatEditor(deps: DrawerSaveDeps & { mutations: Pick<CatalogMutations, "trashBeats"> }): BeatEditor {
  const { mutations, loadProject } = deps;
  return {
    saveDrawer: (input) => editDrawer(deps, input),
    replaceAudio: (beatId, file, options) => editDroppedAudio(mutations, beatId, file, options, loadProject),
    async replaceArtwork(beatId, sources) {
      try { return await editArtworkFile(mutations, beatId, await coverFileForUpload(await resolveArtworkFile(await sources))); }
      catch (e) { return thrownFailure(e); }
    },
    async trash(items) {
      try {
        const result = await mutations.trashBeats(items);
        if (result.status === "CONFLICT") return {
          reading: "rejected", why: "conflict", message: "Your library changed on another device; check before deleting.",
        };
        if (result.status === "PARTIAL") return { reading: "rejected", why: "failed", message: "", partial: true };
        return { reading: "success", status: "ok", artworkRemoved: false };
      } catch (e) { return thrownFailure(e); }
    },
  };
}

type EditEffects = { refresh?: boolean; finishBusy?: boolean; complete?: boolean; forgetArtwork?: boolean; throw?: boolean };
const editEffects = {
  audio: {
    success: { finishBusy: true, complete: true, refresh: true },
    pending: { finishBusy: true },
    rejected: { finishBusy: true },
    "not-started": {},
  },
  artwork: {
    success: { finishBusy: true, complete: true, refresh: true },
    pending: { finishBusy: true },
    rejected: { finishBusy: true },
    "not-started": { finishBusy: true },
  },
  drawer: {
    success: { refresh: true, forgetArtwork: true },
    pending: { refresh: true, throw: true },
    rejected: { throw: true },
    "not-started": { throw: true },
  },
  manual: {
    success: { refresh: true },
    pending: { throw: true },
    rejected: { throw: true },
    "not-started": { throw: true },
  },
  trash: {
    success: { refresh: true },
    pending: {},
    rejected: {},
    "not-started": {},
  },
} satisfies Record<string, Record<EditResult["reading"], EditEffects>>;

function effectsFor(intent: keyof typeof editEffects, result: EditResult): EditEffects {
  const effects: EditEffects = editEffects[intent][result.reading];
  if (intent === "drawer" && (result.reading === "rejected" || result.reading === "pending") && result.partial) {
    return { ...effects, refresh: true, forgetArtwork: true };
  }
  if (intent === "trash" && result.reading === "rejected" && (result.why === "conflict" || result.partial)) {
    return { ...effects, refresh: true };
  }
  return effects;
}
interface GalleryBeatEditorPorts {
  mutations: DrawerPort & Pick<CatalogMutations, "trashBeats" | "listBeatFiles"> & GalleryCopiesPorts["mutations"];
  setDrawer: GalleryCopiesPorts["setDrawer"];
  media: { downloadFile(fileId: string): Promise<{ blob: Blob }> };
  knownDto: DrawerSaveDeps["knownDto"];
  errorMessage: DrawerSaveDeps["errorMessage"];
  refreshAfterMutation(): void;
  setNotice(value: Notice | null): void;
  confirm: AudioEditOptions["confirm"];
  setBusy(beatId: string, busy: boolean, complete?: boolean): void;
  onTrashConfirmed(beatId: string): void;
  forgetArtworkOf(beatId: string): void;
}

export function createGalleryBeatEditor({
  mutations, media, knownDto, errorMessage, refreshAfterMutation, setNotice, confirm, setBusy,
  onTrashConfirmed, forgetArtworkOf, setDrawer,
}: GalleryBeatEditorPorts) {
  const editor = createBeatEditor({
    mutations, knownDto, errorMessage,
    async loadProject(beatId) {
      const files = await mutations.listBeatFiles(beatId);
      const project = files.find((file) => file.role === "PROJECT" && file.current);
      if (!project) return null;
      const { blob } = await media.downloadFile(project.fileId);
      return new File([blob], project.filename || "project.zip", { type: "application/zip" });
    },
  });

  async function commitDrawerCloudMutation(updated: Beat) {
    const result = await editor.saveDrawer({ mode: "manual", updated });
    const effects = effectsFor("manual", result);
    if (effects.throw && result.reading !== "success") throw drawerEditError(result, true);
    if (effects.refresh) refreshAfterMutation();
  }

  function deleteBeat(beat: Beat) {
    const dto = knownDto(beat.id);
    if (!dto) return;
    void editor.trash([{ beatId: dto.id, expectedVersion: dto.version }]).then((result) => {
      if (result.reading === "success") onTrashConfirmed(dto.id);
      if (result.reading === "rejected" && !result.partial) setNotice(errorNotice(result.message));
      if (effectsFor("trash", result).refresh) refreshAfterMutation();
    }).catch((error) => setNotice(errorNotice(errorText(error))));
  }

  async function saveDrawerToCatalog(input: DrawerSaveInput) {
    const result = await editor.saveDrawer(input);
    const effects = effectsFor("drawer", result);
    if (effects.forgetArtwork && (result.reading !== "success" || result.artworkRemoved)) forgetArtworkOf(input.updated.id);
    if (effects.refresh) refreshAfterMutation();
    if (effects.throw && result.reading !== "success") throw drawerEditError(result);
  }

  // Ola 6 · the stars of my own card (owner's decision, 2026-12-19): the same PATCH as Edit, on the version the Gallery shows (one
  // Idempotency-Key per click). A 409 is never written over: the Gallery reloads and the card goes back to what is saved. A second click
  // before the reload waits for the first and goes on the version that click saved (my own write is no conflict).
  const starWrites = new Map<string, { tail: Promise<void>; read: string; saved: string | null }>();
  function rateBeat(beat: Beat, stars: number): Promise<void> {
    const own = starWrites.get(beat.id) ?? { tail: Promise.resolve(), read: "", saved: null };
    starWrites.set(beat.id, own);
    const write = own.tail.catch(() => {}).then(async () => {
      const dto = knownDto(beat.id);
      if (!dto) { setNotice(errorNotice("This beat is no longer loaded; try again.")); throw new Error("not loaded"); }
      const expectedVersion = own.saved && own.read === dto.version ? own.saved : dto.version;
      const result = await mutations.patchBeat({ beatId: dto.id, expectedVersion, patch: { rating: stars } });
      if (result.status === "ok") {
        own.read = dto.version; own.saved = result.beat?.version ?? null;
        refreshAfterMutation();
        return;
      }
      if (result.status === "conflict") {
        setNotice(errorNotice("This beat changed on another device; its stars are as saved there."));
        refreshAfterMutation();
      } else setNotice(errorNotice("Couldn't save the stars. Try again."));
      throw result.error;
    });
    own.tail = write;
    return write;
  }

  // A saved copy keeps the author's files and cover (Galer Cloud refuses too: COPY_READ_ONLY): said here, before asking or sending anything.
  const refusesCopy = (beatId: string) => { if (!knownDto(beatId)?.copy) return false; setNotice(errorNotice(COPY_READ_ONLY_TEXT)); return true; };

  async function replaceAudioByDrop(beatId: string, file: File) {
    if (refusesCopy(beatId)) return;
    const result = await editor.replaceAudio(beatId, file, {
      confirm, onStart: () => setBusy(beatId, true),
      onProgress: (t) => setNotice(progressNotice(`Replacing audio: ${t}`)),
    });
    const effects = effectsFor("audio", result);
    if (effects.finishBusy) setBusy(beatId, false, effects.complete);
    if (result.reading === "success") setNotice(result.message ? successNotice(result.message) : null);
    else if (result.reading === "not-started") setNotice(result.why === "unsupported" ? errorNotice("Only MP3 or WAV files can be dropped here.") : null);
    else setNotice(errorNotice(`Couldn't replace the audio: ${result.message}`));
    if (effects.refresh) refreshAfterMutation();
  }

  async function replaceArtworkByDrop(beatId: string, sources: ArtworkDropSource[] | Promise<ArtworkDropSource[]>) {
    if (refusesCopy(beatId)) return;
    setBusy(beatId, true);
    let effects: EditEffects = editEffects.artwork.rejected;
    try {
      const result = await editor.replaceArtwork(beatId, sources);
      effects = effectsFor("artwork", result);
      if (result.reading === "success") setNotice(result.message ? successNotice(result.message) : null);
      else if (result.reading !== "not-started") setNotice(errorNotice(`Couldn't change the artwork: ${result.message}`));
      if (effects.refresh) refreshAfterMutation();
    } catch (e) { setNotice(errorNotice(`Couldn't change the artwork: ${String((e as { message?: unknown })?.message ?? e)}`)); }
    finally { if (effects.finishBusy) setBusy(beatId, false, effects.complete === true); }
  }

  return { commitDrawerCloudMutation, deleteBeat, saveDrawerToCatalog, replaceAudioByDrop, replaceArtworkByDrop, rateBeat,
    ...createGalleryCopies({ mutations, knownDto, setDrawer, setNotice, refresh: refreshAfterMutation }) };
}

type WebDrawerRequest = Parameters<WebDrawerSave>[0];

/** Una sola capacidad de guardado Web del Drawer: despacha cada modo a su intención (M3.2b). */
export function dispatchWebDrawerSave(
  request: WebDrawerRequest,
  handlers: {
    review(updated: Beat, onProgress: Extract<WebDrawerRequest, { kind: "review" }>["onProgress"]): Promise<void> | void;
    edit(request: Extract<WebDrawerRequest, { kind: "edit" }>): Promise<void> | void;
    bulk(updates: Partial<Beat>, options?: Extract<WebDrawerRequest, { kind: "bulk" }>["options"]): Promise<void> | void;
  },
): Promise<void> | void {
  switch (request.kind) {
    case "review": return handlers.review(request.updated, request.onProgress);
    case "edit": return handlers.edit(request);
    case "bulk": return handlers.bulk(request.updates, request.options);
  }
}
