// How what is open closes: the one place that listens for Escape, a press outside or a scroll on behalf of a menu, a field or a layer.
import { useEffect, useRef, type RefObject } from "react";
import { inFront } from "./phoneLayers";

interface DismissOptions {
  /** What is open and what opened it: a press on them is not outside. Without it, a press closes nothing. */
  inside?: () => readonly (Node | null | undefined)[];
  /** False where Escape does not close it (the playbar's queue and volume). */
  escape?: boolean;
  /** Any scroll closes it: its place moves away. */
  scroll?: boolean;
  /** What Escape does just before closing (the focus back to its button). */
  onEscape?: (event: KeyboardEvent) => void;
  /** Heard on the document, before the page's own shortcuts (useAppShortcuts, on the window), which take the focus away. */
  first?: boolean;
}

/** While `open`, `onClose` runs on Escape and on whatever the options add or take away. */
export function useDismiss(open: boolean, onClose: () => void, options: DismissOptions = {}) {
  const live = useRef({ onClose, ...options });
  live.current = { onClose, ...options };
  const { first = false, scroll = false, escape = true } = options;
  useEffect(() => {
    if (!open) return;
    const target: Document | Window = first ? document : window;
    const close = () => live.current.onClose();
    const press = (event: Event) => {
      const inside = live.current.inside?.();
      if (inside && !inside.some((node) => node?.contains(event.target as Node))) close();
    };
    const key = (event: Event) => {
      if ((event as KeyboardEvent).key !== "Escape") return;
      live.current.onEscape?.(event as KeyboardEvent);
      close();
    };
    target.addEventListener("pointerdown", press);
    if (escape) target.addEventListener("keydown", key);
    // Scroll events do not bubble: capture hears every scroller.
    if (scroll) window.addEventListener("scroll", close, true);
    return () => {
      target.removeEventListener("pointerdown", press);
      target.removeEventListener("keydown", key);
      window.removeEventListener("scroll", close, true);
    };
  }, [open, first, scroll, escape]);
}

/** Escape closes the layer `ref` is; on a phone, only while it is the one in front (phoneLayers.ts). */
export function useEscape(ref: RefObject<HTMLElement | null>, onClose: () => void) {
  useDismiss(true, () => { if (inFront(ref.current)) onClose(); });
}

/** The menus of which only one is ever open (a card's, the playbar's): a click or a right click anywhere closes them, another card
 *  opening its own does too, and Escape. `veiled`: a veil covers the page and answers for the clicks itself. */
export function useOnlyMenu(onClose: () => void, { veiled = false, scroll = false }: { veiled?: boolean; scroll?: boolean } = {}) {
  const close = useRef(onClose);
  close.current = onClose;
  useDismiss(true, onClose, { scroll: scroll && !veiled });
  useEffect(() => {
    const now = () => close.current();
    window.addEventListener("beatcard:close-menus", now);
    // The click that opened the menu must not close it; a menu closed before that never starts listening.
    const listen = veiled ? undefined : window.setTimeout(() => window.addEventListener("click", now), 10);
    // Capture, so this menu closes before another card opens its own.
    if (!veiled) window.addEventListener("contextmenu", now, true);
    return () => {
      window.clearTimeout(listen);
      window.removeEventListener("beatcard:close-menus", now);
      window.removeEventListener("click", now);
      window.removeEventListener("contextmenu", now, true);
    };
  }, [veiled]);
}
