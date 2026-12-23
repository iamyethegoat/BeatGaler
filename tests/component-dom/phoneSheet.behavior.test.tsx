// @vitest-environment jsdom
// F1: on a phone everything Overlay opens is a sheet pulled down from its top edge, and PushPage is a page with a way back.
// Both tell the root they are open (the Gallery steps back) and leave with their own movement. On a computer none of it exists.
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { GlassObject, Overlay } from "../../src/design-system/components";
import { PushPage } from "../../src/design-system/PushPage";
import { useAppShortcuts } from "../../src/app/useAppShortcuts";
import { finger, mount, stubPhoneMedia } from "./phoneMedia";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const root = document.documentElement;
/** An open sheet 500 px tall whose top edge is at y = 100, and a finger on it. */
function sheet(onClose = vi.fn(), wrap = false) {
  const overlay = <Overlay onClose={onClose}><GlassObject title="Edit beat" onClose={onClose}><input aria-label="Name" /><p>Body</p></GlassObject></Overlay>;
  const view = mount(wrap ? <div className="layer">{overlay}</div> : overlay);
  const object = view.host.querySelector<HTMLElement>(".bg-object")!;
  object.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
  Object.defineProperty(object, "offsetHeight", { value: 500 });
  /** Down at `from`, `by` px in `ms`, and the finger lifts at once: slow unless told otherwise. */
  const drag = (from: number, by: number, ms = 1000, target: Element = object) => act(() => {
    finger("pointerdown", target, 180, from, 0); finger("pointermove", window, 180, from + by, ms); finger("pointerup", window, 180, from + by, ms + 10);
  });
  return { ...view, onClose, object, scrim: object.parentElement!, drag };
}

