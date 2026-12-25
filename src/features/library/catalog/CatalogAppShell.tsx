// T16 / V08-A — Shell POSTGRES: la página de la Gallery (cabecera GalleryChrome, dock de selección, `lab-gallery-main` como
// único scroller, BeatCard, Drawer, Player, menús de tags y TagPeek) con las filas virtualizadas de V05.
// Diseño de escritorio aprobado (2026-12-07): cabecera y dock flotan sobre la galería (estilos en ../shell/shell.css);
// añadir beats se hace desde el «+» de la playbar (que flota solo cuando no suena nada) o arrastrando archivos.
// Hojas: las del diseño aprobado llegan con GalleryChrome; aquí la geometría de filas virtuales (selectores bajo data-catalog-mode="postgres").
import "./catalog-gallery.css";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import GalleryChrome, { type GalleryChromeScope } from "../../design/GALLERY/GalleryChrome";
import { dismissBeatGalerStartupLoader } from "../../startup/startupLoader";
import { BeatTagPeekLayer, useBeatTagPeek } from "../../design/shared/BeatTagPeek";
import AddBeatModal from "../../../components/AddBeatModal";
import { BEAT_NAME_MAX } from "../../../lib/metadataValidation";
import { SendToFriend } from "../../social/send/SendToFriend.tsx";
import { ObjectLayer } from "../../../components/ObjectLayer";
import { successNotice, errorNotice } from "../../../lib/notice";
import { CatalogBeatCard, ProvisionalBeatCard } from "./CatalogBeatCards";
import Drawer from "../../../components/Drawer";
import Player from "../../../components/Player";
import SettingsPanel from "../../../components/SettingsPanel";
import TagRenameDialog from "../../tags/components/TagRenameDialog";
import { SelectionDock } from "../shell/SelectionDock";
import { Button } from "../../../design-system/components";
import type { Beat } from "../../../types";
import type { CatalogBeatDto } from "./catalogApi";
import { CatalogVirtualGallery } from "./CatalogVirtualGallery";
import { useGalleryFunnel } from "./useGalleryFunnel";
import type { CatalogServices } from "./catalogLibraryProvider";
import { useOpenAskedBeat } from "./useOpenAskedBeat";
import { useCatalogGalleryScope } from "./useCatalogGalleryScope";
import { appAlert } from "../../../lib/dialog";
import { FloatingNotice } from "../../../components/FloatingNotice";
import { useCatalogFileDrop } from "./useCatalogFileDrop";
import { CatalogDropHint } from "./CatalogDropHint";
import { routeDrop } from "./catalogDropRouting";
import { createCatalogTrashSource } from "./catalogTrashSource";
import CloudFilesModal from "../../downloads/components/CloudFilesModal";
import { canUpgrade } from "../../billing/billingPresentation";
import { publisherEnabled } from "../../publishing/publisherSwitch";
import { useGallerySharing } from "../../sharing/useGallerySharing";
import { useOwnerPacks, usePackRoute } from "../../sharing/useOwnerPacks";
import { InboxLayer } from "../../social/inbox/InboxObject";
import { usePurchasesInGallery } from "../../store/orders/usePurchasesInGallery";
import { useCoworkInvite } from "../../social/cowork/useCoworkInvite";
import { useCoworkOpen } from "../../social/cowork/coworkOpen";
import { AccountMenu } from "../shell/HeaderMenus";
import { useCatalogBeatVisibility } from "./catalogBeatVisibility";
import { useGalleryFolders } from "./useGalleryFolders";
import { useOwnerBeatEdit } from "./useOwnerBeatEdit";
import { publicProfilePath } from "../../profile/publicProfileApi";
import { useMyProfile } from "../../profile/useMyProfile";
import { useOwnerModeration } from "../../moderation/useOwnerModeration";
import { getBeatGalerAccountInfo } from "../../auth/webSession";
import { useSharedGallery } from "./useSharedGallery";
import { useSharedFolders } from "./useSharedFolders";
import { useGalleryBeatDrag } from "./useGalleryBeatDrag";
import { useLooks } from "../../looks/useLooks";
import { takeMyProfileRequest } from "../../profile/galleryIntent";
import { setOwnerLooksSource } from "../../looks/ownerLooks";
import { useSelling } from "../../store/seller/useSelling";
import type { AccountLook } from "../shell/HeaderMenus";
import { BulkWindow } from "../../import/bulk/BulkWindow";
import { pickedFiles } from "../../import/bulk/folderFiles";
import { usePhone } from "../../../lib/phone";
import { PhoneChrome, PhoneTopRows } from "../../phone/PhoneChrome";
import { PhonePlayer } from "../../phone/PhonePlayer";
import { DragTray } from "../../phone/DragTray";
import { track } from "../../analytics/analytics";
import { NearLimitNotice } from "../../billing/NearLimitNotice";
import { NextStep, showsNextStep } from "./NextStep";

