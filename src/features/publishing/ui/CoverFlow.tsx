// The covers of the chosen beats in one row: the ones near the pointer grow, and the wheel moves the row half a cover at a time.
import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";
import { reducedMotion } from "../../../lib/reducedMotion";
import { facts, type PublisherViewBeat } from "./publisherParts";

export function CoverFlow({ beats, ids, choose }: { beats: readonly PublisherViewBeat[]; ids: number[]; choose: (i: number) => void }) {
  const row = useRef<HTMLDivElement>(null);
  const slots = useRef(new Map<number, HTMLButtonElement>());
  const pos = useRef<{ x: number; y: number } | null>(null);
  const requestPaint = useRef<() => void>(() => {});
  useEffect(() => {
    const found = row.current;
    if (!found) return;
    const el: HTMLDivElement = found;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    type Slot = { node: HTMLButtonElement; img: HTMLElement; left: number; top: number; width: number };
    let geometry: Slot[] = [];
    let painted = new Map<HTMLButtonElement, { img: HTMLElement; transform: string; z: string }>();
    let frame = 0, settleTimer = 0, lastFrame = 0, lastWheel = 0, delta = 0, unit = 0, pitch = 0, max = 0;
    let target = el.scrollLeft, position = el.scrollLeft, driving = false;
    let edgeLeft = false, edgeRight = false;
    const updateEdges = (x: number) => {
      const left = x > 2, right = x < max - 2;
      if (left !== edgeLeft) { edgeLeft = left; el.dataset.fadeLeft = String(left); }
      if (right !== edgeRight) { edgeRight = right; el.dataset.fadeRight = String(right); }
    };
    const paint = (bounds: DOMRect, x: number) => {
      const pointer = pos.current;
      const next = new Map<HTMLButtonElement, { img: HTMLElement; transform: string; z: string }>();
      if (pointer && !reduced.matches) {
        for (const { node, img, left, top, width } of geometry) {
          const screenLeft = bounds.left + left - x, screenRight = screenLeft + width;
          if (screenRight <= bounds.left || screenLeft >= bounds.right) continue;
          const dx = screenLeft + width / 2 - pointer.x, dy = bounds.top + top + width / 2 - pointer.y;
          const raw = Math.exp(-Math.pow(Math.hypot(dx, dy * .8) / (width * .94), 2));
          const room = Math.min(screenLeft - bounds.left, bounds.right - screenRight);
          const weight = raw * Math.max(0, Math.min(1, (room - 5) / (width * .19 + 12)));
          if (weight < .015) continue;
          // Same magnification at rest and during scroll; cached slots avoid per-cover layout reads.
          const aside = (Math.max(-12, Math.min(12, dx * .15)) * weight).toFixed(2), up = (-12 * weight).toFixed(2);
          const turn = (Math.max(-3, Math.min(3, dx * .03)) * weight).toFixed(2);
          const transform = `translate3d(${aside}px,${up}px,0) scale(${(1 + .25 * weight).toFixed(4)}) rotate(${turn}deg)`;
          const z = String(Math.round(weight * 100));
          const old = painted.get(node);
          if (old?.transform !== transform) img.style.transform = transform;
          if (old?.z !== z) node.style.zIndex = z;
          next.set(node, { img, transform, z });
        }
      }
      for (const [node, old] of painted) { if (!next.has(node)) { old.img.style.transform = ""; node.style.zIndex = ""; } }
      painted = next;
    };
    const queue = () => { if (!frame) frame = requestAnimationFrame(tick); };
    const moving = () => {
      window.clearTimeout(settleTimer);
      el.dataset.scrolling = "true";
    };
    const finish = () => {
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        if (driving) return;
        delete el.dataset.scrolling;
        queue();
      }, 100);
    };
    function tick(now: number) {
      frame = 0;
      // Read the strip once before writes; cover positions are derived from cached local geometry.
      const bounds = el.getBoundingClientRect();
      if (driving) {
        const dt = lastFrame ? Math.min(40, now - lastFrame) : 16.7;
        lastFrame = now;
        const distance = target - position;
        const alpha = 1 - Math.exp(-dt / 48);
        position += distance * alpha;
        if (Math.abs(distance) < .65) {
          position = target;
          driving = false;
          lastFrame = 0;
        }
        el.scrollLeft = position;
      } else { position = el.scrollLeft; }
      updateEdges(position);
      paint(bounds, position);
      if (driving) queue(); else if (el.dataset.scrolling === "true") finish();
    }
    const measure = () => {
      const bounds = el.getBoundingClientRect(), x = el.scrollLeft;
      geometry = [...slots.current.values()].map(node => {
        const r = node.getBoundingClientRect();
        return {
          node, img: node.firstElementChild as HTMLElement, left: r.left - bounds.left + x, top: r.top - bounds.top, width: r.width
        };
      });
      const first = geometry[0];
      pitch = first ? first.width + parseFloat(getComputedStyle(el).columnGap || "0") : 0;
      max = Math.max(0, el.scrollWidth - el.clientWidth);
      target = Math.max(0, Math.min(max, driving ? target : x));
      position = x;
      updateEdges(x);
      queue();
    };
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY) || max < 2 || pitch <= 0) return;
      const amount = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientWidth : 1);
      if (!amount) return;
      const now = performance.now(), direction = Math.sign(amount), half = pitch / 2;
      if (!driving && ((direction < 0 && el.scrollLeft <= 1) || (direction > 0 && el.scrollLeft >= max - 1))) return;
      e.preventDefault();
      if (now - lastWheel > 240) { delta = 0; unit = Math.max(24, Math.min(120, Math.abs(amount))); }
      else if (delta && Math.sign(delta) !== direction) delta = 0;
      lastWheel = now;
      delta += amount;
      const steps = Math.trunc(delta / unit);
      if (!steps) return;
      delta -= steps * unit;
      if (!driving) {
        position = el.scrollLeft;
        target = Math.round(position / half) * half;
      }
      target = Math.max(0, Math.min(max, target + steps * half));
      moving();
      if (reduced.matches) {
        el.scrollLeft = target;
        position = target;
        driving = false;
        queue();
        return;
      }
      if (!driving) { lastFrame = 0; driving = true; }
      queue();
    };
    const nativeScroll = () => {
      if (!driving) {
        position = el.scrollLeft;
        target = position;
        moving();
        queue();
      }
    };
    const interrupt = () => {
      if (driving) {
        driving = false;
        lastFrame = 0;
        position = el.scrollLeft;
        target = position;
        queue();
      }
    };
    requestPaint.current = queue;
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(el);
    el.addEventListener("wheel", wheel, { passive: false });
    el.addEventListener("scroll", nativeScroll, { passive: true });
    el.addEventListener("touchstart", interrupt, { passive: true });
    return () => {
      requestPaint.current = () => {};
      resize.disconnect();
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("scroll", nativeScroll);
      el.removeEventListener("touchstart", interrupt);
      cancelAnimationFrame(frame);
      window.clearTimeout(settleTimer);
      for (const [node, old] of painted) { old.img.style.transform = ""; node.style.zIndex = ""; }
      delete el.dataset.scrolling;
      delete el.dataset.fadeLeft;
      delete el.dataset.fadeRight;
    };
  }, [ids]);
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "mouse" || reducedMotion()) return;
    pos.current = { x: e.clientX, y: e.clientY };
    requestPaint.current();
  };
  const leave = () => { pos.current = null; requestPaint.current(); };
  return <div className="pv3-flow">
    <div className="pv3-flow-row" ref={row} data-short={ids.length <= 5} onPointerMove={move} onPointerLeave={leave}
      onPointerCancel={leave} aria-label="Scroll selected beats">
      {ids.map(i => <button key={i} className="pv3-cover-slot" type="button" aria-label={"Open Visual for " + beats[i].title}
        onClick={() => choose(i)} ref={el => { if (el) slots.current.set(i, el); else slots.current.delete(i); }}>
        <img src={beats[i].cover} alt="" draggable={false} />
        <span className="pv3-flow-info"><strong>{beats[i].title}</strong><small>{facts(beats[i])}</small></span>
      </button>)}
    </div>
  </div>;
}
