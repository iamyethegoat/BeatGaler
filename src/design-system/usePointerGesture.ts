// One reader for taps, drags and long presses under a finger (phone). The page keeps scrolling under the finger unless the
// gesture asks for the lock; Safari's «back» keeps the screen's edges where a gesture guards them.
import { useEffect, useRef, type RefObject } from "react";
import { HOLD_MS, SLOP_PX } from "./gestures";

interface Gesture {
  /** The long press arrived before the finger moved. */ held: boolean;
  /** The finger went further than the slop: it is a drag, not a tap. */ moved: boolean;
  /** Set by a handler: the page does not scroll under the finger while this gesture lasts. */ lock: boolean;
}
export interface GestureHandlers {
  /** The finger went down; return false to leave this press alone. */
  start?(event: PointerEvent, gesture: Gesture): boolean | void;
  move?(dx: number, dy: number, event: PointerEvent, gesture: Gesture): void;
  /** The finger lifted after moving. Speeds in px/ms: zero when it stopped before lifting. A cancelled gesture ends at 0, 0. */
  end?(dx: number, dy: number, vx: number, vy: number, event: PointerEvent, gesture: Gesture): void;
  /** The finger lifted without moving; `event` is where it went down. */
  tap?(event: PointerEvent, gesture: Gesture): void;
  /** `holdMs` passed without moving; return false to refuse the hold. */
  hold?(event: PointerEvent, gesture: Gesture): boolean | void;
  holdMs?: number;
  /** Ignore a press that starts next to the screen's side edges (sideways gestures: those belong to the browser). */
  edgeGuard?: boolean;
}

/** A press this close to the screen's sides is the browser's «back». */
export const SIDE_PX = 24;
const STOPPED_MS = 90;

/** Reads gestures on `ref`'s element; `null` handlers turn it off. */
export function usePointerGesture(ref: RefObject<HTMLElement | null>, handlers: GestureHandlers | null): void {
  const latest = useRef(handlers);
  latest.current = handlers;
  const on = handlers !== null;
  useEffect(() => {
    const el = ref.current;
    if (!on || !el) return;
    let active: Gesture | null = null;
    let stop = () => {};
    const down = (e: PointerEvent) => {
      const h = latest.current;
      if (!h || active || e.button) return;
      if (h.edgeGuard && (e.clientX < SIDE_PX || e.clientX > window.innerWidth - SIDE_PX)) return;
      const g: Gesture = { held: false, moved: false, lock: false };
      if (h.start?.(e, g) === false) return;
      active = g;
      const x0 = e.clientX, y0 = e.clientY;
      let lx = x0, ly = y0, lt = e.timeStamp, vx = 0, vy = 0;
      const timer = h.hold ? window.setTimeout(() => { if (latest.current?.hold?.(e, g) !== false) g.held = true; }, h.holdMs ?? HOLD_MS) : 0;
      const move = (ev: PointerEvent) => {
        if (ev.pointerId !== e.pointerId) return;
        const dx = ev.clientX - x0, dy = ev.clientY - y0;
        if (!g.moved && Math.hypot(dx, dy) < SLOP_PX) return;
        g.moved = true;
        if (!g.held) window.clearTimeout(timer);
        const dt = Math.max(1, ev.timeStamp - lt);
        vx = (ev.clientX - lx) / dt; vy = (ev.clientY - ly) / dt; lx = ev.clientX; ly = ev.clientY; lt = ev.timeStamp;
        latest.current?.move?.(dx, dy, ev, g);
      };
      const up = (ev: PointerEvent) => {
        if (ev.pointerId !== e.pointerId) return;
        stop();
        const now = latest.current;
        if (ev.type === "pointercancel") { if (g.moved) now?.end?.(0, 0, 0, 0, ev, g); return; }
        if (ev.timeStamp - lt > STOPPED_MS) vx = vy = 0;
        if (g.moved) now?.end?.(ev.clientX - x0, ev.clientY - y0, vx, vy, ev, g);
        else now?.tap?.(e, g);
      };
      stop = () => {
        window.clearTimeout(timer); active = null; stop = () => {};
        window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", up);
      };
      window.addEventListener("pointermove", move); window.addEventListener("pointerup", up); window.addEventListener("pointercancel", up);
    };
    // Scrolling starts with the first touchmove: refusing it is what keeps the page still (and the gesture alive) on iOS.
    const touch = (e: TouchEvent) => { if (active?.lock && e.cancelable) e.preventDefault(); };
    el.addEventListener("pointerdown", down);
    el.addEventListener("touchmove", touch, { passive: false });
    return () => { stop(); el.removeEventListener("pointerdown", down); el.removeEventListener("touchmove", touch); };
  }, [ref, on]);
}
