import { useEffect, useRef, useState } from "react";
import { CatalogApiError } from "../../library/catalog/catalogHttp";
import { saveUrlWithBrowser } from "../../../lib/saveBlob";
import type { MediaLease } from "../../library/catalog/catalogMediaClient";

export type AcquireInbox = (owner: string, beat: string, signal: AbortSignal, complete?: boolean) => Promise<MediaLease>;

export function useInboxPlayer(acquire: AcquireInbox | undefined, pauseGallery: (() => void) | undefined, failed: () => void) {
  const [active, setActive] = useState<number>();
  const [gone, setGone] = useState(new Set<number>());
  const pending = useRef(new Map<number, AbortController>());
  useEffect(() => () => pending.current.forEach(controller => controller.abort()), []);
  const download = async (seq: number, owner: string, beat: string, name: string, onError: () => void) => {
    if (!acquire || pending.current.has(seq)) return;
    const controller = new AbortController();
    pending.current.set(seq, controller);
    try {
      const lease = await acquire(owner, beat, controller.signal, true);
      if (controller.signal.aborted) return lease.release();
      saveUrlWithBrowser(lease.url, (name || "Beat") + ".mp3", () => lease.release());
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof CatalogApiError && error.status === 404) setGone(old => new Set(old).add(seq));
      else onError();
    } finally {
      pending.current.delete(seq);
    }
  };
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
  return { play, download, active, gone, stop: () => { stop.current(); setActive(undefined); } };
}
