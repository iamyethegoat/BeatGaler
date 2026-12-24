import "./hold-menu.css";
import { useEffect, useRef } from "react";
import type { KeyboardEvent, MouseEvent, PointerEvent } from "react";

/** One gesture per list. Android may fire contextmenu before or after the timer. From the keyboard, Shift+F10 or the menu key open the
 *  same menu at the element (cards without «···» have no other way); the contextmenu the browser may send after them is the same one. */
export function useContextMenu() {
  const press = useRef<{ target: HTMLElement; x: number; y: number; timer: number } | null>(null);
  const handled = useRef<HTMLElement | null>(null);
  const keyed = useRef(0);
  const cancel = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  };
  useEffect(() => cancel, []);

  return (open?: (x: number, y: number, how: { /** What was pressed. */ from: HTMLElement; keyboard: boolean }) => void) => {
    if (!open) return {};
    return {
      "data-hold-menu": "",
      onPointerDown(event: PointerEvent<HTMLElement>) {
        cancel();
        handled.current = null;
        if (event.pointerType === "mouse" || event.isPrimary === false) return;
        const { currentTarget: target, clientX: x, clientY: y } = event;
        const timer = window.setTimeout(() => {
          press.current = null;
          if (!target.isConnected) return;
          handled.current = target;
          open(x, y, { from: target, keyboard: false });
        }, 550);
        press.current = { target, x, y, timer };
      },
      onPointerMove(event: PointerEvent<HTMLElement>) {
        const start = press.current;
        if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 9) cancel();
      },
      onPointerUp: cancel,
      onPointerCancel: cancel,
      onPointerLeave: cancel,
      onContextMenu(event: MouseEvent<HTMLElement>) {
        event.preventDefault();
        if (Date.now() - keyed.current < 1_000) { keyed.current = 0; return; }
        if (handled.current === event.currentTarget) return;
        if (press.current) handled.current = event.currentTarget;
        cancel();
        open(event.clientX, event.clientY, { from: event.currentTarget, keyboard: false });
      },
      onClickCapture(event: MouseEvent<HTMLElement>) {
        if (handled.current !== event.currentTarget) return;
        handled.current = null;
        event.preventDefault();
        event.stopPropagation();
      },
      onKeyDownCapture() { handled.current = null; },
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
        if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
        event.preventDefault();
        cancel();
        keyed.current = Date.now();
        const box = event.currentTarget.getBoundingClientRect();
        open(box.left, box.bottom, { from: event.currentTarget, keyboard: true });
      },
    };
  };
}
