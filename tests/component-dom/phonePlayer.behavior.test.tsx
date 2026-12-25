// @vitest-environment jsdom
// F3: the player on a phone. A small capsule (cover, title, play/pause, «+») that opens the large player on a tap; the beat changes
// with a sideways swipe, never with buttons; the large one seeks, shuffles, repeats, shows the queue and closes when pulled down.
import { act, type ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { PhonePlayer } from "../../src/features/phone/PhonePlayer";
import type { Beat } from "../../src/types";
import { finger, mount, stubPhoneMedia } from "./phoneMedia";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const beat = (id: string, name: string) => ({ id, name, key: "Am", bpm: "140", image_base64: null, color: "#123", color2: "#456" }) as Beat;
const first = beat("b1", "midnight drive"), second = beat("b2", "paper planes");

function player(over: Partial<ComponentProps<typeof PhonePlayer>> = {}) {
  stubPhoneMedia();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
  const on = { onToggle: vi.fn(), onSeek: vi.fn(), onPrev: vi.fn(), onNext: vi.fn(), onVolumeChange: vi.fn(), onToggleShuffle: vi.fn(), onCycleRepeat: vi.fn(),
    onToggleQueue: vi.fn(), onPlayQueueIndex: vi.fn(), onAddBeat: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn(), onAddToQueue: vi.fn() };
  const props = { beat: first, playing: true, progress: .25, volume: .6, queue: [] as Beat[], currentIndex: -1, showQueue: false, canShowQueue: false,
    shuffleEnabled: false, repeatMode: "off" as const, ...on, ...over };
  const view = mount(<PhonePlayer {...props} />);
  const mini = view.host.querySelector<HTMLElement>(".bgp-mini")!;
  const button = (label: string, within: ParentNode = view.host) => within.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const click = (node: Element) => act(() => { node.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  /** A finger down on `target` at x, moved `by` px sideways (or down) in `ms`, and lifted at once. */
  const swipe = (target: Element, x: number, by: number, { ms = 1000, down = 0 } = {}) => act(() => {
    finger("pointerdown", target, x, 700, 0); finger("pointermove", window, x + by, 700 + down, ms); finger("pointerup", window, x + by, 700 + down, ms + 10);
  });
  const tap = (target: Element) => act(() => { finger("pointerdown", target, 150, 700); finger("pointerup", window, 150, 700, 50); });
  const sheet = () => view.host.querySelector<HTMLElement>(".bgp-sheet");
  return { ...view, props, on, mini, button, click, swipe, tap, sheet, show: (next: Partial<typeof props>) => view.show(<PhonePlayer {...props} {...next} />) };
}

it("pequeño: título, play/pausa y «+», sin botones de anterior ni siguiente; tocarlo abre el grande, que sí los tiene junto a play", () => {
  const { host, mini, on, button, click, tap, sheet } = player();
  expect(mini.textContent).toContain("midnight drive");
  expect(host.querySelector('button[aria-label="Next"], button[title="Next"], button[aria-label="Previous"], button[title="Previous"]')).toBeNull();
  click(button("Pause"));
  expect(on.onToggle).toHaveBeenCalledTimes(1);
  expect(sheet()).toBeNull(); // the button is not the capsule
  click(button("Add beat"));
  expect(on.onAddBeat).toHaveBeenCalledTimes(1);
  tap(mini);
  expect(sheet()).not.toBeNull();
  // el grande: aleatorio · anterior · play · siguiente · repetir en una fila
  expect([...sheet()!.querySelectorAll(".bgp-transport > button")].map((b) => b.getAttribute("aria-label"))).toEqual(["Shuffle", "Previous", "Pause", "Next", "Repeat"]);
  expect(on.onNext).not.toHaveBeenCalled(); // tapping the capsule does not change the beat
  click(button("Next")); click(button("Previous"));
  expect(on.onNext).toHaveBeenCalledTimes(1); expect(on.onPrev).toHaveBeenCalledTimes(1);
});

it("pequeño: deslizar a la izquierda pasa al siguiente y a la derecha al anterior; poco o desde el borde, nada", () => {
  const { mini, on, swipe, show } = player();
  swipe(mini, 200, -30);
  swipe(mini, 10, 120);   // the left edge belongs to the browser's «back»
  swipe(mini, 380, -120); // and the right one to its «forward»
  expect(on.onNext).not.toHaveBeenCalled();
  expect(on.onPrev).not.toHaveBeenCalled();
  swipe(mini, 200, -90);
  expect(on.onNext).toHaveBeenCalledTimes(1);
  swipe(mini, 200, 90);
  expect(on.onPrev).toHaveBeenCalledTimes(1);
  swipe(mini, 200, -30, { ms: 40 }); // short but fast
  expect(on.onNext).toHaveBeenCalledTimes(2);
  // The beat swiped away stays out of sight (it never comes back into view) until the next one is the player's.
  const slide = () => mini.querySelector<HTMLElement>("[data-slide]:not([data-leaving])")!;
  expect(slide().style.opacity).toBe("0");
  show({ beat: second });
  expect(slide().style.transform).toBe("");
  expect(slide().style.opacity).toBe("");
  expect(slide().textContent).toContain(second.name);
});

it("pequeño: el título se mueve en su propia pista, sin la portada ni el botón dentro; el que se va sale por su lado y no queda ninguna copia", () => {
  vi.useFakeTimers();
  try {
    const { mini, on, swipe, show } = player();
    const track = mini.querySelector<HTMLElement>("[data-track]")!;
    // la portada va antes de la pista y el botón después: lo que se desliza nunca los contiene ni se dibuja sobre ellos
    expect([...mini.children].indexOf(track)).toBe(1);
    expect(mini.children).toHaveLength(3);
    expect(track.querySelector("button, img, canvas")).toBeNull();
    expect(mini.lastElementChild!.getAttribute("aria-label")).toBe("Pause");
    swipe(mini, 200, -90);
    expect(on.onNext).toHaveBeenCalledTimes(1);
    const leaving = track.querySelector<HTMLElement>("[data-leaving]")!;
    expect(leaving.parentElement).toBe(track); // sale dentro de la pista
    expect(leaving.textContent).toContain(first.name);
    expect(leaving.getAttribute("aria-hidden")).toBe("true");
    expect(leaving.style.transform).toBe("translateX(-100%)"); // hacia la izquierda: el siguiente entra por la derecha
    expect(mini.dataset.dir).toBe("next");
    // el siguiente llega en el acto: entra mientras el otro sale, en la misma pista
    show({ beat: second });
    const coming = track.querySelector<HTMLElement>("[data-slide]:not([data-leaving])")!;
    expect(coming.textContent).toContain(second.name);
    expect(coming.getAttribute("style")).toBeNull();
    expect(track.querySelector("[data-leaving]")).toBe(leaving);
    act(() => { vi.advanceTimersByTime(2000); });
    expect(track.querySelectorAll("[data-slide]")).toHaveLength(1); // la copia se retira; el nuevo no se toca
    expect(track.textContent).toContain(second.name);
    expect(track.querySelector<HTMLElement>("[data-slide]")!.getAttribute("style")).toBeNull();
  } finally { vi.useRealTimers(); }
});

it("pequeño: si no hay otro beat al que pasar, el que se deslizó vuelve a su sitio", () => {
  vi.useFakeTimers();
  try {
    const { mini, swipe } = player();
    swipe(mini, 200, 90);
    act(() => { vi.advanceTimersByTime(2000); });
    const slides = mini.querySelectorAll<HTMLElement>("[data-slide]");
    expect(slides).toHaveLength(1);
    expect(slides[0].getAttribute("style")).toBeNull();
    expect(slides[0].textContent).toContain(first.name);
  } finally { vi.useRealTimers(); }
});

it("un solo beat: deslizar no cambia nada y el modo y la cola quedan apagados", () => {
  const { mini, on, swipe, tap, button } = player({ controlsDisabled: true });
  swipe(mini, 200, -120);
  expect(on.onNext).not.toHaveBeenCalled();
  tap(mini);
  for (const label of ["Shuffle", "Repeat", "Queue"]) expect(button(label).disabled).toBe(true);
});

it("grande: play, buscar en la barra, aleatorio, repetir y deslizar la portada", () => {
  const { host, mini, on, tap, button, click, swipe, sheet } = player();
  tap(mini);
  click(button("Pause", sheet()!));
  expect(on.onToggle).toHaveBeenCalledTimes(1);
  const bar = host.querySelector<HTMLElement>('[data-testid="player-scrubber"]')!;
  bar.getBoundingClientRect = () => ({ left: 28, width: 334 }) as DOMRect;
  act(() => { finger("pointerdown", bar, 195, 600); finger("pointerup", window, 195, 600, 30); });
  expect(on.onSeek).toHaveBeenLastCalledWith(.5);
  click(button("Shuffle"));
  click(button("Repeat"));
  expect(on.onToggleShuffle).toHaveBeenCalledTimes(1);
  expect(on.onCycleRepeat).toHaveBeenCalledTimes(1);
  swipe(host.querySelector(".bgp-cover")!, 200, -100);
  expect(on.onNext).toHaveBeenCalledTimes(1);
  expect(sheet()).not.toBeNull();
});

it("grande: tirar de la portada hacia abajo lo cierra; un poco, no", () => {
  const { host, mini, tap, swipe, sheet } = player();
  tap(mini);
  Object.defineProperty(host.querySelector(".bg-object")!, "offsetHeight", { value: 800 });
  swipe(host.querySelector(".bgp-cover")!, 200, 0, { down: 40 });
  expect(sheet()).not.toBeNull();
  expect(host.querySelector<HTMLElement>(".bg-object")!.style.transform).toBe("");
  swipe(host.querySelector(".bgp-cover")!, 200, 0, { down: 200 });
  expect(sheet()).toBeNull();
});

it("grande: la cola se abre en su hoja y toca un beat; «···» abre las acciones del beat y cierra el reproductor al elegir", () => {
  const view = player({ queue: [first, second] });
  view.tap(view.mini);
  view.click(view.button("Queue"));
  expect(view.on.onToggleQueue).toHaveBeenCalledTimes(1);
  view.show({ queue: [first, second], showQueue: true });
  const rows = [...view.host.querySelectorAll<HTMLButtonElement>(".bg-playbar-queue > button")];
  expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining("midnight drive"), expect.stringContaining("paper planes")]);
  view.click(rows[1]);
  expect(view.on.onPlayQueueIndex).toHaveBeenCalledWith(1);
  view.show({ queue: [first, second] });
  view.click(view.button("More"));
  view.click([...view.host.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === "Edit")!);
  expect(view.on.onEdit).toHaveBeenCalledWith(first);
  expect(view.sheet()).toBeNull();
});

it("sin volumen en el teléfono: el grande no tiene barra (lo llevan los botones del teléfono)", () => {
  const view = player();
  view.tap(view.mini);
  expect(view.sheet()).not.toBeNull();
  expect(view.host.querySelector('input[aria-label="Volume level"]')).toBeNull();
});

it("al cambiar de beat, el pequeño y el grande muestran el nuevo", () => {
  const view = player();
  view.tap(view.mini);
  view.show({ beat: second });
  expect(view.mini.textContent).toContain("paper planes");
  expect(view.sheet()!.textContent).toContain("paper planes");
});

it("grande: se abre en la capa de los objetos, que tapa la cabecera de la galería; la cola y el menú, en la que va encima", () => {
  const { mini, tap, click, button, show } = player();
  const layer = (inside: string) => document.querySelector(inside)!.closest<HTMLElement>(".bgo-layer")?.dataset.kind;
  tap(mini);
  expect(layer(".bgp-sheet")).toBe("player");
  show({ showQueue: true, queue: [second] });
  expect(layer(".bg-playbar-queue")).toBe("over");
  show({ showQueue: false });
  click(button("More"));
  expect(layer(".bgp-sheet-menu")).toBe("over");
});

it("al cerrarse el reproductor, la pantalla de bloqueo del teléfono queda sin beat ni botones", () => {
  const handlers = new Map<string, unknown>();
  const session = { metadata: null as unknown, playbackState: "none", setActionHandler: (action: string, run: unknown) => { if (run) handlers.set(action, run); else handlers.delete(action); } };
  vi.stubGlobal("MediaMetadata", class { constructor(readonly init: { title: string }) {} });
  Object.defineProperty(navigator, "mediaSession", { configurable: true, value: session });
  try {
    const view = player();
    expect([...handlers.keys()].sort()).toEqual(["nexttrack", "pause", "play", "previoustrack"]);
    view.unmount();
    expect([handlers.size, session.metadata, session.playbackState]).toEqual([0, null, "none"]);
  } finally { Reflect.deleteProperty(navigator, "mediaSession"); }
});