it("teléfono: arrastrar 200 px desde el agarre cierra; 20 px o hacia arriba no, y la hoja vuelve a su sitio", () => {
  stubPhoneMedia();
  const { onClose, object, scrim, drag } = sheet();
  drag(120, 20);
  drag(120, -150);
  expect(onClose).not.toHaveBeenCalled();
  expect(object.style.transform).toBe("");
  expect(scrim.hasAttribute("data-pulling")).toBe(false);
  drag(120, 200);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("teléfono: la hoja sigue al dedo, y hacia arriba solo se estira un poco", () => {
  stubPhoneMedia();
  const { object, scrim } = sheet();
  act(() => { finger("pointerdown", object, 180, 120); finger("pointermove", window, 180, 220); });
  expect(object.style.transform).toBe("translateY(100px)");
  expect(scrim.style.getPropertyValue("--sheet-pull")).toBe("0.2");
  act(() => finger("pointermove", window, 180, 20));
  expect(object.style.transform).toBe("translateY(-15px)");
  act(() => finger("pointerup", window, 180, 20, 500));
});

it("teléfono: un lanzamiento corto hacia abajo cierra", () => {
  stubPhoneMedia();
  const { onClose, drag } = sheet();
  drag(120, 40, 20); // 2 px/ms: far too short to close by distance, fast enough to close
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("teléfono: solo se arrastra desde los 56 px de arriba, nunca desde un campo o un botón", () => {
  stubPhoneMedia();
  const { onClose, object, drag } = sheet();
  drag(300, 300);
  drag(120, 300, 1000, object.querySelector("input")!);
  drag(120, 300, 1000, object.querySelector("button")!);
  expect(onClose).not.toHaveBeenCalled();
});

it("teléfono: una zona marcada del contenido también tira de la hoja, hacia arriba o abajo; de lado el gesto es de la zona", () => {
  stubPhoneMedia();
  const { onClose, object, drag } = sheet();
  const zone = object.querySelector("p")!;
  zone.setAttribute("data-sheet-pull", "");
  act(() => { finger("pointerdown", zone, 180, 400, 0); finger("pointermove", window, 380, 430, 500); finger("pointermove", window, 380, 700, 900); });
  expect(object.style.transform).toBe(""); // it began sideways: the sheet stays, however far down the finger ends
  act(() => finger("pointerup", window, 380, 700, 910));
  expect(onClose).not.toHaveBeenCalled();
  drag(400, 200, 1000, zone);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("teléfono: Escape cierra solo la capa de delante: la última hoja y, sin hojas, la última página", () => {
  stubPhoneMedia();
  const page = vi.fn(), inner = vi.fn(), under = vi.fn(), over = vi.fn();
  const escape = () => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  const layers = (sheets: boolean, pages = true) => <>
    {sheets && <Overlay onClose={under}><GlassObject title="Player" /></Overlay>}
    {pages && <PushPage title="Profile" onBack={page}><PushPage title="Account" onBack={inner}><p>Me</p></PushPage></PushPage>}
    {sheets && <Overlay onClose={over}><GlassObject title="Queue" /></Overlay>}
  </>;
  // Two pages that open together (the profile straight on its plans): the inner one is in front.
  const { show } = mount(layers(true));
  escape();
  expect([over, under, inner, page].map((close) => close.mock.calls.length)).toEqual([1, 0, 0, 0]);
  show(layers(false));
  escape();
  expect([over, under, inner, page].map((close) => close.mock.calls.length)).toEqual([1, 0, 1, 0]);
});

it("teléfono: con una capa abierta, el Escape de la app (cerrarlo todo) espera; sin capas, vuelve", () => {
  stubPhoneMedia();
  const closeAll = vi.fn(), noop = () => {};
  const Shortcuts = () => { useAppShortcuts({ togglePauseRef: { current: noop }, clearSelection: closeAll, setDrawer: noop, setShowAdd: noop, setShowSettings: noop, closeQueue: noop, setShowUpload: noop }); return null; };
  mount(<Shortcuts />);
  const { onClose, unmount } = sheet();
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect([onClose.mock.calls.length, closeAll.mock.calls.length]).toEqual([1, 0]);
  unmount();
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(closeAll).toHaveBeenCalledTimes(1);
});

it("teléfono: quien se niega a cerrar recupera su hoja", () => {
  vi.useFakeTimers();
  stubPhoneMedia();
  const { object, drag } = sheet(() => {});
  drag(120, 300);
  act(() => { vi.runAllTimers(); });
  expect(object.style.transform).toBe("");
});

it("escritorio: no hay agarre ni marca; arrastrar no cierra", () => {
  const { onClose, object, drag, unmount } = sheet();
  drag(120, 300);
  expect(onClose).not.toHaveBeenCalled();
  expect(object.style.transform).toBe("");
  expect(root.hasAttribute("data-phone-sheet")).toBe(false);
  unmount();
  expect(document.querySelector("[data-leaving]")).toBeNull();
});

it("escritorio: Escape y el clic en el velo siguen cerrando", () => {
  const { onClose, scrim } = sheet();
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  act(() => finger("pointerdown", scrim, 5, 5));
  expect(onClose).toHaveBeenCalledTimes(2);
});

it("teléfono: la raíz sabe que hay una hoja abierta mientras quede alguna", () => {
  stubPhoneMedia();
  const first = sheet(), second = sheet();
  expect(root.hasAttribute("data-phone-sheet")).toBe(true);
  first.unmount();
  expect(root.hasAttribute("data-phone-sheet")).toBe(true);
  second.unmount();
  expect(root.hasAttribute("data-phone-sheet")).toBe(false);
});

it.each([["sola", false], ["con la capa que la envuelve", true]])("teléfono: al cerrarse, la hoja %s se va con su movimiento y luego desaparece", async (_name, wrap) => {
  vi.useFakeTimers();
  stubPhoneMedia({ motion: true });
  const { host, show, drag } = sheet(vi.fn(), wrap);
  drag(120, 200);
  show(null);
  await act(async () => {});
  const ghost = host.querySelector<HTMLElement>(".bg-scrim[data-leaving]")!;
  expect(ghost.closest("[inert][aria-hidden='true']")).toBeTruthy();
  expect(Boolean(ghost.closest(".layer"))).toBe(wrap);
  expect(ghost.querySelector<HTMLElement>(".bg-object")!.style.transform).toBe("translateY(200px)"); // it leaves from where the finger left it
  expect(host.querySelectorAll(".bg-scrim").length).toBe(1);
  act(() => { vi.advanceTimersByTime(500); });
  expect(host.querySelector(".bg-scrim")).toBeNull();
});

it("teléfono con «reducir movimiento»: la hoja desaparece sin más", async () => {
  stubPhoneMedia({ motion: false });
  const { host, show } = sheet();
  show(null);
  await act(async () => {});
  expect(host.querySelector(".bg-scrim")).toBeNull();
});

it("PushPage: «Back» y Escape vuelven; la raíz sabe que hay una página abierta", () => {
  stubPhoneMedia();
  const onBack = vi.fn();
  const { host, unmount } = mount(<PushPage title="Profile" onBack={onBack}><p>Me</p></PushPage>);
  expect(host.querySelector("[role='dialog']")!.getAttribute("aria-label")).toBe("Profile");
  expect(root.hasAttribute("data-phone-page")).toBe(true);
  act(() => host.querySelector<HTMLButtonElement>("button[aria-label='Back']")!.click());
  expect(onBack).toHaveBeenCalledTimes(1);
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(onBack).toHaveBeenCalledTimes(2);
  unmount();
  expect(root.hasAttribute("data-phone-page")).toBe(false);
});
