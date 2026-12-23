// @vitest-environment jsdom
// F1: the one reader of a finger — tap or drag, the speed of a fling, the long press, the screen's edges and the scroll lock.
import { useRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { usePointerGesture, type GestureHandlers } from "../../src/design-system/usePointerGesture";
import { finger, mount } from "./phoneMedia";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function Pad({ handlers }: { handlers: GestureHandlers | null }) {
  const ref = useRef<HTMLDivElement>(null);
  usePointerGesture(ref, handlers);
  return <div ref={ref} data-pad />;
}
function pad(extra: Partial<GestureHandlers> = {}) {
  const handlers = { move: vi.fn(), end: vi.fn(), tap: vi.fn(), ...extra };
  const view = mount(<Pad handlers={handlers} />);
  return { ...handlers, ...view, el: view.host.querySelector<HTMLElement>("[data-pad]")! };
}

it("un toque que apenas se mueve es un toque; pasada la holgura es un arrastre", () => {
  const { el, tap, move, end } = pad();
  finger("pointerdown", el, 100, 100); finger("pointermove", window, 105, 103); finger("pointerup", window, 105, 103);
  expect(tap).toHaveBeenCalledTimes(1);
  expect(move).not.toHaveBeenCalled();
  expect(end).not.toHaveBeenCalled();

  finger("pointerdown", el, 100, 100); finger("pointermove", window, 130, 100, 50); finger("pointerup", window, 160, 110, 60);
  expect(tap).toHaveBeenCalledTimes(1);
  expect(move.mock.calls[0].slice(0, 2)).toEqual([30, 0]);
  expect(end.mock.calls[0].slice(0, 2)).toEqual([60, 10]);
});

it("un lanzamiento lleva su velocidad; si el dedo se detuvo antes de soltar, no hay lanzamiento", () => {
  const { el, end } = pad();
  finger("pointerdown", el, 100, 100, 0); finger("pointermove", window, 100, 140, 20); finger("pointerup", window, 100, 140, 30);
  expect(end.mock.calls[0].slice(2, 4)).toEqual([0, 2]); // 40 px in 20 ms

  finger("pointerdown", el, 100, 100, 1000); finger("pointermove", window, 100, 140, 1020); finger("pointerup", window, 100, 140, 1200);
  expect(end.mock.calls[1].slice(2, 4)).toEqual([0, 0]);
});

it("con guarda de borde no empieza junto a los lados de la pantalla (el «atrás» del navegador)", () => {
  const { el, tap, move } = pad({ edgeGuard: true });
  for (const x of [10, window.innerWidth - 10]) { finger("pointerdown", el, x, 100); finger("pointermove", window, x + 60, 100); finger("pointerup", window, x + 60, 100); }
  expect(tap).not.toHaveBeenCalled();
  expect(move).not.toHaveBeenCalled();
  finger("pointerdown", el, 40, 100); finger("pointerup", window, 40, 100);
  expect(tap).toHaveBeenCalledTimes(1);
});

it("mantener sin moverse avisa; moverse antes lo cancela", () => {
  vi.useFakeTimers();
  const hold = vi.fn();
  const { el } = pad({ hold, holdMs: 300 });
  finger("pointerdown", el, 100, 100); vi.advanceTimersByTime(300); finger("pointerup", window, 100, 100);
  expect(hold).toHaveBeenCalledTimes(1);
  finger("pointerdown", el, 100, 100); finger("pointermove", window, 100, 140); vi.advanceTimersByTime(300); finger("pointerup", window, 100, 140);
  expect(hold).toHaveBeenCalledTimes(1);
});

it("un gesto cancelado por el sistema termina en su sitio, y `start` puede rechazar la pulsación", () => {
  const { el, end, tap } = pad({ start: (event) => event.clientY < 200 });
  finger("pointerdown", el, 100, 100); finger("pointermove", window, 100, 160); finger("pointercancel", window, 100, 160);
  expect(end.mock.calls[0].slice(0, 4)).toEqual([0, 0, 0, 0]);
  finger("pointerdown", el, 100, 300); finger("pointerup", window, 100, 300);
  expect(tap).not.toHaveBeenCalled();
});

it("la página solo deja de desplazarse bajo el dedo cuando el gesto lo pide", () => {
  const scrolls = (el: HTMLElement) => el.dispatchEvent(new Event("touchmove", { bubbles: true, cancelable: true }));
  const free = pad();
  finger("pointerdown", free.el, 100, 100);
  expect(scrolls(free.el)).toBe(true);
  finger("pointerup", window, 100, 100);

  const locked = pad({ start: (_event, gesture) => { gesture.lock = true; } });
  expect(scrolls(locked.el)).toBe(true); // no finger down yet
  finger("pointerdown", locked.el, 100, 100);
  expect(scrolls(locked.el)).toBe(false);
  finger("pointerup", window, 100, 100);
  expect(scrolls(locked.el)).toBe(true);
});

it("sin manejadores (escritorio) no lee nada", () => {
  const view = mount(<Pad handlers={null} />);
  const el = view.host.querySelector<HTMLElement>("[data-pad]")!;
  const tap = vi.fn();
  finger("pointerdown", el, 100, 100); finger("pointerup", window, 100, 100);
  view.show(<Pad handlers={{ tap }} />);
  finger("pointerdown", el, 100, 100); finger("pointerup", window, 100, 100);
  expect(tap).toHaveBeenCalledTimes(1);
});
