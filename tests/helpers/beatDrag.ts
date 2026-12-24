// A hold-and-drag on the Gallery as a pointer does it (useBeatDrag), for jsdom: no layout, so the place under the pointer is given.
import { act } from "react";
import { vi } from "vitest";

const fire = (node: EventTarget, type: string, x: number, y: number, pointerType: string) =>
  act(() => { node.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }), { pointerType, isPrimary: true, pointerId: 1 })); });

/** Press `from`, move as `pointerType` would (a mouse moves at once; touch holds first) and let go over `onto` (null: over nothing). */
export function dragBeat(from: Element, onto: Element | null, { pointerType = "mouse" }: { pointerType?: "mouse" | "touch" } = {}) {
  const under = vi.fn(() => onto);
  const previous = document.elementFromPoint;
  document.elementFromPoint = under as unknown as typeof document.elementFromPoint;
  try {
    fire(from, "pointerdown", 10, 10, pointerType);
    if (pointerType === "touch") act(() => { vi.advanceTimersByTime(400); });
    fire(window, "pointermove", 60, 60, pointerType);
    const lifted = document.querySelector(".bg-beat-ghost") !== null;
    const marked = onto ? onto.closest("[data-pack], [data-folder-card], [data-beat-card-id]")?.hasAttribute("data-drop-over") ?? false : false;
    fire(window, "pointerup", 60, 60, pointerType);
    // The click that ends the drag.
    act(() => { (from as HTMLElement).click(); });
    return { lifted, marked };
  } finally {
    document.elementFromPoint = previous;
  }
}
