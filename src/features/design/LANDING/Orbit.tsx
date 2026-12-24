import { useEffect, useRef } from "react";

// Sample covers, drawn for this page: no artist, brand or character of anyone else.
const COVERS = Object.values(import.meta.glob<string>("./covers/*.webp", { eager: true, import: "default" }));

// React 18 does not know `fetchPriority`: written as text. The covers wait for what is in front of them.
const LAST = { fetchpriority: "low" };

// The ring's turn outlives the component: the Landing behind the entry object (log in / create account) continues where the Landing left it.
let orbitAngle = 0;

/** The ring of covers. It takes its size from the element it is in. */
export function Orbit({ stopped }: { stopped: boolean }) {
  const stage = useRef<HTMLDivElement>(null);
  const cards = useRef<Array<HTMLImageElement | null>>([]);
  const pausedByUser = useRef(stopped);
  const refresh = useRef<() => void>(() => {});
  useEffect(() => { pausedByUser.current = stopped; refresh.current(); }, [stopped]);

  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let onScreen = true;
    let paused = true;
    let frame = 0;
    let last: number | null = null;
    let pointer: { x: number; y: number } | null = null;
    let initialized = false;
    const positions = COVERS.map(() => ({ x: 0, y: 0 }));

    const paint = (time: number) => {
      if (last === null) last = time;
      const elapsed = Math.min(time - last, 45);
      last = time;
      if (!paused) orbitAngle += elapsed * 0.000075;
      const w = element.clientWidth;
      const h = element.clientHeight;
      const mobile = w <= 720;
      const size = mobile ? Math.min(105, Math.max(72, w * 0.23)) : Math.min(144, Math.max(104, w * 0.097));
      const rx = Math.min(w * (mobile ? 0.39 : 0.4), mobile ? 242 : 540);
      const ry = Math.min(h * (mobile ? 0.33 : 0.3), 276);
      const cy = h * 0.49;

      cards.current.forEach((card, index) => {
        if (!card) return;
        const theta = index * Math.PI * 2 / COVERS.length + orbitAngle - Math.PI / 2;
        const co = Math.cos(theta);
        const si = Math.sin(theta);
        const depth = (si + 1) / 2;
        const scale = 0.79 + depth * 0.27;
        const tilt = mobile ? -0.065 : -0.15;
        const dx = co * rx;
        const dy = si * ry;
        let x = w / 2 + dx * Math.cos(tilt) - dy * Math.sin(tilt);
        let y = cy + dx * Math.sin(tilt) + dy * Math.cos(tilt);
        // Covers gently repel away from the pointer.
        if (pointer) {
          const deltaX = x - pointer.x;
          const deltaY = y - pointer.y;
          const distance = Math.hypot(deltaX, deltaY);
          const reach = mobile ? 120 : 205;
          if (distance > 0.01 && distance < reach) {
            const force = (1 - distance / reach) ** 2 * (mobile ? 45 : 105);
            x += deltaX / distance * force;
            y += deltaY / distance * force;
          }
        }
        const position = positions[index];
        const follow = initialized && !paused ? 0.19 : 1;
        position.x += (x - position.x) * follow;
        position.y += (y - position.y) * follow;
        card.style.width = card.style.height = size + "px";
        card.style.transform = `translate3d(${position.x - size / 2}px,${position.y - size / 2}px,0) rotateY(${-co * (mobile ? 12 : 18)}deg) rotateZ(${-co * 4}deg) scale(${scale})`;
        card.style.zIndex = String(Math.floor(depth * 15) + 1);
        card.style.filter = `brightness(${0.62 + depth * 0.38})`;
      });
      initialized = true;
      if (!paused) frame = requestAnimationFrame(paint);
    };
    const update = () => {
      cancelAnimationFrame(frame);
      paused = reduced.matches || pausedByUser.current || document.hidden || !onScreen;
      last = null;
      frame = requestAnimationFrame(paint);
    };
    refresh.current = update;

    const onPointerMove = (event: PointerEvent) => {
      if (paused || event.pointerType === "touch") return;
      const bounds = element.getBoundingClientRect();
      pointer = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
    };
    const onPointerLeave = () => { pointer = null; };
    // The device in front of the ring takes the pointer: listen on what holds both.
    const area = element.parentElement ?? element;
    area.addEventListener("pointermove", onPointerMove, { passive: true });
    area.addEventListener("pointerleave", onPointerLeave, { passive: true });
    document.addEventListener("visibilitychange", update);
    reduced.addEventListener("change", update);
    const resize = new ResizeObserver(() => { if (paused) update(); });
    resize.observe(element);
    // Out of sight, it stops spending battery.
    const sight = typeof IntersectionObserver === "function" ? new IntersectionObserver(([entry]) => { onScreen = entry.isIntersecting; update(); }) : null;
    sight?.observe(element);
    update();
    return () => {
      cancelAnimationFrame(frame);
      reduced.removeEventListener("change", update);
      document.removeEventListener("visibilitychange", update);
      resize.disconnect();
      sight?.disconnect();
      area.removeEventListener("pointermove", onPointerMove);
      area.removeEventListener("pointerleave", onPointerLeave);
      refresh.current = () => {};
    };
  }, []);

  return (
    <div ref={stage} className="lab-landing-orbit" aria-hidden="true">
      {COVERS.map((src, index) => <img key={src} ref={node => { cards.current[index] = node; }} className="lab-landing-cover" src={src} alt="" draggable={false} decoding="async" {...LAST} />)}
    </div>
  );
}
