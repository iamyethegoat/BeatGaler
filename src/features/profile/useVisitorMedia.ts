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
import type { PublicBeat, PublicProfileApi } from "./publicProfileApi";

/** `owner()`: the viewer's confirmed account when the server says it is the owner, so their own covers come from this browser's Gallery cache. */
function visitorMedia(profile: PublicProfileApi, handle: string, refresh: () => void, notify: (notice: Notice | null) => void, owner: () => Promise<string | null> | null) {
  const controller = new AbortController();
  const { signal } = controller;
  const api = profile.visitor(handle, signal);
  const audio = new Audio();
  // Playing again takes back only what was said here: «Link copied» is not its to dismiss.
  let said = false;
  const notice = (next: Notice | null) => { if (next || said) notify(next); said = next !== null; };
  const runtime = new WebTransportWorkerClient(undefined, { visitor: true });
  const update = () => { if (!signal.aborted) refresh(); };
  for (const event of ["play", "pause", "ended", "playing"]) audio.addEventListener(event, update);
  const transport = createShareTransport({
    api, runtime,
    onBusy: () => notice(progressNotice("Too many people are listening right now. Trying again…")),
    active: () => document.visibilityState === "visible" || !audio.paused,
  });
  const media = createShareMedia({ api, transport, localArtwork: ownerArtwork(owner) });
  const covers = new Map<string, string>();
  const requested = new Set<string>();
  let current: PublicBeat | undefined;
  const tracks: ShareTrack[] = [];
  const indices = new Map<string, number>();
  const player = createSharePlayer({
    audio, tracks, autoAdvance: false,
    access: (id, abort) => media.access(id, "MASTER", abort),
    read: (file, offset, length, abort) => media.read(file, offset, length, abort),
    onChange: state => {
      if (state.mode) notice(null);
      if (state.error && !signal.aborted) {
        current = undefined;
        notice(errorNotice("Couldn't play this beat"));
      }
      update();
    },
  });
  const clock = audioClock(audio, () => player.duration());
  const prepare = (beat: PublicBeat) => { runtime.prewarm(); player.prepare(indexOf(beat)); };
  function indexOf(beat: PublicBeat) {
    const known = indices.get(beat.beatId);
    if (known !== undefined) return known;
    const index = tracks.length;
    indices.set(beat.beatId, index);
    tracks.push({ beatId: beat.beatId, title: beat.name, artist: handle, artworkUrl: covers.get(beat.beatId) });
    player.setTracks(tracks);
    return index;
  }

  return {
    handle, clock,
    get current() { return current; },
    get playing() { return !audio.paused; },
    get volume() { return audio.volume; },
    setVolume(value: number) { audio.volume = value; update(); },
    toggle: () => player?.toggle(),
    seek: (ratio: number) => player?.seek(ratio * player.duration()),
    coverOf: (id: string) => covers.get(id),
    loadCover(id: string) {
      if (requested.has(id)) return;
      requested.add(id);
      void media.artworkUrl(id, signal).then(url => {
        if (url && !signal.aborted) { covers.set(id, url); refresh(); }
      }).catch(() => requested.delete(id));
    },
    prepare,
    /** The same, once the covers asked for are in (or after a short cap): the page looks right before the first beat's audio is read. */
    prepareLater(beat: PublicBeat) {
      runtime.prewarm();
      void media.artworkIdle(COVERS_FIRST_MAX_MS).then(() => { if (!signal.aborted) prepare(beat); });
    },
    onPlay(beat: PublicBeat) {
      notice(null);
      if (current?.beatId === beat.beatId) { player.toggle(); return; }
      current = beat;
      player.play(indexOf(beat));
    },
    async onDownload(beat: PublicBeat) {
      const result = await downloadMaster(beat, { media, ownerName: handle, artworkUrl: id => covers.get(id) ?? null }, signal);
      if (!signal.aborted) saveBlobWithBrowser(result.blob, result.filename);
    },
    close() {
      controller.abort();
      for (const event of ["play", "pause", "ended", "playing"]) audio.removeEventListener(event, update);
      player?.destroy();
      media.close();
      void transport.close();
    },
  };
}

export function useVisitorMedia(api: PublicProfileApi, handle: string | undefined, notice: (notice: Notice | null) => void, owner: () => Promise<string | null> | null = () => null) {
  const [, refresh] = useReducer(n => n + 1, 0);
  const [media, setMedia] = useState<ReturnType<typeof visitorMedia>>();
  // Read when a cover is asked for, not when the media is made: the restored session may arrive after it.
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  useEffect(() => {
    if (!handle) { setMedia(undefined); return; }
    const instance = visitorMedia(api, handle, refresh, notice, () => ownerRef.current());
    setMedia(instance);
    return () => instance.close();
  }, [api, handle, notice]);
  return media?.handle === handle ? media : undefined;
}
