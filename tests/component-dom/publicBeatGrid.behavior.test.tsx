// @vitest-environment jsdom
// La rejilla de un perfil o una carpeta pública (también la del dueño, «My profile»): el beat que suena muestra Pause en su portada,
// como una tarjeta de la Gallery, y un beat sin carátula lleva su fondo generado (el de la Gallery), nunca un cuadrado gris.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PublicBeatGrid, publicCover } from "../../src/features/profile/PublicBeatGrid";
import type { PublicBeat } from "../../src/features/profile/publicProfileApi";

// jsdom has no canvas: the generated background of a beat is a fixed picture per beat here.
vi.mock("../../src/lib/proceduralBeatBackground", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../src/lib/proceduralBeatBackground")>()),
  getProceduralBeatBackgroundDataUrl: (beatId: string) => `data:image/png;base64,PROC-${beatId}` }));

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
    playingId={props.playingId} coverOf={props.coverOf} onFolder={vi.fn()} onDetails={vi.fn()} onCopyLink={vi.fn()} onAction={vi.fn()} />));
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
  render({ coverOf: id => (id === "covered" ? "blob:cover" : undefined) });
  expect(card("Covered").querySelector(".bg-card-cover > img")?.getAttribute("src")).toBe("blob:cover");
  expect(publicCover(plain)).toBe("data:image/png;base64,PROC-plain");
  expect(publicCover(covered)).toBeUndefined();
});
