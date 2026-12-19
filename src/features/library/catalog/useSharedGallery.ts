// Ola 6 · mixed Gallery in the page (owner's decisions, 19-dic-2026): the fixed green «Shared» tag, the menu of a friend's beat (Play,
// Download, Save a copy, Edit, Leave) and what each entry does through its grant, and the «Open» of an accepted invite. Mine keep every
// action as it was: without Cowork (`services.sharedItems` null) this hook returns nothing and the Gallery is the one of before.
import { useEffect, useMemo, useState, useSyncExternalStore, type RefObject } from "react";
import type { Beat } from "../../../types";
import type { WebDrawerSave } from "../../../components/Drawer";
import type { FixedTag } from "../../design/GALLERY/TagNavigation";
import type { CatalogServices } from "./catalogLibraryProvider";
import type { CatalogCopyTarget } from "./catalogCommandsApi";
import { metadataPatch } from "./catalogMutations";
import { coworkTargetOf, isSharedKey, REVEAL_SHARED_EVENT, type RevealSharedDetail, type SharedBeatRef } from "./catalogSharedItems";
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
const FILES_LATER = "Replacing the files of a shared beat isn't available yet. Your other changes weren't saved.";

/** The Edit window's way in for a friend's beat. Returns false when it can't open it (the fallback editor opens then). */
type SharedEditorEntry = (ref: SharedBeatRef, beat: Beat) => boolean;

interface Ports {
  services: Pick<CatalogServices, "sharedItems" | "cowork" | "playback" | "store">;
  scrollerRef: RefObject<HTMLElement | null>;
  filters: { sharedFacet: { count: number } | null; sharedOnly: boolean; setSharedOnly(on: boolean): void; folderId: string | null; clearTagFilters(): void; setSearch(q: string): void };
  actions: { onDetail(beat: Beat): void; onEdit(beat: Beat): void; onDelete(beat: Beat): void; onCloudFiles(beat: Beat): void;
    onSaveCopy(target: CatalogCopyTarget): unknown; rejectOfflineMutation(action: string): boolean; refreshAfterMutation(): void; notify(notice: Notice | null): void };
  setDrawer(open: { beat: Beat; mode: "detail" | "edit" } | null): void;
  /** TODO(ola6w-edit): the Edit agent's entry for a friend's beat (Edit window with history, conflict B). Until it is passed, «Edit» opens
   *  the existing Drawer and saves the metadata through the grant (`drawerSave`); files and conflicts are the Edit window's. */
  openEditor?: SharedEditorEntry;
}

export function useSharedGallery({ services, scrollerRef, filters, actions, setDrawer, openEditor }: Ports) {
  const { sharedItems: shared, cowork } = services;
  const { sharedOnly, setSharedOnly, folderId, setSearch, clearTagFilters } = filters;
  const enabled = Boolean(shared && cowork);
  const refOf = (beat: Pick<Beat, "id">) => (shared && isSharedKey(beat.id) ? shared.ref(beat.id) : null);
  const gone = () => actions.notify(errorNotice("This shared beat isn't available anymore."));

  const handlers = useStableActions({
    edit(beat: Beat) {
      const ref = refOf(beat); if (!ref) { gone(); return; }
      if (actions.rejectOfflineMutation("Editing")) return;
      if (openEditor?.(ref, beat)) return;
      setDrawer({ beat, mode: "edit" });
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
      actions.refreshAfterMutation();
    },
  });

  const routed = useStableActions({
    onDetail: (beat: Beat) => (isSharedKey(beat.id) ? handlers.edit(beat) : actions.onDetail(beat)),
    onEdit: (beat: Beat) => (isSharedKey(beat.id) ? handlers.edit(beat) : actions.onEdit(beat)),
    onDelete: (beat: Beat) => (isSharedKey(beat.id) ? void handlers.leave(beat) : actions.onDelete(beat)),
    onCloudFiles: (beat: Beat) => (isSharedKey(beat.id) ? void handlers.download(beat) : actions.onCloudFiles(beat)),
  });

  // Fallback editor (until the Edit window's entry): the metadata goes through the grant; never the rating (only the owner rates).
  const drawerSave = useMemo<WebDrawerSave | undefined>(() => enabled ? async (request) => {
    if (request.kind !== "edit") return;
    const ref = shared!.ref(request.original.id); if (!ref) { gone(); throw new Error("gone"); }
    if (Object.values(request.files).some(Boolean)) { actions.notify(errorNotice(FILES_LATER)); throw new Error(FILES_LATER); } // TODO(ola6w-edit): REPLACE through createCatalogTransfer({ target })
    const { rating: _rating, ...patch } = metadataPatch(request.original, request.updated);
    const change = request.artworkRemoved ? { ...patch, artwork: null } : patch;
    if (!Object.keys(change).length) return;
    try {
      await cowork!.patchBeat(coworkTargetOf(ref), ref.beatId, { expectedVersion: ref.version, patch: change, idempotencyKey: defaultIdempotencyKey() });
      actions.refreshAfterMutation();
    } catch (error) {
      actions.notify(errorNotice(isCatalogApiError(error) && error.code === "VERSION_CONFLICT" ? "This beat changed meanwhile. Close it and open it again to see the latest."
        : isCatalogApiError(error) && error.status === 404 ? "This beat is no longer shared with you." : "Couldn't save the changes. Try again."));
      throw error;
    }
  } : undefined, [enabled, shared, cowork, actions]);

  // «Open» of an accepted invite (revealSharedItem): the «Shared» tag on, then the first card of that grant (or beat) comes into view.
  const [reveal, setReveal] = useState<RevealSharedDetail | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const listen = (event: Event) => {
      const detail = (event as CustomEvent<RevealSharedDetail>).detail; if (!detail?.grantId) return;
      setSearch(""); clearTagFilters(); setSharedOnly(true); setReveal(detail);
    };
    window.addEventListener(REVEAL_SHARED_EVENT, listen);
    return () => window.removeEventListener(REVEAL_SHARED_EVENT, listen);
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

  // The fixed tag: only while I have shared beats (or it is on), never inside one of my folders. Same object while nothing changes (the header is memo).
  const count = filters.sharedFacet?.count ?? 0;
  const sharedTag = useMemo<FixedTag | null>(() => enabled && !folderId && (count > 0 || sharedOnly)
    ? { label: SHARED_TAG_LABEL, count, color: SHARED_TAG_COLOR, active: sharedOnly, onToggle: () => setSharedOnly(!sharedOnly) }
    : null, [enabled, folderId, count, sharedOnly, setSharedOnly]);

  if (!enabled) return { enabled: false as const, sharedTag: null, cardProps: () => undefined, routed: undefined, drawerSave: undefined, refusesDrop: () => false, isShared: () => false, handlers };
  return {
    enabled: true as const,
    sharedTag,
    /** The card props of a friend's beat (undefined for mine). */
    cardProps: (beat: Beat) => (isSharedKey(beat.id) ? { onEdit: handlers.edit, onDetail: handlers.edit, onCloudFiles: handlers.download, onDelete: handlers.leave, onKeepCopy: handlers.saveCopy, onLeave: handlers.leave } : undefined),
    /** The same choice wherever a beat can be either (Playbar, Drawer). */
    routed,
    drawerSave,
    refusesDrop(beatId: string) { if (!isSharedKey(beatId)) return false; actions.notify(errorNotice("To change a shared beat, open Edit from its menu.")); return true; },
    isShared: isSharedKey,
    handlers,
  };
}
