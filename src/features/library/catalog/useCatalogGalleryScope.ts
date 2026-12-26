// Composición del AppShell PostgreSQL. La sesión del catálogo decide qué suena y useAudio reproduce la URL arrendada.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Beat } from "../../../types";
import type { WebDrawerSave } from "../../../components/drawer/drawerSave";
import { useGalleryAudio } from "./useGalleryAudio";
import { useTagColors } from "../../../lib/tagColors";
import { platform } from "../../../platform";
import { getBeatGalerAccountInfo } from "../../auth/accountApi";
import { logoutBeatGalerAccount } from "../../auth/webSession";
import { createKnownGalleryCards } from "./catalogGalleryCards";
import type { CatalogServices } from "./catalogLibraryProvider";
import { createGallerySelection, renameView } from "./catalogGallerySelection";
import { useCatalogInteraction, type InteractionQuery } from "./catalogInteractionStore";
import { shownBeatId, useCatalogPlayback } from "./catalogPlaybackSession";
import { createGalleryPlaybackCommands, linkPlayback, reportPlaybackFailure } from "./catalogPlaybackLink";
import { createGalleryBeatEditor, dispatchWebDrawerSave } from "./catalogGalleryBeatEditor";
import { appAlert, appConfirm } from "../../../lib/dialog";
import { beatFromCatalogDetail } from "./catalogMutations";
import { createBulkDownloadStore } from "./catalogBulkDownload";
import { createGalleryDownloadsStore, saveBlobWithBrowser, type GalleryDownloadsPorts } from "./catalogDownloads";
import { setBeatCloudUpdateBusy } from "../../cloud/beatCloudUpdateBusy";
import { createGalleryQuerySession, queryFilters } from "./catalogQuerySession";
import { useAppShortcuts } from "../../../app/useAppShortcuts";
import { errorNotice } from "../../../lib/notice";
import { useGalleryPlans } from "./useGalleryPlans";
import { publisherEnabled, publisherFitsScreen, PUBLISHER_NEEDS_COMPUTER } from "../../publishing/publisherSwitch";
import { createImportSession, importFailureMessage, importLandsAtTop, projectPendingCards } from "./catalogImportSession";
import { useBulkImport } from "./useBulkImport";
import { useStableActions } from "../../../lib/useStableActions";

interface CatalogGalleryScopeOptions {
  services: CatalogServices;
  accountId: string;
  context: { authority_era: string; authority_epoch: string; revision: string };
}
/** Lo que puede hacer quien mira la Gallery. Hoy solo la abre su dueño: todo lo que trae esta build (el Publisher, solo si la build lo incluye). */
const CAPABILITIES = { publish: publisherEnabled } as const;

