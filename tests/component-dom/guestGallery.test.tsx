// @vitest-environment jsdom
// O2-1/O2-2: la galería de invitado enseña el beat de la caja local y edita sobre él; al querer un segundo pide la
// cuenta sin leer ni guardar nada, y no hace ninguna petición de red.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import GuestGallery from "../../src/features/guest/GuestGallery";
import { createGuestBeatBox, type GuestBeatBox, type GuestBeatMeta } from "../../src/features/guest/guestBeatBox";
import { Playbar } from "../../src/components/Playbar";
import { createWebWavMaster } from "../../src/features/import/webWavMaster";
import { appAlert } from "../../src/lib/dialog";
import { PHONE_QUERY } from "../../src/lib/phone";

const tracked = vi.hoisted(() => [] as string[]);
vi.mock("../../src/features/analytics/analytics", () => ({ track: (event: string) => { tracked.push(event); } }));
// La conversión WAV→MP3 (lamejs) la controla cada prueba; el ID3 de un WAV no aporta nada aquí.
vi.mock("../../src/features/import/webWavMaster", () => ({ createWebWavMaster: vi.fn() }));
vi.mock("../../src/features/import/webAudioMetadata", () => ({ parseId3FromFile: async () => ({ bpm: "", key: "", tags: [], image_base64: null, rating: 0 }) }));
vi.mock("../../src/lib/dialog", async (original) => ({ ...(await original<typeof import("../../src/lib/dialog")>()), appAlert: vi.fn(async () => {}) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const meta = (name: string): GuestBeatMeta => ({ name, bpm: "98", key: "Dm", tags: ["trap"], rating: 4, color: "#111111", color2: "#222222", image_base64: "" });
const audio = () => new Blob(["audio"], { type: "audio/mpeg" });

let root: Root; let host: HTMLElement; let fetcher: ReturnType<typeof vi.fn>; let box: GuestBeatBox;
const open = async () => { await act(async () => { root.render(<GuestGallery box={box} />); await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
const click = async (el: Element | null | undefined) => { if (!el) throw new Error("no está"); await act(async () => { (el as HTMLElement).click(); await new Promise((resolve) => setTimeout(resolve, 0)); }); };

let addresses: Map<string, Blob>;
beforeEach(() => {
  tracked.length = 0;
  vi.mocked(createWebWavMaster).mockReset(); vi.mocked(appAlert).mockClear();
  fetcher = vi.fn(async () => { throw new Error("la galería de invitado no usa la red"); });
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
  let n = 0; addresses = new Map();
  URL.createObjectURL = (blob: Blob | MediaSource) => { const url = `blob:local-${++n}`; addresses.set(url, blob as Blob); return url; }; URL.revokeObjectURL = () => {};
  box = createGuestBeatBox({ idb: null });
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("galería de invitado", () => {
  it("vacía, invita a añadir el primer beat", async () => {
    await open();
    expect(host.querySelector(".bg-catalog-status")?.textContent).toContain("Empty Gallery");
    // La misma cabecera que la Gallery real, con los controles del invitado: inicio, Log in y Sign up.
    // The name carries the small «Beta» label (owner, 23-dic).
    expect([...host.querySelectorAll(".bgs-header a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["beat galerBeta", "/"], ["Log in", "/gallery"], ["Sign up", "/signup"]]);
    expect(host.querySelectorAll("[data-card]")).toHaveLength(0);
    expect(button("Add beat")).toBeDefined();
    expect(fetcher).not.toHaveBeenCalled();
    expect(tracked).toEqual(["guest_gallery_opened"]);
  });
  it("enseña el beat de la caja con sus datos y lo reproduce desde el archivo local", async () => {
    await box.add({ file: audio(), fileName: "vanta.mp3", meta: meta("Vanta") });
    await open();
    const card = host.querySelector("[data-card]")!;
    expect(card.textContent).toContain("Vanta");
    expect(card.textContent).toContain("98");
    expect(host.querySelector('[aria-label="Play Vanta"]')).not.toBeNull();
    expect(host.querySelector(".bg-catalog-status")).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("sin beats deja elegir un archivo; con un beat, querer otro pide la cuenta sin abrir el selector ni guardar nada", async () => {
    await open();
    await click(button("Add beat"));
    expect(host.ownerDocument.body.textContent).toContain("Choose MP3 or WAV");
    expect(host.querySelector('[role="dialog"][aria-label="Create your account to add more beats"]')).toBeNull();

    await act(async () => root.unmount()); root = createRoot(host);
    await box.add({ file: audio(), fileName: "a.mp3", meta: meta("A") });
    await open();
    await click(host.querySelector("button.bgs-add"));
    expect(host.ownerDocument.body.textContent).not.toContain("Choose MP3 or WAV");
    const ask = host.querySelector('[role="dialog"][aria-label="Create your account to add more beats"]')!;
    expect(ask.querySelector("h2")!.textContent).toBe("Create your account to add more beats");
    expect([...ask.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["Log in", "/gallery"], ["Sign up", "/signup"]]);
    expect(tracked).toEqual(["guest_gallery_opened", "add_opened", "guest_gallery_opened", "guest_second_beat_attempted"]);
    // «Not now» deja la galería como estaba, con su beat.
    await click(button("Not now"));
    expect(host.querySelector('[role="dialog"][aria-label="Create your account to add more beats"]')).toBeNull();
    expect(host.querySelectorAll("[data-card]")).toHaveLength(1);
    expect(await box.list()).toHaveLength(1);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("un MP3 arrastrado enseña dónde soltarlo; soltado cuando ya hay un beat pide la cuenta y no se guarda", async () => {
    const drag = async (type: string) => {
      const event = new Event(type, { cancelable: true, bubbles: true });
      const file = new File(["audio"], "nuevo.mp3", { type: "audio/mpeg" });
      Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files: [file], items: [{ kind: "file", type: "audio/mpeg" }] } });
      await act(async () => { window.dispatchEvent(event); await new Promise((resolve) => setTimeout(resolve, 0)); });
    };
    await box.add({ file: audio(), fileName: "a.mp3", meta: meta("A") });
    await open();
    await drag("dragover");
    expect(host.querySelector('[data-testid="catalog-drop-overlay"]')?.textContent).toBe("Drop here to add it as a new beat");
    await drag("drop");
    expect(host.querySelector('[data-testid="catalog-drop-overlay"]')).toBeNull();
    expect(host.querySelector('[role="dialog"][aria-label="Create your account to add more beats"]')).not.toBeNull();
    expect(host.ownerDocument.body.textContent).not.toContain("Choose MP3 or WAV");
    expect(await box.list()).toHaveLength(1);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("un teléfono deja elegir varios archivos: el primero es el beat de la galería y, al guardarlo, se pide la cuenta para los demás", async () => {
    const picker = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      const node = picker(tag);
      if (tag === "input") Object.defineProperty(node, "click", { value: () => {
        if ((node as HTMLInputElement).type !== "file") return;
        Object.defineProperty(node, "files", { value: ["Uno.mp3", "Dos.mp3", "Tres.mp3"].map((name) => new File(["mp3"], name, { type: "audio/mpeg" })) });
        node.dispatchEvent(new Event("change"));
      } });
      return node;
    }) as typeof document.createElement);
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === PHONE_QUERY, addEventListener() {}, removeEventListener() {} }));
    await open();
    await click(button("Add beat"));
    await click([...document.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Choose MP3 or WAV")));
    expect(host.querySelector('[role="dialog"][aria-label="Create your account to add more beats"]')).toBeNull();
    await click(button("Save and finish"));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect((await box.list()).map((guest) => guest.meta.name)).toEqual(["Uno"]);
    expect(host.querySelector('[role="dialog"][aria-label="Create your account to add more beats"]')).not.toBeNull();
    expect(tracked).toEqual(["guest_gallery_opened", "add_opened", "review_opened", "guest_beat_added", "guest_second_beat_attempted"]);
    vi.restoreAllMocks();
  });
  it("en un teléfono suena en el reproductor de teléfono, con su «+», y no ofrece nada que no haga", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === PHONE_QUERY, addEventListener() {}, removeEventListener() {} }));
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    await Playbar.preload(); // la trae la galería en reposo
    await open();
    expect(host.querySelector(".bg-catalog-status")!.textContent).not.toContain("Drop");
    await act(async () => root.unmount()); root = createRoot(host);
    await box.add({ file: audio(), fileName: "a.mp3", meta: meta("A") });
    await open();
    await click(host.querySelector('[aria-label="Play A"]'));
    expect(host.querySelector(".bg-playbar")).toBeNull();
    expect(host.querySelector(".bgp-mini")!.textContent).toContain("A");
    await click(host.querySelector('.bgp-dock [aria-label="Add beat"]'));
    expect(host.querySelector('[role="dialog"][aria-label="Create your account to add more beats"]')).not.toBeNull();
    await click(button("Not now"));
    await click(host.querySelector('[aria-label="More options for A"]'));
    expect(document.body.textContent).toContain("Remove from library");
    expect(document.body.textContent).not.toContain("Add to queue");
    vi.restoreAllMocks();
  });
  it("al salir de la galería el beat que sonaba se detiene y su reproductor se libera", async () => {
    const made: HTMLAudioElement[] = [];
    const RealAudio = globalThis.Audio;
    vi.stubGlobal("Audio", function Audio() { const element = new RealAudio(); made.push(element); return element; });
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    await box.add({ file: audio(), fileName: "a.mp3", meta: meta("A") });
    await open();
    await click(host.querySelector('[aria-label="Play A"]'));
    expect(made).toHaveLength(1);
    expect(made[0].getAttribute("src") ?? made[0].src).toContain("blob:local-");
    pause.mockClear();
    await act(async () => root.unmount()); root = createRoot(host);
    expect(pause).toHaveBeenCalled();
    expect(made[0].getAttribute("src")).toBeNull();
    vi.restoreAllMocks();
  });
  describe("un WAV suena en cuanto se guarda, sin esperar a su MP3", () => {
    const wavFile = () => new File(["RIFF-wav"], "Night Drive.wav", { type: "audio/wav" });
    const mp3File = () => new File(["mp3"], "Night Drive.mp3", { type: "audio/mpeg" });
    let made: HTMLAudioElement[];
    // La conversión no termina hasta que la prueba lo diga.
    let convert: { finish(master: File): void; fail(error: Error): void; signal(): AbortSignal };
    beforeEach(() => {
      made = [];
      const RealAudio = globalThis.Audio;
      vi.stubGlobal("Audio", function Audio() { const element = new RealAudio(); made.push(element); return element; });
      vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
      vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
      vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
      let settle!: { resolve(master: File): void; reject(error: Error): void };
      vi.mocked(createWebWavMaster).mockImplementation(() => new Promise<File>((resolve, reject) => { settle = { resolve, reject }; }));
      convert = { finish: (master) => settle.resolve(master), fail: (error) => settle.reject(error), signal: () => vi.mocked(createWebWavMaster).mock.calls[0][1]! };
    });
    // El reproductor se suelta antes de quitar los dobles de <audio> (jsdom no implementa load).
    afterEach(() => { act(() => root.unmount()); root = createRoot(host); vi.restoreAllMocks(); });
    const settle = async () => { await act(async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0)); }); };
    /** Suelta el WAV en la galería vacía: se abre su revisión y empieza su conversión. */
    const dropWav = async (file: File) => {
      await open();
      const event = new Event("drop", { cancelable: true, bubbles: true });
      Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files: [file], items: [{ kind: "file", type: file.type }] } });
      await act(async () => { window.dispatchEvent(event); await new Promise((resolve) => setTimeout(resolve, 0)); });
    };
    /** Suelta el WAV y guarda la revisión tal cual, antes de que acabe su conversión. */
    const dropAndSave = async (file: File) => { await dropWav(file); await click(button("Save and finish")); await settle(); };
    const playing = () => made[0]?.getAttribute("src");

    it("se guarda y se reproduce desde el WAV mientras se hace el MP3; al llegar, el MP3 queda guardado sin cortar lo que suena", async () => {
      const wav = wavFile();
      await dropAndSave(wav);
      expect(createWebWavMaster).toHaveBeenCalledTimes(1);
      const [kept] = await box.list();
      expect(kept).toMatchObject({ file: null, wav: { file: wav, fileName: "Night Drive.wav" }, meta: { name: "Night Drive" } });
      // La revisión se cerró sin error: nada de «still being prepared».
      expect(document.querySelector("[data-review]")).toBeNull();
      expect(document.querySelector(".bgo-error")).toBeNull();

      await click(host.querySelector('[aria-label="Play Night Drive"]'));
      expect(addresses.get(playing()!)).toBe(wav);

      const master = mp3File();
      await act(async () => { convert.finish(master); });
      await settle();
      expect(await box.list()).toEqual([expect.objectContaining({ file: master, fileName: "Night Drive.mp3", wav: { file: wav, fileName: "Night Drive.wav" } })]);
      // Lo que ya sonaba sigue con el WAV; la importación del navegador quedó liberada.
      expect(addresses.get(playing()!)).toBe(wav);
      expect(convert.signal().aborted).toBe(true);
      expect(appAlert).not.toHaveBeenCalled();
    });
    it("un WAV que no se puede convertir sale de la galería con un solo aviso y deja de sonar", async () => {
      await dropAndSave(wavFile());
      await click(host.querySelector('[aria-label="Play Night Drive"]'));
      expect(playing()).toContain("blob:local-");

      await act(async () => { convert.fail(new Error("The WAV must contain mono or stereo audio.")); });
      await settle();
      expect(await box.list()).toEqual([]);
      expect(host.querySelectorAll("[data-card]")).toHaveLength(0);
      expect(playing()).toBeNull();
      expect(appAlert).toHaveBeenCalledTimes(1);
      expect(vi.mocked(appAlert).mock.calls[0][0]).toMatchObject({ title: "Import failed" });
    });
    it("si la conversión ya falló al guardar, el beat no entra ni cuenta como añadido, y la revisión dice por qué", async () => {
      await dropWav(wavFile());
      await act(async () => { convert.fail(new Error("Could not convert WAV to MASTER MP3 at 320 kbps. Unable to decode audio data")); });
      await settle();
      await click(button("Save and finish"));
      await settle();
      expect(await box.list()).toEqual([]);
      expect(host.querySelectorAll("[data-card]")).toHaveLength(0);
      expect(tracked).not.toContain("guest_beat_added");
      // La revisión sigue abierta con el motivo, como antes de poder guardar un WAV sin su MP3.
      expect(document.querySelector("[data-review]")).not.toBeNull();
      expect(document.querySelector(".bgo-error")?.textContent).toContain("Unable to decode audio data");
    });
    it("salir de la galería detiene la conversión; el beat queda guardado con su WAV para que la cuenta haga el MP3", async () => {
      const wav = wavFile();
      await dropAndSave(wav);
      await act(async () => root.unmount()); root = createRoot(host);
      expect(convert.signal().aborted).toBe(true);
      await act(async () => { convert.finish(mp3File()); });
      await settle();
      expect(await box.list()).toEqual([expect.objectContaining({ file: null, wav: { file: wav, fileName: "Night Drive.wav" } })]);
      expect(appAlert).not.toHaveBeenCalled();
    });
  });
  it("avisa cuando el navegador no pudo guardar el beat", async () => {
    await box.add({ file: audio(), fileName: "a.mp3", meta: meta("A") });
    await open();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("could not save your beat");
  });
});
