// What Overlay (a sheet) and PushPage (a page) share on a phone: the Gallery steps back while one is open, and the layer
// leaves with its own movement although its owner simply stops rendering it. Styles: phone.css.
import { useLayoutEffect, useRef, type RefObject } from "react";
import { usePhone } from "../lib/phone";
import { reducedMotion } from "../lib/reducedMotion";
import { cloneDrawn } from "./cloneDrawn";
import { usePointerGesture } from "./usePointerGesture";
import "./phone.css";

type Kind = "sheet" | "page";
const open: Record<Kind, Set<HTMLElement>> = { sheet: new Set(), page: new Set() };
/** phone.css: --phone-move. */
const LEAVE_MS = 500;
/** A sheet is dragged by its top edge, where the grabber is, and by any part of its content marked as a place to pull it from. */
const GRAB_PX = 56, PULL_ZONE = "[data-sheet-pull]";
/** In a pull zone the finger's first step decides: up or down is the sheet's, sideways is the zone's own. */
export const pullsSheet = (dx: number, dy: number) => Math.abs(dy) > Math.abs(dx);
/** The sign-in card is a page of its own, not a sheet over the Gallery (phone.css says the same). */
const NOT_A_SHEET = ".bg-auth-shell *";

/** Nothing moves: the user asked for it (or the page cannot be asked). */
export const still = () => typeof matchMedia !== "function" || reducedMotion();

/** The layer React is taking away stays as a lifeless copy, in the same place, for the time its exit takes (`ms`); nothing stays
 *  where nothing moves. Its styles draw the exit under `[data-leaving]`. */
export function leave(node: HTMLElement, ms = LEAVE_MS) {
  if (still()) return;
  const parent = node.parentElement, home = parent?.parentElement, wrapped = parent?.childElementCount === 1;
  const scrolled = [node.scrollTop, node.firstElementChild?.scrollTop ?? 0];
  queueMicrotask(() => {
    // Gone alone, or with the wrapper its owner put around it alone (ObjectLayer); with more than that the whole screen changed.
    const [gone, from] = !node.parentNode ? [node, parent] : wrapped ? [parent, home] : [];
    if (!gone || gone.parentNode || !from?.isConnected) return;
    node.dataset.leaving = "";
    const ghost = cloneDrawn(gone);
    ghost.setAttribute("inert", "");
    ghost.setAttribute("aria-hidden", "true");
    from.appendChild(ghost);
    const copy = ghost.matches("[data-leaving]") ? ghost : ghost.querySelector<HTMLElement>("[data-leaving]")!;
    copy.scrollTop = scrolled[0];
    if (copy.firstElementChild) copy.firstElementChild.scrollTop = scrolled[1];
    window.setTimeout(() => ghost.remove(), ms);
  });
}

/** While mounted on a phone: the root says a sheet or a page is open; on unmount the layer animates out. */
export function usePhoneLayer(ref: RefObject<HTMLElement | null>, kind: Kind, on = true): void {
  useLayoutEffect(() => {
    const node = ref.current;
    if (!on || !node || (kind === "sheet" && node.matches(NOT_A_SHEET))) return;
    const flag = kind === "sheet" ? "data-phone-sheet" : "data-phone-page";
    const mark = () => { document.documentElement.toggleAttribute(flag, open[kind].size > 0); };
    open[kind].add(node); mark();
    return () => {
      open[kind].delete(node); mark();
      leave(node);
    };
  }, [ref, kind, on]);
}

export const phoneLayerOpen = () => open.sheet.size + open.page.size > 0;

/** Escape closes one layer of a phone, the one in front: the last sheet on the page or, with no sheet open, the last page.
 *  Anything else (a computer's objects, the sign-in card) answers for itself. */
export function inFront(node: HTMLElement | null): boolean {
  if (!node || (!open.sheet.has(node) && !open.page.has(node))) return true;
  const layers = open.sheet.size ? open.sheet : open.page;
  return layers.has(node) && [...layers].every((other) => other === node || Boolean(other.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING));
}

/** Overlay on a phone: a sheet that follows the finger from its top edge and closes when pulled far or fast enough. */
export function usePhoneSheet(ref: RefObject<HTMLElement | null>, onClose: () => void): void {
  const phone = usePhone();
  usePhoneLayer(ref, "sheet", phone);
  /** The pull is on: at once from the top edge; from a pull zone, once the finger's first step goes up or down. */
  const pulling = useRef<boolean | null>(null);
  const parts = () => ({ scrim: ref.current!, sheet: ref.current!.firstElementChild as HTMLElement });
  const rest = () => {
    const { scrim, sheet } = parts();
    delete scrim.dataset.pulling; scrim.style.removeProperty("--sheet-pull"); sheet.style.transform = "";
  };
  usePointerGesture(ref, phone ? {
    start(event, gesture) {
      const { scrim, sheet } = parts();
      const y = sheet ? event.clientY - sheet.getBoundingClientRect().top : -1, target = event.target as Element;
      const edge = y >= 0 && y <= GRAB_PX;
      if ((!edge && !target.closest(PULL_ZONE)) || scrim.matches(NOT_A_SHEET) || target.closest("button, a, input, textarea, select")) return false;
      pulling.current = edge ? true : null;
      gesture.lock = true;
    },
    // Pulling up only stretches it a little.
    move(dx, dy) {
      pulling.current ??= pullsSheet(dx, dy);
      if (!pulling.current) return;
      const { scrim, sheet } = parts();
      scrim.dataset.pulling = "";
      scrim.style.setProperty("--sheet-pull", String(Math.min(1, Math.max(0, dy) / (sheet.offsetHeight || 1))));
      sheet.style.transform = `translateY(${dy > 0 ? dy : -Math.sqrt(-dy) * 1.5}px)`;
    },
    end(_dx, dy, _vx, vy) {
      if (pulling.current && dy > 0 && (dy > parts().sheet.offsetHeight * .22 || vy > .5)) {
        onClose();
        window.setTimeout(() => { if (ref.current) rest(); }); // still here: its owner refused to close
      } else rest();
    },
  } : null);
}
