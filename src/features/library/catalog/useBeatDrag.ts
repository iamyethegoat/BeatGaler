// Ola pendientes · press and hold a beat to drop it on a folder or a Quick Pack (owner's decision, 2026-12-19).
//  - Touch and pen: hold still (HOLD_MS), then the beat lifts and follows the finger; moving before that is a scroll, as always. A hold
//    released without moving leaves the long-press menu to the browser.
//  - Mouse: a hold, or a press that moves past MOVE_PX, lifts it (the cover never drags a ghost of its own: BeatCard stops dragstart).
//  - Selecting, a selected card carries the whole selection; any other card carries itself.
//  - While a beat is lifted, the scroller follows it near its top and bottom edges, so the Quick Packs row and the folders above the grid
//    are reachable from anywhere in the Gallery. The place under the pointer is marked; letting go there drops, anywhere else cancels.
//  - The click that ends a drag is swallowed, so the cover never plays and selecting never toggles because of it. Escape cancels.
// No interface of its own beyond the lifted picture (beatDrag.css); what a drop does is the caller's (`drop`).
import { useEffect, useRef, type RefObject } from "react";
import "./beatDrag.css";

const HOLD_MS = 320;
const MOVE_PX = 8;
/** Near this many pixels of the scroller's top or bottom edge, a lifted beat scrolls it, faster the closer it is. */
const EDGE_PX = 80;
const EDGE_SPEED = 18;

export type BeatDropKind = "folder" | "pack";
export interface BeatDropTarget { kind: BeatDropKind; id: string }

export interface BeatDragPorts {
  scrollerRef: RefObject<HTMLElement | null>;
  /** Off while the Gallery can't change (provisional, offline handled by `drop`), or another page covers it. */
  enabled: boolean;
  /** The beats a press on this card would carry; null when this card can't be dragged (a friend's beat, a beat uploading). */
  carry(beatId: string): readonly string[] | null;
  /** The drop place a node of the page is, if any (a folder of mine, a Quick Pack of mine). */
  targetOf(node: Element): BeatDropTarget | null;
  drop(target: BeatDropTarget, beatIds: readonly string[]): void;
}

type Press = { pointerId: number; touch: boolean; x: number; y: number; card: HTMLElement; beatId: string; timer: number };
type Lifted = { pointerId: number; touch: boolean; ids: readonly string[]; cards: HTMLElement[]; ghost: HTMLElement; over: Element | null; target: BeatDropTarget | null;
  x: number; y: number; moved: boolean; frame: number | null };

/** The drop place under a point: the lifted picture is not hit-testable, so this is what the pointer is over. */
function placeAt(x: number, y: number) { return document.elementFromPoint(x, y); }

function ghostOf(card: HTMLElement, count: number) {
  const ghost = document.createElement("div");
  ghost.className = "bg-root bg-beat-ghost";
  ghost.setAttribute("aria-hidden", "true");
  const cover = card.querySelector(".bg-card-cover");
  const picture = document.createElement("div");
  picture.className = "bg-beat-ghost-cover";
  if (cover) picture.append(...[...cover.childNodes].filter((node) => !(node instanceof SVGElement)).map((node) => node.cloneNode(true)));
  ghost.append(picture);
  if (count > 1) { const badge = document.createElement("b"); badge.textContent = String(count); ghost.append(badge); }
  document.body.append(ghost);
  return ghost;
}

