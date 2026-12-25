import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { reducedMotion } from "../lib/reducedMotion";

const NARROW_MAX = 760;

/** The playbar's two layouts, wide and narrow: which one its dock has room for. When it changes, the seek bar glides from its old place to the
 *  new one (FLIP), and only then: nothing trails behind a window being resized. */
export function usePlaybarLayout(rootRef: RefObject<HTMLElement | null>, seekRef: RefObject<HTMLElement | null>): boolean {
  const [narrow, setNarrow] = useState(typeof window !== "undefined" && window.innerWidth <= NARROW_MAX);
  const measuredWidthRef = useRef<number | null>(null);
  const seekFromRef = useRef<{ left: number; top: number; width: number } | null>(null);
  const seekAnimationRef = useRef<Animation | null>(null);

  useLayoutEffect(() => {
    // The dock itself is measured, not the window.
    const host = rootRef.current?.parentElement;
    const update = () => {
      const width = host?.getBoundingClientRect().width ?? window.innerWidth;
      const before = measuredWidthRef.current;
      if (before !== null && (before <= NARROW_MAX) !== (width <= NARROW_MAX)) {
        // Snapshot the visible bar before the breakpoint reflow, including interruptions.
        const rect = seekRef.current?.getBoundingClientRect();
        seekFromRef.current = rect ? { left: rect.left, top: rect.top, width: rect.width } : null;
        seekAnimationRef.current?.cancel();
        seekAnimationRef.current = null;
      }
      measuredWidthRef.current = width;
      setNarrow(width <= NARROW_MAX); // drawn again only when the layout changes: CSS handles every pixel in between
    };
    update();
    if (host && typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(update);
      observer.observe(host);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  useLayoutEffect(() => {
    const from = seekFromRef.current;
    seekFromRef.current = null;
    const seek = seekRef.current;
    if (!seek || !from || reducedMotion()) return;
    const to = seek.getBoundingClientRect();
    if (!to.width || !from.width) return;
    const dx = from.left - to.left;
    const dy = from.top - to.top;
    const scaleX = from.width / to.width;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(scaleX - 1) < 0.005) return;
    // FLIP: only transform, while the real left/right geometry already matches the canvas.
    seekAnimationRef.current = seek.animate(
      [
        { transform: `translate3d(${dx}px, ${dy}px, 0) scaleX(${scaleX})` },
        { transform: "translate3d(0, 0, 0) scaleX(1)" },
      ],
      { duration: 180, easing: getComputedStyle(seek).getPropertyValue("--playbar-ease").trim() || "ease-out" },
    );
  }, [narrow]);

  useEffect(() => () => seekAnimationRef.current?.cancel(), []);
  return narrow;
}
