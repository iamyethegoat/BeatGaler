// The Gallery page. It joins the zones and draws them; what each one does lives in its own hook:
//   useCatalogGalleryScope  what is shown, played, selected, edited and imported (one table of actions with fixed identity)
//   useSharedWithMe         the folders and beats friends share with me
//   useGalleryOwner         my picture, my profile, who sees each beat, selling, moderation and the account menu
//   useGalleryCollections   links, Quick Packs, folders, invitations and sending a beat
//   useGalleryAddBeat       «Add beat» and the files dropped on the page
//   galleryCard / GalleryWindows   one card / the windows that open over the page
// The header and the dock float over the only scroller (`lab-gallery-main`), whose rows are virtual (CatalogVirtualGallery).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FloatingNotice } from "../../../components/FloatingNotice";
import { preloadWhenIdle } from "../../../components/later";
import { Playbar } from "../../../components/Playbar";
import { Button } from "../../../design-system/components";
import { usePhone } from "../../../lib/phone";
import type { Beat } from "../../../types";
import { NearLimitNotice } from "../../billing/NearLimitNotice";
import GalleryChrome, { type GalleryChromeScope } from "../../design/GALLERY/GalleryChrome";
import { BeatTagPeekLayer, useBeatTagPeek } from "../../design/shared/BeatTagPeek";
import { DragTray } from "../../phone/DragTray";
import { PhoneChrome, PhoneTopRows } from "../../phone/PhoneChrome";
import { InboxLayer } from "../../social/inbox/InboxLayer";
import { dismissBeatGalerStartupLoader } from "../../startup/startupLoader";
import { usePurchasesInGallery } from "../../store/orders/usePurchasesInGallery";
import TagRenameDialog from "../../tags/components/TagRenameDialog";
import { SelectionDock } from "../shell/SelectionDock";
import { ProvisionalBeatCard } from "./CatalogBeatCards";
import { CatalogDropHint } from "./CatalogDropHint";
import type { CatalogServices } from "./catalogLibraryProvider";
import { CatalogVirtualGallery } from "./CatalogVirtualGallery";
import { galleryCardRenderer } from "./galleryCard";
import { GALLERY_WINDOWS, GalleryWindows } from "./GalleryWindows";
import { NextStep, showsNextStep } from "./NextStep";
import { useCatalogGalleryScope } from "./useCatalogGalleryScope";
import { useGalleryAddBeat } from "./useGalleryAddBeat";
import { useGalleryCollections } from "./useGalleryCollections";
import { useGalleryFunnel } from "./useGalleryFunnel";
import { useGalleryOwner } from "./useGalleryOwner";
import { useOpenAskedBeat } from "./useOpenAskedBeat";
import { useSharedWithMe } from "./useSharedWithMe";

const NO_BEATS: Beat[] = [];
const STARTUP_REVEAL_MAX_MS = 1200;

/** Takes the startup overlay away when `ready`, or after STARTUP_REVEAL_MAX_MS at most, and then brings what it opens without; true from then on. */
function useGalleryReveal(ready: boolean): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (shown) return;
    if (ready) { setShown(true); return; }
    const timer = window.setTimeout(() => setShown(true), STARTUP_REVEAL_MAX_MS);
    return () => window.clearTimeout(timer);
  }, [ready, shown]);
  useEffect(() => { if (shown) dismissBeatGalerStartupLoader(); }, [shown]);
  useEffect(() => (shown ? preloadWhenIdle([Playbar, ...GALLERY_WINDOWS]) : undefined), [shown]);
  return shown;
}

interface CatalogAppShellProps {
  services: CatalogServices;
  accountId: string;
  context: { authority_era: string; authority_epoch: string; revision: string };
  viewportHeightFallback?: number;
}

