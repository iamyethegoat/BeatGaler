import { useEffect, useRef, useState } from "react";
import { CatalogApiError } from "../../library/catalog/catalogHttp";
import { saveBlobWithBrowser } from "../../../lib/saveBlob";
import { artworkOfBlob, cleanName, tagVisitorMp3, type VisitorMp3Beat } from "../../../share/downloads";
import type { MediaLease } from "../../library/catalog/catalogMediaClient";
import { useLeasePlayer } from "../../playback/useLeasePlayer";

/** The file's extension from its MIME type; a MASTER with none known is an MP3. */
const AUDIO_EXTENSIONS: Record<string, string> = { "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav", "audio/vnd.wave": "wav",
  "audio/flac": "flac", "audio/x-flac": "flac", "audio/aiff": "aiff", "audio/x-aiff": "aiff", "audio/mp4": "m4a", "audio/x-m4a": "m4a",
  "audio/aac": "aac", "audio/ogg": "ogg" };
const extensionOf = (mime: string | null | undefined) => AUDIO_EXTENSIONS[(mime ?? "").split(";")[0].trim().toLowerCase()] ?? "mp3";

const isMp3 = (mime: string | null | undefined) => extensionOf(mime) === "mp3";

/** Plays a received beat's MP3 (a lease the player releases). */
export type AcquireInbox = (owner: string, beat: string, signal: AbortSignal) => Promise<MediaLease>;
/** The whole file of a received beat, for a download: only the MP3 and its cover (stems and project are for whoever bought them). */
export type InboxFile = (owner: string, beat: string, slot: "MASTER" | "ARTWORK", signal: AbortSignal) => Promise<{ blob: Blob; mime: string | null }>;
/** What a received beat's download is tagged with: its name, BPM and key, and the public name of whoever sent it. */
export type InboxBeat = VisitorMp3Beat & { artist: string | null };

/** The beat is no longer there (its owner removed it). */
const isGone = (error: unknown) => error instanceof CatalogApiError && error.status === 404;

export function useInboxPlayer(acquire: AcquireInbox | undefined, file: InboxFile | undefined, pauseGallery: (() => void) | undefined, failed: () => void) {
  const [gone, setGone] = useState(new Set<number>());
  const markGone = (seq: number) => setGone((old) => new Set(old).add(seq));
  const pending = useRef(new Map<number, AbortController>());
  useEffect(() => () => pending.current.forEach(controller => controller.abort()), []);
  // The same download as a shared link or a public profile: the MP3 with its ID3 tags and its cover (tagVisitorMp3).
  const download = async (seq: number, owner: string, beat: string, info: InboxBeat, onError: () => void) => {
    if (!file || pending.current.has(seq)) return;
    const controller = new AbortController();
    const { signal } = controller;
    pending.current.set(seq, controller);
    try {
      const audio = await file(owner, beat, "MASTER", signal);
      if (signal.aborted) return;
      if (isMp3(audio.mime)) {
        const cover = () => file(owner, beat, "ARTWORK", signal).then(({ blob }) => artworkOfBlob(blob));
        const tagged = await tagVisitorMp3(audio.blob, { ...info, name: info.name || "Beat" }, info.artist, cover);
        if (!signal.aborted) saveBlobWithBrowser(tagged.blob, tagged.filename);
      } else saveBlobWithBrowser(audio.blob, `${cleanName(info.name, "Beat")}.${extensionOf(audio.mime)}`); // ID3 is for MP3 only
    } catch (error) {
      if (controller.signal.aborted) return;
      if (isGone(error)) markGone(seq); else onError();
    } finally {
      pending.current.delete(seq);
    }
  };
  const player = useLeasePlayer<number>(pauseGallery);
  const play = (seq: number, owner: string, beat: string) => (acquire ? player.toggle(seq, {
    acquire: (signal) => acquire(owner, beat, signal),
    failed: (error) => { if (isGone(error)) markGone(seq); else failed(); },
  }) : undefined);
  return { play, download, canDownload: Boolean(file), active: player.playing, gone, stop: player.stop };
}
