import type { CatalogStoreSnapshot } from "./catalogQueryStore";
import type { Beat } from "../../../types";
import type { appAlert } from "../../../lib/dialog";
import { cleanTags } from "../../../lib/metadataValidation";
import { errorNotice, infoNotice, progressNotice, sameNotice, successNotice, type Notice } from "../../../lib/notice";
import type { CatalogMutations, MutationProgress } from "./catalogMutations";
import { pendingTransferNotice, readOutcome } from "./catalogBeatEditor";
import { resolveImportPlan } from "./catalogImportPlan";
import { aggregateUploadPercent, uploadPercent } from "./catalogUploadProgress";

type Resolved = Awaited<ReturnType<CatalogMutations["resolvePendingTransfers"]>>;
type PendingRef = Resolved[number]["ref"];
const quoted = (refs: readonly PendingRef[]) => refs.map((ref) => `"${ref.label}"`).join(", ");
const STILL_CONFIRMING = "Upload still being confirmed (don't repeat it):";
/**
 * Resumen veraz de las subidas que quedaron a medias. `forget` = referencias terminadas sin efecto ya informadas; `discard` = abiertas
 * que el servidor demuestra sin nada enviado (`discardable`): el aviso ofrece descartarlas para poder subir el beat otra vez.
 */
export function summarizePendingTransfers(list: Resolved): { notice: Notice | null; refresh: boolean; forget: string[]; discard: PendingRef[] } {
  const names = (xs: Resolved) => quoted(xs.map((x) => x.ref));
  const done = list.filter((x) => x.operation?.status === "COMMITTED");
  const ended = list.filter((x) => x.terminal && x.operation && x.operation.status !== "COMMITTED");
  const open = list.filter((x) => !x.terminal && x.operation); // sin respuesta del servidor (operation null) → no se afirma nada
  const stuck = open.filter((x) => x.operation?.discardable);
  const confirming = open.filter((x) => !x.operation?.discardable);
  const parts: string[] = [];
  if (done.length) parts.push(`Upload finished: ${names(done)}.`);
  if (ended.length) parts.push(`Upload not finished (nothing was saved; add it again): ${names(ended)}.`);
  if (stuck.length) parts.push(`Upload interrupted before anything was sent: ${names(stuck)}. Discard it to add it again.`);
  if (confirming.length) parts.push(`${STILL_CONFIRMING} ${names(confirming)}.`);
  const notice = parts.length ? (ended.length ? errorNotice : open.length ? infoNotice : successNotice)(parts.join(" ")) : null;
  return { notice, refresh: done.length > 0, forget: ended.map((x) => x.ref.operationId), discard: stuck.map((x) => x.ref) };
}

/** Cola de revisiones: una visible; las demás esperan (nunca se sustituye una revisión abierta). */
export interface ReviewEntry { beat: Beat; hydrated: Promise<Beat> | null }
export function enqueueReview(current: ReviewEntry | null, queue: readonly ReviewEntry[], entry: ReviewEntry): { current: ReviewEntry; queue: ReviewEntry[] } {
  if (current && current.beat.id !== entry.beat.id) return { current, queue: [...queue.filter((x) => x.beat.id !== entry.beat.id), entry] };
  return { current: entry, queue: queue.filter((x) => x.beat.id !== entry.beat.id) };
}
export function nextReview(queue: readonly ReviewEntry[], hasFile: (beatId: string) => boolean): { next: ReviewEntry | null; queue: ReviewEntry[] } {
  const rest = queue.slice();
  while (rest.length) { const n = rest.shift()!; if (hasFile(n.beat.id)) return { next: n, queue: rest }; }
  return { next: null, queue: [] };
}

const IMPORT_NO_FILE_NOTICE = errorNotice("The file for this beat could not be found.");

export function importFailureMessage(error: unknown): string {
  const e = error as { code?: unknown; detail?: { max?: unknown; used?: unknown; max_bytes?: unknown; name?: unknown }; message?: unknown } | null;
  if (e?.code === "NAME_TAKEN") return `A beat named "${String(e.detail?.name ?? "")}" already exists. Change the name to continue.`;
  if (e?.code === "QUOTA_EXCEEDED") return `You've reached your plan's beat limit${e.detail?.max != null ? ` (${String(e.detail.used ?? "?")} of ${String(e.detail.max)})` : ""}.`;
  if (e?.code === "TRANSFER_UNAVAILABLE") return "File storage isn't available right now. The beat was not saved.";
  if (e?.code === "PROJECT_TOO_LARGE") return "The PROJECT file is larger than your plan allows.";
  return String(e?.message ?? error);
}

