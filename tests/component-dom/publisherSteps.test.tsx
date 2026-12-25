// @vitest-environment jsdom
// El Publisher no deja pasar de Visual sin una imagen válida por beat, ni elegir días anteriores a hoy, ni repetir
// un beat ya publicado sin avisar.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PublisherV3 from "../../src/features/publishing/ui/PublisherV3";
import type { PublisherViewBeat } from "../../src/features/publishing/ui/publisherParts";
import type { PublishItem, PublishQueueSnapshot } from "../../src/features/publishing/publishQueue";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const beat = (id: string, title: string, hasCover: boolean): PublisherViewBeat => ({ id, title, bpm: "98", key: "Dm", tags: [], cover: `data:image/png;base64,${id}`, hasCover });
const CONNECTED: PublishQueueSnapshot = { channel: { id: "c", name: "Canal", avatarUrl: null }, remembered: null, connecting: false, running: false, items: [], error: null };

let root: Root; let host: HTMLElement; let published: PublishItem[][];
function open(beats: PublisherViewBeat[], over: { publishedBefore?: Record<string, string>; queue?: PublishQueueSnapshot } = {}) {
  act(() => root.render(<PublisherV3 beats={beats} username="purp" presets={{}} presetError={null} onPresets={() => {}} queue={over.queue ?? CONNECTED}
    publishedBefore={over.publishedBefore ?? {}} planRefusal={null} onSeePlans={() => {}} hidden={false}
    onConnect={() => {}} onDisconnect={() => {}} onPublish={(items) => published.push(items)} onCancel={() => {}} onClose={() => {}} />));
}
const click = (el: Element | null | undefined) => { if (!el) throw new Error("no está"); act(() => { (el as HTMLElement).click(); }); };
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
const step = () => host.querySelector('[aria-current="step"]')?.textContent;
const activeBeat = () => host.querySelector(".pv3-active-beat h2")?.textContent;
const status = () => host.querySelector(".pv3-footer-message")?.textContent ?? "";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date(2026, 11, 10, 18, 4));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  // jsdom no abre diálogos modales.
  HTMLDialogElement.prototype.showModal = function () { this.open = true; }; HTMLDialogElement.prototype.close = function () { this.open = false; };
  URL.createObjectURL = () => "blob:elegida"; URL.revokeObjectURL = () => {};
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); published = [];
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("pasos del Publisher", () => {
  it("no pasa de Visual mientras un beat no tenga imagen: dice cuáles y muestra el primero", () => {
    open([beat("a", "Vanta", true), beat("b", "Lumen", false), beat("c", "Kairo", false)]);
    click(button("Continue"));
    expect(step()).toBe("Visual");
    click(button("Continue"));
    expect(step()).toBe("Visual");
    expect(status()).toBe("2 beats need an image: Lumen and Kairo");
    expect(activeBeat()).toBe("Lumen");
    // La imagen generada representa al beat en la lista, pero no vale para su vídeo.
    expect(host.querySelector('[data-beat="1"] img')?.getAttribute("src")).toBe("data:image/png;base64,b");
    expect(host.querySelector(".pv3-preview img")).toBeNull();
    expect(host.querySelector(".pv3-preview")?.textContent).toContain("This beat has no cover");
    // Tampoco se salta por la barra de pasos.
    click(button("Publish"));
    expect(step()).toBe("Visual");

    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    const choose = () => { Object.defineProperty(input, "files", { value: [new File(["x"], "x.png", { type: "image/png" })], configurable: true }); act(() => { input.dispatchEvent(new Event("change", { bubbles: true })); }); };
    choose();
    expect(host.querySelector(".pv3-preview img")?.getAttribute("src")).toBe("blob:elegida");
    expect(host.querySelector('[data-beat="1"] img')?.getAttribute("src")).toBe("data:image/png;base64,b");
    click(button("Continue"));
    expect(status()).toBe("Choose an image for Kairo to continue");
    expect(activeBeat()).toBe("Kairo");
    choose();
    click(button("Continue"));
    expect(step()).toBe("Metadata");
  });

  it("los días anteriores a hoy salen desactivados; una hora de hoy ya pasada publica al momento y un día vencido pide fecha nueva", () => {
    open([beat("a", "Vanta", true), beat("b", "Lumen", true)]);
    click(button("Publish"));
    expect(step()).toBe("Publish");
    const day = (n: number) => [...host.querySelectorAll<HTMLButtonElement>(".pv3-day")].find((d) => d.querySelector(".pv3-day-number")?.textContent === String(n))!;
    expect(day(9).disabled).toBe(true);
    expect(day(10).disabled).toBe(false);
    expect(host.querySelector<HTMLButtonElement>('[aria-label="Previous month"]')!.disabled).toBe(true);
    // Son las 18:04 y Vanta estaba para hoy a las 18:00.
    expect(status()).toBe("2 beats ready · Vanta publishes right away");
    click(button("Generate & Upload"));
    expect(published[0].map((item) => item.details.publishAt)).toEqual([null, new Date(2026, 11, 11, 18, 0).toISOString()]);

    // El Publisher sigue abierto hasta el día siguiente: la fecha de Vanta ya no vale y no se publica sin avisar.
    act(() => { vi.setSystemTime(new Date(2026, 11, 11, 9, 0)); vi.advanceTimersByTime(20000); });
    expect(status()).toBe("The date of Vanta has passed. Choose a new date.");
    expect(button("Generate & Upload")!.disabled).toBe(true);
  });

  it("un beat ya publicado pide una segunda pulsación antes de publicarse otra vez", () => {
    open([beat("a", "Vanta", true), beat("b", "Lumen", true)], { publishedBefore: { a: new Date(2026, 11, 3, 12, 0).toISOString() } });
    click(button("Publish"));
    click(button("Generate & Upload"));
    expect(published).toHaveLength(0);
    expect(status()).toContain("Vanta was already published on");
    expect(status()).toContain("Press again to publish anyway.");
    click(button("Generate & Upload"));
    expect(published).toHaveLength(1);
  });

  it("sin canal conectado ofrece el de la última vez y dice la zona horaria de la hora", () => {
    open([beat("a", "Vanta", true)], { queue: { ...CONNECTED, channel: null, remembered: { id: "c", name: "Canal", avatarUrl: null } } });
    click(button("Publish"));
    expect(host.textContent).toContain("Reconnect Canal");
    expect(status()).toBe("Reconnect your channel to upload");
    expect(host.textContent).toMatch(/Time · GMT[+-]\d/);
  });
});
