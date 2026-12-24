// @vitest-environment jsdom
// La rejilla de un perfil o una carpeta pública (también la del dueño, «My profile»): el beat que suena muestra Pause en su portada,
// como una tarjeta de la Gallery, y un beat sin carátula lleva su fondo generado (el de la Gallery), nunca un cuadrado gris.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PublicBeatGrid, publicCover } from "../../src/features/profile/PublicBeatGrid";
import type { PublicBeat } from "../../src/features/profile/publicProfileApi";
import { setTagColor } from "../../src/lib/tagColors";

// jsdom has no canvas: the generated background of a beat is a fixed picture per beat here.
vi.mock("../../src/lib/proceduralBeatBackground", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../src/lib/proceduralBeatBackground")>()),
  getProceduralBeatBackgroundDataUrl: (beatId: string) => `data:image/png;base64,PROC-${beatId}`, proceduralBeatGradient: (beatId: string) => `url(COLOURS-${beatId})` }));

const beat = (beatId: string, name: string, artwork: PublicBeat["artwork"] = null): PublicBeat => ({
  beatId, name, bpm: 120, key: "A minor", tags: [], color: "#333333", color2: null, artwork, publishedOn: "2026-12-16", price: null, owner: { handle: "mika" },
});
const plain = beat("plain", "Plain");
const covered = beat("covered", "Covered", { revision: "1" });

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

function render(props: { playingId?: string; coverOf?: (id: string) => string | undefined; onPlay?: (beat: PublicBeat) => void }) {
  act(() => root.render(<PublicBeatGrid folders={[]} beats={[plain, covered]} actions={{ signedIn: false, onPlay: props.onPlay ?? vi.fn() }} isOwner
    playingId={props.playingId} coverOf={props.coverOf} onFolder={vi.fn()} onOpen={vi.fn()} onCopyLink={vi.fn()} onAction={vi.fn()} />));
}
const card = (name: string) => [...host.querySelectorAll<HTMLElement>("article.bg-card")].find(item => item.textContent?.includes(name))!;
const icon = (name: string) => card(name).querySelector(".bg-card-cover > svg.bg-icon")!.innerHTML;

it("the beat that sounds shows Pause on its cover and is marked as playing; pressing it again reaches the same player", () => {
  const onPlay = vi.fn();
  render({ onPlay });
  const playIcon = icon("Plain");
  expect(card("Plain").hasAttribute("data-playing")).toBe(false);
  render({ playingId: "plain", onPlay });
  expect(card("Plain").hasAttribute("data-playing")).toBe(true);
  expect(card("Plain").querySelector(".bg-card-cover")!.getAttribute("aria-label")).toBe("Pause Plain");
  expect(icon("Plain")).not.toBe(playIcon);
  expect(card("Covered").hasAttribute("data-playing")).toBe(false);
  expect(icon("Covered")).toBe(playIcon);
  act(() => card("Plain").querySelector<HTMLButtonElement>(".bg-card-cover")!.click());
  expect(onPlay).toHaveBeenCalledWith(plain);
  render({ onPlay }); // paused: Play again
  expect(card("Plain").querySelector(".bg-card-cover")!.getAttribute("aria-label")).toBe("Play Plain");
});

it("a beat without artwork gets its generated background; one with artwork waits for its picture and then shows it", () => {
  render({});
  expect(card("Plain").querySelector(".bg-card-cover > img")?.getAttribute("src")).toBe("data:image/png;base64,PROC-plain");
  expect(card("Covered").querySelector(".bg-card-cover > img")).toBeNull();
  const place = card("Covered").querySelector<HTMLElement>(".bg-card-cover")!; // meanwhile, its own colours behind
  expect(place.style.backgroundImage).toContain("COLOURS-covered");
  expect(place.style.backgroundColor).toBe("");
  render({ coverOf: id => (id === "covered" ? "blob:cover" : undefined) });
  expect(card("Covered").querySelector(".bg-card-cover > img")?.getAttribute("src")).toBe("blob:cover");
  expect(publicCover(plain)).toBe("data:image/png;base64,PROC-plain");
  expect(publicCover(covered)).toBeUndefined();
});

it("only the covers near the screen are asked for, the rest as they come near; the first beat is prepared once, after the first covers", () => {
  const observers: { seen: IntersectionObserverCallback; targets: Element[]; root: unknown }[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    at: (typeof observers)[number];
    constructor(seen: IntersectionObserverCallback, options: IntersectionObserverInit) { observers.push(this.at = { seen, targets: [], root: options.root }); }
    observe(target: Element) { this.at.targets.push(target); }
    disconnect() { this.at.targets = []; }
  });
  const calls: string[] = [];
  const beats = [covered, beat("next", "Next", { revision: "1" }), plain, beat("far", "Far", { revision: "1" })];
  const folders = [{ folderId: "fo-1", name: "Drafts", beatCount: 1, coverBeatIds: ["inner"] }] as never[];
  const loadCover = (id: string) => calls.push(id), prepareFirst = (first: PublicBeat) => calls.push(`prepare ${first.beatId}`);
  const draw = () => act(() => root.render(<div data-library-scroll="true"><PublicBeatGrid folders={folders} beats={beats} actions={{ signedIn: false }} isOwner={false} loadCover={loadCover} prepareFirst={prepareFirst}
    onFolder={vi.fn()} onOpen={vi.fn()} onCopyLink={vi.fn()} onAction={vi.fn()} /></div>));
  draw();
  const [page] = observers;
  expect(page.root).toBe(host.firstElementChild); // the page scrolls inside itself, not the window
  expect(page.targets).toHaveLength(5);
  expect(calls).toEqual([]);
  const near = (...positions: number[]) => act(() => page.seen(page.targets.map((target, at) => ({ target, isIntersecting: positions.includes(at) }) as unknown as IntersectionObserverEntry), null as never));
  near(0, 1, 2, 3);
  expect(calls).toEqual(["inner", "covered", "next", "prepare covered"]);
  near(4);
  expect(calls.slice(4)).toEqual(["far"]);
});

