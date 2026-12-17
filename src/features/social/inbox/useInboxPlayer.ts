import { useEffect, useRef, useState } from "react";
import { CatalogApiError } from "../../library/catalog/catalogHttp";
import type { MediaLease } from "../../library/catalog/catalogMediaClient";

export type AcquireInbox = (owner: string, beat: string, signal: AbortSignal) => Promise<MediaLease>;

export function useInboxPlayer(acquire: AcquireInbox | undefined, pauseGallery: (() => void) | undefined, failed: () => void) {
  const [active, setActive] = useState<number>();
  const [gone, setGone] = useState(new Set<number>());
  const stop = useRef(() => {});
  useEffect(() => () => stop.current(), []);
  const play = async (seq: number, owner: string, beat: string) => {
    stop.current();
    setActive(undefined);
    if (active === seq || !acquire) return;
    pauseGallery?.();
    setActive(seq);
    const controller = new AbortController();
    const audio = new Audio();
    let lease: MediaLease | undefined;
    const release = () => {
      controller.abort();
      audio.onended = audio.onerror = null;
      audio.pause();
      audio.removeAttribute("src");
      lease?.release();
    };
    stop.current = release;
    const finish = () => {
      if (controller.signal.aborted) return;
      release();
      stop.current = () => {};
      setActive(undefined);
    };
    try {
      lease = await acquire(owner, beat, controller.signal);
      if (controller.signal.aborted) return lease.release();
      audio.onended = finish;
      audio.onerror = () => { finish(); failed(); };
      audio.src = lease.url;
      await audio.play();
    } catch (error) {
      if (controller.signal.aborted) return;
      finish();
      if (error instanceof CatalogApiError && error.status === 404) setGone(old => new Set(old).add(seq));
      else failed();
    }
  };
  return { play, active, gone, stop: () => { stop.current(); setActive(undefined); } };
}