interface ImportSessionPorts {
  mutations: Pick<CatalogMutations, "importBeat" | "resolvePendingTransfers" | "forgetOperation" | "discardTransfer">;
  importer: {
    fileForBeat(id: string): File | null;
    slotFilesForBeat(id: string): { MASTER?: File | Blob; WAV?: File | Blob; PROJECT?: File | Blob };
    releaseBeat(id: string): void;
  };
  clock: { setTimeout(callback: () => void, ms: number): void };
  landsProbe(): boolean;
  setBusy(id: string, active: boolean, success?: boolean): void;
  refreshLibrary(): void;
  /** Un beat quedó guardado en la biblioteca (no se llama mientras la subida solo está pendiente de confirmar). */
  onImported(): void;
  /** El servidor rechazó un beat porque el plan está lleno. */
  onBeatLimit(): void;
  alert: typeof appAlert;
}

interface UploadView {
  id: string;
  name: string;
  percent: number;
  uploadedBytes: number;
  totalBytes: number;
}
interface PendingCard { id: string; beat: Beat; realId: string | null }
interface ImportState {
  review: ReviewEntry | null;
  uploads: UploadView[];
  pendingCards: PendingCard[];
  notice: Notice | null;
}
interface ImportSnapshot extends ImportState {
  uploadNotice: Notice | null;
  batchOpen: boolean;
}

function uploadNotice(uploads: UploadView[]): Notice | null {
  if (uploads.length === 0) return null;
  if (uploads.length === 1) return progressNotice(`Uploading "${uploads[0].name}"… ${uploads[0].percent}%`);
  return progressNotice(`Uploading ${uploads.length} beats… ${aggregateUploadPercent(uploads)}%`);
}

const importedNotice = (name: string) => successNotice(`"${name}" imported.`);

function pendingNotice(name: string, why: string): Notice {
  return why === "uncertain"
    ? errorNotice(`The upload of "${name}" could not be confirmed. Nothing is resent or deleted: the beat will appear if it was received.`)
    : infoNotice(pendingTransferNotice(name));
}

export interface ImportSession {
  open(beats: Beat[], hydrated?: Promise<Beat>[]): void;
  cancelReview(): void;
  cancelImport(): void;
  advanceReview(): void;
  save(updated: Beat, onProgress?: (progress: MutationProgress) => void): Promise<void>;
  /** Vuelve a haber sitio (plan nuevo o papelera vacía): guarda el beat que el límite rechazó, si su revisión sigue abierta. */
  retryBlocked(): void;
  noteResident(ids: ReadonlySet<string>): void;
  getSeededArtwork(id: string): string | undefined;
  resumePending(): Promise<void>;
  setNotice(value: Notice | null): void;
  getSnapshot(): ImportSnapshot;
  subscribe(listener: () => void): () => void;
}