export function useCatalogGalleryScope({ services, accountId, context }: CatalogGalleryScopeOptions) {
  const { store, interaction: interactionStore, playback: session, media, mutations } = services;
  const [galleryQuery] = useState(() => createGalleryQuerySession(store.getSnapshot().filters, { folders: Boolean(services.folders) }));
  const querySession = useMemo(() => galleryQuery.bind({ store, interaction: interactionStore, playback: session }),
    [galleryQuery, store, interactionStore, session]);
  const queryView = useSyncExternalStore(querySession.subscribe, querySession.getSnapshot, querySession.getSnapshot);
  const { catalog: snapshot } = queryView;
  const interaction = useCatalogInteraction(interactionStore);
  const playback = useCatalogPlayback(session);
  const tagColors = useTagColors();

  const [knownCards] = useState(createKnownGalleryCards);
  const [artworkUrls, setArtworkUrls] = useState<Record<string, string>>({});
  const snapshotRef = useRef(snapshot); snapshotRef.current = snapshot;
  const { refreshAfterMutation, reloadLibrary } = querySession;
  const {
    plans, entry: settingsEntry, setShowSettings, openPlans, onCapacityChanged, retryBlocked, requireProjectUpload, importEvents, guestCards,
  } = useGalleryPlans(accountId, {
    ready: !snapshot.provisional, libraryBeats: () => snapshotRef.current.provisional ? null : snapshotRef.current.totalLibrary,
    importBeat: mutations.importBeat, refresh: refreshAfterMutation, notify: (notice) => setNotice(notice),
  });
  const importPorts = useRef({ mutations, refreshLibrary: refreshAfterMutation }); importPorts.current = { mutations, refreshLibrary: refreshAfterMutation };
  const [importSession] = useState(() => createImportSession({
    get mutations() { return importPorts.current.mutations; },
    get refreshLibrary() { return importPorts.current.refreshLibrary; },
    importer: platform.importer,
    clock: { setTimeout: (callback, ms) => { window.setTimeout(callback, ms); } },
    landsProbe: () => importLandsAtTop(snapshotRef.current,
      typeof document === "undefined" ? null : document.querySelector<HTMLElement>('[data-library-scroll="true"]')?.scrollTop),
    setBusy: setBeatCloudUpdateBusy,
    ...importEvents,
    alert: appAlert,
  }));
  const { setNotice } = importSession;
  const { notice, uploadNotice, review, uploads, pendingCards: pendingImports, batchOpen } =
    useSyncExternalStore(importSession.subscribe, importSession.getSnapshot, importSession.getSnapshot);
  const { state: audio, clock, play, togglePause, toggleEnginePause, seek, setVolume, releaseFile, isAudioPaused } = useGalleryAudio(session, setNotice);

  const { knownDto, ordinalOf, noteOrdinal, onUnmountCard } = knownCards;
  const { firstBlockCache } = services;
  const { toBeat, beatById } = useMemo(() => knownCards.forRender({
    artworkUrls, playingId: audio.playingId, getSeededArtwork: importSession.getSeededArtwork,
  }), [knownCards, artworkUrls, audio.playingId, importSession]);
  const onMountCard = useMemo(() => knownCards.bindArtworkLoader(media, setArtworkUrls), [knownCards, media]);

  // ---- query global (búsqueda, tags, orden) → store / selección / sesión ----
  const revision = snapshot.revision ?? context.revision;
  const query = useMemo<InteractionQuery>(() => ({ filters: snapshot.filters, sort: snapshot.sort, revision }), [
    snapshot.filters, snapshot.sort, revision
  ]);
  const { setSearch, handleTagClick, clearTagFilters } = galleryQuery;
  useEffect(() => galleryQuery.dispose, [galleryQuery]);
  useEffect(() => { querySession.commit(queryView, query, context.revision, setNotice); },
    [querySession, queryView, query, context.revision, setNotice]);

  // ---- selección global (servidor) ----
  const [selectMode, setSelectMode] = useState(false);
  const { toggleSelection, toggleSelectAll, clearSelection, finishSelection, applyBulkUpdate, handleRemoveBulk, confirmTagRename } =
    useMemo(() => createGallerySelection({
      store: interactionStore, query, ordinalOf, residentIds: () => snapshotRef.current.blocks.flatMap((block) => block.items.map((item) => item.id)),
      setSelectMode, setNotice, refreshAfterMutation,
    }), [interactionStore, query, ordinalOf, setNotice, refreshAfterMutation]);
  const isSelected = useMemo(() => interactionStore.isSelected.bind(null), [interactionStore, interaction.selection]);

  // ---- reproducción: la sesión decide y el motor aprobado suena. El final de la canción llega por el reloj del motor y la posición solo la
  // lee Previous: el avance de la canción no vuelve a dibujar la página. ----
  useEffect(() => linkPlayback(session, { play, seek, togglePause: toggleEnginePause, audioPaused: isAudioPaused, onEnded: clock.onEnded },
    (error) => reportPlaybackFailure(setNotice, "Couldn't continue to the next beat", error)),
  [session, play, seek, toggleEnginePause, isAudioPaused, clock, setNotice]);
  const { handlePlay, addToQueue, handleNext, handlePrev, toggleShuffle, cycleRepeat, playQueueIndex } =
    useMemo(() => createGalleryPlaybackCommands({
      session, knownDto, playingId: audio.playingId, position: () => clock.get().progress, togglePause, setNotice,
    }), [session, knownDto, audio.playingId, clock, togglePause, setNotice]);
  const [showQueue, setShowQueue] = useState(false);
  const toggleQueue = useCallback(() => setShowQueue((open) => !open), []);
  const queuedBeats = useMemo(() => playback.queue.map((t) => beatById(t.beatId)), [playback.queue, beatById]);
  const shownId = shownBeatId(playback, audio.playingId), currentBeat = shownId ? beatById(shownId) : undefined;
  useEffect(() => { if (playback.queue.length === 0) setShowQueue(false); }, [playback.queue.length]);

  // ---- Drawer, edición, papelera, lote ----
  const [drawer, setDrawer] = useState<{ beat: Beat; mode: "detail" | "edit" } | null>(null);
  const [publishing, setPublishing] = useState<Beat[] | null>(null);
  const { saveDrawerToCatalog, deleteBeat, replaceAudioByDrop, replaceArtworkByDrop, openBeat, saveCopy, rateBeat } =
    useMemo(() => createGalleryBeatEditor({
      mutations, media, knownDto, errorMessage: importFailureMessage, setDrawer,
      refreshAfterMutation, setNotice, confirm: appConfirm, setBusy: setBeatCloudUpdateBusy,
      onTrashConfirmed: session.confirmTrash,
      forgetArtworkOf: (id) => knownCards.forgetArtworkOf(id, media, firstBlockCache, accountId, setArtworkUrls),
    }), [mutations, media, knownDto, refreshAfterMutation, setNotice, session, knownCards, firstBlockCache, accountId]);

  const residentSelectedBeats = useCallback((): Beat[] => {
    const out: Beat[] = [];
    for (const b of snapshot.blocks) for (const it of b.items) if (interactionStore.isSelected(it.id)) out.push(toBeat(it));
    return out;
  }, [snapshot.blocks, interactionStore, toBeat]);
  const selectedBeats = useMemo(() => (interaction.selection.count > 0 ? residentSelectedBeats() : []), [interaction.selection, residentSelectedBeats]);

  // ---- importación desde «Add beat» del navegador ----
  const [showAdd, setShowAdd] = useState(false);
  const { open: addBeatsAndReview, cancelReview, cancelImport, save: saveReview } = importSession;
  useEffect(() => { importSession.advanceReview(); }, [importSession, review]);
  const { residentIds, pendingCards } = useMemo(() => projectPendingCards([...guestCards, ...pendingImports], snapshot.blocks),
    [guestCards, pendingImports, snapshot.blocks]);
  useEffect(() => { importSession.noteResident(residentIds); }, [importSession, residentIds]);
  const folder = useBulkImport({
    api: services.api, plan: plans.current, mutations, onImported: importEvents.onFolderImported, refreshLibrary: refreshAfterMutation
  });
  useEffect(() => {
    services.mainPack?.setBatchOpen(batchOpen || folder.uploading);
  }, [services.mainPack, batchOpen, folder.uploading, review, uploads.length]);
  useEffect(() => { if (!snapshot.provisional) void importSession.resumePending(); }, [importSession, snapshot.provisional]);

  // ---- sesión ----
  const online = snapshot.status !== "offline";
  const loading = snapshot.status === "loading" || snapshot.status === "resolving";
  const rejectOfflineMutation = () => {
    if (!online) setNotice(errorNotice("Reconnect to verify your Galer Cloud library."));
    return !online;
  };
  // ---- «Download» de una BeatCard: MP3 / WAV / PROJECT / todo, por el cliente de medios del catálogo (verifica tamaño y hash) ----
  const downloadPorts = useRef<GalleryDownloadsPorts | null>(null);
  downloadPorts.current = {
    mutations, media, rejectOfflineMutation, setNotice, save: saveBlobWithBrowser,
    ownerName: () => getBeatGalerAccountInfo().then((account) => account.username || null),
  };
  const [downloads] = useState(() => createGalleryDownloadsStore(() => downloadPorts.current!));
  const [bulkDownloads] = useState(() => createBulkDownloadStore(() => downloadPorts.current!));
  const bulkDownload = useSyncExternalStore(bulkDownloads.subscribe, bulkDownloads.getSnapshot, bulkDownloads.getSnapshot);
  const { cloudFiles, downloadBusy, downloaded } = useSyncExternalStore(downloads.subscribe, downloads.getSnapshot, downloads.getSnapshot);
  const publish = (beats: Beat[]) => {
    if (!beats.length) return;
    if (publisherFitsScreen()) setPublishing(beats); else void appAlert(PUBLISHER_NEEDS_COMPUTER);
  };

  /** Hands over every selected beat: the loaded ones at once, or the whole selection read from the server. */
  const withSelected = (use: (beats: readonly Beat[]) => void) => {
    const loaded = residentSelectedBeats();
    if (loaded.length === interaction.selection.count) { use(loaded); return; }
    void services.selectedBeats().then((all) => {
      const known = new Map(loaded.map((beat) => [beat.id, beat]));
      use(all.map((dto) => known.get(dto.id) ?? beatFromCatalogDetail(dto)));
    }).catch(() => setNotice(errorNotice("Couldn't read your selection. Try again.")));
  };

  // ---- Acciones: una tabla de identidad fija para tarjetas, Playbar, Drawer, barra de selección y cabecera (nombres = sus props) ----
  const actions = useStableActions({
    // a card, and the beat that plays
    onPlay: handlePlay, onAddToQueue: addToQueue, onDelete: deleteBeat, onCloudFiles: downloads.openDownloads,
    onEdit: (beat: Beat) => { if (!rejectOfflineMutation()) openBeat(beat, "edit"); },
    onRate: (beat: Beat, stars: number) => (rejectOfflineMutation() ? Promise.reject(new Error("offline")) : rateBeat(beat, stars)),
    onUpload: CAPABILITIES.publish ? (beat: Beat) => { setDrawer(null); publish([beat]); } : undefined,
    onSaveCopy: (shared: Parameters<typeof saveCopy>[0]) => saveCopy(shared, beatById),
    togglePause,
    // the selection
    onToggleSelect: (beat: Beat, e: { shiftKey: boolean }) => toggleSelection(beat, e.shiftKey),
    toggleSelection, finishSelection, onSelectAll: toggleSelectAll, onBulkDelete: handleRemoveBulk,
    onBulkEdit: () => {
      const item = snapshot.blocks.flatMap((b) => b.items)[0];
      const first = residentSelectedBeats()[0] ?? (item && toBeat(item));
      if (first) setDrawer({ beat: first, mode: "edit" });
    },
    onBulkUpload: CAPABILITIES.publish ? () => withSelected((beats) => publish(beats.filter((beat) => !beat.copy))) : undefined,
    onBulkDownload: () => withSelected((beats) => { if (beats.length === 1) downloads.openDownloads(beats[0]); else bulkDownloads.open(beats); }),
    withSelected,
    // what the Gallery shows
    setSearch, handleTagClick, clearTagFilters, setSortBy: querySession.setSort, openTagRename: interactionStore.openRename,
    openFolder: querySession.openFolder, openSharedFolder: querySession.openSharedFolder,
    refreshAfterMutation, refreshShared: querySession.refreshShared, onBeatRestored: () => { void reloadLibrary(); },
    // the account and the notices
    setShowSettings, openUpgrade: () => openPlans("upgrade_button"),
    logOut: async () => { releaseFile(); await services.teardown(); await logoutBeatGalerAccount(); },
    rejectOfflineMutation, notify: setNotice, dismissNotice: () => { setNotice(null); interactionStore.dismissNotice(); },
  });
  // Atajos aprobados (Escape cierra Drawer/menús/selección, Space pausa): el mismo hook que el AppShell legacy; los toma al montar.
  useAppShortcuts({
    togglePauseRef: { current: actions.togglePause }, clearSelection: () => { clearSelection(); setSelectMode(false); },
    setDrawer: () => setDrawer(null), setShowAdd: (v) => setShowAdd(v), setShowSettings: (v) => setShowSettings(v),
    closeQueue: () => setShowQueue(false), setShowUpload: () => {}
  });

  retryBlocked.current = importSession.retryBlocked;
  const saveWebDrawer: WebDrawerSave = (request) => {
    if (request.kind === "edit") requireProjectUpload(request.files.PROJECT);
    if (request.kind === "review" && review) requireProjectUpload(platform.importer.slotFilesForBeat(review.beat.id).PROJECT);
    return dispatchWebDrawerSave(request, { review: saveReview, edit: saveDrawerToCatalog, bulk: applyBulkUpdate });
  };
  const shown = queryFilters(queryView);
  const filtering = shown.search.trim() !== "" || shown.includedTags.size > 0 || shown.excludedTags.size > 0 || shown.sharedOnly;
  // Grupos por responsabilidad. Son literales (sin hooks): nadie memoiza sobre el grupo, solo sobre sus miembros, que conservan su identidad.
  return {
    snapshot, interaction, playback, audio, toBeat, noteOrdinal, onMountCard, onUnmountCard, isSelected, currentBeat, actions, online, loading,
    notice: notice ?? uploadNotice ?? interaction.selection.notice ?? null,
    filters: {
      ...shown, /** A search, a tag or «Shared» is on. */ filtering, tagColors, setSearch, handleTagClick, clearTagFilters, setSortBy: querySession.setSort,
      setSharedOnly: querySession.setSharedOnly,
    },
    selection: { selectMode, selectedCount: interaction.selection.count, selectedBeats },
    /** What the Playbar takes besides the beat (computer and phone). */
    playbar: {
      clock, volume: audio.volume, shuffleEnabled: playback.shuffle, repeatMode: playback.repeat,
      queue: queuedBeats, currentIndex: -1, showQueue, canShowQueue: queuedBeats.length > 0,
      onToggle: togglePause, onSeek: seek, onPrev: handlePrev, onNext: handleNext, onVolumeChange: setVolume,
      onToggleShuffle: toggleShuffle, onCycleRepeat: cycleRepeat, onToggleQueue: toggleQueue, onPlayQueueIndex: playQueueIndex,
    },
    /** The open windows of a tag's rename and of «Download»: their props, or null while closed. */
    rename: renameView(interactionStore, interaction.rename, confirmTagRename),
    cloudFiles: cloudFiles && {
      beat: cloudFiles.beat, files: cloudFiles.files.map((file) => ({ file_type: file.role })), busyId: downloadBusy, downloadedIds: downloaded,
      onDownload: downloads.downloadKind, onClose: downloads.closeDownloads,
    },
    bulkDownload: bulkDownload.open && {
      beats: bulkDownload.beats, busy: bulkDownload.busy, downloadedIds: bulkDownload.downloaded, onDownload: bulkDownloads.download, onClose: bulkDownloads.close,
    },
    imports: { showAdd, setShowAdd, addBeatsAndReview, review, cancelReview, cancelImport, uploads, pendingCards, folder },
    editor: { drawer, setDrawer, publishing, setPublishing, saveWebDrawer, replaceAudioByDrop, replaceArtworkByDrop },
    settings: { entry: settingsEntry, setShowSettings, openPlans, plans, onCapacityChanged },
  };
}
export type CatalogGalleryScope = ReturnType<typeof useCatalogGalleryScope>;
