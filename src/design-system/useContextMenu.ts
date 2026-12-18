import "./hold-menu.css";
import { useEffect, useRef } from "react";
import type { MouseEvent, PointerEvent } from "react";

/** One gesture per list. Android may fire contextmenu before or after the timer. */
export function useContextMenu() {
  const press = useRef<{ target: HTMLElement; x: number; y: number; timer: number } | null>(null);
  const handled = useRef<HTMLElement | null>(null);
  const cancel = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  };
  useEffect(() => cancel, []);

  return (open?: (x: number, y: number) => void) => {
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
          open(x, y);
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
        if (handled.current === event.currentTarget) return;
        if (press.current) handled.current = event.currentTarget;
        cancel();
        open(event.clientX, event.clientY);
      },
      onClickCapture(event: MouseEvent<HTMLElement>) {
        if (handled.current !== event.currentTarget) return;
        handled.current = null;
        event.preventDefault();
        event.stopPropagation();
      },
      onKeyDownCapture() { handled.current = null; },
    };
  };
}
