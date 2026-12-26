// @vitest-environment jsdom
// Rendimiento de la Gallery: mientras suena un beat, su avance (timeupdate, ~4 por segundo) no vuelve a dibujar la página (Shell),
// las BeatCards ni el cuerpo de la Playbar: solo su barra de progreso, que sí avanza. Un desplazamiento que no cambia las filas visibles
// tampoco redibuja las tarjetas. Se cuentan renders reales: el Shell (su hook de scope), la portada de cada tarjeta (`Artwork gallery`) y la
// de la Playbar (`Artwork` de 48 px), sobre el Shell y los servicios reales con los dobles del catálogo. Etiqueta: FAKES.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const renders = vi.hoisted(() => ({ shell: 0, gallery: 0, playbar: 0 }));
vi.mock("../../src/components/Artwork", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/components/Artwork")>()),
  Artwork: (props: { gallery?: boolean; size?: number }) => { if (props.gallery) renders.gallery++; else if (props.size === 48) renders.playbar++; return null; },
}));
vi.mock("../../src/features/library/catalog/useCatalogGalleryScope", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/features/library/catalog/useCatalogGalleryScope")>();
  return { ...real, useCatalogGalleryScope: (...args: Parameters<typeof real.useCatalogGalleryScope>) => { renders.shell++; return real.useCatalogGalleryScope(...args); } };
});
import { CatalogAppShell } from "../../src/features/library/catalog/CatalogAppShell";
import Player from "../../src/components/Player";
import { useAudio } from "../../src/hooks/useAudio";
import { mountEditHarness, type EditHarness } from "../helpers/catalogEditHarness";
import { FakeAudio } from "../helpers/fakeAudio";
import type { Beat } from "../../src/types";
import { bringGalleryPieces } from "../helpers/galleryPieces";

beforeAll(bringGalleryPieces, 30_000);

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fillOf = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-testid='player-scrubber'] > div > div")?.style.width;
async function tick(audio: FakeAudio, currentTime: number, duration = 100) {
  audio.currentTime = currentTime; audio.duration = duration;
  await act(async () => { audio.dispatchEvent(new Event("timeupdate")); });
}

let h: EditHarness | null = null;
beforeEach(() => {
  vi.useFakeTimers();
  renders.shell = 0; renders.gallery = 0; renders.playbar = 0; FakeAudio.instances = [];
  vi.stubGlobal("Audio", FakeAudio);
  let blobs = 0; // jsdom no crea URLs de blob: el cliente de medios las necesita para la fuente del beat
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: () => `blob:fake-${++blobs}` });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: () => {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
afterEach(async () => { await h?.teardown(); h = null; vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("Gallery sin tormentas de render", () => {
  it("mientras suena un beat, su avance no vuelve a dibujar la página, las BeatCards ni la Playbar: solo la barra de progreso", async () => {
    h = await mountEditHarness({ n: 12 }, (props) => <CatalogAppShell {...props} />);
    await h.flush();
    const cards = h.host.querySelectorAll("[data-catalog-ordinal]").length;
    expect(cards).toBeGreaterThan(0);
    expect(renders.gallery).toBeGreaterThanOrEqual(cards);
    const dto = h.services.store.getSnapshot().blocks[0].items[0];
    await act(async () => { await h!.services.playback.play({ beatId: dto.id, version: dto.version, fileId: dto.playback?.fileId ?? null }); });
    await h.flush();
    const audio = FakeAudio.instances.at(-1)!;
    expect(audio.src).toBe(h.services.playback.getSnapshot().source?.url);
    expect(fillOf(h.host)).toBe("0%"); // la Playbar está montada

    const before = { ...renders };
    for (let s = 1; s <= 8; s++) await tick(audio, s * 10); // cada tic avanza un 10 %
    expect(fillOf(h.host)).toBe("80%");
    expect(renders).toEqual(before);
  });

  it("un desplazamiento que no cambia las filas visibles no vuelve a dibujar las tarjetas", async () => {
    h = await mountEditHarness({ n: 12 }, (props) => <CatalogAppShell {...props} />);
    await h.flush();
    const scroller = h.host.querySelector<HTMLElement>("[data-library-scroll]")!;
    const before = renders.gallery;
    for (let i = 0; i < 5; i++) await act(async () => { scroller.dispatchEvent(new Event("scroll")); await vi.advanceTimersByTimeAsync(20); });
    expect(renders.gallery - before).toBe(0);
  });

  it("un cambio de la página que no toca las tarjetas (abrir «Add beat») no las vuelve a dibujar", async () => {
    h = await mountEditHarness({ n: 12 }, (props) => <CatalogAppShell {...props} />);
    await h.flush();
    const add = h.host.querySelector<HTMLButtonElement>("button.bgs-add");
    expect(add).toBeTruthy();
    const before = renders.gallery;
    await act(async () => { add!.click(); await vi.advanceTimersByTimeAsync(20); });
    expect(h.host.querySelector("[data-catalog-ordinal]")).toBeTruthy();
    expect(renders.gallery - before).toBe(0);
  });
});

describe("Playbar con el reloj del motor", () => {
  const beat = { id: "b1", name: "Beat", bpm: "120", key: "cm", tags: [], rating: 0, path: "", added_at: 1 } as unknown as Beat;
  const noop = () => undefined;

  it("solo la barra de progreso sigue la posición; ni la Playbar ni la página se vuelven a dibujar", async () => {
    let pageRenders = 0;
    function Page() {
      const audio = useAudio();
      pageRenders++;
      return (
        <Player beat={beat} playing={audio.state.isPlaying} clock={audio.clock} volume={audio.state.volume} queue={[]} currentIndex={-1}
          showQueue={false} canShowQueue={false} shuffleEnabled={false} repeatMode="off" onToggle={noop} onSeek={noop} onPrev={noop} onNext={noop}
          onVolumeChange={noop} onToggleShuffle={noop} onCycleRepeat={noop} onToggleQueue={noop} onPlayQueueIndex={noop} onAddBeat={noop}
 onEdit={noop} onDelete={noop} onAddToQueue={noop} />
      );
    }
    const host = document.createElement("div"); document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => { root.render(<Page />); });
      expect(fillOf(host)).toBe("0%");
      const audio = FakeAudio.instances.at(-1)!;
      const settled = { page: pageRenders, playbar: renders.playbar };
      await tick(audio, 20);
      expect(fillOf(host)).toBe("20%");
      await tick(audio, 50);
      expect(fillOf(host)).toBe("50%");
      expect({ page: pageRenders, playbar: renders.playbar }).toEqual(settled); // ni la página ni el cuerpo de la Playbar
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
    }
  });
});