export function createImportSession(ports: ImportSessionPorts): ImportSession {
  const { importer, clock, setBusy, alert } = ports;
  const listeners = new Set<() => void>();
  const seededArtwork = new Map<string, string>();
  const handedOff = new Set<string>();
  let queue: ReviewEntry[] = [];
  let pendingChecked = false;
  let blocked: { reviewId: string; updated: Beat } | null = null;
  let snapshot: ImportSnapshot = {
    review: null, uploads: [], pendingCards: [], notice: null, uploadNotice: null, batchOpen: false,
  };

  function update(patch: Partial<ImportState>) {
    const next = { ...snapshot, ...patch };
    if (next.review === snapshot.review && next.uploads === snapshot.uploads
      && next.pendingCards === snapshot.pendingCards && sameNotice(next.notice, snapshot.notice)) return;
    snapshot = {
      ...next, batchOpen: Boolean(next.review) || next.uploads.length > 0,
      uploadNotice: next.uploads === snapshot.uploads ? snapshot.uploadNotice : uploadNotice(next.uploads),
    };
    for (const listener of listeners) listener();
  }

  function showReview(entry: ReviewEntry, patch?: Partial<ImportState>) {
    const result = enqueueReview(snapshot.review, queue, entry);
    queue = result.queue;
    update({ ...patch, review: result.current });
    void entry.hydrated?.then((beat) => {
      const next = { ...beat, tags: cleanTags(beat.tags || []).tags };
      queue = queue.map((item) => item.beat.id === entry.beat.id ? { beat: next, hydrated: null } : item);
      const { review } = snapshot;
      if (review?.beat.id === entry.beat.id) update({ review: { ...review, beat: next } });
    }).catch((error) => {
      if (importer.fileForBeat(entry.beat.id)) void alert({ title: "Import failed", message: String(error), danger: true });
    });
  }

  function completeHandoff(uploadId: string, realId: string) {
    if (handedOff.has(uploadId)) return;
    handedOff.add(uploadId);
    setBusy(realId, false, true);
    setBusy(uploadId, false);
    clock.setTimeout(() => seededArtwork.delete(realId), 4000);
    update({ pendingCards: snapshot.pendingCards.filter((card) => card.id !== uploadId) });
  }

  async function save(updated: Beat, onProgress?: (p: MutationProgress) => void) {
    const { review } = snapshot;
    if (!review) return;
    const { mutations, refreshLibrary } = ports;
    const reviewId = review.beat.id;
    blocked = null;
    const refusal = (error: unknown) => {
      if ((error as { code?: unknown } | null)?.code === "QUOTA_EXCEEDED") {
        blocked = { reviewId, updated };
        ports.onBeatLimit();
      }
      return importFailureMessage(error);
    };
    const plan = await resolveImportPlan({
      beat: updated, hydrated: review.hydrated ? review.hydrated.then(() => updated) : null,
      slotFiles: () => importer.slotFilesForBeat(reviewId), originalFile: importer.fileForBeat(reviewId),
    });

    let begun: () => void = () => {};
    const begunP = new Promise<"started">((resolve) => { begun = () => resolve("started"); });
    const uploadId = updated.id;
    let percent = 0;
    let bytes = { uploadedBytes: 0, totalBytes: 0 };
    const job = mutations.importBeat({ beat: plan.beat, files: plan.files, onProgress: (progress) => {
      onProgress?.(progress);
      if (progress.stage === "preparing") {
        bytes = { uploadedBytes: 0, totalBytes: progress.totalBytes };
        return;
      }
      begun();
      bytes = { uploadedBytes: Math.min(progress.uploadedBytes, progress.totalBytes), totalBytes: progress.totalBytes };
      const next = uploadPercent(bytes.uploadedBytes, bytes.totalBytes);
      if (next !== percent) {
        percent = next;
        const uploads = snapshot.uploads;
        if (uploads.some((upload) => upload.id === uploadId)) {
          update({ uploads: uploads.map((upload) => upload.id === uploadId ? { ...upload, percent, ...bytes } : upload) });
        }
      }
    } }).then((outcome) => ({ outcome, error: null as unknown }), (error: unknown) => ({ outcome: null, error }));

    const first = await Promise.race([begunP, job.then(() => "settled" as const)]);
    if (first === "settled") {
      const { outcome, error } = await job;
      if (error) throw new Error(refusal(error));
      const reading = readOutcome(outcome!);
      if (reading.reading === "rejected") {
        throw new Error(reading.error ? refusal(reading.error) : `The import of "${updated.name}" ended as ${reading.status}; the beat was not saved.`);
      }
      importer.releaseBeat(reviewId);
      update({ review: null, notice: reading.reading === "pending" ? pendingNotice(updated.name, reading.why) : importedNotice(updated.name) });
      if (reading.reading !== "pending") ports.onImported();
      refreshLibrary();
      return;
    }

    const lands = ports.landsProbe();
    if (lands) setBusy(uploadId, true);
    update({
      uploads: [...snapshot.uploads.filter((upload) => upload.id !== uploadId), { id: uploadId, name: updated.name, percent, ...bytes }],
      pendingCards: lands ? [{ id: uploadId, beat: updated, realId: null }, ...snapshot.pendingCards.filter((card) => card.id !== uploadId)] : snapshot.pendingCards,
      notice: snapshot.notice?.tone === "success" ? null : snapshot.notice,
      review: null,
    });

    void job.then(({ outcome, error }) => {
      const uploads = snapshot.uploads.filter((upload) => upload.id !== uploadId);
      const reading = outcome ? readOutcome(outcome) : null;
      if (outcome?.status === "committed") {
        importer.releaseBeat(reviewId);
        const realId = outcome.beatId;
        let pendingCards = snapshot.pendingCards;
        if (lands && realId) {
          setBusy(realId, true);
          if (updated.image_base64 && String(updated.image_base64).startsWith("data:")) seededArtwork.set(realId, String(updated.image_base64));
          pendingCards = pendingCards.map((card) => card.id === uploadId ? { ...card, realId } : card);
          clock.setTimeout(() => completeHandoff(uploadId, realId), 5000);
        }
        ports.onImported();
        refreshLibrary();
        update({ uploads, pendingCards, notice: snapshot.notice?.tone === "error" ? snapshot.notice : importedNotice(updated.name) });
        return;
      }

      const pendingCards = snapshot.pendingCards.filter((card) => card.id !== uploadId);
      setBusy(uploadId, false);
      if (reading?.reading === "pending") {
        importer.releaseBeat(reviewId);
        update({ uploads, pendingCards, notice: pendingNotice(updated.name, reading.why) });
        refreshLibrary();
        return;
      }
      const failure = error || (reading?.reading === "rejected" && reading.error);
      const reason = failure ? refusal(failure) : `it ended as ${outcome ? outcome.status : "unknown"}`;
      const patch = { uploads, pendingCards, notice: errorNotice(`Couldn't import "${updated.name}": ${reason.replace(/[.\s]+$/, "")}. Your changes are still in the review.`) };
      if (importer.fileForBeat(reviewId)) showReview({ beat: updated, hydrated: null }, patch);
      else update(patch);
    });
  }

  // El servidor vuelve a comprobar cada una: solo se cancela la que sigue sin nada enviado; el resto se deja a la verificación (C7.8).
  async function discardPending(refs: readonly PendingRef[]) {
    update({ notice: progressNotice("Discarding…") });
    const discarded: PendingRef[] = []; const kept: PendingRef[] = [];
    for (const ref of refs) (await ports.mutations.discardTransfer(ref.operationId) ? discarded : kept).push(ref);
    const parts: string[] = [];
    if (discarded.length) parts.push(`Discarded: ${quoted(discarded)}. You can add it again.`);
    if (kept.length) parts.push(`${STILL_CONFIRMING} ${quoted(kept)}.`);
    update({ notice: (kept.length ? infoNotice : successNotice)(parts.join(" ")) });
  }

  return {
    open(beats, hydrated) {
      const beat = beats[0];
      if (!beat) return;
      if (!importer.fileForBeat(beat.id)) {
        update({ notice: IMPORT_NO_FILE_NOTICE });
        return;
      }
      showReview({ beat, hydrated: hydrated?.[0] ?? null });
    },
    cancelReview() {
      if (snapshot.review) importer.releaseBeat(snapshot.review.beat.id);
      update({ review: null });
    },
    cancelImport() {
      if (snapshot.review) importer.releaseBeat(snapshot.review.beat.id);
      for (const entry of queue) importer.releaseBeat(entry.beat.id);
      queue = [];
      update({ review: null });
    },
    // La revisión anterior sale del render antes de montar la siguiente.
    advanceReview() {
      if (snapshot.review || !queue.length) return;
      const result = nextReview(queue, (id) => Boolean(importer.fileForBeat(id)));
      queue = result.queue;
      if (result.next) update({ review: result.next });
    },
    save,
    retryBlocked() {
      const pending = blocked;
      if (!pending || snapshot.review?.beat.id !== pending.reviewId) return;
      void save(pending.updated).catch((error: unknown) => update({ notice: errorNotice(error instanceof Error ? error.message : String(error)) }));
    },
    noteResident(ids) {
      for (const card of snapshot.pendingCards) {
        if (card.realId && ids.has(card.realId)) completeHandoff(card.id, card.realId);
      }
    },
    getSeededArtwork: (id) => seededArtwork.get(id),
    async resumePending() {
      if (pendingChecked) return;
      pendingChecked = true;
      const { mutations, refreshLibrary } = ports;
      try {
        const result = summarizePendingTransfers(await mutations.resolvePendingTransfers());
        for (const id of result.forget) mutations.forgetOperation(id);
        const discard = result.discard;
        if (result.notice) update({ notice: discard.length ? { ...result.notice, action: { label: "Discard", run: () => void discardPending(discard) } } : result.notice });
        if (result.refresh) refreshLibrary();
      } catch { /* La consulta de arranque no interrumpe el uso de la Gallery. */ }
    },
    setNotice: (notice) => update({ notice }),
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}


export function importLandsAtTop({ filters, firstOrdinal }: Pick<CatalogStoreSnapshot, "filters" | "firstOrdinal">, scrollTop?: number | null): boolean {
  return filters.state === "ACTIVE" && !filters.q.trim() && filters.includeTags.length === 0
    && filters.excludeTags.length === 0 && firstOrdinal === 0 && (scrollTop == null || scrollTop < 24);
}

export function projectPendingCards(cards: PendingCard[], blocks: CatalogStoreSnapshot["blocks"]) {
  const residentIds = new Set<string>();
  if (cards.some((card) => card.realId)) {
    for (const block of blocks) for (const item of block.items) residentIds.add(item.id);
  }
  // La provisional sale de la rejilla en el mismo render en que llega la real.
  const pendingCards = cards.filter((card) => !(card.realId && residentIds.has(card.realId))).map(({ id, beat }) => ({ id, beat }));
  return { residentIds, pendingCards };
}
