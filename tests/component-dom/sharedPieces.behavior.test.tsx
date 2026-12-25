// @vitest-environment jsdom
// The pieces every screen shares: what closes on Escape or a press outside, a list that stays fresh, copying a link and the scroll of a
// list while something is carried near its edge.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { edgeStep } from "../../src/design-system/gestures";
import { useDismiss } from "../../src/design-system/useDismiss";
import { copyLink } from "../../src/lib/copyText";
import { useLiveRead } from "../../src/lib/useLiveRead";
import { mount } from "./phoneMedia";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("lo abierto se cierra con Escape, al pulsar fuera y al desplazar; no al pulsar dentro", () => {
  const onClose = vi.fn();
  function Menu({ open }: { open: boolean }) {
    useDismiss(open, onClose, { inside: () => [document.querySelector("[data-menu]")], scroll: true });
    return <div data-menu><button type="button">Rename</button></div>;
  }
  const { host, show } = mount(<Menu open />);
  const press = (node: Element) => node.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  press(host.querySelector("button")!);
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
  expect(onClose).not.toHaveBeenCalled();
  press(document.body);
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  host.dispatchEvent(new Event("scroll"));
  expect(onClose).toHaveBeenCalledTimes(3);
  show(<Menu open={false} />);
  press(document.body);
  expect(onClose).toHaveBeenCalledTimes(3);
});

it("la cola y el volumen de la playbar se cierran al pulsar fuera, no con Escape", () => {
  const onClose = vi.fn();
  function Queue() { useDismiss(true, onClose, { inside: () => [document.querySelector("[data-queue]")], escape: false }); return <div data-queue />; }
  const { host } = mount(<Queue />);
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  host.querySelector("[data-queue]")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(onClose).not.toHaveBeenCalled();
  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("una lectura vieja no pisa a la nueva, un fallo conserva lo que había y lo descartado no llega", async () => {
  const answers: Array<{ resolve: (value: string) => void; reject: (error: Error) => void }> = [];
  const read = () => new Promise<string>((resolve, reject) => { answers.push({ resolve, reject }); });
  let live!: ReturnType<typeof useLiveRead<string>>;
  function List({ revision }: { revision: string }) { live = useLiveRead(read, { revision, againAfterMs: 400 }); return null; }
  const { show } = mount(<List revision="1" />);
  expect(live.settled).toBe(false);
  act(() => { window.dispatchEvent(new Event("focus")); });
  await act(async () => { answers[1].resolve("nueva"); answers[0].resolve("vieja"); });
  expect(live).toMatchObject({ value: "nueva", settled: true });

  // The library moved twice in a row: one read, a moment later.
  show(<List revision="2" />); show(<List revision="3" />);
  expect(answers).toHaveLength(2);
  act(() => { vi.advanceTimersByTime(400); });
  expect(answers).toHaveLength(3);
  await act(async () => { answers[2].reject(new Error("sin red")); });
  expect(live.value).toBe("nueva");

  act(() => { live.refresh(); live.discard(); });
  await act(async () => { answers[3].resolve("descartada"); });
  expect(live.value).toBe("nueva");
});

it("copiar un enlace dice si pudo", async () => {
  const notify = vi.fn();
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  await copyLink("https://beatgaler.com/s/1", notify);
  vi.stubGlobal("navigator", {});
  await copyLink("https://beatgaler.com/s/1", notify);
  expect(writeText).toHaveBeenCalledWith("https://beatgaler.com/s/1");
  expect(notify.mock.calls.map(([notice]) => notice)).toMatchObject([{ tone: "success", text: "Link copied" }, { tone: "error", text: "Couldn't copy the link." }]);
});

it("junto al borde la lista se desplaza más cuanto más cerca, con un tope", () => {
  const box = { top: 100, bottom: 500 }, edge = { zone: 80, perPx: 18 / 80, max: 18 };
  expect(edgeStep(300, box, edge)).toBe(0);
  expect(edgeStep(180, box, edge)).toBe(0);
  expect(edgeStep(140, box, edge)).toBeCloseTo(-9);
  expect(edgeStep(480, box, edge)).toBeCloseTo(13.5);
  expect(edgeStep(20, box, edge)).toBe(-18);
  expect(edgeStep(900, box, edge)).toBe(18);
});