/** Whether the account signs in with X («My profile»: its @ is its X username). */
const openPublicProfile = (handle: string) => window.location.assign(publicProfilePath({ handle }));
const readXConnected = () => getBeatGalerAccountInfo().then((account) => Boolean(account.providers?.x?.connected));

// P-1: the Publisher is loaded only in a development build with its switch on; production never includes it. The
// development check is repeated here on purpose: written in this file, the production build does not even read the
// Publisher's files (otherwise its video worker would be left in the output, unused).
const PublisherPanel = publisherEnabled ? lazy(() => import("../../publishing/PublisherPanel")) : null;
const NO_BEATS: Beat[] = [];
const STARTUP_REVEAL_MAX_MS = 1200;

/** Takes the startup overlay away when `ready`, or after STARTUP_REVEAL_MAX_MS at most; true from then on. */
function useGalleryReveal(ready: boolean): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (shown) return;
    if (ready) { setShown(true); return; }
    const timer = window.setTimeout(() => setShown(true), STARTUP_REVEAL_MAX_MS);
    return () => window.clearTimeout(timer);
  }, [ready, shown]);
  useEffect(() => { if (shown) dismissBeatGalerStartupLoader(); }, [shown]);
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
  // The one seam of the phone presentation: the same scope and props, another header and another player (src/features/phone).
  const phone = usePhone();
  const Chrome = phone ? PhoneChrome : GalleryChrome;
  const Playbar = phone ? PhonePlayer : Player;
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const tagPeek = useBeatTagPeek();
  const trashSource = useMemo(() => createCatalogTrashSource({ api: services.api, mutations: services.mutations }), [services]);
  // Una sola tabla de acciones de identidad fija (useCatalogGalleryScope): tarjetas, cabecera, barra de selección, Drawer y Playbar la toman de ahí.
  const { snapshot, interaction, playback, audio, currentBeat, notice, actions } = scope;
  const { selectMode, selectedCount } = scope.selection;
  const { drawer, setDrawer, publishing, setPublishing } = scope.editor;
  useGalleryFunnel({
    beats: snapshot.provisional ? null : snapshot.totalLibrary, adding: scope.imports.showAdd,
    reviewId: scope.imports.review?.beat.id ?? null, playing: audio.isPlaying, folder: scope.imports.folder
  });
  useOpenAskedBeat(services, setDrawer, actions.notify);
  usePurchasesInGallery({
    api: services.purchases ?? null, mutations: services.mutations, setDrawer, refresh: actions.refreshShared, notify: actions.notify
  });
  // Ola 6: the folders friends share with me, next to mine (owner's face; Open, Leave), and a shared folder open as the same Gallery.
  const { search: searchText, includedTags: included, excludedTags: excluded, sharedOnly: sharedTagOn } = scope.filters;
  const sharedFolderRefresh = useRef<() => void>(() => {});
  // A grant accepted or left changes the Gallery but not my library's revision: beats, tags («Shared» too) and the shared folders again.
  const refreshShared = useCallback(() => { actions.refreshShared(); sharedFolderRefresh.current(); }, [actions]);
  const dropGrant = useCallback((grantId: string) => {
    for (const block of services.store.getSnapshot().blocks) for (const item of block.items) if (item.grant?.grantId === grantId) services.playback.confirmTrash(item.id);
    refreshShared();
  }, [services, refreshShared]);
  const sharedFolders = useSharedFolders({
    api: services.cowork ?? null, sharedItems: services.sharedItems ?? null, piles: Boolean(services.folders), grant: scope.filters.sharedFolderGrant, changing: scope.filters.changing, myFolderOpen: Boolean(scope.filters.folderId),
    filtering: searchText.trim() !== "" || included.size > 0 || excluded.size > 0 || sharedTagOn, revision: snapshot.revision, open: actions.openSharedFolder, notify: actions.notify,
    rejectOffline: actions.rejectOfflineMutation, onLeft: dropGrant
  });
  sharedFolderRefresh.current = sharedFolders.refresh;
  const sharedActions = useMemo(() => ({ ...actions, refreshShared }), [actions, refreshShared]);
  // Ola 6: the beats friends share with me, mixed in the Gallery when searching, filtering by tags or on «Shared» (only with Cowork), with
  // their own menu and Edit through the grant.
  const shared = useSharedGallery({ services, scrollerRef, filters: scope.filters, actions: sharedActions, setDrawer });
  const sharedOpen = Boolean(drawer && shared.isShared(drawer.beat.id));
  const tenantKey = `${accountId}:${context.authority_era}:${context.authority_epoch}`;
  // Ola 3: Quick Pack y Copy link solo si el servidor comparte (services.shares); si no, siguen «Coming soon».
  const currentPlan = scope.settings.plans.current;
  const planName = currentPlan?.label ?? null;
  const packRoute = usePackRoute();
  const selectOnly = useCallback((beat: Beat) => {
    actions.toggleSelection(null, false);
    actions.toggleSelection(beat, false);
  }, [actions]);
  const sharing = useGallerySharing({
    api: services.shares ?? null, planName, notify: actions.notify, onSeePlans: () => scope.settings.openPlans("upgrade_button"),
    selection: { ...interaction.selection, beats: scope.selection.selectedBeats }, onOpenPack: packRoute.open,
    select: selectOnly
  });
  // Arrastrar y soltar: la acción depende del TIPO de archivo y la tarjeta solo decide el destino (catalogDropRouting):
  // imagen sobre cualquier zona de una BeatCard → portada; MP3/WAV sobre una BeatCard → reemplazo de audio con confirmación; MP3/WAV fuera → beat nuevo (AddBeatModal con `initialFile`).
  const [droppedFile, setDroppedFile] = useState<File | null>(null);
  const { active: dropActive, targetId: dropTargetId } = useCatalogFileDrop({
    enabled: !droppedFile && !scope.imports.showAdd && !drawer && !scope.imports.review && !snapshot.provisional,
    onDrop: (event) => {
      const action = routeDrop(event);
      if (action.type === "alert") { void appAlert({ title: action.title, message: action.message }); return; }
      if (action.type !== "import" && action.type !== "bulk" && shared.refusesDrop(action.beatId)) return; // Ola 6: a friend's beat changes only through Edit
      if (actions.rejectOfflineMutation(action.type === "import" || action.type === "bulk" ? "Importing beats" : "Updating a beat")) return;
      if (action.type === "import") { setDroppedFile(action.file); scope.imports.setShowAdd(true); }
      else if (action.type === "bulk") void scope.imports.folder.bulk.read(action.files);
      else if (action.type === "replace-audio") void scope.editor.replaceAudioByDrop(action.beatId, action.file);
      else if (action.type === "artwork-file") void scope.editor.replaceArtworkByDrop(action.beatId, [{ kind: "file", file: action.file }]);
      else void scope.editor.replaceArtworkByDrop(action.beatId, action.sources);
    },
  });
  const closeAdd = () => { setDroppedFile(null); scope.imports.setShowAdd(false); };
  // B11: cerrar «Añadir» por cualquier vía (Escape incluido) libera el archivo soltado y reabre el arrastre.
  useEffect(() => { if (!scope.imports.showAdd) setDroppedFile(null); }, [scope.imports.showAdd]);
  const openAdd = () => { if (!actions.rejectOfflineMutation("Adding a beat")) scope.imports.setShowAdd(true); };
  // Scope para GalleryChrome (misma forma que el legacy; `displayedBeats` no existe en POSTGRES: la selección es global en el servidor).
  const { includedTags, excludedTags, allTags, tagColors, search, sortBy, sortOrder } = scope.filters;
  const upgradable = canUpgrade(scope.settings.plans.current);
  // Ola 4: las carpetas (pilas delante de la rejilla, carpeta abierta, «Add to folder») y el perfil del dueño, solo si el servidor los anuncia.
  const filtering = search.trim() !== "" || includedTags.size > 0 || excludedTags.size > 0 || scope.filters.sharedOnly;
  // Ola 8: the BeatGaler picture (with the server's capability): «Create profile», what «My profile» edits, invites.
  const looksProfile = useRef<{
    handle: string | null; current: { line: string } | null; refresh: () => Promise<unknown>
  }>({ handle: null, current: null, refresh: async () => null });
  const looks = useLooks({
    api: services.looks ?? null, profileApi: services.profile ?? null, profile: {
      get handle() {
        return looksProfile.current.handle;
      }, get current() {
        return looksProfile.current.current;
      }, refresh: () => looksProfile.current.refresh(),
    }, notify: actions.notify, onFinished: (handle) => { if (handle) openPublicProfile(handle); }
  });
  useEffect(() => { setOwnerLooksSource(services.looks ?? null); }, [services.looks]);
  const profile = useMyProfile({
    api: services.profile ?? null, notify: actions.notify, readXConnected, onConnectX: () => actions.setShowSettings(true),
    onOpenGallery: openPublicProfile, look: looks.picture, plan: currentPlan
      && {
      label: currentPlan.effective_plan_id === "free" ? null : currentPlan.label,
      betaTester: Boolean(currentPlan.beta && Date.now() <= currentPlan.beta.ends_at)
    }
  });
  looksProfile.current = { handle: profile.handle, current: profile.current, refresh: profile.refresh };
  // «My profile» pressed on your own public page opens here, once, as soon as it can.
  const [pageAsked] = useState(takeMyProfileRequest);
  const pageRequest = useRef(pageAsked);
  useEffect(() => {
    if (!pageRequest.current || !profile.open) return;
    pageRequest.current = false;
    profile.open();
  }, [profile.open]);
  const requireProfile = useMemo(() => looks.needsProfile ? () => {
    looks.openCreate();
    return true;
  } : undefined, [looks.needsProfile, looks.openCreate]);
  // «Public gallery» (Places): your gallery as others see it; while there is none to see (no profile yet, or hidden after a report), «My profile».
  const openPublicGallery = useMemo(() => {
    if (looks.needsProfile) return looks.openCreate;
    const owner = profile.current;
    return owner && !owner.held ? () => openPublicProfile(owner.handle) : profile.open;
  }, [profile.current, profile.open, looks.needsProfile, looks.openCreate]);
  const accountLook = useMemo<AccountLook | null>(() => looks.enabled && looks.me ? {
    layers: looks.me.layers, needsProfile: looks.needsProfile, fresh: looks.me.newCount > 0, onCreate: looks.openCreate,
    onInvite: looks.copyInvite, inviteTrail: looks.inviteProgress,
  } : null, [looks.enabled, looks.me, looks.needsProfile, looks.openCreate, looks.copyInvite, looks.inviteProgress]);
  const onSharingSaved = useCallback((id: string, change: Pick<Beat, "visibility">) => {
    setDrawer((open) => open?.beat.id === id ? { ...open, beat: { ...open.beat, ...change } } : open);
  }, [setDrawer]);
  const visibility = useCatalogBeatVisibility({
    enabled: services.visibility === true, mutations: services.mutations, profile, requireProfile,
    rejectOffline: actions.rejectOfflineMutation, notify: actions.notify, refresh: actions.refreshAfterMutation, onSaved: onSharingSaved
  });
  // Ola 7: selling beats (Settings → Selling, «For sale» in Edit, «Sell» on a selection), where the store is on.
  const selling = useSelling({
    service: services.selling ?? null, accountId, mutations: services.mutations, handle: profile.handle, requireProfile,
    makePublic: useCallback((beat: Beat) => visibility.save(beat, "PUBLIC"), [visibility.save]), rejectOffline: actions.rejectOfflineMutation, settings: { open: Boolean(scope.settings.entry), show: actions.setShowSettings },
    closeEdit: useCallback(() => setDrawer(null), [setDrawer]), startSelecting: () => {
      if (!selectMode) actions.toggleSelection(null, false);
    }, finishSelection: actions.finishSelection, refresh: actions.refreshAfterMutation, notify: actions.notify
  });
  const moderation = useOwnerModeration({
    accountId,
    api: services.moderation,
    // Its notice shows in Edit, where the owner opens a beat (a copy or a friend's beat is never held as mine).
    beat: drawer && !drawer.beat.copy && !sharedOpen ? drawer.beat : undefined,
    getBeat: useMemo(() => async (id: string) => {
      const beat = await services.mutations.getBeat(id);
      return { title: beat.name, image: beat.artwork ? await services.media.loadArtwork(beat.artwork, id).catch(() => null) : undefined };
    }, [services]),
  });
  // The account's corner of every header (Gallery, People, a pack page): «Upgrade» while a higher plan exists, the picture and its menu.
  const accountMenu = useMemo(() => <AccountMenu onUpgrade={upgradable ? actions.openUpgrade : undefined} notices={Boolean(moderation.inboxNotices)}
    moderationUnread={moderation.unread} onProfile={profile.open} look={accountLook} onOpen={phone ? () => actions.setShowSettings(true) : undefined}
    onAction={(action) => { if (action === "settings") actions.setShowSettings(true); else void actions.logOut(); }} />,
    [upgradable, actions, moderation.inboxNotices, moderation.unread, profile.open, accountLook, phone]);
  // Ola 6: «Invite to collaborate» on my own folders (only folders are shared), with the server's cowork capability.
  const invite = useCoworkInvite({ api: services.cowork ?? null, notify: actions.notify });
  // A shared folder open is a folder too: my piles step aside.
  const folders = useGalleryFolders({
    onInvite: invite.onInviteFolder, requireProfile, api: services.folders ?? null, folderId: scope.filters.folderId, changing: scope.filters.changing, open: actions.openFolder, filtering: filtering || sharedFolders.inFolder, profile, visibility: services.visibility, revision: snapshot.revision,
    selection: { count: selectedCount, beats: scope.selection.selectedBeats, finish: actions.finishSelection }, notify: actions.notify,
    refreshLibrary: actions.refreshAfterMutation, loadArtwork: services.media.loadArtwork,
    folderOfBeat: (beatId) => services.mutations.getBeat(beatId).then((beat) => beat.folder?.folderId ?? null)
  });
  const leaveFolder = useMemo(() => () => actions.openFolder(null), [actions]);
  const leaveSharedFolder = useMemo(() => () => actions.openSharedFolder(null), [actions]);
  // An accepted invitation is opened in the Gallery (Inbox «Open», the /collab page's #cowork=): its shared folder opens. An older grant on
  // a single beat turns «Shared» on with that beat in view. From the /collab page only the grant is known: its target is read first.
  useCoworkOpen(({ grantId, target, targetId }) => {
    const openGrant = (kind: "BEAT" | "FOLDER" | null, beatId: string | null) => {
      if (kind === "FOLDER" && sharedFolders.enabled) {
        scope.filters.setSearch("");
        scope.filters.clearTagFilters();
        actions.openSharedFolder(grantId);
        sharedFolders.refresh();
        return;
      }
      if (shared.reveal({ grantId, beatId })) return;
      actions.openFolder(null);
      scope.filters.setSearch("");
      scope.filters.clearTagFilters();
    };
    if (target || !services.cowork) { openGrant(target, target === "BEAT" ? targetId : null); return; }
    void services.cowork.list("received", { grantId }).then((page) => page.items[0] ?? null, () => null)
      .then((grant) => openGrant(grant?.target ?? null, grant?.target === "BEAT" ? grant.targetId : null));
  });
  // Ola 3 W4b: la fila de Quick Packs sobre la rejilla y la página del pack (?pack=), que ocupa el lugar de la Gallery con su propia cabecera.
  const packs = useOwnerPacks({
    api: services.shares ?? null, route: packRoute, shares: sharing.shares, refresh: sharing.refresh, copy: sharing.copy, notify: actions.notify, planName,
    hidden: folders.inFolder || sharedFolders.inFolder || scope.filters.sharedOnly,
    selection: {
      selectMode, count: selectedCount, status: interaction.selection.status, beats: scope.selection.selectedBeats,
      enter: () => actions.toggleSelection(null, false), finish: actions.finishSelection
    },
    playingId: audio.playingId, play: (dto) => { const beat = scope.toBeat(dto); scope.onMountCard(dto.id); actions.onPlay(beat); },
    getBeat: services.mutations.getBeat, loadArtwork: services.media.loadArtwork,
    account: accountMenu
  });
  // Hold a beat and drop it on a folder pile or a Quick Pack of the row.
  useGalleryBeatDrag({
    phone, scrollerRef, enabled: !snapshot.provisional && !packs.onPage && !drawer, notify: actions.notify, rejectOffline: actions.rejectOfflineMutation,
    known: (beatId) => services.store.getSnapshot().blocks.some((block) => block.items.some((item) => item.id === beatId)),
    selection: { count: selectedCount, isSelected: scope.isSelected, beatIds: scope.selection.selectedBeats.map((beat) => beat.id) },
    isShared: shared.isShared, folders: folders.handlers ? folders : null, packs: services.shares ? packs : null
  });
  // Pendiente 12: the Gallery shows itself once, in its final shape. The startup overlay (#beatgaler-startup-loader) stays until the beats
  // (the local copy or the first block) and everything that goes above them — the tags in the header, the Quick Packs row, my folders'
  // piles, the folders shared with me — are known, so nothing arrives later and pushes the grid down. It never waits more than STARTUP_REVEAL_MAX_MS.
  // (V09: in POSTGRES only this shell takes the overlay away; left there, it would block the clicks.)
  const listKnown = snapshot.blocks.length > 0 || !["idle", "resolving", "loading"].includes(snapshot.status);
  const revealed = useGalleryReveal(listKnown && scope.filters.tagsKnown && sharing.settled && folders.settled && sharedFolders.settled);
  const [sending, setSending] = useState<readonly Beat[] | null>(null);
  const send = services.inboxSend;
  const onSend = useMemo(() => send && ((beat: Beat) => setSending([beat])), [send]);
  const selected = scope.selection.selectedBeats;
  const onBulkSend = useMemo(() => send && !selected.some(b => b.copy) ? () => {
    if (selectedCount > 20 || selected.length !== selectedCount) actions.notify(errorNotice("Choose up to 20 beats individually."));
    else if (selectedCount) setSending(selected);
  } : undefined, [send, selected, selectedCount, actions]);
  // «All» and «Clear filters» also turn the «Shared» tag off.
  const { sharedOnly, setSharedOnly } = scope.filters;
  const clearTagFilters = useCallback(() => {
    actions.clearTagFilters();
    if (sharedOnly) setSharedOnly(false);
  }, [actions, sharedOnly, setSharedOnly]);
  const chromeScope = useMemo<GalleryChromeScope>(() => ({
    acquireInbox: services.media.acquireInbox, inboxFile: services.media.inboxFile, cowork: services.cowork ?? null, pauseGallery: audio.isPlaying ? scope.transport.togglePause : undefined,
    ...actions, includedTags, excludedTags, allTags, tagColors, search, sortBy, sortOrder, selectMode, displayedBeats: NO_BEATS,
    account: accountMenu, inboxNotices: moderation.inboxNotices, onPublicGallery: openPublicGallery,
    onBack: folders.inFolder
      ? leaveFolder
      : sharedFolders.inFolder ? leaveSharedFolder : undefined, clearTagFilters, sharedTag: shared.sharedTag, refreshShared,
  }), [
    services.media, services.cowork, audio.isPlaying, scope.transport.togglePause, actions, includedTags, excludedTags, allTags,
    tagColors, search, sortBy, sortOrder, selectMode, accountMenu, moderation.inboxNotices, openPublicGallery, folders.inFolder,
    leaveFolder, sharedFolders.inFolder, leaveSharedFolder, clearTagFilters, shared.sharedTag, refreshShared
  ]);
  // Ola 6 · Edit on one's own beat: the conflict window (B) and, where the server keeps it, the version history under the fields.
  // A shared beat's Edit is the same window: its save and conflict window come from its grant (shared.editOf), its history through the grant.
  const ownerEdit = useOwnerBeatEdit({
    services, accountId, viewerName: profile.handle, editing: drawer?.mode === "edit" && !drawer.beat.copy,
    shared: sharedOpen && drawer ? shared.historyOf(drawer.beat.id) : null, pauseGallery: chromeScope.pauseGallery,
    refresh: actions.refreshAfterMutation, notify: actions.notify, close: () => setDrawer(null)
  });
  // Las acciones tienen identidad fija: una tarjeta (con memo) solo se vuelve a dibujar cuando cambian SUS datos.
  const renderCard = (item: CatalogBeatDto, ordinal: number) => {
    scope.noteOrdinal(item.id, ordinal);
    const beat = scope.toBeat(item);
    // Ola 6: a friend's beat: its own menu (Play, Download, Save a copy, Edit, Leave), the owner's face, MY stars and nothing of mine.
    const theirs = shared.cardProps(beat);
    if (theirs) return <CatalogBeatCard {...actions} {...theirs} beat={beat} playbackInteractive={Boolean(item.playback)}
      playing={audio.playingId === beat.id && audio.isPlaying} selected={false} selectedCount={selectedCount} selectMode={selectMode} />;
    return (
      <CatalogBeatCard onSend={onSend} onBulkSend={onBulkSend} onSelect={phone ? selectOnly : undefined} {...actions} {...sharing.handlers} onAddToFolder={folders.handlers?.onAddToFolder} onBulkAddToFolder={folders.handlers?.onBulkAddToFolder}
        onRemoveFromFolder={folders.inFolder ? folders.handlers?.onRemoveFromFolder : undefined} onVisibility={visibility.fromMenu} showPublic={services.visibility === true && !beat.copy && item.visibility === "PUBLIC"
          && !moderation.hiddenBeatIds.has(beat.id)}
        shared={!beat.copy
          && (sharing.sharedBeatIds.has(beat.id) || (services.visibility === true && item.shared))} beat={beat} playbackInteractive={Boolean(item.playback)}
        playing={audio.playingId === beat.id && audio.isPlaying} selected={scope.isSelected(beat.id)} selectedCount={selectedCount} selectMode={selectMode} />
    );
  };
  // With one to three beats of one's own and nothing else going on, what to do next (NextStep).
  const nextStep = snapshot.status === "ready" && !snapshot.provisional && showsNextStep(snapshot.totalLibrary) && !filtering
    && !folders.inFolder
    && !sharedFolders.inFolder
    && !selectMode
    && scope.imports.folder.state.phase === "idle";
  return (
    // Copia local aún no revalidada con PostgreSQL: misma presentación, pero sin interacción (inert) hasta que llegue el primer bloque vigente.
    <div className="bg-root bg-design lab-gallery-page bg-product-gallery bgs-page" data-catalog-mode="postgres" data-account={accountId} data-place={packs.onPage ? "pack" : undefined} data-gallery-revealed={revealed ? "true" : undefined}
      data-catalog-provisional={snapshot.provisional ? "true" : undefined} aria-busy={snapshot.provisional || undefined} {...(snapshot.provisional ? { inert: "" } : {})}>
      {scope.connectionState === "offline"
        && <div className="bgs-offline" role="status">Reconnect to verify your Galer Cloud library.</div>}
      {packs.header || <Chrome scope={chromeScope} />}
      {packs.header
        && <InboxLayer acquire={chromeScope.acquireInbox} file={chromeScope.inboxFile} pauseGallery={chromeScope.pauseGallery}
          onSaveCopy={actions.onSaveCopy} notices={moderation.inboxNotices} cowork={chromeScope.cowork}
          onCoworkAccepted={refreshShared} />}
      {packs.dock || ((selectedCount > 0 || selectMode) && !packs.onPage) && (
        <SelectionDock compact={phone} onSend={onBulkSend} count={selectedCount} status={interaction.selection.status} onSelectAll={actions.onSelectAll} onAddToFolder={folders.handlers?.onBulkAddToFolder} onQuickPack={sharing.handlers?.onBulkQuickPack} onSell={selling.onBulkSell}
          onEdit={actions.onBulkEdit} onUpload={actions.onBulkUpload} onTrash={actions.onBulkDelete} />
      )}
      {scope.rename.tagRename && (
        <TagRenameDialog rename={scope.rename.tagRename} busy={scope.rename.busy} error={scope.rename.error} affectedCount={scope.rename.affectedCount}
          onNewTagChange={scope.rename.setNewTag} onContinue={scope.rename.onContinue} onBack={scope.rename.back} onCancel={scope.rename.cancel} onConfirm={scope.rename.confirm} />
      )}
      <div ref={scrollerRef} className="lab-gallery-main" data-library-scroll="true" aria-busy={scope.loading}>
        <div className="bg-catalog-shell-status" role="status" aria-live="polite" data-uploads={scope.imports.uploads.length}
          data-selection-count={selectedCount} data-selection-status={interaction.selection.status} data-playback-status={playback.status}
          data-store-status={snapshot.status}>
          {/* Los avisos son flotantes (FloatingNotice, fixed): no ocupan espacio aquí ni desplazan la Gallery. */}
        </div>
        {packs.page || <>
          {phone ? <PhoneTopRows folders={[...folders.leadCards, ...sharedFolders.leadCards]} packs={packs.row} /> : packs.row}
          {folders.head}
          {sharedFolders.head}
          <div className="bg-catalog-grid-host" onPointerOver={tagPeek.onPointerOver} onPointerOut={tagPeek.onPointerOut}
            onPointerDown={tagPeek.onPointerDown} onFocusCapture={tagPeek.onFocusCapture} onBlurCapture={tagPeek.onBlurCapture}>
            {/* E79: los beats que están subiendo no tienen tarjeta; la Gallery solo dibuja lo que PostgreSQL confirma (una representación por beat). */}
            <CatalogVirtualGallery store={services.store} scrollerRef={scrollerRef} tenantKey={tenantKey} renderCard={renderCard} viewportHeightFallback={viewportHeightFallback}
              onMountCard={scope.onMountCard} onUnmountCard={scope.onUnmountCard}
              leadCards={[...(phone ? [] : [...folders.leadCards, ...sharedFolders.leadCards]), ...scope.imports.pendingCards.map(({ id, beat }) => ({
                id, node: (
                  // E83: la BeatCard original de una subida en curso (logo de BeatGaler girando sobre la portada, sin reproducción): ocupa el primer hueco de la rejilla.
                  <ProvisionalBeatCard beat={beat} />)
              }))]}
              cardAttributes={(item, ordinal) => ({
                "data-card": item.id, "data-ordinal": String(ordinal), "data-selected": scope.isSelected(item.id) ? "true" : "false",
                "data-playing": playback.current?.beatId === item.id ? "true" : "false"
              })}
              onGoToStart={() => {
                void services.store.loadFirst();
              }} onAddBeat={openAdd} onClearFilters={() => {
                scope.filters.setSearch("");
                clearTagFilters();
              }} />
          </div>
          {nextStep
            && <NextStep phone={phone}
              onChooseFolder={scope.imports.folder.chooseFolder
                && (() => { if (!actions.rejectOfflineMutation("Adding a beat")) void scope.imports.folder.chooseFolder!(); })}
              notify={actions.notify} />}
        </>}
      </div>
      {dropActive && !dropTargetId && <CatalogDropHint bottom={currentBeat ? 86 : 24} onBeats />}
      {scope.downloads.cloudFiles && (
        <CloudFilesModal beat={scope.downloads.cloudFiles.beat}
          files={scope.downloads.cloudFiles.files.map((f) => ({ file_type: f.role }))}
          busyId={scope.downloads.busyId} downloadedIds={scope.downloads.downloaded} onDownload={scope.downloads.download} onClose={scope.downloads.close} />
      )}
      {PublisherPanel && publishing && (
        <Suspense fallback={null}>
          <PublisherPanel beats={publishing} accountId={accountId} catalog={services} hidden={Boolean(scope.settings.entry)}
            onSeePlans={() => scope.settings.openPlans("video_limit")} onClose={() => setPublishing(null)} />
        </Suspense>
      )}
      {scope.imports.showAdd && <AddBeatModal key={droppedFile ? "drop" : "pick"} initialFile={droppedFile ?? undefined} onClose={closeAdd} onAdd={scope.imports.addBeatsAndReview} onSeveral={(files) => {
        closeAdd();
        void scope.imports.folder.bulk.read(pickedFiles(files), true);
      }}
        onChooseFolder={scope.imports.folder.chooseFolder
          ? () => { closeAdd(); void scope.imports.folder.chooseFolder!(); }
          : undefined} />}
      {(!scope.settings.entry || scope.imports.folder.uploading) && <BulkWindow bulk={scope.imports.folder.bulk} state={scope.imports.folder.state} limits={scope.imports.folder.limits} lifted={Boolean(currentBeat)}
        onChooseFolder={() => void scope.imports.folder.chooseFolder?.()} onUpgrade={upgradable ? () => scope.settings.openPlans("folder_limit") : null} />}
      {scope.imports.review && !drawer && (
        <Drawer beat={scope.imports.review.beat} mode="edit" tagSuggestions={scope.filters.allTags} reviewInfo={{ current: 1, total: 1 }}
          onClose={scope.imports.cancelReview} onSkipCurrent={scope.imports.cancelReview} onSkipAll={scope.imports.cancelImport}
          mutationAllowed={scope.connectionState === "online"} maxNameChars={BEAT_NAME_MAX} onWebSave={scope.editor.saveWebDrawer} />
      )}
      {scope.settings.entry && (
        <SettingsPanel key={scope.settings.entry.plans?.source ?? "settings"} plans={scope.settings.plans} plansEntry={scope.settings.entry.plans} onTrashEmptied={scope.settings.onCapacityChanged}
          networkOnline={scope.connectionState === "online"} onLogOut={actions.logOut} onClose={() => scope.settings.setShowSettings(false)} trashSource={trashSource} localCaches={services.localCaches} onBeatRestored={actions.onBeatRestored}
          selling={selling.place} me={phone ? { look: accountLook, beats: snapshot.totalLibrary } : undefined}
          profile={profile.handle && profile.open
            ? {
              handle: profile.handle, layers: looks.me?.layers, needsProfile: looks.needsProfile,
              onOpen: () => { scope.settings.setShowSettings(false); (looks.needsProfile ? looks.openCreate : profile.open!)(); }
            }
            : undefined} />
      )}
      {drawer && (
        <Drawer beat={drawer.beat} mode={drawer.mode} notice={moderation.beatNotice} tagSuggestions={scope.filters.allTags}
          onClose={() => { if (!moderation.layerOpen) setDrawer(null); }}
          selectedBeats={scope.selection.selectedCount > 1 ? scope.selection.selectedBeats : undefined}
          selectedCount={scope.selection.selectedCount > 1 ? scope.selection.selectedCount : undefined}
          mutationAllowed={scope.connectionState === "online"} onWebSave={scope.editor.saveWebDrawer}
          bulkVisibility={services.visibility} renderSale={selling.renderSale}
          // The object's own actions (detail: a saved copy): a beat without a playable file cannot be played.
          playing={audio.playingId === drawer.beat.id && audio.isPlaying} onPlay={drawer.beat.assets?.master ? actions.onPlay : undefined}
          onDownload={shared.routed?.onCloudFiles ?? actions.onCloudFiles}
          {...(sharedOpen ? { ...ownerEdit, ...shared.editOf(drawer.beat.id), owned: false } : ownerEdit)} />
      )}
      {/* With nothing playing there is no playbar to add from: its "+" floats alone in the same place. */}
      {!currentBeat && !selectMode && !packs.onPage && (snapshot.status === "ready" || snapshot.status === "no-results")
        && <Button className="bgs-add" float icon="plus" onClick={openAdd}>Add beat</Button>}
      {currentBeat && (
        <Playbar beat={currentBeat} playing={audio.isPlaying} clock={scope.transport.clock} volume={audio.volume} queue={scope.queue.queuedBeats} currentIndex={-1}
          showQueue={scope.queue.showQueue} shuffleEnabled={scope.transport.shuffleEnabled} repeatMode={scope.transport.repeatMode} canShowQueue={scope.queue.queuedBeats.length > 0}
          onToggle={scope.transport.togglePause} onSeek={scope.transport.seek} onPrev={scope.transport.handlePrev} onNext={scope.transport.handleNext} onVolumeChange={scope.transport.setVolume}
          onToggleShuffle={scope.transport.toggleShuffle} onCycleRepeat={scope.transport.cycleRepeat} onToggleQueue={scope.queue.toggleQueue} onPlayQueueIndex={scope.queue.playQueueIndex}
          onAddBeat={openAdd}
          onEdit={(shared.routed ?? actions).onEdit} onDelete={(shared.routed ?? actions).onDelete} onAddToQueue={actions.onAddToQueue} />
      )}
      {sharing.layer}
      {send && sending && <ObjectLayer kind="social" onClose={() => setSending(null)}>
        <SendToFriend beats={sending} send={send} onClose={() => setSending(null)}
          onSent={() => {
            track("beat_shared", { how: "inbox" });
            setSending(null);
            sharing.refresh();
            actions.notify(successNotice("Sent to Inbox"));
          }} />
      </ObjectLayer>}
      {phone && <DragTray folders={folders} />}
      {visibility.layer}
      {selling.layer}
      {folders.layer}
      {sharedFolders.layer}
      {invite.layer}
      {profile.layer}
      {looks.layer}
      {moderation.layer}
      <NearLimitNotice plan={scope.settings.plans.current} beats={snapshot.totalLibrary}
        onUpgrade={() => scope.settings.openPlans("near_limit")} lifted={Boolean(currentBeat)} />
      <FloatingNotice notice={notice} onDismiss={actions.dismissNotice} />
      <BeatTagPeekLayer peek={tagPeek.peek} />
    </div>
  );
}
