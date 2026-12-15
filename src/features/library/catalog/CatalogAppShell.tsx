// T16 / V08-A — Shell POSTGRES: la página de la Gallery (cabecera GalleryChrome, dock de selección, `lab-gallery-main` como
// único scroller, BeatCard, Drawer, Player, menús de tags y TagPeek) con las filas virtualizadas de V05.
// Diseño de escritorio aprobado (2026-12-07): cabecera y dock flotan sobre la galería (estilos en ../shell/shell.css);
// añadir beats se hace desde el «+» de la playbar (que flota solo cuando no suena nada) o arrastrando archivos.
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import GalleryChrome, { type GalleryChromeScope } from "../../design/GALLERY/GalleryChrome";
import { dismissBeatGalerStartupLoader } from "../../startup/startupLoader";
import { BeatTagPeekLayer, useBeatTagPeek } from "../../design/shared/BeatTagPeek";
import AddBeatModal from "../../../components/AddBeatModal";
import { BEAT_NAME_MAX } from "../../../lib/metadataValidation";
import { CatalogBeatCard, ProvisionalBeatCard } from "./CatalogBeatCards";
import Drawer from "../../../components/Drawer";
import { ClockedPlayer } from "../../../components/Player";
import SettingsPanel from "../../../components/SettingsPanel";
import TagRenameDialog from "../../tags/components/TagRenameDialog";
import { SelectionDock } from "../shell/SelectionDock";
import { Button } from "../../../design-system/components";
import { platform } from "../../../platform";
import type { Beat } from "../../../types";
import type { CatalogBeatDto } from "./catalogApi";
import { CatalogVirtualGallery } from "./CatalogVirtualGallery";
import type { CatalogServices } from "./catalogLibraryProvider";
import { useCatalogGalleryScope } from "./useCatalogGalleryScope";
import { appAlert } from "../../../lib/dialog";
import { FloatingNotice } from "../../../components/FloatingNotice";
import { useCatalogFileDrop } from "./useCatalogFileDrop";
import { CatalogDropHint } from "./CatalogDropHint";
import { routeDrop } from "./catalogDropRouting";
import { createCatalogTrashSource } from "./catalogTrashSource";
import CloudFilesModal from "../../downloads/components/CloudFilesModal";
import { canUpgrade } from "../../billing/billingPresentation";
import { publisherEnabled, publisherFitsScreen, PUBLISHER_NEEDS_COMPUTER } from "../../publishing/publisherSwitch";

// P-1: the Publisher is loaded only in a development build with its switch on; production never includes it. The
// development check is repeated here on purpose: written in this file, the production build does not even read the
// Publisher's files (otherwise its video worker would be left in the output, unused).
const PublisherPanel = publisherEnabled ? lazy(() => import("../../publishing/PublisherPanel")) : null;
const NO_BEATS: Beat[] = [];

export interface CatalogAppShellProps {
  services: CatalogServices;
  accountId: string;
  context: { authority_era: string; authority_epoch: string; revision: string };
  viewportHeightFallback?: number;
}

