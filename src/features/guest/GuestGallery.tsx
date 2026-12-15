// The gallery of a visitor without an account: one beat, kept only in this browser (see guestBeatBox). It is a plain
// local view built with the real card, player and editor; it does not use the catalog and sends nothing anywhere.
// A second beat waits here too, and from then on the visitor is asked to create an account.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import AddBeatModal from "../../components/AddBeatModal";
import Drawer, { type WebDrawerSave } from "../../components/Drawer";
import { ClockedPlayer } from "../../components/Player";
import { useAudio } from "../../hooks/useAudio";
import { openInApp } from "../../app/inAppNavigation";
import { track } from "../analytics/analytics";
import { appAlert } from "../../lib/dialog";
import { BEAT_NAME_MAX } from "../../lib/metadataValidation";
import { platform } from "../../platform";
import type { Beat } from "../../types";
import { CatalogBeatCard } from "../library/catalog/CatalogBeatCards";
import { CatalogDropHint } from "../library/catalog/CatalogDropHint";
import { routeDrop } from "../library/catalog/catalogDropRouting";
import { useCatalogFileDrop } from "../library/catalog/useCatalogFileDrop";
import { browserGuestBeatBox, GUEST_BOX_CAPACITY, guestAsBeat, type GuestBeat, type GuestBeatBox, type GuestBeatMeta } from "./guestBeatBox";
import { GalleryHeader } from "../design/GALLERY/GalleryChrome";
import { ObjectLayer } from "../../components/ObjectLayer";
import { Button, GlassObject } from "../../design-system/components";
import "../library/catalog/catalog-gallery.css";