export function useBeatDrag(ports: BeatDragPorts) {
  const live = useRef(ports); live.current = ports;
  const { scrollerRef, enabled } = ports;
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!enabled || !scroller) return;
    let press: Press | null = null;
    let lifted: Lifted | null = null;

    const place = (x: number, y: number) => {
      const drag = lifted!;
      drag.x = x; drag.y = y;
      drag.ghost.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      const node = placeAt(x, y);
      const target = node ? live.current.targetOf(node) : null;
      const over = target && node ? node.closest("[data-pack], [data-folder-card]") : null;
      if (over !== drag.over) { drag.over?.removeAttribute("data-drop-over"); over?.setAttribute("data-drop-over", ""); drag.over = over; }
      drag.target = target;
    };
    const edgeScroll = () => {
      const drag = lifted;
      if (!drag) return;
      const box = scroller.getBoundingClientRect();
      const fromTop = drag.y - box.top, fromBottom = box.bottom - drag.y;
      const step = fromTop < EDGE_PX ? -EDGE_SPEED * (1 - Math.max(0, fromTop) / EDGE_PX) : fromBottom < EDGE_PX ? EDGE_SPEED * (1 - Math.max(0, fromBottom) / EDGE_PX) : 0;
      if (step) { scroller.scrollTop += step; place(drag.x, drag.y); }
      drag.frame = requestAnimationFrame(edgeScroll);
    };
    const stopTouchScroll = (event: TouchEvent) => { if (lifted?.touch) event.preventDefault(); };
    const swallowClick = (event: MouseEvent) => { event.preventDefault(); event.stopPropagation(); };
    // A long press that moved after lifting is a drag, never a menu.
    const noMenu = (event: Event) => { if (lifted?.moved) { event.preventDefault(); event.stopPropagation(); } else if (lifted?.touch) end(false); };

    const cancelPress = () => { if (press) window.clearTimeout(press.timer); press = null; };
    const lift = (x: number, y: number) => {
      const held = press!;
      cancelPress();
      const ids = live.current.carry(held.beatId);
      if (!ids?.length) return;
      window.dispatchEvent(new Event("beatcard:close-menus"));
      const carried = new Set(ids);
      const cards = [...scroller.querySelectorAll<HTMLElement>("[data-beat-card-id]")].filter((card) => carried.has(card.dataset.beatCardId!));
      for (const card of cards) card.setAttribute("data-lifted", "");
      lifted = { pointerId: held.pointerId, touch: held.touch, ids, cards, ghost: ghostOf(held.card, ids.length), over: null, target: null, x, y, moved: false, frame: null };
      document.documentElement.setAttribute("data-beat-drag", "");
      place(x, y);
      lifted.frame = requestAnimationFrame(edgeScroll);
    };
    const end = (dropIt: boolean) => {
      const drag = lifted;
      if (!drag) return;
      lifted = null;
      if (drag.frame !== null) cancelAnimationFrame(drag.frame);
      drag.ghost.remove();
      drag.over?.removeAttribute("data-drop-over");
      for (const card of drag.cards) card.removeAttribute("data-lifted");
      document.documentElement.removeAttribute("data-beat-drag");
      // The click this release makes (on the cover, the card, or the place dropped on) is not a click.
      window.addEventListener("click", swallowClick, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener("click", swallowClick, { capture: true }), 0);
      if (dropIt && drag.target) live.current.drop(drag.target, drag.ids);
    };

    const down = (event: PointerEvent) => {
      if (event.button !== 0 || !event.isPrimary || press || lifted) return;
      const from = event.target as Element | null;
      // The card's own controls keep their press: its «···», its stars, its flags.
      if (!from || from.closest(".bg-card-more, .bg-stars, .bg-card-flag, input, textarea")) return;
      const card = from.closest<HTMLElement>("[data-beat-card-id]");
      const beatId = card?.dataset.beatCardId;
      if (!card || !beatId || !scroller.contains(card)) return;
      const touch = event.pointerType !== "mouse";
      press = { pointerId: event.pointerId, touch, x: event.clientX, y: event.clientY, card, beatId,
        timer: window.setTimeout(() => { if (press) lift(press.x, press.y); }, HOLD_MS) };
    };
    const move = (event: PointerEvent) => {
      if (lifted && event.pointerId === lifted.pointerId) {
        if (Math.hypot(event.clientX - lifted.x, event.clientY - lifted.y) > 2) lifted.moved = true;
        place(event.clientX, event.clientY);
        return;
      }
      if (!press || event.pointerId !== press.pointerId) return;
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) <= MOVE_PX) return;
      // A finger that moves before the hold is scrolling; a mouse that moves is dragging.
      if (press.touch) cancelPress(); else { lift(press.x, press.y); if (lifted) { lifted.moved = true; place(event.clientX, event.clientY); } }
    };
    const up = (event: PointerEvent) => {
      if (press && event.pointerId === press.pointerId) cancelPress();
      if (lifted && event.pointerId === lifted.pointerId) { if (lifted.touch || lifted.moved) end(true); else end(false); }
    };
    const cancel = (event: PointerEvent) => {
      if (press && event.pointerId === press.pointerId) cancelPress();
      if (lifted && event.pointerId === lifted.pointerId) end(false);
    };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape" && lifted) { event.preventDefault(); end(false); } };

    scroller.addEventListener("pointerdown", down);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key);
    window.addEventListener("contextmenu", noMenu, true);
    document.addEventListener("touchmove", stopTouchScroll, { passive: false });
    return () => {
      cancelPress();
      end(false);
      scroller.removeEventListener("pointerdown", down);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key);
      window.removeEventListener("contextmenu", noMenu, true);
      document.removeEventListener("touchmove", stopTouchScroll);
    };
  }, [scrollerRef, enabled]);
}
