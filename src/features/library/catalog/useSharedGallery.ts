// Ola 6 · mixed Gallery in the page (owner's decisions, 19-dic-2026): the fixed green «Shared» tag, the menu of a friend's beat (Play,
// Download, Save a copy, Edit, Leave) and what each entry does through its grant, and the «Open» of an accepted invite (`reveal`, from
// useCoworkOpen). Edit is the owner's Edit window (owner's decision, 2026-12-19: exactly the same, without the price), saving through the
// grant (coworkBeatEdit: conflict window B, files and cover by the grant's REPLACE), with MY stars (personal: never the owner's) and the
// beat's version history through the grant (`historyOf`), restore included (owner's decision, 2026-12-19: who edits also restores). The
// card's stars are MY rating too, set right there through the grant (`rate`). Mine keep every action as it was: without Cowork
// (`services.sharedItems` null) this hook returns nothing and the Gallery is the one of before.
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type RefObject } from "react";
import type { Beat } from "../../../types";
import type { WebDrawerSave } from "../../../components/Drawer";
import type { FixedTag } from "../../design/GALLERY/TagNavigation";
import type { CatalogServices } from "./catalogLibraryProvider";
import type { CatalogCopyTarget } from "./catalogCommandsApi";
import { createCoworkBeatEdit, withCoworkMetadata } from "./coworkBeatEdit";
import { coworkTarget } from "./catalogCoworkApi";
import type { CatalogHistoryApi } from "./catalogHistoryApi";
import { isSharedKey } from "./catalogSharedItems";
import { safeDownloadName, saveBlobWithBrowser } from "./catalogDownloads";
import { readBlobAsArrayBuffer, withBeatGalerId3 } from "../../audio/mp3Metadata";
import { isCatalogApiError } from "./catalogApi";
import { appConfirm } from "../../../lib/dialog";
import { defaultIdempotencyKey } from "../../../lib/idempotencyKey";
import { useStableActions } from "../../../lib/useStableActions";
import { errorNotice, progressNotice, successNotice, type Notice } from "../../../lib/notice";

/** The system's green (the «Public» dot), the colour the owner chose for «Shared». */
const SHARED_TAG_COLOR = "var(--bg-green)";
const SHARED_TAG_LABEL = "Shared";
const NO_LONGER = "This beat is no longer shared with you.";

/** The history BeatHistory reads for the open shared beat: it asks by the beat's key in my Gallery; the grant answers by the owner's beatId. */
function historyThrough(api: SharedHistory, ownerBeatId: string): SharedHistory {
  return Object.freeze({
    list: (_key, page, signal) => api.list(ownerBeatId, page, signal),
    get: (_key, historyId, signal) => api.get(ownerBeatId, historyId, signal),
    fileAccess: (_key, historyId, slotKey, signal) => api.fileAccess(ownerBeatId, historyId, slotKey, signal),
    restore: (_key, historyId, input, signal) => api.restore(ownerBeatId, historyId, input, signal),
  });
}

/** «Open» of an accepted invite: the grant and, when known, the owner's beat it covers. */
export interface RevealShared { grantId: string; beatId?: string | null }
/** What Edit takes for the open shared beat (Drawer props). */
type SharedEdit = { onWebSave: WebDrawerSave; conflict?: ReturnType<typeof createCoworkBeatEdit>["conflict"]; expectedVersion?: string };
/** The open shared beat's version history, through its grant (restore included: the owner's rating stays as it is). */
type SharedHistory = Pick<CatalogHistoryApi, "list" | "get" | "fileAccess" | "restore">;

