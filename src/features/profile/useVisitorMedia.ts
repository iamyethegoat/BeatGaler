import { useEffect, useReducer, useRef, useState } from "react";
import { WebTransportWorkerClient } from "../cloud/webTransportWorkerClient";
import { createShareTransport } from "../../share/shareTransport";
import { COVERS_FIRST_MAX_MS, createShareMedia } from "../../share/shareMedia";
import { createSharePlayer, type ShareTrack } from "../../share/sharePlayer";
import { audioClock } from "../../share/playbarAudio";
import { downloadMaster } from "../../share/downloads";
import { errorNotice, progressNotice, type Notice } from "../../lib/notice";
import { saveBlobWithBrowser } from "../../lib/saveBlob";
import { ownerArtwork } from "./ownerArtwork";
import { visitorArtwork } from "./visitorArtwork";
import type { PublicBeat, PublicProfileApi } from "./publicProfileApi";

const AUDIO_EVENTS = ["play", "pause", "ended", "playing", "waiting"];

/** `list`: the page is one list (a folder), so a beat is followed by the next; elsewhere each plays alone. `owner()`: the viewer's confirmed account when the server says it is the owner, so their own covers come from this browser's Gallery cache. */
function visitorMedia(profile: PublicProfileApi, handle: string, refresh: () => void, notify: (notice: Notice | null) => void, list: boolean, owner: () => Promise<string | null> | null) {
  const controller = new AbortController();
  const { signal } = controller;
  const api = profile.visitor(handle, signal);
  const audio = new Audio();
  // Playing again takes back only what was said here: «Link copied» is not its to dismiss.
  let said = false;
  const notice = (next: Notice | null) => { if (next || said) notify(next); said = next !== null; };
  const runtime = new WebTransportWorkerClient(undefined, { visitor: true });
  const update = () => { if (!signal.aborted) refresh(); };
  // A beat was asked for and does not sound yet: from the tap (or a stall) until the audio really plays.
  let loading = false;
  let downloads = 0;
  const onAudio = ({ type }: Event) => {
    if (type === "waiting") loading = true;
    else if (type === "playing" || audio.paused || audio.ended) loading = false;
    update();
  };
  for (const event of AUDIO_EVENTS) audio.addEventListener(event, onAudio);
  const transport = createShareTransport({
    api, runtime,
    // Covers wait in silence, in their colours: only someone waiting for a beat is told.
    onBusy: () => (loading || downloads) && notice(progressNotice("Too many people are listening right now. Trying again…")),
    active: () => document.visibilityState === "visible" || !audio.paused,
  });
  const own = ownerArtwork(owner), seen = visitorArtwork();
  const media = createShareMedia({ api, transport, localArtwork: async file => await own(file) ?? seen.find(file), keepArtwork: seen.keep });
  const covers = new Map<string, string>();
  const requested = new Set<string>();
  let current: PublicBeat | undefined;
  const known: PublicBeat[] = [];
  const tracks: ShareTrack[] = [];
  const indices = new Map<string, number>();
  const player = createSharePlayer({
    audio, tracks, autoAdvance: list,
    access: (id, abort) => media.access(id, "MASTER", abort),
    read: (file, offset, length, abort) => media.read(file, offset, length, abort),
    onChange: state => {
      if (state.mode) notice(null);
      if (state.index >= 0) current = known[state.index];
      if (state.waiting) loading = true;
      if (state.error && !signal.aborted) {
        current = undefined;
        loading = false;
        notice(errorNotice("Couldn't play this beat"));
      }
      update();
    },
  });
  const clock = audioClock(audio, () => player.duration());
  const prepare = (beat: PublicBeat) => player.prepare(indexOf(beat));
  // The Worker's code takes the longest to arrive: it is fetched while the page still reads the profile.
  runtime.prewarm();
  function indexOf(beat: PublicBeat) {
    const at = indices.get(beat.beatId);
    if (at !== undefined) return at;
    const index = tracks.length;
    indices.set(beat.beatId, index);
    known.push(beat);
    tracks.push({ beatId: beat.beatId, title: beat.name, artist: handle, artworkUrl: covers.get(beat.beatId) });
    player.setTracks(tracks);
    return index;
  }

  return {
    handle, clock, player,
    /** There is something to see and hear: the session opens before the first cover asks for it. A page opened behind others waits its turn. */
    open() { if (document.visibilityState === "visible") void transport.ready(signal).catch(() => {}); },
    /** The list's beats, in its order: the ones that follow each other. */
    follow(beats: readonly PublicBeat[]) { beats.forEach(indexOf); },
    /** The place in the list of the beat that sounds; -1 with none. */
    get index() { return current ? indexOf(current) : -1; },
    get current() { return current; },
    get playing() { return !audio.paused; },
    get loading() { return loading; },
    get volume() { return audio.volume; },
    setVolume(value: number) { audio.volume = value; update(); },
    toggle: () => player.toggle(),
    seek: (ratio: number) => player.seek(ratio * player.duration()),
    coverOf: (id: string) => covers.get(id),
    loadCover(id: string) {
      if (requested.has(id)) return;
      requested.add(id);
      void media.artworkUrl(id, signal).then(url => {
        if (!url || signal.aborted) return;
        covers.set(id, url);
        // A track known before its cover: the lock screen shows it too.
        const at = indices.get(id);
        if (at !== undefined) { tracks[at] = { ...tracks[at], artworkUrl: url }; player.setTracks(tracks); }
        refresh();
      }).catch(() => requested.delete(id));
    },
    prepare,
    /** The same, once the covers asked for are in (or after a short cap): the page looks right before the first beat's audio is read. */
    prepareLater(beat: PublicBeat) {
      void media.artworkIdle(COVERS_FIRST_MAX_MS).then(() => { if (!signal.aborted) prepare(beat); });
    },
    onPlay(beat: PublicBeat) {
      notice(null);
      if (current?.beatId === beat.beatId) { player.toggle(); return; }
      loading = true;
      player.play(indexOf(beat));
    },
    async onDownload(beat: PublicBeat) {
      downloads += 1;
      try {
        const result = await downloadMaster(beat, { media, ownerName: handle, artworkUrl: id => covers.get(id) ?? null }, signal);
        if (!signal.aborted) saveBlobWithBrowser(result.blob, result.filename);
      } finally { downloads -= 1; }
    },
    close() {
      controller.abort();
      for (const event of AUDIO_EVENTS) audio.removeEventListener(event, onAudio);
      player.destroy();
      media.close();
      void transport.close();
    },
  };
}

export function useVisitorMedia(api: PublicProfileApi, handle: string | undefined, notice: (notice: Notice | null) => void, list: boolean, owner: () => Promise<string | null> | null) {
  const [, refresh] = useReducer(n => n + 1, 0);
  const [media, setMedia] = useState<ReturnType<typeof visitorMedia>>();
  // Read when a cover is asked for, not when the media is made: the restored session may arrive after it.
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  useEffect(() => {
    if (!handle) { setMedia(undefined); return; }
    const instance = visitorMedia(api, handle, refresh, notice, list, () => ownerRef.current());
    setMedia(instance);
    return () => instance.close();
  }, [api, handle, notice, list]);
  return media?.handle === handle ? media : undefined;
}
