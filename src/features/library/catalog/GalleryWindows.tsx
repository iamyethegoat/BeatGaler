// The windows that open over the Gallery, in the order they stack: downloads, the Publisher, «Add beat», a whole folder, the review of an
// import, Settings and a beat's (or several beats') own window.
import { useMemo } from "react";
import AddBeatModal from "../../../components/AddBeatModal";
import { later } from "../../../components/later";
import { BEAT_NAME_MAX } from "../../../lib/metadataValidation";
import { PeoplePlace } from "../../design/GALLERY/GalleryChrome";
import DownloadWindow, { BulkDownloadWindow } from "../../downloads/DownloadWindow";
import { BulkWindow } from "../../import/bulk/BulkWindow";
import { MyProfile } from "../../profile/useMyProfile";
import { publisherEnabled } from "../../publishing/publisherSwitch";
import { InboxObject } from "../../social/inbox/InboxLayer";
import type { CatalogServices } from "./catalogLibraryProvider";
import { createCatalogTrashSource } from "./catalogTrashSource";
import type { CatalogGalleryScope } from "./useCatalogGalleryScope";
import type { GalleryAddBeat } from "./useGalleryAddBeat";
import type { GalleryOwner } from "./useGalleryOwner";
import { BeatHistory, useOwnerBeatEdit } from "./useOwnerBeatEdit";
import type { SharedWithMe } from "./useSharedWithMe";

const Drawer = later(() => import("../../../components/Drawer").then((module) => module.default));
const SettingsPanel = later(() => import("../../../components/SettingsPanel").then((module) => module.default));
/** What the Gallery opens without: brought once it shows itself, in the order it is likely to be asked for. */
export const GALLERY_WINDOWS = [Drawer, BeatHistory, SettingsPanel, InboxObject, MyProfile, PeoplePlace];

// The Publisher is loaded only in a build with its switch on. The check is repeated here on purpose: written in this file, a build without
// it does not even read the Publisher's files (otherwise its video worker would be left in the output, unused).
const PublisherPanel = publisherEnabled ? later(() => import("../../publishing/PublisherPanel").then((module) => module.default)) : null;

export function GalleryWindows({ services, accountId, scope, shared, owner, addBeat, phone, pauseGallery }: {
  services: CatalogServices; accountId: string; scope: CatalogGalleryScope; shared: SharedWithMe; owner: GalleryOwner; addBeat: GalleryAddBeat;
  phone: boolean; pauseGallery?: () => void;
}) {
  const { actions, audio, editor, settings, snapshot, online } = scope;
  const { drawer, setDrawer, publishing } = editor;
  const { review, folder, cancelReview, cancelImport } = scope.imports;
  const { selectedBeats, selectedCount } = scope.selection;
  const { looks, profile, moderation } = owner;
  const { allTags } = scope.filters;
  const trashSource = useMemo(() => createCatalogTrashSource({ api: services.api, mutations: services.mutations }), [services]);
  // What Edit adds: the conflict window and, where the server keeps it, the version history. A friend's beat uses the same window: its save
  // and its conflict come from the grant (shared.beats.editOf), and its history too.
  const ownerEdit = useOwnerBeatEdit({
    services, accountId, viewerName: profile.handle, editing: drawer?.mode === "edit" && !drawer.beat.copy,
    shared: shared.editing && drawer ? shared.beats.historyOf(drawer.beat.id) : null, pauseGallery,
    refresh: actions.refreshAfterMutation, notify: actions.notify, close: () => setDrawer(null),
  });
  const openMyProfile = () => { settings.setShowSettings(false); (looks.needsProfile ? looks.openCreate : profile.open!)(); };

  return <>
    {scope.cloudFiles && <DownloadWindow {...scope.cloudFiles} />}
    {scope.bulkDownload && <BulkDownloadWindow {...scope.bulkDownload} />}
    {PublisherPanel && publishing && (
      <PublisherPanel beats={publishing} accountId={accountId} catalog={services} hidden={Boolean(settings.entry)}
        onSeePlans={() => settings.openPlans("video_limit")} onClose={() => editor.setPublishing(null)} />
    )}
    {addBeat.window && <AddBeatModal {...addBeat.window} key={addBeat.window.initialFile ? "drop" : "pick"} />}
    {(!settings.entry || folder.uploading) && (
      <BulkWindow bulk={folder.bulk} state={folder.state} limits={folder.limits} lifted={Boolean(scope.currentBeat) || selectedCount > 0 || scope.selection.selectMode}
        onChooseFolder={() => void folder.chooseFolder?.()} onUpgrade={owner.upgradable ? () => settings.openPlans("folder_limit") : null} />
    )}
    {review && !drawer && (
      <Drawer beat={review.beat} mode="edit" tagSuggestions={allTags} reviewInfo={{ current: 1, total: 1 }}
        onClose={cancelReview} onSkipCurrent={cancelReview} onSkipAll={cancelImport}
        mutationAllowed={online} maxNameChars={BEAT_NAME_MAX} onWebSave={editor.saveWebDrawer} />
    )}
    {settings.entry && (
      <SettingsPanel key={settings.entry.plans?.source ?? "settings"} plans={settings.plans} plansEntry={settings.entry.plans}
        onTrashEmptied={settings.onCapacityChanged} networkOnline={online} onLogOut={actions.logOut} onClose={() => settings.setShowSettings(false)}
        trashSource={trashSource} localCaches={services.localCaches} onBeatRestored={actions.onBeatRestored} selling={owner.selling.place}
        me={phone ? { look: owner.look, beats: snapshot.totalLibrary } : undefined}
        profile={profile.handle && profile.open
          ? { handle: profile.handle, layers: looks.me?.layers, needsProfile: looks.needsProfile, onOpen: openMyProfile }
          : undefined} />
    )}
    {drawer && (
      <Drawer beat={drawer.beat} mode={drawer.mode} notice={moderation.beatNotice} tagSuggestions={allTags}
        onClose={() => { if (!moderation.layerOpen) setDrawer(null); }} selectedBeats={selectedBeats} selectedCount={selectedCount}
        mutationAllowed={online} onWebSave={editor.saveWebDrawer} bulkVisibility={services.visibility} renderSale={owner.selling.renderSale}
        // The object's own actions (detail: a saved copy): a beat without a playable file cannot be played.
        playing={audio.playingId === drawer.beat.id && audio.isPlaying} onPlay={drawer.beat.assets?.master ? actions.onPlay : undefined}
        onDownload={shared.beats.routed?.onCloudFiles ?? actions.onCloudFiles}
        {...ownerEdit} {...(shared.editing ? { ...shared.beats.editOf(drawer.beat.id), owned: false } : {})} />
    )}
  </>;
}