interface Ports {
  services: Pick<CatalogServices, "sharedItems" | "cowork" | "playback" | "store" | "history" | "coworkReplace">;
  scrollerRef: RefObject<HTMLElement | null>;
  filters: { sharedFacet: { count: number } | null; sharedOnly: boolean; setSharedOnly(on: boolean): void; folderId: string | null; /** The open shared folder. */ sharedFolderGrant: string | null; clearTagFilters(): void; setSearch(q: string): void };
  actions: { onDetail(beat: Beat): void; onEdit(beat: Beat): void; onDelete(beat: Beat): void; onCloudFiles(beat: Beat): void;
    onSaveCopy(target: CatalogCopyTarget): unknown; rejectOfflineMutation(action: string): boolean; refreshAfterMutation(): void; /** Beats and tags again (the «Shared» count too). */ refreshShared(): void; notify(notice: Notice | null): void };
  setDrawer(open: { beat: Beat; mode: "detail" | "edit" } | null): void;
}

export function useSharedGallery({ services, scrollerRef, filters, actions, setDrawer }: Ports) {
  const { sharedItems: shared, cowork } = services;
  const { sharedOnly, setSharedOnly, folderId, sharedFolderGrant, setSearch, clearTagFilters } = filters;
  const enabled = Boolean(shared && cowork);
  const refOf = (beat: Pick<Beat, "id">) => (shared && isSharedKey(beat.id) ? shared.ref(beat.id) : null);
  const gone = () => actions.notify(errorNotice("This shared beat isn't available anymore."));
  /** The beat's current PROJECT, through its grant (a DAW file joins it in Edit, as on mine). */
  const projectOf = async (key: string): Promise<File | null> => {
    const { slots, fileOf } = await shared!.files(key);
    const slot = slots.find((s) => s.role === "PROJECT"); if (!slot) return null;
    const { blob, mime } = await fileOf(slot.slotKey);
    return new File([blob], slot.filename ?? "project.zip", { type: blob.type || mime || "application/zip" });
  };

  // The Edit of the shared beat open now: read through its grant when it opens, so it saves on the version it shows.
  const [editing, setEditing] = useState<{ key: string; edit: SharedEdit; history: SharedHistory | null } | null>(null);
  const handlers = useStableActions({
    async edit(beat: Beat) {
      const ref = refOf(beat); if (!ref || !shared || !cowork) { gone(); return; }
      if (actions.rejectOfflineMutation("Editing")) return;
      let read;
      try { read = await cowork.getBeat(ref.grantId, ref.beatId); } catch (error) {
        actions.notify(errorNotice(isCatalogApiError(error) && error.status === 404 ? NO_LONGER : "Couldn't open this beat. Try again.")); return;
      }
      const edit = createCoworkBeatEdit({ cowork, read, historyKept: Boolean(services.history),
        files: services.coworkReplace ? { replaceFor: services.coworkReplace, loadProject: () => projectOf(beat.id) } : null });
      const onWebSave: WebDrawerSave = async (request) => {
        try { await edit.onWebSave(request); } catch (error) { throw isCatalogApiError(error) && error.status === 404 ? new Error(NO_LONGER) : error; }
        actions.refreshAfterMutation();
      };
      setEditing({ key: beat.id, edit: { ...edit, onWebSave }, history: services.history ? historyThrough(cowork.history(coworkTarget(read)), ref.beatId) : null });
      setDrawer({ beat: withCoworkMetadata(beat, read.beat), mode: "edit" });
    },
    /** My own stars on a friend's beat, from its card (0 clears them). The owner's rating never changes. */
    async rate(beat: Beat, stars: number) {
      const ref = refOf(beat); if (!ref || !cowork) { gone(); throw new Error(NO_LONGER); }
      if (actions.rejectOfflineMutation("Rating")) throw new Error("offline");
      try { await cowork.rateBeat({ grantId: ref.grantId }, ref.beatId, stars); } catch (error) {
        actions.notify(errorNotice(isCatalogApiError(error) && error.status === 404 ? NO_LONGER : "Couldn't save your stars. Try again."));
        throw error;
      }
      actions.refreshAfterMutation();
    },
    saveCopy(beat: Beat) {
      const ref = refOf(beat); if (!ref) { gone(); return; }
      void actions.onSaveCopy({ ownerId: ref.ownerId, beatId: ref.beatId, grantId: ref.grantId });
    },
    /** Every current file (collaborators get them all); the MP3 with its tags, the owner as its author and the cover inside. */
    async download(beat: Beat) {
      if (!shared || !refOf(beat)) { gone(); return; }
      if (actions.rejectOfflineMutation("Downloading")) return;
      actions.notify(progressNotice(`Downloading "${beat.name}"…`));
      try {
        const { ref, slots, fileOf } = await shared.files(beat.id);
        const cover = slots.find((slot) => slot.role === "ARTWORK");
        const artwork = cover ? async () => {
          const { blob, mime } = await fileOf(cover.slotKey);
          return { mimeType: blob.type || mime || "image/png", bytes: await readBlobAsArrayBuffer(blob) };
        } : undefined;
        const saved: string[] = [];
        for (const slot of slots) {
          if (slot === cover) continue;
          let { blob } = await fileOf(slot.slotKey);
          if (slot.role === "MASTER") blob = await withBeatGalerId3(blob, { metadata: { name: beat.name, artist: ref.displayName, bpm: beat.bpm, key: beat.key, tags: beat.tags }, artwork });
          const name = safeDownloadName(slot, beat.name);
          saveBlobWithBrowser(blob, name); saved.push(name);
        }
        actions.notify(saved.length ? successNotice(saved.length > 1 ? `${saved.length} files downloaded.` : `"${saved[0]}" downloaded.`) : errorNotice("This beat has no files to download."));
      } catch (error) {
        actions.notify(errorNotice(isCatalogApiError(error) && error.status === 404 ? "This beat is no longer shared with you." : `Couldn't download: ${String((error as { message?: unknown })?.message ?? error)}`));
      }
    },
    /** Leave the grant (a beat, or a folder with all its beats), after «Leave <name>?». Its beats leave the Gallery, the Playbar and the queue. */
    async leave(beat: Beat) {
      const ref = refOf(beat); if (!ref || !cowork) { gone(); return; }
      if (actions.rejectOfflineMutation("Leaving")) return;
      const grant = await cowork.list("received", { grantId: ref.grantId }).then((page) => page.items[0] ?? null, () => null);
      const folder = grant?.target === "FOLDER";
      const name = (folder && grant?.name) || beat.name;
      const ok = await appConfirm({ title: `Leave ${name}?`, danger: true, confirmLabel: "Leave", cancelLabel: "Cancel",
        message: folder ? `You'll stop seeing the beats of this folder. @${ref.handle} can invite you again.` : `You'll stop seeing this beat. @${ref.handle} can invite you again.` });
      if (!ok) return;
      try {
        await cowork.leave({ grantId: ref.grantId, version: ref.grantVersion, era: ref.era, epoch: ref.epoch }, defaultIdempotencyKey());
        actions.notify(successNotice(`You left ${name}.`));
      } catch (error) {
        // Already closed (the owner revoked it, the friendship ended): the same 404; it leaves the Gallery all the same.
        if (!(isCatalogApiError(error) && error.status === 404)) { actions.notify(errorNotice(`Couldn't leave ${name}. Try again.`)); return; }
      }
      for (const block of services.store.getSnapshot().blocks) for (const item of block.items) if (item.grant?.grantId === ref.grantId) services.playback.confirmTrash(item.id);
      actions.refreshShared();
    },
  });

  const routed = useStableActions({
    onDetail: (beat: Beat) => (isSharedKey(beat.id) ? handlers.edit(beat) : actions.onDetail(beat)),
    onEdit: (beat: Beat) => (isSharedKey(beat.id) ? handlers.edit(beat) : actions.onEdit(beat)),
    onDelete: (beat: Beat) => (isSharedKey(beat.id) ? void handlers.leave(beat) : actions.onDelete(beat)),
    onCloudFiles: (beat: Beat) => (isSharedKey(beat.id) ? void handlers.download(beat) : actions.onCloudFiles(beat)),
  });

  // «Open» of an accepted invite on a single beat (an older beat grant; new ones are folders, which open as folders): the «Shared» tag on
  // (it leaves any folder of mine), then the first card of that grant (or beat) comes into view.
  const [reveal, setReveal] = useState<RevealShared | null>(null);
  const showShared = useCallback((detail: RevealShared) => {
    if (!enabled || !detail.grantId) return false;
    setSearch(""); clearTagFilters(); setSharedOnly(true); setReveal(detail);
    return true;
  }, [enabled, setSearch, clearTagFilters, setSharedOnly]);
  // Once the page that holds it is there, its card comes into view as soon as the Gallery draws it (or the «Shared» view just stays).
  const snapshot = useSyncExternalStore(services.store.subscribe, services.store.getSnapshot, services.store.getSnapshot);
  useEffect(() => {
    const scroller = scrollerRef.current;
    const arrived = snapshot.status === "ready" ? snapshot.blocks.length > 0 : snapshot.status === "empty" || snapshot.status === "no-results";
    if (!reveal || !scroller || !snapshot.filters.shared || snapshot.provisional || !arrived) return;
    const item = snapshot.blocks.flatMap((block) => block.items).find((it) => it.grant?.grantId === reveal.grantId && (!reveal.beatId || it.ownerBeatId === reveal.beatId));
    const find = () => [...scroller.querySelectorAll<HTMLElement>("[data-beat-card-id]")].find((node) => node.dataset.beatCardId === item?.id);
    const show = (card: HTMLElement | undefined) => {
      card?.scrollIntoView?.({ block: "center" });
      card?.querySelector<HTMLElement>(".bg-card-cover")?.focus({ preventScroll: true });
      setReveal(null);
    };
    const now = item ? find() : undefined;
    if (!item || now) { show(now); return; }
    const watch = new MutationObserver(() => { const card = find(); if (card) show(card); });
    watch.observe(scroller, { childList: true, subtree: true });
    const giveUp = setTimeout(() => setReveal(null), 3000);
    return () => { watch.disconnect(); clearTimeout(giveUp); };
  }, [reveal, snapshot, scrollerRef]);

  // The fixed tag: only while I have shared beats (or it is on), never inside a folder (mine or a shared one). Same object while nothing
  // changes (the header is memo).
  const count = filters.sharedFacet?.count ?? 0;
  const sharedTag = useMemo<FixedTag | null>(() => enabled && !folderId && !sharedFolderGrant && (count > 0 || sharedOnly)
    ? { label: SHARED_TAG_LABEL, count, color: SHARED_TAG_COLOR, active: sharedOnly, onToggle: () => setSharedOnly(!sharedOnly) }
    : null, [enabled, folderId, sharedFolderGrant, count, sharedOnly, setSharedOnly]);

  if (!enabled) return { enabled: false as const, sharedTag: null, cardProps: () => undefined, routed: undefined, editOf: () => undefined, historyOf: () => null, reveal: showShared, refusesDrop: () => false, isShared: () => false, handlers };
  return {
    enabled: true as const,
    sharedTag,
    /** The card props of a friend's beat (undefined for mine). */
    cardProps: (beat: Beat) => (isSharedKey(beat.id) ? { onEdit: handlers.edit, onDetail: handlers.edit, onCloudFiles: handlers.download, onDelete: handlers.leave, onKeepCopy: handlers.saveCopy, onLeave: handlers.leave, onRate: handlers.rate } : undefined),
    /** The same choice wherever a beat can be either (Playbar, Drawer). */
    routed,
    /** What Edit takes for the shared beat open in the Drawer: its grant's save (my stars included) and conflict window B. */
    editOf: (key: string): SharedEdit => (editing?.key === key ? editing.edit : { onWebSave: async () => { throw new Error("Open this beat's Edit again from its menu."); } }),
    /** Its version history through the grant, where Galer Cloud keeps one (null otherwise). */
    historyOf: (key: string): SharedHistory | null => (editing?.key === key ? editing.history : null),
    /** «Open» of an accepted invite: false without Cowork (the caller shows the whole Gallery then). */
    reveal: showShared,
    refusesDrop(beatId: string) { if (!isSharedKey(beatId)) return false; actions.notify(errorNotice("To change a shared beat, open Edit from its menu.")); return true; },
    isShared: isSharedKey,
    handlers,
  };
}
