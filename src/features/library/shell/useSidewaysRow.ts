// A row that scrolls sideways without a scrollbar (the header's tags): the wheel moves it and it knows at which side there is more, for its fade.
import { useCallback, useEffect, useState, type RefObject } from "react";

/** `content` is what may grow inside `scroller`; `key` changes when what it holds does. */
export function useSidewaysRow(scroller: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>, key: string): { left: boolean; right: boolean } {
  const [edges, setEdges] = useState({ left: false, right: false });
  const updateEdges = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setEdges(current => current.left === left && current.right === right ? current : { left, right });
  }, [scroller]);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const wheel = (event: WheelEvent) => {
      // Always consume wheel input, even at both ends of the horizontal track.
      event.preventDefault();
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientWidth : 1;
      const delta = (Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY) * scale;
      el.scrollLeft = Math.max(0, Math.min(el.scrollWidth - el.clientWidth, el.scrollLeft + delta));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    el.addEventListener("scroll", updateEdges, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateEdges);
    observer?.observe(el);
    if (content.current) observer?.observe(content.current);
    updateEdges();
    return () => {
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("scroll", updateEdges);
      observer?.disconnect();
    };
  }, [scroller, content, updateEdges, key]);
  return edges;
}
