// The gallery of a visitor without an account: one beat, kept only in this browser (see guestBeatBox). It is a plain
// local view built with the real card, player and editor; it does not use the catalog and sends nothing anywhere.
// A second beat waits here too, and from then on the visitor is asked to create an account.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import AddBeatModal from "../../components/AddBeatModal";
import Drawer from "../../components/Drawer";
import type { WebDrawerSave } from "../../components/drawer/drawerSave";
import Player from "../../components/Player";
import { useAudio } from "../../hooks/useAudio";
import { openInApp } from "../../app/inAppNavigation";
import { track } from "../analytics/analytics";
import { appAlert } from "../../lib/dialog";
import { BEAT_NAME_MAX } from "../../lib/metadataValidation";
import { usePhone } from "../../lib/phone";
import { platform } from "../../platform";
import type { Beat } from "../../types";
import { CatalogBeatCard } from "../library/catalog/CatalogBeatCards";
import { CatalogDropHint } from "../library/catalog/CatalogDropHint";
import { routeDrop } from "../library/catalog/catalogDropRouting";
import { useCatalogFileDrop } from "../library/catalog/useCatalogFileDrop";
import { withHeard } from "../import/beatFacts";
import { browserGuestBeatBox, GUEST_BOX_CAPACITY, guestAsBeat, guestPlayback, type GuestBeat, type GuestBeatBox, type GuestBeatMeta } from "./guestBeatBox";
import { GalleryHeader } from "../design/GALLERY/GalleryChrome";
import { ObjectLayer } from "../../components/ObjectLayer";
import { Brand } from "../../design-system/Brand";
import { Button, GlassObject } from "../../design-system/components";
import "../library/catalog/catalog-gallery.css";
import { PhonePlayer } from "../phone/PhonePlayer";
import "../phone/phone-gallery.css";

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
  // The Gallery's own two players: the computer's bar does not fit a phone.
  const phone = usePhone();
  const Playbar = phone ? PhonePlayer : Player;

  const refresh = useCallback(async () => setStored([...(await box.list())]), [box]);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => { track("guest_gallery_opened"); }, []);
  // How far the first beat gets: choosing a file, reviewing it (its id changes with each file), and playing it once saved.
  const reviewId = review?.id ?? null;
  useEffect(() => { if (showAdd) track("add_opened", { place: "guest" }); }, [showAdd]);
  useEffect(() => { if (reviewId) track("review_opened", { place: "guest" }); }, [reviewId]);
  const played = useRef(false);
  useEffect(() => {
    if (!audio.state.isPlaying || played.current) return;
    played.current = true;
    track("beat_played", { place: "guest" });
  }, [audio.state.isPlaying]);
  // Asking for the account is the step the funnel counts as "wanted a second beat".
  useEffect(() => { if (askAccount) track("guest_second_beat_attempted"); }, [askAccount]);

  // One address per stored file, for the player; released when the beat or the page goes away. A WAV's address lives as
  // long as its beat, so that when its MP3 arrives what is already playing goes on without a cut.
  const urls = useRef(new Map<Blob, string>());
  const beats = useMemo(() => {
    const kept = new Set((stored ?? []).flatMap((guest) => [guest.file, guest.wav?.file]));
    for (const [file, url] of urls.current) if (!kept.has(file)) { URL.revokeObjectURL(url); urls.current.delete(file); }
    return (stored ?? []).map(guestAsBeat);
  }, [stored]);
  /** The file a beat plays and downloads, with its address. */
  const fileOf = (beatId: string) => {
    const { file, fileName } = guestPlayback(stored!.find((guest) => guest.id === beatId)!);
    if (!urls.current.has(file)) urls.current.set(file, URL.createObjectURL(file));
    return { url: urls.current.get(file)!, fileName };
  };
  useEffect(() => () => { for (const url of urls.current.values()) URL.revokeObjectURL(url); }, []);
  // A beat that leaves the gallery stops playing.
  const { playingId } = audio.state; const { releaseFile } = audio;
  useEffect(() => { if (playingId && stored && !stored.some((guest) => guest.id === playingId)) releaseFile(); }, [playingId, stored, releaseFile]);

  // A WAV is kept before its MP3 is made, and plays from the WAV meanwhile: its conversion goes on while this page is
  // open and the MP3 is kept when ready. Leaving the page stops it; the account's import then makes it (guestMigration).
  const converting = useRef(new Set<string>());
  useEffect(() => () => {
    const left = [...converting.current]; converting.current.clear();
    for (const id of left) platform.importer.releaseBeat(id);
  }, []);
  const keepMasterWhenReady = async (importId: string, guestId: string) => {
    converting.current.add(importId);
    const prepared = await platform.importer.preparedFiles(importId).catch(() => null);
    if (prepared?.MASTER) await box.keepMaster(guestId, prepared.MASTER);
    // A WAV that cannot be converted cannot go into an account either: it leaves (`accept` says why).
    else if (!prepared && converting.current.has(importId)) await box.remove(guestId);
    if (converting.current.delete(importId)) { platform.importer.releaseBeat(importId); await refresh(); }
  };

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
  // A phone's picker gives several files at once: the first is this gallery's beat and wanting the others is wanting an account.
  const wantsMore = useRef(false);
  const acceptFirst = ([file]: File[]) => { wantsMore.current = true; setDropped(file); };
  const accept = ([beat]: Beat[], [hydrated]: Promise<Beat>[]) => {
    closeAdd();
    setReview(beat);
    const show = (next: (review: Beat) => Beat) => setReview((now) => (now && now.id === beat.id ? next(now) : now));
    void hydrated.then((read) => {
      show(() => read);
      // The BPM and key its audio says arrive later.
      void platform.importer.hearing(beat.id)?.then((heard) => show((now) => withHeard(now, heard)));
    }).catch((error) => {
      if (platform.importer.fileForBeat(beat.id)) void appAlert({ title: "Import failed", message: String(error), danger: true });
    });
  };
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
    audio.play(beat.id, [fileOf(beat.id).url]);
  };
  const remove = async (beat: Beat) => {
    if (!window.confirm(`Remove ${beat.name}? It only exists in this browser.`)) return;
    await box.remove(beat.id);
    await refresh();
  };
  const download = (beat: Beat) => {
    const link = document.createElement("a");
    const { url, fileName } = fileOf(beat.id);
    link.href = url; link.download = fileName;
    link.click();
  };
  const cancelReview = () => { wantsMore.current = false; if (review) platform.importer.releaseBeat(review.id); setReview(null); };

  const save: WebDrawerSave = async (request) => {
    if (request.kind === "review") {
      // What is kept is what will be imported later: the MP3 and, for a WAV, the original WAV, even before its MP3 is made.
      const importId = request.updated.id;
      const { MASTER: master, WAV: wav } = platform.importer.slotFilesForBeat(importId);
      if (!master && !wav) throw new Error("The file is no longer available. Try again.");
      // A WAV whose conversion already failed is not kept: the review shows why.
      if (!master) { const failure = platform.importer.preparationFailure(importId); if (failure) throw failure; }
      const guest = await box.add({ file: master ?? null, fileName: master?.name ?? "", wav: wav ? { file: wav, fileName: wav.name } : null, meta: metaOf(request.updated) });
      // Saved before its audio was heard: filled in afterwards, only where it is still empty.
      void platform.importer.hearing(importId)?.then(async (heard) => {
        const now = (await box.list()).find((other) => other.id === guest.id);
        if (now && (heard.bpm || heard.key)) { await box.update(now.id, { meta: withHeard(now.meta, heard) }); await refresh(); }
      });
      if (master) platform.importer.releaseBeat(importId); else void keepMasterWhenReady(importId, guest.id);
      setReview(null);
      track("guest_beat_added", { position: (await box.list()).length });
      await refresh();
      if (wantsMore.current) { wantsMore.current = false; setAskAccount(true); }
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
        <Brand onClick={openInApp} />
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
            <p>{phone ? "Choose an MP3 or WAV." : "Drop an MP3 or WAV here, or choose a file."} No account needed.</p>
            <Button icon="plus" onClick={openAdd}>Add beat</Button>
          </div>
        )}
        {beats.length > 0 && (
          <div className="lab-gallery-grid">
            {beats.map((beat) => (
              <div key={beat.id} data-card={beat.id}>
                <CatalogBeatCard beat={beat}
                  playing={audio.state.playingId === beat.id && audio.state.isPlaying} selected={false} selectedCount={0} selectMode={false}
                  onBulkEdit={noop} onBulkDelete={noop} onPlay={play}
                  onEdit={(b) => setDrawer({ beatId: b.id, mode: "edit" })}
                  onDelete={(b) => void remove(b)} onCloudFiles={download} onToggleSelect={noop} />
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
      {showAdd && <AddBeatModal key={dropped ? "drop" : "pick"} initialFile={dropped ?? undefined} onClose={closeAdd} maxNameChars={BEAT_NAME_MAX}
        onAdd={accept} onSeveral={acceptFirst} />}
      {review && (
        <Drawer beat={review} mode="edit" tagSuggestions={[...tagFrequency.keys()]} reviewInfo={{ current: 1, total: 1 }}
          onClose={cancelReview} onSkipCurrent={cancelReview} onSkipAll={cancelReview} maxNameChars={BEAT_NAME_MAX} onWebSave={save} />
      )}
      {opened && drawer && (
        <Drawer beat={opened} mode={drawer.mode} tagSuggestions={[...tagFrequency.keys()]} onClose={() => setDrawer(null)} maxNameChars={BEAT_NAME_MAX} onWebSave={save}
          playing={audio.state.playingId === opened.id && audio.state.isPlaying} onPlay={play} onDownload={download} />
      )}
      {current && (
        // One beat: nothing to shuffle, skip to or queue.
        <Playbar beat={current} playing={audio.state.isPlaying} clock={audio.clock} volume={audio.state.volume} queue={[]} currentIndex={-1}
          showQueue={false} canShowQueue={false} shuffleEnabled={false} repeatMode="off" controlsDisabled
          onToggle={audio.togglePause} onSeek={audio.seek} onPrev={noop} onNext={noop} onVolumeChange={audio.setVolume}
          onToggleShuffle={noop} onCycleRepeat={noop} onToggleQueue={noop} onPlayQueueIndex={noop} onAddBeat={openAdd}
          onEdit={(b) => setDrawer({ beatId: b.id, mode: "edit" })} onDelete={(b) => void remove(b)} />
      )}
    </div>
  );
}