export function CatalogAppShell({ services, accountId, context, viewportHeightFallback = 800 }: CatalogAppShellProps) {
  const scope = useCatalogGalleryScope({ services, accountId, context });
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const tagPeek = useBeatTagPeek();
  // Preferencia «Incomplete file warnings» (se guarda en este dispositivo; por defecto activada, como en la Gallery anterior). Antes el panel la mostraba fija en OFF.
  const [incompleteWarnings, setIncompleteWarnings] = useState(true);
  useEffect(() => { void platform.preferences.load().then((p) => setIncompleteWarnings(p.incomplete_warnings_enabled ?? true)).catch(() => {}); }, []);
  const trashSource = useMemo(() => createCatalogTrashSource({ api: services.api, mutations: services.mutations }), [services]);
  const [publishing, setPublishing] = useState<Beat[] | null>(null);
  const publish = (beats: Beat[]) => { if (publisherFitsScreen()) setPublishing(beats); else void appAlert(PUBLISHER_NEEDS_COMPUTER); };
  // The selection goes to the Publisher from the card menu and from the selection bar: one action. Absent where this build has no Publisher.
  const publishSelection = PublisherPanel ? () => { if (scope.selection.selectedBeats.length) publish(scope.selection.selectedBeats); } : undefined;
  const { snapshot, interaction, playback, audio, currentBeat, notice } = scope;
  const { selectMode, selectedCount } = scope.selection;
  const { drawer, setDrawer } = scope.editor;
  const tenantKey = `${accountId}:${context.authority_era}:${context.authority_epoch}`;
  // V09 hallazgo: el overlay de arranque (#beatgaler-startup-loader) solo lo retiraba el pipeline LEGACY; en POSTGRES bloqueaba los clics.
  useEffect(() => { dismissBeatGalerStartupLoader(); }, []);
  // Arrastrar y soltar: la acción depende del TIPO de archivo y la tarjeta solo decide el destino (catalogDropRouting):
  // imagen sobre cualquier zona de una BeatCard → portada; MP3/WAV sobre una BeatCard → reemplazo de audio con confirmación; MP3/WAV fuera → beat nuevo (AddBeatModal con `initialFile`).
  const [droppedFile, setDroppedFile] = useState<File | null>(null);
  const { active: dropActive, targetId: dropTargetId } = useCatalogFileDrop({
    enabled: !droppedFile && !scope.imports.showAdd && !drawer && !scope.imports.review && !snapshot.provisional,
    onDrop: (event) => {
      const action = routeDrop(event);
      if (action.type === "alert") { void appAlert({ title: action.title, message: action.message }); return; }
      if (scope.rejectOfflineMutation(action.type === "import" ? "Importing beats" : "Updating a beat")) return;
      if (action.type === "import") { setDroppedFile(action.file); scope.imports.setShowAdd(true); }
      else if (action.type === "replace-audio") void scope.editor.replaceAudioByDrop(action.beatId, action.file);
      else if (action.type === "artwork-file") void scope.editor.replaceArtworkByDrop(action.beatId, [{ kind: "file", file: action.file }]);
      else void scope.editor.replaceArtworkByDrop(action.beatId, action.sources);
    },
  });
  const closeAdd = () => { setDroppedFile(null); scope.imports.setShowAdd(false); };
  // B11: cerrar «Añadir» por cualquier vía (Escape incluido) libera el archivo soltado y reabre el arrastre.
  useEffect(() => { if (!scope.imports.showAdd) setDroppedFile(null); }, [scope.imports.showAdd]);
  const openAdd = () => { if (!scope.rejectOfflineMutation("Adding a beat")) scope.imports.setShowAdd(true); };
  const canAddBeat = platform.capabilities.browserFileImport || platform.capabilities.nativeFilesystemDrop;
  // Acciones de identidad fija para las BeatCards y la cabecera (ambas con memo): al ejecutarse leen el estado más reciente, así una tarjeta
  // solo se vuelve a dibujar cuando cambian SUS datos (no por el avance de la canción, un desplazamiento o una portada de otra tarjeta).
  const latest = useRef({ scope, publish, publishSelection });
  latest.current = { scope, publish, publishSelection };
  const actions = useMemo(() => {
    const s = () => latest.current.scope;
    return {
      card: {
        onPlay: (b: Beat) => s().transport.handlePlay(b), onWarm: () => s().transport.handleWarm(), onAddToQueue: (b: Beat) => s().transport.addToQueue(b),
        onDetail: (b: Beat) => s().editor.setDrawer({ beat: b, mode: "detail" }),
        onEdit: (b: Beat) => { if (!s().rejectOfflineMutation("Editing metadata")) s().editor.setDrawer({ beat: b, mode: "edit" }); },
        onDelete: (b: Beat) => s().editor.deleteBeat(b), onCloudFiles: (b: Beat) => s().downloads.open(b),
        onBulkEdit: () => s().selection.handleEditBulk(), onBulkDelete: () => s().selection.handleRemoveBulk(),
        onToggleSelect: (b: Beat, e: MouseEvent) => s().selection.toggleSelection(b, e.shiftKey),
        onUpload: PublisherPanel ? (b: Beat) => latest.current.publish([b]) : undefined,
        onBulkUpload: PublisherPanel ? () => latest.current.publishSelection?.() : undefined,
      },
      chrome: {
        handleTagClick: (tag: string, event: { altKey: boolean }) => s().filters.handleTagClick(tag, event), clearTagFilters: () => s().filters.clearTagFilters(),
        openTagRename: (tag: string) => s().rename.open(tag), setSearch: (value: string) => s().filters.setSearch(value),
        setSortBy: (...a: Parameters<GalleryChromeScope["setSortBy"]>) => s().filters.setSortBy(...a),
        finishSelection: () => s().selection.finishSelection(), toggleSelection: (b: Beat | null) => s().selection.toggleSelection(b, false),
        setShowSettings: (show: boolean) => s().settings.setShowSettings(show), handleDisconnectTelegramAccount: () => { void s().settings.handleDisconnectTelegramAccount(); },
        openUpgrade: () => s().settings.openPlans("upgrade_button"),
      },
    };
  }, []);
  // Scope para GalleryChrome (misma forma que el legacy; `displayedBeats` no existe en POSTGRES: la selección es global en el servidor).
  const { includedTags, excludedTags, allTags, tagColors, search, sortBy, sortOrder } = scope.filters;
  const upgradable = canUpgrade(scope.settings.plans.current);
  const chromeScope = useMemo<GalleryChromeScope>(() => ({
    ...actions.chrome, includedTags, excludedTags, allTags, tagColors, search, sortBy, sortOrder, selectMode, displayedBeats: NO_BEATS,
    openUpgrade: upgradable ? actions.chrome.openUpgrade : undefined,
  }), [actions, includedTags, excludedTags, allTags, tagColors, search, sortBy, sortOrder, selectMode, upgradable]);
  const renderCard = (item: CatalogBeatDto, ordinal: number) => {
    scope.noteOrdinal(item.id, ordinal);
    const beat = scope.toBeat(item);
    return (
      <CatalogBeatCard
        beat={beat} playbackInteractive={Boolean(item.playback)} tagFrequency={scope.filters.tagFrequency} showIncompleteWarnings={incompleteWarnings}
        playing={audio.playingId === beat.id && audio.isPlaying} selected={scope.isSelected(beat.id)} selectedCount={selectedCount} selectMode={selectMode}
        networkOnline={scope.connectionState === "online"} {...actions.card}
      />
    );
  };
  return (
    // Copia local aún no revalidada con PostgreSQL: misma presentación, pero sin interacción (inert) hasta que llegue el primer bloque vigente.
    <div className="bg-root bg-design lab-gallery-page bg-product-gallery bgs-page" data-catalog-mode="postgres" data-account={accountId}
      data-catalog-provisional={snapshot.provisional ? "true" : undefined} aria-busy={snapshot.provisional || undefined} {...(snapshot.provisional ? { inert: "" } : {})}>
      {scope.connectionState === "offline" && <div className="bgs-offline" role="status">Reconnect to verify your Galer Cloud library.</div>}
      <GalleryChrome scope={chromeScope} />
      {(selectedCount > 0 || selectMode) && (
        <SelectionDock count={selectedCount} status={interaction.selection.status} onSelectAll={scope.selection.toggleSelectAll}
          onEdit={scope.selection.handleEditBulk} onUpload={publishSelection} onTrash={scope.selection.handleRemoveBulk} />
      )}
      {scope.rename.tagRename && (
        <TagRenameDialog rename={scope.rename.tagRename} busy={scope.rename.busy} error={scope.rename.error} affectedCount={scope.rename.affectedCount} mp3Count={0} wavCount={0}
          onNewTagChange={scope.rename.setNewTag} onContinue={scope.rename.onContinue} onBack={scope.rename.back} onCancel={scope.rename.cancel} onConfirm={scope.rename.confirm} />
      )}
      <div ref={scrollerRef} className="lab-gallery-main" data-library-scroll="true" aria-busy={scope.loading}>
        <div className="bg-catalog-shell-status" role="status" aria-live="polite" data-uploads={scope.imports.uploads.length} data-selection-count={selectedCount} data-selection-status={interaction.selection.status} data-playback-status={playback.status} data-store-status={snapshot.status}>
          {/* Los avisos son flotantes (FloatingNotice, fixed): no ocupan espacio aquí ni desplazan la Gallery. */}
        </div>
        <div className="bg-catalog-grid-host" onPointerOver={tagPeek.onPointerOver} onPointerOut={tagPeek.onPointerOut} onPointerDown={tagPeek.onPointerDown} onFocusCapture={tagPeek.onFocusCapture} onBlurCapture={tagPeek.onBlurCapture}>
          {/* E79: los beats que están subiendo no tienen tarjeta; la Gallery solo dibuja lo que PostgreSQL confirma (una representación por beat). */}
          <CatalogVirtualGallery store={services.store} scrollerRef={scrollerRef} tenantKey={tenantKey} renderCard={renderCard} viewportHeightFallback={viewportHeightFallback}
            onMountCard={scope.onMountCard} onUnmountCard={scope.onUnmountCard}
            leadCards={scope.imports.pendingCards.map(({ id, beat }) => ({ id, node: (
              // E83: la BeatCard original de una subida en curso (logo de BeatGaler girando sobre la portada, sin reproducción): ocupa el primer hueco de la rejilla.
              <ProvisionalBeatCard beat={beat} tagFrequency={scope.filters.tagFrequency} networkOnline={scope.connectionState === "online"} />) }))}
            cardAttributes={(item, ordinal) => ({ "data-card": item.id, "data-ordinal": String(ordinal), "data-selected": scope.isSelected(item.id) ? "true" : "false", "data-playing": playback.current?.beatId === item.id ? "true" : "false" })}
            onGoToStart={() => { void services.store.loadFirst(); }} onAddBeat={openAdd} onClearFilters={() => { scope.filters.setSearch(""); scope.filters.clearTagFilters(); }} />
        </div>
      </div>
      {dropActive && !dropTargetId && <CatalogDropHint bottom={currentBeat ? 86 : 24} onBeats />}
      {scope.downloads.cloudFiles && (
        <CloudFilesModal beat={scope.downloads.cloudFiles.beat}
          files={scope.downloads.cloudFiles.files.map((f) => ({ file_type: f.role }))}
          busyId={scope.downloads.busyId} downloadedIds={scope.downloads.downloaded} onDownload={scope.downloads.download} onClose={scope.downloads.close} />
      )}
      {PublisherPanel && publishing && (
        <Suspense fallback={null}><PublisherPanel beats={publishing} accountId={accountId} catalog={services} hidden={Boolean(scope.settings.entry)} onSeePlans={() => scope.settings.openPlans("video_limit")} onClose={() => setPublishing(null)} /></Suspense>
      )}
      {scope.imports.showAdd && <AddBeatModal key={droppedFile ? "drop" : "pick"} initialFile={droppedFile ?? undefined} onClose={closeAdd} onAdd={scope.imports.addBeatsAndReview} existingBeats={[]} />}
      {scope.imports.review && !drawer && (
        <Drawer beat={scope.imports.review.beat} mode="edit" tagSuggestions={scope.filters.tagSuggestions} reviewInfo={{ current: 1, total: 1 }} closeAfterSave={false}
          onClose={scope.imports.cancelReview} onSkipCurrent={scope.imports.cancelReview} onSkipAll={scope.imports.cancelImport} isReviewNameTaken={() => false}
          mutationAllowed={scope.connectionState === "online"} maxNameChars={BEAT_NAME_MAX} onWebSave={scope.editor.saveWebDrawer} onReleaseAudio={() => {}} />
      )}
      {scope.settings.entry && (
        <SettingsPanel key={scope.settings.entry.plans?.source ?? "settings"} plans={scope.settings.plans} plansEntry={scope.settings.entry.plans} onTrashEmptied={scope.settings.onCapacityChanged} currentFolder={null} showIncompleteWarnings={incompleteWarnings} onIncompleteWarningsChanged={setIncompleteWarnings} customCursorEnabled onCustomCursorChanged={() => {}}
          telegramConnected={false} networkOnline={scope.connectionState === "online"} telegramUsername={null} onDisconnectTelegram={scope.settings.handleDisconnectTelegramAccount}
          onClose={() => scope.settings.setShowSettings(false)} onFolderChanged={() => {}} hideCustomCursor trashSource={trashSource} localCaches={services.localCaches} onBeatRestored={() => { void scope.reloadLibrary(); }} />
      )}
      {drawer && (
        <Drawer beat={drawer.beat} mode={drawer.mode} tagSuggestions={scope.filters.tagSuggestions} onClose={() => { setDrawer(null); }}
          onReleaseAudio={() => { if (audio.playingId === drawer.beat.id) scope.transport.releaseFile(); }}
          selectedBeats={scope.selection.selectedCount > 1 ? scope.selection.selectedBeats : undefined}
          selectedCount={scope.selection.selectedCount > 1 ? scope.selection.selectedCount : undefined}
          mutationAllowed={scope.connectionState === "online"} onWebSave={scope.editor.saveWebDrawer}
          // The object's own actions (detail): a beat without a playable file cannot be played; the Publisher opens in place of the object.
          playing={audio.playingId === drawer.beat.id && audio.isPlaying} onPlay={drawer.beat.telegram_file_id ? scope.transport.handlePlay : undefined}
          onDownload={scope.downloads.open} onPublish={PublisherPanel ? (b) => { setDrawer(null); publish([b]); } : undefined} />
      )}
      {/* With nothing playing there is no playbar to add from: its "+" floats alone in the same place. */}
      {!currentBeat && canAddBeat && !selectMode && (snapshot.status === "ready" || snapshot.status === "no-results") && <Button className="bgs-add" float icon="plus" onClick={openAdd}>Add beat</Button>}
      {currentBeat && (
        <ClockedPlayer beat={currentBeat} playing={audio.isPlaying} clock={scope.clock} volume={audio.volume} queue={scope.queue.queuedBeats} currentIndex={-1}
          showQueue={scope.queue.showQueue} shuffleEnabled={scope.transport.shuffleEnabled} repeatMode={scope.transport.repeatMode} canShowQueue={scope.queue.queuedBeats.length > 0}
          onToggle={scope.transport.togglePause} onSeek={scope.transport.seek} onPrev={scope.transport.handlePrev} onNext={scope.transport.handleNext} onVolumeChange={scope.transport.setVolume}
          onToggleShuffle={scope.transport.toggleShuffle} onCycleRepeat={scope.transport.cycleRepeat} onToggleQueue={scope.queue.toggleQueue} onPlayQueueIndex={scope.queue.playQueueIndex}
          canAddBeat={canAddBeat} onAddBeat={openAdd}
          onDetail={actions.card.onDetail} onEdit={actions.card.onEdit} onDelete={actions.card.onDelete} onAddToQueue={actions.card.onAddToQueue} />
      )}
      <FloatingNotice notice={notice} onDismiss={scope.dismissNotice} lifted={Boolean(currentBeat)} />
      <BeatTagPeekLayer peek={tagPeek.peek} />
    </div>
  );
}
