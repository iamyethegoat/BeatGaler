// One card of the Gallery: a beat of mine with everything its menu can do, or a friend's beat with its own menu.
import { CatalogBeatCard } from "./CatalogBeatCards";
import type { CatalogBeatDto } from "./catalogApi";
import type { CatalogServices } from "./catalogLibraryProvider";
import type { CatalogGalleryScope } from "./useCatalogGalleryScope";
import type { GalleryCollections } from "./useGalleryCollections";
import type { GalleryOwner } from "./useGalleryOwner";
import type { SharedWithMe } from "./useSharedWithMe";

/** Every handler keeps its identity, so a card (memo) is only drawn again when ITS data change. */
export function galleryCardRenderer({ services, scope, shared, owner, collections, phone }: {
  services: CatalogServices; scope: CatalogGalleryScope; shared: SharedWithMe; owner: GalleryOwner; collections: GalleryCollections; phone: boolean;
}) {
  const { actions, audio } = scope;
  const { selectMode, selectedCount } = scope.selection;
  const { sharing, folders, onSend, onBulkSend, selectOnly } = collections;
  const publicShown = services.visibility === true;

  return (item: CatalogBeatDto, ordinal: number) => {
    scope.noteOrdinal(item.id, ordinal);
    const beat = scope.toBeat(item);
    const state = {
      beat, playbackInteractive: Boolean(item.playback), playing: audio.playingId === beat.id && audio.isPlaying, selectedCount, selectMode,
    };
    // A friend's beat: its own menu (Play, Download, Save a copy, Edit, Leave), the owner's face, MY stars and nothing of mine.
    const theirs = shared.beats.cardProps(beat);
    if (theirs) return <CatalogBeatCard {...actions} {...theirs} {...state} selected={false} />;
    return (
      <CatalogBeatCard onSend={onSend} onBulkSend={onBulkSend} onSelect={phone ? selectOnly : undefined} {...actions} {...sharing.handlers}
        onAddToFolder={folders.handlers?.onAddToFolder} onBulkAddToFolder={folders.handlers?.onBulkAddToFolder}
        onRemoveFromFolder={folders.inFolder ? folders.handlers?.onRemoveFromFolder : undefined} onVisibility={owner.visibility.fromMenu}
        onBulkPublic={owner.visibility.onBulkPublic} onBulkPrivate={owner.visibility.onBulkPrivate} onBulkDownload={actions.onBulkDownload}
        showPublic={publicShown && !beat.copy && item.visibility === "PUBLIC" && !owner.moderation.hiddenBeatIds.has(beat.id)}
        shared={!beat.copy && (sharing.sharedBeatIds.has(beat.id) || (publicShown && item.shared))}
        {...state} selected={scope.isSelected(beat.id)} />
    );
  };
}
