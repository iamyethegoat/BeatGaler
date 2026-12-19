// Display-size covers. The Gallery's covers are decrypted originals (900 px since the upload normalization, coverImage.ts; older uploads
// bigger) shown in small slots: a card is 150 px, a folder's pile 150, a Quick Pack's 64. An <img> showing an original makes the browser
// decode and keep the whole bitmap (900² × 4 B ≈ 3.2 MB for every card on screen) and scale it down again whenever it repaints, which
// is what scrolling and the piles' hover do. A small slot asks here for a copy at 2–3× its CSS size (300 px for a card: 0.36 MB),
// made off the main thread (createImageBitmap, then the canvas encoder) and kept for the session.
// - In memory, not in IndexedDB: the original is already in the persistent cover cache (catalogArtworkCache.ts), so after a reload it
//   is read without network and its copy costs one decode and one encode off the main thread (milliseconds). A second persistent store
//   would have to be invalidated with every replace, trash and account change for that.
// - Only blob: URLs, the decrypted covers, are copied. data: URLs (the 128 px procedural backgrounds) and remote URLs are shown as they
//   are, and so is an original that is already small, an animated GIF or an SVG.
// - Never breaks a cover: where this browser can't decode or encode here (jsdom, an old Safari) or a copy fails, the original is shown.
// - A copy is revoked only when no slot shows it and the copies are over their byte budget; logout or a change of account clears them.
import { useEffect, useRef, useSyncExternalStore } from "react";

/** Slots bigger than this (the Drawer's 300/380, a pack's page, the Edit window) keep the original. */
const THUMB_MAX_CSS = 160;
const BUDGET_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 2048;
const AT_ONCE = 3;
/** An original at most this much bigger than the copy is shown as it is. */
const WORTH = 1.2;

/** The copy's side in pixels: 2× the slot (3× on a denser screen), in steps of 16 so that slots of nearly the same size share it. */
export function thumbPx(cssSize: number, dpr = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1): number {
  return Math.ceil((cssSize * Math.min(3, Math.max(2, dpr))) / 16) * 16;
}

const canMake = () => typeof createImageBitmap === "function" && typeof fetch === "function"
  && (typeof OffscreenCanvas === "function" || (typeof document !== "undefined" && typeof HTMLCanvasElement !== "undefined" && typeof HTMLCanvasElement.prototype.toBlob === "function"));

async function encode(bitmap: ImageBitmap, width: number, height: number): Promise<Blob | null> {
  const offscreen = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(width, height) : null;
  const canvas = offscreen ?? Object.assign(document.createElement("canvas"), { width, height });
  const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
  if (!ctx) return null;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, width, height); // the size again: a browser that ignores resizeWidth/Height still gets the copy's size
  // WebP keeps a cover's transparency and is small; a browser without its encoder answers PNG, which is fine at this size.
  if (offscreen) return offscreen.convertToBlob({ type: "image/webp", quality: 0.9 });
  return new Promise((resolve) => (canvas as HTMLCanvasElement).toBlob(resolve, "image/webp", 0.9));
}

/** The copy of `src` whose shorter side is `px` (the same proportions: the slot crops it as it cropped the original). null = show `src`. */
export async function makeThumb(src: string, px: number): Promise<Blob | null> {
  const blob = await (await fetch(src)).blob();
  if (blob.type === "image/gif" || blob.type === "image/svg+xml") return null; // the animation / the vector stay as they are
  const full = await createImageBitmap(blob, { imageOrientation: "from-image" });
  let small: ImageBitmap | null = null;
  try {
    const side = Math.min(full.width, full.height);
    if (!(side > px * WORTH)) return null;
    const width = Math.max(1, Math.round((full.width * px) / side)); const height = Math.max(1, Math.round((full.height * px) / side));
    small = await createImageBitmap(full, { resizeWidth: width, resizeHeight: height, resizeQuality: "high" });
    return await encode(small, width, height);
  } finally { full.close(); small?.close(); }
}

interface Entry { src: string; px: number; /** null while it is being made. */ url: string | null; owned: boolean; bytes: number; refs: number; batch: number }
export interface CoverThumbsOptions {
  make?: (src: string, px: number) => Promise<Blob | null>;
  supported?: boolean;
  budgetBytes?: number;
  concurrency?: number;
  createURL?: (blob: Blob) => string;
  revokeURL?: (url: string) => void;
}

