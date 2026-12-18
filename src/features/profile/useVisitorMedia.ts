import { useEffect, useReducer, useState } from "react";
import { WebTransportWorkerClient } from "../cloud/webTransportWorkerClient";
import { createShareTransport } from "../../share/shareTransport";
import { createShareMedia } from "../../share/shareMedia";
import { createSharePlayer, type SharePlayer } from "../../share/sharePlayer";
import { downloadMaster } from "../../share/downloads";
import { saveBlobWithBrowser } from "../../lib/saveBlob";
import type { PublicBeat, PublicProfileApi } from "./publicProfileApi";

function visitorMedia(profile: PublicProfileApi, handle: string, refresh: () => void, notice: (text: string) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  const api = profile.visitor(handle, signal);
  const audio = new Audio();
  const transport = createShareTransport({
    api, runtime: new WebTransportWorkerClient(undefined, { visitor: true }),
    active: () => document.visibilityState === "visible" || !audio.paused,
  });
  const media = createShareMedia({ api, transport });
  const covers = new Map<string, string>();
  const requested = new Set<string>();
  let player: SharePlayer | undefined;
  let current: string | undefined;

  return {
    handle,
    coverOf: (id: string) => covers.get(id),
    loadCover(id: string) {
      if (requested.has(id)) return;
      requested.add(id);
      void media.artworkUrl(id, signal).then(url => {
        if (url && !signal.aborted) { covers.set(id, url); refresh(); }
      }).catch(() => requested.delete(id));
    },
    onPlay(beat: PublicBeat) {
      notice("");
      if (player && current === beat.beatId) { player.toggle(); return; }
      player?.destroy();
      current = beat.beatId;
      player = createSharePlayer({
        audio, tracks: [{ beatId: beat.beatId, title: beat.name, artist: handle, artworkUrl: covers.get(beat.beatId) }],
        access: (id, abort) => media.access(id, "MASTER", abort),
        read: (file, offset, length, abort) => media.read(file, offset, length, abort),
        onChange: state => {
          if (state.error && !signal.aborted) { current = undefined; notice("Couldn't play this beat"); }
        },
      });
      player.play(0);
    },
    canDownload: (beat: PublicBeat) => beat.downloadable === true,
    async onDownload(beat: PublicBeat) {
      if (!beat.downloadable) return;
      const result = await downloadMaster(beat, { media, ownerName: handle, artworkUrl: id => covers.get(id) ?? null }, signal);
      if (!signal.aborted) saveBlobWithBrowser(result.blob, result.filename);
    },
    close() {
      controller.abort();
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