export function CatalogAppShell({ services, accountId, context, viewportHeightFallback = 800 }: CatalogAppShellProps) {
  const scope = useCatalogGalleryScope({ services, accountId, context });
  const { snapshot, interaction, playback, audio, currentBeat, actions, filters, imports } = scope;
  const { selectMode, selectedCount } = scope.selection;
  const selecting = selectedCount > 0 || selectMode;
  const { drawer, setDrawer } = scope.editor;
  // The one seam of the phone presentation: the same scope and props, another header (src/features/phone) and, in Playbar, another player.
  const phone = usePhone();
  const Chrome = phone ? PhoneChrome : GalleryChrome;
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const tagPeek = useBeatTagPeek();

  const shared = useSharedWithMe({ services, scope, scrollerRef });
  const owner = useGalleryOwner({ services, accountId, scope, phone, sharedOpen: shared.editing });
  const collections = useGalleryCollections({ services, scope, shared, owner, phone, scrollerRef });
  const addBeat = useGalleryAddBeat(scope, shared.beats.refusesDrop);
  const { sharing, folders, packs } = collections;
  const { moderation, selling } = owner;

  useGalleryFunnel({
    beats: snapshot.provisional ? null : snapshot.totalLibrary, adding: imports.showAdd, reviewId: imports.review?.beat.id ?? null,
    playing: audio.isPlaying, folder: imports.folder,
  });
  useOpenAskedBeat(services, setDrawer, actions.notify);
  usePurchasesInGallery({
    api: services.purchases ?? null, mutations: services.mutations, setDrawer, refresh: actions.refreshShared, notify: actions.notify,
  });

  // The Gallery shows itself once, in its final shape: the startup overlay (#beatgaler-startup-loader) stays until the beats (the local copy
  // or the first block) and everything that goes above them — the tags in the header, the Quick Packs row, my folders' piles, the folders
  // shared with me — are known, so nothing arrives later and pushes the grid down. It never waits more than STARTUP_REVEAL_MAX_MS.
  const listKnown = snapshot.blocks.length > 0 || !["idle", "resolving", "loading"].includes(snapshot.status);
  const revealed = useGalleryReveal(listKnown && filters.tagsKnown && sharing.settled && folders.settled && shared.folders.settled);

  // ---- the header ----
  const leaveFolder = useCallback(() => actions.openFolder(null), [actions]);
  const leaveSharedFolder = useCallback(() => actions.openSharedFolder(null), [actions]);
  // «All» and «Clear filters» also turn the «Shared» tag off.
  const { includedTags, excludedTags, allTags, tagColors, search, sortBy, sortOrder, sharedOnly, setSharedOnly } = filters;
  const clearTagFilters = useCallback(() => {
    actions.clearTagFilters();
    if (sharedOnly) setSharedOnly(false);
  }, [actions, sharedOnly, setSharedOnly]);
  const pauseGallery = audio.isPlaying ? actions.togglePause : undefined;
  const onBack = folders.inFolder ? leaveFolder : shared.folders.inFolder ? leaveSharedFolder : undefined;
  const { accountMenu, openPublicGallery } = owner;
  const { inboxNotices } = moderation;
  const { sharedTag } = shared.beats;
  const refreshShared = shared.refresh;
  const chromeScope = useMemo<GalleryChromeScope>(() => ({
    ...actions, acquireInbox: services.media.acquireInbox, inboxFile: services.media.inboxFile, cowork: services.cowork ?? null, pauseGallery,
    includedTags, excludedTags, allTags, tagColors, search, sortBy, sortOrder, selectMode, displayedBeats: NO_BEATS,
    account: accountMenu, inboxNotices, onPublicGallery: openPublicGallery, onBack, clearTagFilters, sharedTag, refreshShared,
  }), [
    actions, services.media, services.cowork, pauseGallery, includedTags, excludedTags, allTags, tagColors, search, sortBy, sortOrder,
    selectMode, accountMenu, inboxNotices, openPublicGallery, onBack, clearTagFilters, sharedTag, refreshShared,
  ]);

  // ---- the grid ----
  const renderCard = galleryCardRenderer({ services, scope, shared, owner, collections, phone });
  const piles = [...folders.leadCards, ...shared.folders.leadCards];
  // A beat being uploaded takes the first place of the grid with its own card until PostgreSQL confirms it.
  const uploading = imports.pendingCards.map(({ id, beat }) => ({ id, node: <ProvisionalBeatCard beat={beat} /> }));
  // With one to three beats of one's own and nothing else going on, what to do next.
  const nextStep = snapshot.status === "ready" && !snapshot.provisional && showsNextStep(snapshot.totalLibrary) && !filters.filtering
    && !folders.inFolder && !shared.folders.inFolder && !selectMode && imports.folder.state.phase === "idle";
  const grid = <>
    {phone ? <PhoneTopRows folders={piles} packs={packs.row} /> : packs.row}
    {folders.head}
    {shared.folders.head}
    <div className="bg-catalog-grid-host" onPointerOver={tagPeek.onPointerOver} onPointerOut={tagPeek.onPointerOut}
      onPointerDown={tagPeek.onPointerDown} onFocusCapture={tagPeek.onFocusCapture} onBlurCapture={tagPeek.onBlurCapture}>
      <CatalogVirtualGallery store={services.store} scrollerRef={scrollerRef} viewportHeightFallback={viewportHeightFallback}
        tenantKey={`${accountId}:${context.authority_era}:${context.authority_epoch}`} renderCard={renderCard}
        onMountCard={scope.onMountCard} onUnmountCard={scope.onUnmountCard} leadCards={[...(phone ? [] : piles), ...uploading]}
        cardAttributes={(item, ordinal) => ({
          "data-card": item.id, "data-ordinal": String(ordinal), "data-selected": scope.isSelected(item.id) ? "true" : "false",
          "data-playing": playback.current?.beatId === item.id ? "true" : "false",
        })}
        onGoToStart={() => { void services.store.loadFirst(); }} onAddBeat={addBeat.open}
        onClearFilters={() => { filters.setSearch(""); clearTagFilters(); }} />
    </div>
    {nextStep && <NextStep phone={phone} onChooseFolder={addBeat.chooseFolder} notify={actions.notify} />}
  </>;

  const theirsOrMine = shared.beats.routed ?? actions;
  return (
    // The local copy not confirmed yet by PostgreSQL looks the same but can't be used (inert) until the first current block arrives.
    <div className="bg-root bg-design lab-gallery-page bg-product-gallery bgs-page" data-catalog-mode="postgres" data-account={accountId}
      data-place={packs.onPage ? "pack" : undefined} data-gallery-revealed={revealed ? "true" : undefined}
      data-catalog-provisional={snapshot.provisional ? "true" : undefined} aria-busy={snapshot.provisional || undefined}
      {...(snapshot.provisional ? { inert: "" } : {})}>
      {!scope.online && <div className="bgs-offline" role="status">Reconnect to verify your Galer Cloud library.</div>}
      {packs.header || <Chrome scope={chromeScope} />}
      {packs.header && (
        <InboxLayer acquire={chromeScope.acquireInbox} file={chromeScope.inboxFile} pauseGallery={pauseGallery} onSaveCopy={actions.onSaveCopy}
          notices={inboxNotices} cowork={chromeScope.cowork} onCoworkAccepted={refreshShared} />
      )}
      {packs.dock || (selecting && !packs.onPage) && (
        <SelectionDock compact={phone} count={selectedCount} status={interaction.selection.status} onSelectAll={actions.onSelectAll}
          onSend={collections.onBulkSend} onAddToFolder={folders.handlers?.onBulkAddToFolder} onQuickPack={sharing.handlers?.onBulkQuickPack}
          onPublic={owner.visibility.onBulkPublic} onPrivate={owner.visibility.onBulkPrivate} onSell={selling.onBulkSell} onDownload={actions.onBulkDownload} onEdit={actions.onBulkEdit} onUpload={actions.onBulkUpload} onTrash={actions.onBulkDelete} />
      )}
      {scope.rename && <TagRenameDialog {...scope.rename} />}
      <div ref={scrollerRef} className="lab-gallery-main" data-library-scroll="true" aria-busy={scope.loading}>
        {/* The page's state for tests and tools; the notices float (FloatingNotice) and take no room here. */}
        <div className="bg-catalog-shell-status" role="status" aria-live="polite" data-uploads={imports.uploads.length}
          data-selection-count={selectedCount} data-selection-status={interaction.selection.status} data-playback-status={playback.status}
          data-store-status={snapshot.status} />
        {packs.page || grid}
      </div>
      {addBeat.dropping && <CatalogDropHint bottom={currentBeat ? 86 : 24} onBeats />}
      <GalleryWindows services={services} accountId={accountId} scope={scope} shared={shared} owner={owner} addBeat={addBeat} phone={phone}
        pauseGallery={pauseGallery} />
      {/* With nothing playing there is no playbar to add from: its "+" floats alone in the same place. */}
      {!currentBeat && !selectMode && !packs.onPage && (snapshot.status === "ready" || snapshot.status === "no-results") && (
        <Button className="bgs-add" float icon="plus" onClick={addBeat.open}>Add beat</Button>
      )}
      {currentBeat && (
        <Playbar {...scope.playbar} beat={currentBeat} playing={audio.isPlaying} onAddBeat={addBeat.open}
          onEdit={theirsOrMine.onEdit} onDelete={theirsOrMine.onDelete} onAddToQueue={actions.onAddToQueue} />
      )}
      {sharing.layer}
      {collections.sendLayer}
      {phone && <DragTray folders={folders} />}
      {owner.visibility.layer}
      {selling.layer}
      {folders.layer}
      {shared.folders.layer}
      {collections.invite.layer}
      {owner.profile.layer}
      {owner.looks.layer}
      {moderation.layer}
      <NearLimitNotice plan={scope.settings.plans.current} beats={snapshot.totalLibrary} lifted={Boolean(currentBeat) || selecting}
        onUpgrade={() => scope.settings.openPlans("near_limit")} />
      <FloatingNotice notice={scope.notice} onDismiss={actions.dismissNotice} />
      <BeatTagPeekLayer peek={tagPeek.peek} />
    </div>
  );
}
