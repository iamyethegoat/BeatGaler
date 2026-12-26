// What the owner makes with their beats: links and Quick Packs, folders, invitations to collaborate on one, a beat sent to a friend, and a
// beat held and dropped on a folder or a pack.
import { useCallback, useMemo, useState, type RefObject } from "react";
import { ObjectLayer } from "../../../components/ObjectLayer";
import { errorNotice, successNotice } from "../../../lib/notice";
import type { Beat } from "../../../types";
import { track } from "../../analytics/analytics";
import { useGallerySharing } from "../../sharing/useGallerySharing";
import { useOwnerPacks, usePackRoute } from "../../sharing/useOwnerPacks";
import { useCoworkInvite } from "../../social/cowork/useCoworkInvite";
import { SendToFriend } from "../../social/send/SendToFriend.tsx";
import type { CatalogServices } from "./catalogLibraryProvider";
import type { CatalogGalleryScope } from "./useCatalogGalleryScope";
import { useGalleryBeatDrag } from "./useGalleryBeatDrag";
import { useGalleryFolders } from "./useGalleryFolders";
import type { GalleryOwner } from "./useGalleryOwner";
import type { SharedWithMe } from "./useSharedWithMe";

const SEND_MAX = 20;

export function useGalleryCollections({ services, scope, shared, owner, phone, scrollerRef }: {
  services: CatalogServices; scope: CatalogGalleryScope; shared: SharedWithMe; owner: GalleryOwner; phone: boolean;
  scrollerRef: RefObject<HTMLDivElement | null>;
}) {
  const { actions, filters, interaction } = scope;
  const { selectMode, selectedCount, selectedBeats } = scope.selection;
  const planName = scope.settings.plans.current?.label ?? null;
  const packRoute = usePackRoute();
  const selectOnly = useCallback((beat: Beat) => { actions.toggleSelection(null, false); actions.toggleSelection(beat, false); }, [actions]);
  const sharing = useGallerySharing({
    api: services.shares ?? null, planName, notify: actions.notify, onSeePlans: () => scope.settings.openPlans("upgrade_button"),
    selection: { ...interaction.selection, beats: selectedBeats }, onOpenPack: packRoute.open, select: selectOnly,
  });
  const invite = useCoworkInvite({ api: services.cowork ?? null, notify: actions.notify });
  const folders = useGalleryFolders({
    api: services.folders ?? null, onInvite: invite.onInviteFolder, requireProfile: owner.requireProfile, profile: owner.profile,
    folderId: filters.folderId, changing: filters.changing, open: actions.openFolder,
    filtering: filters.filtering || shared.folders.inFolder, // a shared folder open is a folder too: my piles step aside
    visibility: services.visibility, revision: scope.snapshot.revision,
    selection: { withAll: actions.withSelected, finish: actions.finishSelection }, notify: actions.notify,
    refreshLibrary: actions.refreshAfterMutation, loadArtwork: services.media.loadArtwork,
    folderOfBeat: (beatId) => services.mutations.getBeat(beatId).then((beat) => beat.folder?.folderId ?? null),
  });
  // The Quick Packs row above the grid, and a pack's page (?pack=), which takes the Gallery's place with its own header.
  const packs = useOwnerPacks({
    api: services.shares ?? null, route: packRoute, shares: sharing.shares, refresh: sharing.refresh, copy: sharing.copy,
    notify: actions.notify, planName, hidden: folders.inFolder || shared.folders.inFolder || filters.sharedOnly,
    selection: {
      selectMode, count: selectedCount, status: interaction.selection.status, withAll: actions.withSelected,
      enter: () => actions.toggleSelection(null, false), finish: actions.finishSelection,
    },
    playingId: scope.audio.playingId,
    play: (dto) => { const beat = scope.toBeat(dto); scope.onMountCard(dto.id); actions.onPlay(beat); },
    getBeat: services.mutations.getBeat, loadArtwork: services.media.loadArtwork, account: owner.accountMenu,
  });
  // Hold a beat and drop it on a folder pile or a Quick Pack of the row.
  useGalleryBeatDrag({
    phone, scrollerRef, enabled: !scope.snapshot.provisional && !packs.onPage && !scope.editor.drawer,
    rejectOffline: actions.rejectOfflineMutation,
    known: (beatId) => services.store.getSnapshot().blocks.some((block) => block.items.some((item) => item.id === beatId)),
    selection: { count: selectedCount, isSelected: scope.isSelected, beatIds: selectedBeats.map((beat) => beat.id), withAll: actions.withSelected },
    isShared: shared.beats.isShared, folders: folders.handlers ? folders : null, packs: services.shares ? packs : null,
  });

  const send = services.inboxSend;
  const [sending, setSending] = useState<readonly Beat[] | null>(null);
  const onSend = useMemo(() => send && ((beat: Beat) => setSending([beat])), [send]);
  // A saved copy is never sent on: the others go without it.
  const sendable = selectedBeats.some((beat) => !beat.copy);
  const onBulkSend = useMemo(() => send && sendable ? () => actions.withSelected((beats) => {
    const mine = beats.filter((beat) => !beat.copy);
    if (mine.length > SEND_MAX) actions.notify(errorNotice(`You can send up to ${SEND_MAX} beats at a time.`));
    else if (mine.length) setSending(mine);
  }) : undefined, [send, sendable, actions]);
  const sendLayer = send && sending && (
    <ObjectLayer kind="social" onClose={() => setSending(null)}>
      <SendToFriend beats={sending} send={send} onClose={() => setSending(null)} onSent={() => {
        track("beat_shared", { how: "inbox" });
        setSending(null);
        sharing.refresh();
        actions.notify(successNotice("Sent to Inbox"));
      }} />
    </ObjectLayer>
  );

  return { sharing, invite, folders, packs, selectOnly, onSend, onBulkSend, sendLayer };
}
export type GalleryCollections = ReturnType<typeof useGalleryCollections>;
