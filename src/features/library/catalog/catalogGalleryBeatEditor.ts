// A beat edited from the Gallery (its window, a file dropped on its card, the stars, the trash): what catalogBeatEditor answers becomes
// the notice, the reload and the card's busy mark.
import type { WebDrawerSave } from "../../../components/drawer/drawerSave";
import { errorNotice, progressNotice, successNotice, type Notice } from "../../../lib/notice";
import type { Beat } from "../../../types";
import type { ArtworkDropSource } from "../../dragdrop/browserArtwork";
import {
  createBeatEditor, drawerEditError, errorText, type AudioEditOptions, type DrawerPort, type DrawerSaveDeps, type DrawerSaveInput, type EditResult,
} from "./catalogBeatEditor";
import { COPY_READ_ONLY_TEXT, createGalleryCopies, type GalleryCopiesPorts } from "./catalogCopies";
import type { CatalogMutations } from "./catalogMutations";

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
  const refusesCopy = (beatId: string) => {
    if (!knownDto(beatId)?.copy) return false;
    setNotice(errorNotice(COPY_READ_ONLY_TEXT));
    return true;
  };

  async function replaceAudioByDrop(beatId: string, file: File) {
    if (refusesCopy(beatId)) return;
    const result = await editor.replaceAudio(beatId, file, {
      confirm, onStart: () => setBusy(beatId, true),
      onProgress: (t) => setNotice(progressNotice(`Replacing audio: ${t}`)),
    });
    const effects = effectsFor("audio", result);
    if (effects.finishBusy) setBusy(beatId, false, effects.complete);
    if (result.reading === "success") setNotice(result.message ? successNotice(result.message) : null);
    else if (result.reading === "not-started") setNotice(result.why === "unsupported"
      ? errorNotice("Only MP3 or WAV files can be dropped here.")
      : null);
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

  return {
    deleteBeat, saveDrawerToCatalog, replaceAudioByDrop, replaceArtworkByDrop, rateBeat,
    ...createGalleryCopies({ mutations, knownDto, setDrawer, setNotice, refresh: refreshAfterMutation })
  };
}

type WebDrawerRequest = Parameters<WebDrawerSave>[0];

/** Una sola capacidad de guardado Web del Drawer: despacha cada modo a su intención (M3.2b). */
export function dispatchWebDrawerSave(
  request: WebDrawerRequest,
  handlers: {
    review(updated: Beat, onProgress: Extract<WebDrawerRequest, { kind: "review" }>["onProgress"]): Promise<void> | void;
    edit(request: Extract<WebDrawerRequest, { kind: "edit" }>): Promise<void> | void;
    bulk(change: Extract<WebDrawerRequest, { kind: "bulk" }>["change"]): Promise<void> | void;
  },
): Promise<void> | void {
  switch (request.kind) {
    case "review": return handlers.review(request.updated, request.onProgress);
    case "edit": return handlers.edit(request);
    case "bulk": return handlers.bulk(request.change);
  }
}
