// @vitest-environment jsdom
// Ola 0 — Rendimiento de la Gallery: el avance de la canción (timeupdate, ~4 por segundo) y un desplazamiento que no cambia las filas
// visibles no vuelven a dibujar las BeatCards; la barra de progreso de la Playbar sí avanza. Se cuentan los renders reales de la tarjeta
// (su portada `Artwork gallery`) sobre el Shell y los servicios reales con los dobles del catálogo. Etiqueta: FAKES.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const renders = vi.hoisted(() => ({ gallery: 0 }));
vi.mock("../../src/components/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/components/ui")>()),
  Artwork: (props: { gallery?: boolean }) => { if (props.gallery) renders.gallery++; return null; },
}));
import { CatalogAppShell } from "../../src/features/library/catalog/CatalogAppShell";
import { ClockedPlayer } from "../../src/components/Player";
import { useAudio } from "../../src/hooks/useAudio";
import { mountEditHarness, type EditHarness } from "../helpers/catalogEditHarness";
import type { Beat } from "../../src/types";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Elemento de audio mínimo: el motor real (useAudio) le añade sus oyentes; la prueba emite `timeupdate`. */
class FakeAudio extends EventTarget {
  static last: FakeAudio | null = null;
  src = ""; currentSrc = ""; currentTime = 0; duration = Number.NaN; paused = true; volume = 1; muted = false; loop = false; readyState = 0; error = null;
  constructor() { super(); FakeAudio.last = this; }
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
  load() {}
  removeAttribute() {}
}
async function tick(audio: FakeAudio, currentTime: number, duration = 100) {
  audio.currentTime = currentTime; audio.duration = duration;
  await act(async () => { audio.dispatchEvent(new Event("timeupdate")); });
}

let h: EditHarness | null = null;
beforeEach(() => {
  vi.useFakeTimers();
  renders.gallery = 0; FakeAudio.last = null;
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
afterEach(async () => { await h?.teardown(); h = null; vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("Gallery sin tormentas de render", () => {
  it("el avance de la canción no vuelve a dibujar ninguna BeatCard", async () => {
    h = await mountEditHarness({ n: 12 }, (props) => <CatalogAppShell {...props} />);
    await h.flush();
    const cards = h.host.querySelectorAll("[data-catalog-ordinal]").length;
    expect(cards).toBeGreaterThan(0);
    expect(renders.gallery).toBeGreaterThanOrEqual(cards);
    const audio = FakeAudio.last!;
    expect(audio).toBeTruthy();

    const before = renders.gallery;
    for (let s = 1; s <= 8; s++) await tick(audio, s * 0.25); // dos segundos de reproducción
    expect(renders.gallery - before).toBe(0);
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
  const beat = { id: "b1", name: "Beat", bpm: "120", key: "cm", tags: [], rating: 0, cloud_status: "SYNCED", path: "", added_at: 1 } as unknown as Beat;
  const noop = () => undefined;

  it("la barra de progreso sigue la posición; el resto de la página no se vuelve a dibujar", async () => {
    let pageRenders = 0;
    function Page() {
      const audio = useAudio();
      pageRenders++;
      return (
        <ClockedPlayer beat={beat} playing={audio.state.isPlaying} clock={audio.clock} volume={audio.state.volume} queue={[]} currentIndex={-1}
          showQueue={false} canShowQueue={false} shuffleEnabled={false} repeatMode="off" onToggle={noop} onSeek={noop} onPrev={noop} onNext={noop}
          onVolumeChange={noop} onToggleShuffle={noop} onCycleRepeat={noop} onToggleQueue={noop} onPlayQueueIndex={noop} canAddBeat={false} onAddBeat={noop}
          onDetail={noop} onEdit={noop} onDelete={noop} onAddToQueue={noop} />
      );
    }
    const host = document.createElement("div"); document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => { root.render(<Page />); });
      const fill = () => host.querySelector<HTMLElement>("[data-testid='player-scrubber'] > div > div")!.style.width;
      expect(fill()).toBe("0%");
      const audio = FakeAudio.last!;
      const settled = pageRenders;
      await tick(audio, 20);
      expect(fill()).toBe("20%");
      await tick(audio, 50);
      expect(fill()).toBe("50%");
      expect(pageRenders).toBe(settled);
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
    }
  });
});
