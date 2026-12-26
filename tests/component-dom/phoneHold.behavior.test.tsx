// @vitest-environment jsdom
// A beat under a finger on a phone: holding it lifts the card and opens its menu (the desktop's entries plus «Select»); moving
// after that closes the menu and carries the card to a folder of the tray, to «New folder» or onto another beat; «···» opens the same
// menu with nothing lifted. A finger that scrolls or starts at the screen's edge never lifts a card, and on a computer there is neither
// that menu nor the tray, nor is the name asked first. The catalog and the folders are doubles that follow the contract.
import React, { act } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createCatalogServices } from "../../src/features/library/catalog/catalogLibraryProvider";
import { CatalogAppShell } from "../../src/features/library/catalog/CatalogAppShell";
import { createCatalogFakeApi } from "../helpers/catalogFakeApi";
import { createCatalogFakeCommands, fakeBeats } from "../helpers/catalogFakeCommands";
import { installDomPolyfills } from "../helpers/shellDomPolyfills";
import { folderId, json, foldersProfileServer, profileOf } from "../helpers/foldersProfileFakeServer";
import { mount, stubPhoneMedia } from "./phoneMedia";
import { bringGalleryPieces } from "../helpers/galleryPieces";

beforeAll(bringGalleryPieces, 30_000);

const BASE = "https://cloud.invalid/api";
const F1 = folderId(1);

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => json(503, {})));
  window.history.replaceState(null, "", "/gallery");
});
// Registered after phoneMedia's own (which unmounts), so it runs first: the page is still whole here.
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

async function gallery({ phone = true } = {}) {
  if (phone) stubPhoneMedia();
  installDomPolyfills();
  const catalog = createCatalogFakeCommands({ beats: fakeBeats(6) });
  const server = foldersProfileServer(catalog.fetchImpl, { folders: [{ folderId: F1, name: "Late nights", visibility: "PRIVATE", version: 1, beatIds: ["g1"] }], profile: profileOf() });
  const { api } = server.withFolders(createCatalogFakeApi({ n: 6, generate: (i) => ({ name: `Beat ${i}` }) }));
  const context = { authority_era: "e1", authority_epoch: "1" };
  const services = createCatalogServices({ api: api as never, accountId: "u1", fetchImpl: server.fetchImpl, baseUrl: () => BASE, token: () => "tok", csrf: () => "c",
    context: { ...context, capabilities: { folders: true, profile: true } } });
  mount(<div style={{ height: 800 }}><CatalogAppShell services={services} accountId="u1" context={{ ...context, revision: "1" }} viewportHeightFallback={800} /></div>);
  await flush(10);
  return { server, selected: () => services.interaction.getSnapshot().selection.count };
}

const card = (id: string) => document.querySelector<HTMLElement>(`[data-beat-card-id="${id}"]`)!;
const cover = (id: string) => card(id).querySelector<HTMLElement>(".bg-card-cover")!;
const menuLabels = () => [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent);
const liftedCard = () => document.querySelector(".bg-hold-card");
const touch = (type: string, node: EventTarget, x: number, y: number) =>
  act(() => { node.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }), { pointerType: "touch", isPrimary: true, pointerId: 1 })); });
/** A finger goes down on a beat's cover and stays still past the hold. */
function hold(id: string, x = 100, y = 100) {
  vi.useFakeTimers();
  touch("pointerdown", cover(id), x, y);
  act(() => { vi.advanceTimersByTime(400); });
}
/** The held finger moves until it is over `onto` and lets go there (jsdom has no layout: what is under the finger is given). */
function carryTo(from: string, onto: Element | null) {
  document.elementFromPoint = () => onto;
  touch("pointermove", window, 160, 160);
  const state = { carrying: document.documentElement.hasAttribute("data-beat-drag"), menu: menuLabels().length, over: onto?.hasAttribute("data-drop-over") ?? false };
  touch("pointerup", window, 160, 160);
  act(() => { cover(from).click(); }); // the click a finger makes when it lets go
  vi.useRealTimers();
  return state;
}
function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  act(() => { input.dispatchEvent(new Event("input", { bubbles: true })); });
}
const tray = (selector: string) => document.querySelector<HTMLElement>(`.bg-drag-tray ${selector}`)!;

it("mantener un beat lo levanta y abre su menú, con Select; soltar el dedo lo deja abierto y Select entra en selección", async () => {
  const g = await gallery();
  hold("g0");
  expect(liftedCard()).not.toBeNull();
  expect(menuLabels()).toEqual(expect.arrayContaining(["Edit", "Add to folder", "Select", "Remove from library"]));
  touch("pointerup", window, 100, 100);
  act(() => { cover("g0").click(); });
  vi.useRealTimers();
  expect(menuLabels()).toContain("Select");
  act(() => { [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === "Select")!.click(); });
  await flush();
  expect(menuLabels()).toEqual([]);
  expect(liftedCard()).toBeNull();
  expect(g.selected()).toBe(1);
  expect(card("g0").hasAttribute("data-selected")).toBe(true);
});