export function createCoverThumbs(options: CoverThumbsOptions = {}) {
  const make = options.make ?? makeThumb;
  const supported = options.supported ?? canMake();
  const budget = options.budgetBytes ?? BUDGET_BYTES;
  const concurrency = options.concurrency ?? AT_ONCE;
  const createURL = options.createURL ?? ((blob: Blob) => URL.createObjectURL(blob));
  const revokeURL = options.revokeURL ?? ((url: string) => URL.revokeObjectURL(url));
  const entries = new Map<string, Entry>(); // `${px}|${src}`, least recently wanted first
  const waiting = new Map<string, Entry>(); // the ones not started yet
  const listeners = new Set<() => void>();
  const metrics = { made: 0, originals: 0, failed: 0, dropped: 0, revoked: 0, running: 0, entries: 0, bytes: 0 };
  // Slots mounted in the same render share a batch; a later render (cards that came into view) goes first, each batch in grid order.
  let batch = 0; let batchOpen = false;
  const currentBatch = () => { if (!batchOpen) { batchOpen = true; queueMicrotask(() => { batchOpen = false; batch++; }); } return batch; };

  const eligible = (src: string) => supported && src.startsWith("blob:");
  const keyOf = (src: string, px: number) => `${px}|${src}`;
  const notify = () => { for (const listener of [...listeners]) listener(); };
  const drop = (key: string, entry: Entry) => {
    entries.delete(key); waiting.delete(key);
    if (entry.owned && entry.url) { revokeURL(entry.url); metrics.revoked++; metrics.bytes -= entry.bytes; }
  };
  /** Over budget: the least recently wanted copies that no slot shows go, never one on screen. */
  function trim() {
    for (const [key, entry] of entries) {
      if (metrics.bytes <= budget && entries.size <= MAX_ENTRIES) break;
      if (entry.refs === 0 && entry.url !== null) drop(key, entry);
    }
    metrics.entries = entries.size;
  }
  /** The copy, or the original when none is made for it (`blob` null) or making it failed. */
  const settle = (key: string, entry: Entry, blob: Blob | null, failed = false) => {
    if (entries.get(key) !== entry) return; // cleared meanwhile
    if (blob) { entry.url = createURL(blob); entry.owned = true; entry.bytes = blob.size; metrics.bytes += blob.size; metrics.made++; }
    else { entry.url = entry.src; if (failed) metrics.failed++; else metrics.originals++; }
  };
  function pump() {
    while (metrics.running < concurrency) {
      let pick: [string, Entry] | null = null;
      for (const item of waiting) {
        const [key, entry] = item;
        if (entry.refs === 0) { drop(key, entry); metrics.dropped++; continue; } // its slot left the screen before its turn
        if (!pick || entry.batch > pick[1].batch) pick = item;
      }
      if (!pick) break;
      const [key, entry] = pick;
      waiting.delete(key);
      metrics.running++;
      make(entry.src, entry.px).then((blob) => settle(key, entry, blob), () => settle(key, entry, null, true))
        .finally(() => { metrics.running--; trim(); notify(); pump(); });
    }
    metrics.entries = entries.size;
  }

  return {
    metrics,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    /** What a slot of `px` shows for `src` now: the copy, the original (when no copy is made for it) or null while the copy is on its way. */
    peek(src: string, px: number): string | null {
      return eligible(src) ? entries.get(keyOf(src, px))?.url ?? null : src;
    },
    /** A slot shows `src`: its copy is made (if it isn't yet) and kept while the slot is there. Returns the release. */
    want(src: string, px: number): () => void {
      if (!eligible(src)) return () => {};
      const key = keyOf(src, px);
      let entry = entries.get(key);
      if (entry) entries.delete(key);
      else { entry = { src, px, url: null, owned: false, bytes: 0, refs: 0, batch: 0 }; waiting.set(key, entry); }
      entries.set(key, entry); // most recently wanted
      if (waiting.has(key)) entry.batch = currentBatch(); // wanted again before its turn: it goes first
      entry.refs++;
      pump();
      let released = false;
      const held = entry;
      return () => { if (released) return; released = true; held.refs--; trim(); };
    },
    /** Logout / another account: every copy goes. */
    clear() {
      for (const [key, entry] of [...entries]) drop(key, entry);
      metrics.entries = 0; metrics.bytes = 0;
      notify();
    },
  };
}
export type CoverThumbs = ReturnType<typeof createCoverThumbs>;

/** The page's copies (one per tab; cleared with the catalog's services). */
export const coverThumbs = createCoverThumbs();

/**
 * The URL a slot of `cssSize` CSS pixels shows for `src`: its display-size copy, or the original for a big slot or where no copy is
 * made. While a new copy is on its way the slot keeps what it showed (a pile's placeholder, the previous cover); null if nothing yet.
 */
export function useCoverThumb(src: string | null | undefined, cssSize: number, store: CoverThumbs = coverThumbs): string | null {
  const wanted = src && cssSize <= THUMB_MAX_CSS ? src : null;
  const px = thumbPx(cssSize);
  const read = () => (wanted ? store.peek(wanted, px) : null);
  const ready = useSyncExternalStore(store.subscribe, read, read);
  useEffect(() => (wanted ? store.want(wanted, px) : undefined), [store, wanted, px]);
  const last = useRef<string | null>(null);
  if (!src) return (last.current = null);
  if (!wanted) return (last.current = src);
  if (ready) last.current = ready;
  return last.current;
}
