import { useEffect, useReducer, useState } from "react";
import { WebTransportWorkerClient } from "../cloud/webTransportWorkerClient";
import { createShareTransport } from "../../share/shareTransport";
import { createShareMedia } from "../../share/shareMedia";
import { createSharePlayer, type ShareTrack } from "../../share/sharePlayer";
import { audioClock } from "../../share/playbarAudio";
import { downloadMaster } from "../../share/downloads";
import { saveBlobWithBrowser } from "../../lib/saveBlob";
import type { PublicBeat, PublicProfileApi } from "./publicProfileApi";

function visitorMedia(profile: PublicProfileApi, handle: string, refresh: () => void, notice: (text: string) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  const api = profile.visitor(handle, signal);
  const audio = new Audio();
  const runtime = new WebTransportWorkerClient(undefined, { visitor: true });
  const update = () => { if (!signal.aborted) refresh(); };
  for (const event of ["play", "pause", "ended", "playing"]) audio.addEventListener(event, update);
  const transport = createShareTransport({
    api, runtime,
    onBusy: () => notice("Too many people are listening right now. Trying again…"),
    active: () => document.visibilityState === "visible" || !audio.paused,
  });
  const media = createShareMedia({ api, transport });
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
      if (state.mode) notice("");
      if (state.error && !signal.aborted) {
        current = undefined;
        notice("Couldn't play this beat");
      }
      update();
    },
  });
  const clock = audioClock(audio, () => player.duration());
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
    prepare: (beat: PublicBeat) => { runtime.prewarm(); player.prepare(indexOf(beat)); },
    onPlay(beat: PublicBeat) {
      notice("");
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

export function useVisitorMedia(api: PublicProfileApi, handle: string | undefined, notice: (text: string) => void) {
  const [, refresh] = useReducer(n => n + 1, 0);
  const [media, setMedia] = useState<ReturnType<typeof visitorMedia>>();
  useEffect(() => {
    if (!handle) { setMedia(undefined); return; }
    const instance = visitorMedia(api, handle, refresh, notice);
    setMedia(instance);
    return () => instance.close();
  }, [api, handle, notice]);
  return media?.handle === handle ? media : undefined;
}