it("un dedo que tiembla no cierra el menú; tocar fuera sí, y la tarjeta vuelve a su sitio", async () => {
  await gallery();
  hold("g0");
  touch("pointermove", window, 104, 103);
  expect(menuLabels()).toContain("Select");
  touch("pointerup", window, 104, 103);
  vi.useRealTimers();
  const veil = document.querySelector<HTMLElement>(".bg-hold-veil")!;
  act(() => { veil.click(); }); // the click of the finger that held the card
  expect(menuLabels()).toContain("Select");
  touch("pointerdown", veil, 300, 600);
  act(() => { veil.click(); });
  expect(menuLabels()).toEqual([]);
  expect(liftedCard()).toBeNull();
  expect(card("g0").hasAttribute("data-held")).toBe(false);
});

it("mover el dedo tras levantar cierra el menú y lleva la tarjeta; soltarla en una carpeta de la bandeja la añade", async () => {
  const g = await gallery();
  hold("g0");
  const chip = tray(`[data-folder-card="${F1}"]`);
  expect(chip.textContent).toBe("Late nights");
  expect(carryTo("g0", chip)).toEqual({ carrying: true, menu: 0, over: true });
  await flush();
  expect(g.server.of("POST", `/folders/${F1}/items`)[0].body).toEqual({ beatIds: ["g0"] });
  expect(document.documentElement.hasAttribute("data-beat-drag")).toBe(false);
  expect(liftedCard()).toBeNull();
});

it("la carpeta de la fila de arriba recibe el beat igual que la de la bandeja", async () => {
  const g = await gallery();
  const pile = document.querySelector<HTMLElement>(`.bgp-folders [data-folder-card="${F1}"]`)!;
  hold("g2");
  expect(carryTo("g2", pile.querySelector(".bg-card") ?? pile)).toMatchObject({ carrying: true });
  expect(pile.hasAttribute("data-drop-over")).toBe(false); // the mark leaves with the finger
  await flush();
  expect(g.server.of("POST", `/folders/${F1}/items`)[0].body).toEqual({ beatIds: ["g2"] });
});

it("un beat soltado sobre otro abre «New folder» con los dos", async () => {
  const g = await gallery();
  hold("g0");
  expect(carryTo("g0", cover("g4"))).toMatchObject({ carrying: true });
  await flush();
  const name = document.querySelector<HTMLInputElement>('[role="dialog"][aria-label="Add to folder"] input')!;
  type(name, "Dúos");
  act(() => { name.form!.requestSubmit(); });
  await flush();
  expect(g.server.of("POST", "/folders")[0].body).toMatchObject({ name: "Dúos", beatIds: ["g0", "g4"] });
});

it("soltado en «New folder» de la bandeja, la carpeta nueva lleva ese beat; soltado sobre sí mismo o en ningún sitio, nada", async () => {
  const g = await gallery();
  hold("g2");
  carryTo("g2", cover("g2"));
  hold("g2");
  carryTo("g2", null);
  await flush();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  hold("g2");
  carryTo("g2", tray("[data-new-folder]"));
  await flush();
  const name = document.querySelector<HTMLInputElement>('[role="dialog"][aria-label="Add to folder"] input')!;
  type(name, "Sola");
  act(() => { name.form!.requestSubmit(); });
  await flush();
  expect(g.server.of("POST", "/folders")[0].body).toMatchObject({ name: "Sola", beatIds: ["g2"] });
  expect(g.server.of("POST", `/folders/${F1}/items`)).toEqual([]);
});

it("«···» abre el mismo menú con un toque, sin levantar la tarjeta", async () => {
  await gallery();
  act(() => { card("g3").querySelector<HTMLElement>(".bg-card-more")!.click(); });
  expect(menuLabels()).toEqual(expect.arrayContaining(["Edit", "Select"]));
  expect(liftedCard()).toBeNull();
  expect(document.querySelector(".bg-hold-veil")).not.toBeNull();
});

it("un dedo que desliza, o que empieza en el borde de la pantalla, nunca levanta la tarjeta", async () => {
  await gallery();
  vi.useFakeTimers();
  touch("pointerdown", cover("g0"), 100, 100);
  touch("pointermove", window, 100, 130); // scrolling
  act(() => { vi.advanceTimersByTime(400); });
  touch("pointerup", window, 100, 130);
  expect(menuLabels()).toEqual([]);
  hold("g0", 10, 100);
  expect(menuLabels()).toEqual([]);
  expect(liftedCard()).toBeNull();
  hold("g0", window.innerWidth - 10, 100);
  expect(menuLabels()).toEqual([]);
});

it("en computadora mantener no abre ningún menú, no hay Select ni bandeja, y un beat soltado sobre otro hace la carpeta sin preguntar", async () => {
  const g = await gallery({ phone: false });
  expect(document.querySelector(".bg-drag-tray")).toBeNull();
  hold("g0");
  expect(menuLabels()).toEqual([]);
  expect(document.querySelector(".bg-beat-ghost")).not.toBeNull();
  carryTo("g0", cover("g4"));
  await flush();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(g.server.of("POST", "/folders")[0].body).toEqual({ name: "New folder", beatIds: ["g0", "g4"] });
  act(() => { card("g0").querySelector<HTMLElement>(".bg-card-more")!.click(); });
  expect(menuLabels()).toContain("Edit");
  expect(menuLabels()).not.toContain("Select");
});
