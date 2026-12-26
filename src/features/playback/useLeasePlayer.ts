// A sample that plays apart from the Playbar (a received beat, an earlier version): its own audio element and the lease of its file,
// both let go when it stops, ends or its owner is no longer on screen. The Playbar pauses first; the queue stays as it is.
import { useCallback, useEffect, useRef, useState } from "react";
import type { MediaLease } from "../library/catalog/catalogMediaClient";

interface Sample {
  acquire: (signal: AbortSignal) => Promise<MediaLease>;
  /** It could not play: what the lease was refused with, or nothing when the audio element failed. */
  failed: (error?: unknown) => void;
  onTime?: (at: number, length: number) => void;
}

/** One sample at a time, named by `Key`; the one playing, asked for again, stops. */
export function useLeasePlayer<Key extends string | number>(pauseGallery?: () => void) {
  const [playing, setPlaying] = useState<Key | null>(null);
  const release = useRef(() => {});
  useEffect(() => () => release.current(), []);
  const stop = useCallback(() => { release.current(); release.current = () => {}; setPlaying(null); }, []);

  const toggle = async (key: Key, { acquire, failed, onTime }: Sample) => {
    stop();
    if (playing === key) return;
    pauseGallery?.();
    setPlaying(key);
    const controller = new AbortController();
    const audio = new Audio();
    let lease: MediaLease | undefined;
    release.current = () => {
      controller.abort();
      audio.ontimeupdate = audio.onended = audio.onerror = null;
      audio.pause();
      audio.removeAttribute("src");
      lease?.release();
    };
    try {
      lease = await acquire(controller.signal);
      if (controller.signal.aborted) return lease.release();
      if (onTime) audio.ontimeupdate = () => onTime(audio.currentTime, audio.duration);
      audio.onended = stop;
      audio.onerror = () => { stop(); failed(); };
      audio.src = lease.url;
      await audio.play();
    } catch (error) {
      if (controller.signal.aborted) return;
      stop();
      failed(error);
    }
  };
  return { playing, toggle, stop };
}
