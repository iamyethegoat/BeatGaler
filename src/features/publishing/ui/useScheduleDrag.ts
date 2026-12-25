// The list of beats while it is being ordered (the Publish step): a row is grabbed, follows the pointer and lands in its new place, the rest
// glide, and the dates each beat would take are shown before letting go. It also keeps the active row in view.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { chronological, dayAfter } from "../publishPlan";
import { SCHEDULE_STEP } from "./publisherParts";
import type { PublishPlan } from "./usePublishPlan";

interface Drag { id: number; from: number; to: number }
interface Press {
  id: number; pointerId: number; startY: number; x: number; y: number; grab: number; mouse: boolean; live: boolean;
  timer: number; frame: number; el: HTMLElement; off: () => void;
}

export function useScheduleDrag({ plan, step, onGrab }: {
  plan: PublishPlan; step: number; /** A beat started to be dragged: it becomes the active one. */ onGrab: (id: number) => void;
}) {
  const { ids, setIds, jobs, setJobs, active, interval } = plan;
  const listRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const press = useRef<Press | null>(null);
  const swallowClick = useRef(false);
  const rowTops = useRef(new Map<number, number>());
  // What the list and calendar show: the committed schedule, or the result of the drag in progress.
  const view = useMemo(() => {
    if (!drag || drag.to === drag.from) return { ids, jobs };
    const order = ids.filter(x => x !== drag.id);
    order.splice(drag.to, 0, drag.id);
    if (interval !== null) {
      // Interval: the order is the schedule. Keep the first date and time, redistribute everything.
      const first = jobs[ids[0]];
      return {
        ids: order,
        jobs: jobs.map((j, i) => {
          const k = order.indexOf(i);
          return k < 0 ? j : { ...j, date: dayAfter(first.date, k * interval), time: first.time };
        })
      };
    }
    // Custom: only the dragged beat changes; it takes the date of the beat it is dropped on.
    const date = jobs[ids[drag.to]].date;
    const js = jobs.map((j, i) => i === drag.id ? { ...j, date } : j);
    return { ids: chronological(order, js), jobs: js };
  }, [drag, ids, jobs, interval]);
  const viewRef = useRef(view);
  viewRef.current = view;
  const orderKey = view.ids.join(",");
  const settleRow = (el: HTMLElement) => {
    // The released row eases from wherever the pointer left it into its slot.
    if (!el.style.transform) return;
    el.style.transition = "transform 220ms cubic-bezier(.2,.7,.2,1),box-shadow 220ms ease,background-color 120ms ease";
    el.getBoundingClientRect();
    el.style.transform = "";
    el.addEventListener("transitionend", () => { el.style.transition = ""; }, { once: true });
  };
  const stopPress = () => {
    const p = press.current;
    if (!p) return;
    window.clearTimeout(p.timer);
    cancelAnimationFrame(p.frame);
    p.off();
    press.current = null;
  };
  // The dragged row follows the pointer continuously; its slot in the list is only where it will land.
  const placeDragged = () => {
    const p = press.current, root = listRef.current;
    if (!p || !p.live || !root) return null;
    const box = root.getBoundingClientRect(), height = p.el.offsetHeight;
    const natural = box.top + p.el.offsetTop - root.scrollTop;
    const top = Math.max(box.top + 1, Math.min(box.bottom - height - 1, p.y - p.grab));
    p.el.style.transform = "translateY(" + (top - natural).toFixed(1) + "px) scale(1.015)";
    return { box, root, centre: top + height / 2 };
  };
  const aimDrag = () => {
    const p = press.current, at = placeDragged();
    if (!p || !at) return;
    const first = at.root.querySelector<HTMLElement>("[data-beat]");
    if (!first) return;
    const pitch = first.offsetHeight + parseFloat(getComputedStyle(first).marginBottom || "0");
    const to = Math.max(0, Math.min(ids.length - 1, Math.floor((at.centre - at.box.top + at.root.scrollTop) / pitch)));
    setDrag(prev => prev && prev.to !== to ? { ...prev, to } : prev);
  };
  const endDrag = (commit: boolean) => {
    const p = press.current;
    if (!p) return;
    const live = p.live, el = p.el;
    stopPress();
    if (!live) return;
    swallowClick.current = true;
    window.setTimeout(() => { swallowClick.current = false; }, 0);
    const result = viewRef.current;
    if (commit && result.ids !== ids) { setIds(result.ids); setJobs(result.jobs); }
    setDrag(null);
    settleRow(el);
  };
  const beginDrag = () => {
    const p = press.current;
    if (!p || p.live) return;
    p.live = true;
    window.clearTimeout(p.timer);
    p.grab = p.startY - p.el.getBoundingClientRect().top;
    // Dragging a beat selects it: its date, time and visibility are the ones on screen.
    onGrab(p.id);
    const from = ids.indexOf(p.id);
    setDrag({ id: p.id, from, to: from });
    const edge = () => {
      const q = press.current, root = listRef.current;
      if (!q || !q.live || !root) return;
      const box = root.getBoundingClientRect(), zone = 44;
      const push = q.y < box.top + zone ? -(box.top + zone - q.y) : q.y > box.bottom - zone ? q.y - (box.bottom - zone) : 0;
      if (push) {
        root.scrollTop += Math.max(-14, Math.min(14, push * .3));
        aimDrag();
      }
      q.frame = requestAnimationFrame(edge);
    };
    p.frame = requestAnimationFrame(edge);
  };
  const rowDown = (e: ReactPointerEvent<HTMLButtonElement>, id: number) => {
    if (step !== SCHEDULE_STEP || e.button !== 0 || ids.length < 2) return;
    stopPress();
    const mouse = e.pointerType === "mouse", pointerId = e.pointerId;
    // Window-level tracking: React moves the row in the DOM while previewing, which would drop element pointer capture.
    const move = (ev: PointerEvent) => {
      const p = press.current;
      if (!p || ev.pointerId !== pointerId) return;
      p.x = ev.clientX;
      p.y = ev.clientY;
      if (!p.live) {
        // A mouse may start dragging by moving; touch must hold first so the list can still scroll.
        if (Math.abs(ev.clientY - p.startY) > 6) { if (p.mouse) beginDrag(); else stopPress(); }
        return;
      }
      // Leaving the list, or a button released where we could not see it, counts as dropping.
      const zone = listRef.current?.parentElement?.getBoundingClientRect();
      if ((p.mouse && ev.buttons === 0)
        || (zone && (p.x < zone.left - 28 || p.x > zone.right + 28 || p.y < zone.top - 28 || p.y > zone.bottom + 28))) {
        endDrag(true);
        return;
      }
      aimDrag();
    };
    const up = (ev: PointerEvent) => { if (ev.pointerId === pointerId) endDrag(true); };
    const cancel = (ev: PointerEvent) => { if (ev.pointerId === pointerId) endDrag(false); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    const off = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
    };
    press.current = {
      id, pointerId, startY: e.clientY, x: e.clientX, y: e.clientY, grab: 0, mouse, live: false,
      timer: window.setTimeout(beginDrag, mouse ? 320 : 260), frame: 0, el: e.currentTarget, off
    };
  };
  useEffect(() => {
    if (!drag) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); endDrag(false); } };
    const touch = (e: TouchEvent) => { e.preventDefault(); };
    const drop = () => endDrag(true);
    document.addEventListener("keydown", key, true);
    document.addEventListener("touchmove", touch, { passive: false });
    window.addEventListener("blur", drop);
    document.documentElement.addEventListener("mouseleave", drop);
    return () => {
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("touchmove", touch);
      window.removeEventListener("blur", drop);
      document.documentElement.removeEventListener("mouseleave", drop);
    };
  });
  useEffect(() => () => stopPress(), []);
  // The list's scrollbar shows more while the list moves.
  useEffect(() => {
    const root = listRef.current;
    if (!root) return;
    let timer = 0;
    const moved = () => {
      root.dataset.scrolling = "true";
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { delete root.dataset.scrolling; }, 700);
    };
    root.addEventListener("scroll", moved, { passive: true });
    return () => {
      root.removeEventListener("scroll", moved);
      window.clearTimeout(timer);
    };
  }, [step === 0]);
  useEffect(() => { if (step !== SCHEDULE_STEP) endDrag(false); }, [step]);
  // Rows glide to their new slot whenever the order changes (drag preview, drop, or a date edit).
  useLayoutEffect(() => {
    const root = listRef.current;
    if (!root) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const next = new Map<number, number>();
    root.querySelectorAll<HTMLElement>("[data-beat]").forEach(el => {
      const id = Number(el.dataset.beat), top = el.offsetTop, prev = rowTops.current.get(id);
      next.set(id, top);
      if (id === drag?.id) { placeDragged(); return; }
      if (still || prev === undefined || prev === top) return;
      el.style.transition = "none";
      el.style.transform = "translateY(" + (prev - top) + "px)";
      el.getBoundingClientRect();
      requestAnimationFrame(() => {
        el.style.transition = "transform 200ms cubic-bezier(.2,.7,.2,1)";
        el.style.transform = "";
        el.addEventListener("transitionend", () => { el.style.transition = ""; }, { once: true });
      });
    });
    rowTops.current = next;
  }, [orderKey, step]);
  useEffect(() => {
    if (drag) return;
    const root = listRef.current;
    const row = root?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!root || !row) return;
    const top = row.offsetTop, bottom = top + row.offsetHeight;
    const target = top < root.scrollTop ? top : bottom > root.scrollTop + root.clientHeight ? bottom - root.clientHeight : null;
    if (target !== null) root.scrollTo({
      top: target, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth"
    });
  }, [active, step, orderKey, drag === null]);
  return {
    listRef, drag, rowDown,
    /** The schedule on show: the plan's, or the one the drag in progress would leave. */ view,
    /** The click that follows a drop is not a click on the row. */ dropped: () => swallowClick.current,
    pressing: () => press.current !== null,
  };
}
export type ScheduleDrag = ReturnType<typeof useScheduleDrag>;
