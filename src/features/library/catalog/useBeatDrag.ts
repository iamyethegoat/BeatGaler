// Ola pendientes · press and hold a beat to drop it on a folder or a Quick Pack (owner's decision, 2026-12-19), or on another beat.
//  - Touch and pen: hold still (HOLD_MS), then the beat lifts and follows the finger; moving before that is a scroll, as always. A hold
//    released without moving leaves the long-press menu to the browser.
//  - Mouse: a hold, or a press that moves past MOVE_PX, lifts it (the cover never drags a ghost of its own: BeatCard stops dragstart).
//  - Selecting, a selected card carries the whole selection; any other card carries itself.
//  - While a beat is lifted, the scroller follows it near its top and bottom edges, so the Quick Packs row and the folders above the grid
//    are reachable from anywhere in the Gallery. The place under the pointer is marked; letting go there drops, anywhere else cancels.
//  - The click that ends a drag is swallowed, so the cover never plays and selecting never toggles because of it. Escape cancels.
//  - Phone (`hold`): a finger's hold opens the card's menu first and nothing leaves its place; if the finger then moves, the menu closes
//    and the beat follows it (as the picture the menu lifted, when it gives one). Presses beside the screen's edges are the browser's.
// No interface of its own beyond the lifted picture (beatDrag.css); what a drop does is the caller's (`drop`).
import { useEffect, useRef, type RefObject } from "react";
import { cloneDrawn } from "../../../design-system/cloneDrawn";
import { SIDE_PX } from "../../../design-system/usePointerGesture";
import "./beatDrag.css";

const HOLD_MS = 320;
const MOVE_PX = 8;
/** Near this many pixels of the scroller's top or bottom edge, a lifted beat scrolls it, faster the closer it is. */
const EDGE_PX = 80;
const EDGE_SPEED = 18;
/** After a finger lets go, its click may come this much later. */
const TOUCH_CLICK_MS = 400;

/** `beat` (another beat) and `new` (a new folder) exist only where the caller's `targetOf` names them. */
type BeatDropKind = "folder" | "pack" | "beat" | "new";
export interface BeatDropTarget { kind: BeatDropKind; id: string }
/** What follows the pointer while a beat is carried: to a point of the screen, until it is let go (on a place or not). */
export interface BeatDragPicture { move(x: number, y: number): void; end(dropped: boolean): void }

export interface BeatDragPorts {
  scrollerRef: RefObject<HTMLElement | null>;
  /** Off while the Gallery can't change (provisional, offline handled by `drop`), or another page covers it. */
  enabled: boolean;
  /** The beats a press on this card would carry; null when this card can't be dragged (a friend's beat, a beat uploading). */
  carry(beatId: string): readonly string[] | null;
  /** The drop place a node of the page is, if any (a folder of mine, a Quick Pack of mine). */
  targetOf(node: Element): BeatDropTarget | null;
  drop(target: BeatDropTarget, beatIds: readonly string[]): void;
  /** Phone: a finger held this card still; true when its menu opened, and then the beat waits for the finger to move. */
  hold?(card: HTMLElement, x: number, y: number): boolean;
  /** The picture the menu of `hold` lifted, to follow the finger; null for the usual small cover. */
  picture?(): BeatDragPicture | null;
}

type Press = { pointerId: number; touch: boolean; x: number; y: number; card: HTMLElement; beatId: string; timer: number };
/** `picture` is null while the card's menu is open (phone): nothing is carried yet. */
type Lifted = { pointerId: number; touch: boolean; ids: readonly string[]; card: HTMLElement; cards: HTMLElement[]; picture: BeatDragPicture | null; over: Element | null; target: BeatDropTarget | null;
  x: number; y: number; moved: boolean; frame: number | null };

/** The drop place under a point: the lifted picture is not hit-testable, so this is what the pointer is over. */
function placeAt(x: number, y: number) { return document.elementFromPoint(x, y); }

