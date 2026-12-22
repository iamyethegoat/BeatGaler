// Ola 8: a row that slides sideways (the editor's tabs, «Yours» and «Unlock»), its edges fading where there is more — the uploader's row
// (publisher-v3 .pv3-flow-row). It moves smoothly (owner, 19-dic: the «Unlock» row jumped): a mouse wheel turned the row by a whole notch
// at once, and a drag stopped dead on release. Now the wheel eases toward where it points (notches add up while it moves), a drag keeps a
// little of its speed and glides to a stop, and a trackpad's own sideways scroll is left to the browser, which already does it smoothly.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

const EASE = 0.2; // share of the way left covered each frame (wheel)
const FRICTION = 0.92; // speed kept each frame after a drag (glide)
const LINE_PX = 16; // a wheel that counts in lines

const reducedMotion = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The motion of one row: `wheelTo` eases toward a target, `glide` decays a speed. Pure over the element, so it is easy to test. */
export function createRowMotion(el: HTMLElement, frame: (fn: () => void) => number = requestAnimationFrame, cancel: (id: number) => void = cancelAnimationFrame) {
  let target = el.scrollLeft;
  let speed = 0;
  let id = 0;
  let mode: "idle" | "wheel" | "glide" = "idle";
  const max = () => Math.max(0, el.scrollWidth - el.clientWidth);
  const clamp = (x: number) => Math.min(max(), Math.max(0, x));
  const stop = () => { if (id) cancel(id); id = 0; mode = "idle"; speed = 0; };
  const step = () => {
    id = 0;
    if (mode === "wheel") {
      const left = target - el.scrollLeft;
      if (Math.abs(left) < 0.5) { el.scrollLeft = target; mode = "idle"; return; }
      el.scrollLeft += left * EASE;
    } else if (mode === "glide") {
      speed *= FRICTION;
      const before = el.scrollLeft;
      el.scrollLeft = clamp(before + speed);
      if (Math.abs(speed) < 0.3 || el.scrollLeft === before) { mode = "idle"; speed = 0; return; }
    } else return;
    id = frame(step);
  };
  const run = () => { if (!id) id = frame(step); };
  return {
    /** A wheel turn of `delta` px: adds to where the row is already going. */
    wheel(delta: number) {
      if (mode !== "wheel") target = el.scrollLeft;
      target = clamp(target + delta);
      if (reducedMotion()) { stop(); el.scrollLeft = target; return; }
      mode = "wheel"; run();
    },
    /** A drag let go at `velocity` px per frame (positive: content moves left). */
    glide(velocity: number) {
      if (reducedMotion() || Math.abs(velocity) < 1) return;
      mode = "glide"; speed = velocity; run();
    },
    stop,
  };
}

export function SlideRow({ label, children, rowKey, className }: { label: string; children: ReactNode; rowKey?: string; className?: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [fade, setFade] = useState({ left: false, right: false });
  const measure = () => {
    const el = host.current;
    if (!el) return;
    const left = el.scrollLeft > 1, right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setFade((now) => (now.left === left && now.right === right ? now : { left, right }));
  };
  const motion = useRef<ReturnType<typeof createRowMotion> | null>(null);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    measure();
    const move = createRowMotion(el);
    motion.current = move;
    // A vertical wheel turns the row (and not the page) while the row has more to show; a sideways one is the browser's.
    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || el.scrollWidth <= el.clientWidth) return;
      event.preventDefault();
      move.wheel(event.deltaY * (event.deltaMode === 1 ? LINE_PX : event.deltaMode === 2 ? el.clientWidth : 1));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(el);
    return () => { el.removeEventListener("wheel", onWheel); observer?.disconnect(); move.stop(); motion.current = null; };
  }, [rowKey]);
  // A mouse drag, with the speed of its last moves kept for the glide.
  const drag = useRef<{ x: number; left: number; moved: boolean; lastX: number; lastT: number; v: number } | null>(null);
  return (
    <div ref={host} className={className ? `bgl-row ${className}` : "bgl-row"} role="group" aria-label={label} data-fade-left={fade.left || undefined} data-fade-right={fade.right || undefined} key={rowKey}
      onScroll={measure}
      onPointerDown={(event) => {
        if (event.pointerType !== "mouse" || !host.current) return;
        motion.current?.stop();
        drag.current = { x: event.clientX, left: host.current.scrollLeft, moved: false, lastX: event.clientX, lastT: event.timeStamp, v: 0 };
      }}
      onPointerMove={(event) => {
        const d = drag.current; const el = host.current;
        if (!d || !el || !(event.buttons & 1)) return;
        if (Math.abs(event.clientX - d.x) > 4) d.moved = true;
        const dt = Math.max(1, event.timeStamp - d.lastT);
        d.v = 0.7 * d.v + 0.3 * ((d.lastX - event.clientX) / dt) * 16.7; // px per frame
        d.lastX = event.clientX; d.lastT = event.timeStamp;
        el.scrollLeft = d.left - (event.clientX - d.x);
      }}
      onPointerUp={(event) => {
        const d = drag.current;
        if (d?.moved && event.timeStamp - d.lastT < 80) motion.current?.glide(d.v);
        window.setTimeout(() => { drag.current = null; }, 0);
      }}
      onClickCapture={(event) => { if (drag.current?.moved) { event.stopPropagation(); event.preventDefault(); } }}>
      {children}
    </div>
  );
}