it("a beat asked for that does not sound yet carries the Gallery's busy mark, and loses it when it does", () => {
  const draw = (props: { loadingId?: string; playingId?: string }) => act(() => root.render(<PublicBeatGrid folders={[]} beats={[plain, covered]} actions={{ signedIn: false, onPlay: vi.fn() }} isOwner={false} {...props}
    onFolder={vi.fn()} onOpen={vi.fn()} onCopyLink={vi.fn()} onAction={vi.fn()} />));
  draw({ loadingId: "covered" });
  expect(card("Covered").querySelector(".bg-card-busy-mark")).not.toBeNull();
  expect(card("Covered").querySelector(".bg-card-cover")!.getAttribute("aria-busy")).toBe("true");
  expect(card("Plain").querySelector(".bg-card-busy")).toBeNull();
  draw({ playingId: "covered" });
  expect(card("Covered").querySelector(".bg-card-busy")).toBeNull();
  expect(card("Covered").querySelector(".bg-card-cover")!.hasAttribute("aria-busy")).toBe(false);
});

// The card's menu and its tags, as in the Gallery: Edit on one's own page and Details on anyone else's, from «···», a right click or a hold.
const items = () => [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map(item => item.textContent);
const choose = (label: string) => act(() => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent === label)!.click());
function draw({ isOwner, tags = [] }: { isOwner: boolean; tags?: string[] }) {
  const onOpen = vi.fn(), onCopyLink = vi.fn(), onPlay = vi.fn();
  act(() => root.render(<PublicBeatGrid folders={[]} beats={[{ ...plain, tags }, covered]} actions={{ signedIn: true, onPlay, onDownload: vi.fn(), onReport: vi.fn() }} isOwner={isOwner}
    onFolder={vi.fn()} onOpen={onOpen} onCopyLink={onCopyLink} onAction={vi.fn()} />));
  return { onOpen, onCopyLink, onPlay };
}
const rightClick = (name: string) => {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 });
  act(() => { card(name).querySelector(".bg-card-cover")!.dispatchEvent(event); });
  return event;
};

it.each([[true, "Edit", ["Edit", "Copy link", "Download"]], [false, "Details", ["Details", "Copy link", "Download", "Report"]]] as const)(
  "own page %s: a right click opens the same menu as «···» instead of the browser's, and its first entry and the name open %s", (isOwner, first, expected) => {
    const { onOpen, onCopyLink } = draw({ isOwner });
    act(() => card("Covered").querySelector<HTMLButtonElement>(".bg-card-more")!.click());
    expect(items()).toEqual(expected);
    expect(rightClick("Plain").defaultPrevented).toBe(true);
    expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1); // the other card's closed
    expect(items()).toEqual(expected);
    choose("Copy link");
    expect(onCopyLink).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ beatId: "plain" }));
    expect(items()).toEqual([]);
    rightClick("Covered");
    choose(first);
    expect(onOpen).toHaveBeenLastCalledWith(covered);
    act(() => card("Plain").querySelector<HTMLButtonElement>(".bg-card-title")!.click());
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ beatId: "plain" }));
    rightClick("Plain");
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(items()).toEqual([]);
  });

it("a finger held on the cover opens the menu and lets go without playing; a tap plays", () => {
  vi.useFakeTimers();
  try {
    const { onPlay } = draw({ isOwner: true });
    const cover = card("Plain").querySelector<HTMLButtonElement>(".bg-card-cover")!;
    const finger = (type: string) => act(() => { cover.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 30, clientY: 30 }), { pointerType: "touch", isPrimary: true })); });
    finger("pointerdown");
    act(() => { vi.advanceTimersByTime(600); });
    expect(items()).toEqual(["Edit", "Copy link", "Download"]);
    finger("pointerup");
    act(() => cover.click());
    expect(onPlay).not.toHaveBeenCalled();
    expect(items()).toHaveLength(3);
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    finger("pointerdown"); finger("pointerup");
    act(() => cover.click());
    expect(onPlay).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it("tags look as on the Gallery's card: the owner's colours on the names and one dot per colour of those that do not fit, revealed by name; a visitor never gets the colours of their own browser", () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const tags = ["ambient", "guitar loop", "melodic", "trap"];
  act(() => { setTagColor("ambient", "#34c759"); setTagColor("melodic", "#007aff"); setTagColor("trap", "#ff3b30"); });
  try {
    const row = () => card("Plain").querySelector<HTMLElement>(".bg-card-tags")!;
    const dots = () => [...row().querySelectorAll<HTMLElement>(".bg-tagdot")].map(dot => dot.style.background);
    draw({ isOwner: true, tags });
    const named = [...row().querySelectorAll(".bg-chip")];
    expect(named[0].textContent).toBe("ambient");
    expect(named.map(chip => chip.hasAttribute("data-tinted"))).toEqual(named.map(chip => chip.textContent !== "guitar loop"));
    expect(dots()).toEqual(expect.arrayContaining(["rgb(0, 122, 255)", "rgb(255, 59, 48)"]));
    act(() => row().focus());
    expect(document.querySelector(".bg-card-peek")?.textContent).toContain("trap");
    draw({ isOwner: false, tags });
    expect(row().querySelector("[data-tinted]")).toBeNull();
    expect(dots()).toEqual(["var(--bg-text-off)"]);
  } finally { act(() => { for (const tag of tags) setTagColor(tag, null); }); vi.restoreAllMocks(); }
});