const noop = () => {};
const metaOf = (beat: Beat): GuestBeatMeta => ({
  name: beat.name, bpm: beat.bpm, key: beat.key, tags: beat.tags, rating: beat.rating, color: beat.color, color2: beat.color2, image_base64: beat.image_base64 ?? "",
});
export default function GuestGallery({ box = browserGuestBeatBox() }: { box?: GuestBeatBox }) {
  const [stored, setStored] = useState<GuestBeat[] | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [review, setReview] = useState<Beat | null>(null);
  const [drawer, setDrawer] = useState<{ beatId: string; mode: "detail" | "edit" } | null>(null);
  const [askAccount, setAskAccount] = useState(false);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [dropped, setDropped] = useState<File | null>(null);
  const audio = useAudio();

  const refresh = useCallback(async () => setStored([...(await box.list())]), [box]);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => { track("guest_gallery_opened"); }, []);
  // Asking for the account is the step the funnel counts as "wanted a second beat".
  useEffect(() => { if (askAccount) track("guest_second_beat_attempted"); }, [askAccount]);

  // One address per stored file, for the player; released when the beat or the page goes away.
  const urls = useRef(new Map<string, string>());
  const beats = useMemo(() => {
    const kept = new Set((stored ?? []).map((guest) => guest.id));
    for (const [id, url] of urls.current) if (!kept.has(id)) { URL.revokeObjectURL(url); urls.current.delete(id); }
    return (stored ?? []).map((guest) => {
      if (!urls.current.has(guest.id)) urls.current.set(guest.id, URL.createObjectURL(guest.file));
      return guestAsBeat(guest, urls.current.get(guest.id)!);
    });
  }, [stored]);
  useEffect(() => () => { for (const url of urls.current.values()) URL.revokeObjectURL(url); }, []);

  const tagFrequency = useMemo(() => {
    const counts = new Map<string, number>();
    for (const beat of beats) for (const tag of beat.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    return counts;
  }, [beats]);
  const full = (stored?.length ?? 0) >= GUEST_BOX_CAPACITY;
  const unsaved = (stored ?? []).some((guest) => !box.persisted(guest.id));
  const current = beats.find((beat) => beat.id === currentId) ?? null;
  const opened = drawer ? beats.find((beat) => beat.id === drawer.beatId) ?? null : null;

  // With a beat already here, the next one asks for the account before any file is chosen, read or kept.
  const openAdd = () => { if (full) setAskAccount(true); else setShowAdd(true); };
  const closeAdd = () => { setDropped(null); setShowAdd(false); };
  // An MP3 or WAV dropped anywhere away from a beat starts the same "Add beat" as the button.
  const drop = useCatalogFileDrop({
    enabled: stored !== null && !showAdd && !review && !drawer,
    onDrop: (event) => {
      const action = routeDrop(event);
      if (action.type === "alert") void appAlert({ title: action.title, message: action.message });
      else if (action.type !== "import") void appAlert({ title: "Create your account", message: "With an account you can drop files and images onto a beat to add them to it." });
      else if (full) setAskAccount(true);
      else { setDropped(action.file); setShowAdd(true); }
    },
  });
  const play = (beat: Beat) => {
    if (audio.state.playingId === beat.id) { audio.togglePause(); return; }
    setCurrentId(beat.id);
    audio.play(beat.id, [beat.playback_path]);
  };
  const step = (by: number) => { if (current && beats.length > 1) play(beats[(beats.indexOf(current) + by + beats.length) % beats.length]); };
  const remove = async (beat: Beat) => {
    if (!window.confirm(`Remove ${beat.name}? It only exists in this browser.`)) return;
    if (audio.state.playingId === beat.id) audio.releaseFile();
    if (currentId === beat.id) setCurrentId(null);
    await box.remove(beat.id);
    await refresh();
  };
  const download = (beat: Beat) => {
    const link = document.createElement("a");
    link.href = beat.playback_path; link.download = beat.mp3_path;
    link.click();
  };
  const cancelReview = () => { if (review) platform.importer.releaseBeat(review.id); setReview(null); };

  const save: WebDrawerSave = async (request) => {
    if (request.kind === "review") {
      // What is kept is what will be imported later: the MP3 (already converted, for a WAV) and the original WAV.
      const { MASTER: master, WAV: wav } = platform.importer.slotFilesForBeat(request.updated.id);
      if (!master) throw new Error("The file is still being prepared or is no longer available. Try again.");
      await box.add({ file: master, fileName: master.name, wav: wav ? { file: wav, fileName: wav.name } : null, meta: metaOf(request.updated) });
      platform.importer.releaseBeat(request.updated.id);
      setReview(null);
      track("guest_beat_added", { position: (await box.list()).length });
      await refresh();
    } else if (request.kind === "edit") {
      if (Object.keys(request.files).length) throw new Error("Create your account to add more files to a beat.");
      await box.update(request.original.id, { meta: metaOf(request.updated) });
      await refresh();
    }
  };

  return (
    // The same page shell as the real Gallery (header, page width, veil), with the visitor's own controls only.
    <div className="bg-root bg-design lab-gallery-page bg-product-gallery bgs-page" data-guest-gallery="true" data-public-page-ready="true">
      <GalleryHeader>
        <a className="bgs-brand" href="/" aria-label="BeatGaler home" onClick={openInApp}>beat galer</a>
        <a className="bg-btn" data-float="" href="/gallery" onClick={openInApp}>Log in</a>
        <a className="bg-btn" data-variant="primary" href="/signup" onClick={openInApp}>Sign up</a>
      </GalleryHeader>
      {unsaved && <p className="bgs-offline" role="alert">
        <span>This browser could not save your beat. It will be lost when you close this page: <a href="/signup" onClick={openInApp}>create your account</a> to keep it.</span>
      </p>}
      <div className="lab-gallery-main" data-library-scroll="true" aria-busy={stored === null}>
        {stored !== null && beats.length === 0 && (
          <div className="bg-catalog-status">
            <b>Empty Gallery</b>
            <p>Drop an MP3 or WAV here, or choose a file. No account needed.</p>
            <Button icon="plus" onClick={openAdd}>Add beat</Button>
          </div>
        )}
        {beats.length > 0 && (
          <div className="lab-gallery-grid">
            {beats.map((beat) => (
              <div key={beat.id} data-card={beat.id}>
                <CatalogBeatCard beat={beat} playbackInteractive tagFrequency={tagFrequency} showIncompleteWarnings={false}
                  playing={audio.state.playingId === beat.id && audio.state.isPlaying} selected={false} selectedCount={0} selectMode={false} networkOnline
                  onBulkEdit={noop} onBulkDelete={noop} onPlay={play} onWarm={noop}
                  onDetail={(b) => setDrawer({ beatId: b.id, mode: "detail" })} onEdit={(b) => setDrawer({ beatId: b.id, mode: "edit" })}
                  onDelete={(b) => void remove(b)} onAddToQueue={play} onCloudFiles={download} onToggleSelect={noop} />
              </div>
            ))}
          </div>
        )}
      </div>
      {askAccount && (
        <ObjectLayer kind="add" onClose={() => setAskAccount(false)}>
          <GlassObject size="small" title="Create your account to add more beats">
            <p className="bgo-text">It&apos;s free.</p>
            <div className="bgo-foot">
              <Button variant="bare" onClick={() => setAskAccount(false)}>Not now</Button>
              <a className="bg-btn" href="/gallery" onClick={openInApp}>Log in</a>
              <a className="bg-btn" data-variant="primary" href="/signup" onClick={openInApp}>Sign up</a>
            </div>
          </GlassObject>
        </ObjectLayer>
      )}
      {/* With nothing playing there is no playbar to add from: its "+" floats alone in the same place. */}
      {!current && beats.length > 0 && <Button className="bgs-add" float icon="plus" onClick={openAdd}>Add beat</Button>}
      {drop.active && !drop.targetId && <CatalogDropHint bottom={current ? 86 : 24} onBeats={false} />}
      {showAdd && <AddBeatModal key={dropped ? "drop" : "pick"} initialFile={dropped ?? undefined} onClose={closeAdd} existingBeats={[]} maxNameChars={BEAT_NAME_MAX}
        onAdd={([beat]) => { closeAdd(); setReview(beat); }}
        onCandidateHydrated={(beat) => setReview((now) => (now && now.id === beat.id ? beat : now))} />}
      {review && (
        <Drawer beat={review} mode="edit" tagSuggestions={[...tagFrequency.keys()]} reviewInfo={{ current: 1, total: 1 }} closeAfterSave={false}
          onClose={cancelReview} onSkipCurrent={cancelReview} onSkipAll={cancelReview} isReviewNameTaken={() => false} maxNameChars={BEAT_NAME_MAX} onWebSave={save} onReleaseAudio={noop} />
      )}
      {opened && drawer && (
        <Drawer beat={opened} mode={drawer.mode} tagSuggestions={[...tagFrequency.keys()]} onClose={() => setDrawer(null)} maxNameChars={BEAT_NAME_MAX} onWebSave={save} onReleaseAudio={noop}
          playing={audio.state.playingId === opened.id && audio.state.isPlaying} onPlay={play} onDownload={download} />
      )}
      {current && (
        <ClockedPlayer beat={current} playing={audio.state.isPlaying} clock={audio.clock} volume={audio.state.volume} queue={[]} currentIndex={-1}
          showQueue={false} canShowQueue={false} shuffleEnabled={false} repeatMode="off"
          onToggle={audio.togglePause} onSeek={audio.seek} onPrev={() => step(-1)} onNext={() => step(1)} onVolumeChange={audio.setVolume}
          onToggleShuffle={noop} onCycleRepeat={noop} onToggleQueue={noop} onPlayQueueIndex={noop} canAddBeat onAddBeat={openAdd}
          onDetail={(b) => setDrawer({ beatId: b.id, mode: "detail" })} onEdit={(b) => setDrawer({ beatId: b.id, mode: "edit" })} onDelete={(b) => void remove(b)} onAddToQueue={noop} />
      )}
    </div>
  );
}