function ghostOf(card: HTMLElement, count: number): BeatDragPicture {
  const ghost = document.createElement("div");
  ghost.className = "bg-root bg-beat-ghost";
  ghost.setAttribute("aria-hidden", "true");
  const cover = card.querySelector<HTMLElement>(".bg-card-cover");
  const picture = document.createElement("div");
  picture.className = "bg-beat-ghost-cover";
  if (cover) picture.append(...[...cloneDrawn(cover).childNodes].filter((node) => !(node instanceof SVGElement)));
  ghost.append(picture);
  if (count > 1) { const badge = document.createElement("b"); badge.textContent = String(count); ghost.append(badge); }
  document.body.append(ghost);
  return { move(x, y) { ghost.style.transform = `translate3d(${x}px, ${y}px, 0)`; }, end() { ghost.remove(); } };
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
      drag.picture?.move(x, y);
      const node = placeAt(x, y);
      const named = node ? live.current.targetOf(node) : null;
      // A beat is never dropped on itself.
      const target = named?.kind === "beat" && drag.ids.includes(named.id) ? null : named;
      const over = target && node ? node.closest("[data-pack], [data-folder-card], [data-new-folder], [data-beat-card-id]") : null;
      if (over !== drag.over) { drag.over?.removeAttribute("data-drop-over"); if (target) over?.setAttribute("data-drop-over", target.kind); drag.over = over; }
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
    // A long press that moved after lifting is a drag, never a menu; and while the card's own menu is open (phone) there is no other.
    const noMenu = (event: Event) => { if (lifted?.moved || (lifted && !lifted.picture)) { event.preventDefault(); event.stopPropagation(); } else if (lifted?.touch) end(false); };

    const cancelPress = () => { if (press) window.clearTimeout(press.timer); press = null; };
    /** The beats leave their place: their cards fade, the picture follows the pointer, the places can be reached. */
    const carryWith = (picture: BeatDragPicture) => {
      const drag = lifted!;
      window.dispatchEvent(new Event("beatcard:close-menus"));
      for (const card of drag.cards) card.setAttribute("data-lifted", "");
      drag.picture = picture;
      document.documentElement.setAttribute("data-beat-drag", "");
      drag.frame = requestAnimationFrame(edgeScroll);
    };
    const lift = (x: number, y: number) => {
      const held = press!;
      cancelPress();
      const ids = live.current.carry(held.beatId) ?? [];
      // Phone: the menu comes first, also for a beat that cannot be carried.
      const menu = held.touch && live.current.hold?.(held.card, x, y) === true;
      if (!ids.length && !menu) return;
      const carried = new Set(ids);
      const cards = [...scroller.querySelectorAll<HTMLElement>("[data-beat-card-id]")].filter((card) => carried.has(card.dataset.beatCardId!));
      lifted = { pointerId: held.pointerId, touch: held.touch, ids, card: held.card, cards, picture: null, over: null, target: null, x, y, moved: false, frame: null };
      if (!menu) { carryWith(ghostOf(held.card, ids.length)); place(x, y); }
    };
    const end = (dropIt: boolean) => {
      const drag = lifted;
      if (!drag) return;
      lifted = null;
      if (drag.frame !== null) cancelAnimationFrame(drag.frame);
      const dropped = dropIt && drag.target !== null;
      drag.picture?.end(dropped);
      drag.over?.removeAttribute("data-drop-over");
      for (const card of drag.cards) card.removeAttribute("data-lifted");
      document.documentElement.removeAttribute("data-beat-drag");
      // The click this release makes (on the cover, the card, or the place dropped on) is not a click. A finger's click can come late:
      // it is awaited until the next press.
      const awaited = () => window.removeEventListener("click", swallowClick, { capture: true });
      window.addEventListener("click", swallowClick, { capture: true, once: true });
      window.addEventListener("pointerdown", awaited, { capture: true, once: true });
      window.setTimeout(awaited, drag.touch ? TOUCH_CLICK_MS : 0);
      if (dropped) live.current.drop(drag.target!, drag.ids);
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
      if (touch && live.current.hold && Math.min(event.clientX, window.innerWidth - event.clientX) < SIDE_PX) return;
      press = { pointerId: event.pointerId, touch, x: event.clientX, y: event.clientY, card, beatId,
        timer: window.setTimeout(() => { if (press) lift(press.x, press.y); }, HOLD_MS) };
    };
    const move = (event: PointerEvent) => {
      if (lifted && event.pointerId === lifted.pointerId) {
        const far = Math.hypot(event.clientX - lifted.x, event.clientY - lifted.y);
        if (lifted.picture) { if (far > 2) lifted.moved = true; }
        // Its menu is open: a finger that only trembles keeps it; one that moves takes the beat with it (if it can be carried).
        else if (far > MOVE_PX && lifted.ids.length) { lifted.moved = true; carryWith(live.current.picture?.() ?? ghostOf(lifted.card, lifted.ids.length)); }
        else return;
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
