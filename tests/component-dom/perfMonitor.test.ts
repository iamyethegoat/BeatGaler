// @vitest-environment jsdom
// Ola 0 — Monitor de rendimiento oculto: guarda los bloqueos (≥100 ms) con su contexto y la latencia de las reproducciones; se lee solo
// escribiendo `beatgalerreport` en la consola (devuelve el texto e intenta copiarlo). Nunca escribe en la consola, no nombra al proveedor de
// almacenamiento y se conserva en este navegador (pagehide / cada 10 s) para leerlo tras recargar.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Monitor = typeof import("../../src/features/perf/perfMonitor");
const KEY = "beatgaler:perf-report:v1";
let observers: Array<{ type?: string; emit: (entries: unknown[]) => void }> = [];
function stubObserver(types: string[]) {
  observers = [];
  vi.stubGlobal("PerformanceObserver", class {
    static supportedEntryTypes = types;
    private readonly slot: { type?: string; emit: (entries: unknown[]) => void };
    constructor(cb: (list: { getEntries(): unknown[] }) => void) { this.slot = { emit: (entries) => cb({ getEntries: () => entries }) }; observers.push(this.slot); }
    observe(o: { type: string }) { this.slot.type = o.type; }
    disconnect() {}
  });
}
async function fresh(): Promise<Monitor> { vi.resetModules(); return import("../../src/features/perf/perfMonitor"); }
const report = () => (window as unknown as { beatgalerreport: string }).beatgalerreport;
const consoleSpies = () => (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));

let writeText: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("perfMonitor", () => {
  it("registra los fotogramas largos con contexto, sin escribir en la consola ni nombrar al proveedor; el informe se copia", async () => {
    stubObserver(["long-animation-frame", "longtask"]);
    const spies = consoleSpies();
    const m = await fresh();
    m.registerPerfSource("media", () => ({ artworkQueued: 7, artworkRunning: 4 }));
    m.installPerfMonitor();
    const loaf = observers.find((o) => o.type === "long-animation-frame")!;
    expect(observers.some((o) => o.type === "longtask")).toBe(false);
    loaf.emit([
      { startTime: 1000, duration: 250, blockingDuration: 180, renderStart: 1200, scripts: [{ invoker: "TimerHandler:setTimeout", sourceURL: "https://beatgaler.com/assets/telegram-chunk.js?v=1", sourceFunctionName: "mtcuteRead", duration: 200 }] },
      { startTime: 2000, duration: 60, scripts: [] }, // por debajo del umbral
    ]);
    const text = report();
    expect(text).toContain("frame 250 ms (blocking 180 ms) render 50 ms");
    expect(text).toContain('media={"artworkQueued":7,"artworkRunning":4}');
    expect(text).toContain("Freezes ≥100 ms, newest first (1)");
    expect(text).not.toMatch(/telegram|mtcute|mtproto/i);
    expect(writeText).toHaveBeenCalledWith(text);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("latencia de reproducción hasta `playing`; se guarda al ocultar la página y la visita siguiente la ve", async () => {
    stubObserver(["long-animation-frame"]);
    let now = 0; vi.spyOn(performance, "now").mockImplementation(() => now);
    const m = await fresh(); m.installPerfMonitor();
    const note = m.notePlay();
    now = 120; note.set({ beat: "beat-123", accessMs: note.elapsed(), mode: "stream", prefix: "hit" });
    now = 180; note.set({ firstAppendMs: note.elapsed() });
    now = 300; window.dispatchEvent(new CustomEvent("beatgaler:audio-playing", { detail: { beatId: "beat-123" } }));
    expect(report()).toContain("beat=beat-123 stream access=120ms prefix=hit firstAppend=180ms playing=300ms");
    expect(localStorage.getItem(KEY)).toBeNull();
    window.dispatchEvent(new Event("pagehide"));
    const saved = JSON.parse(localStorage.getItem(KEY)!);
    expect(saved).toMatchObject({ v: 1, plays: [{ beat: "beat-123", accessMs: 120, firstAppendMs: 180, playingMs: 300 }] });

    const next = await fresh(); next.installPerfMonitor();
    expect(report()).toContain("Previous visit");
    expect(report()).toContain("beat=beat-123");
  });

  it("sin long-animation-frame: longtask + reloj de retraso del bucle de eventos; se guarda cada 10 s si hay algo nuevo", async () => {
    stubObserver(["longtask"]);
    let now = 0; vi.spyOn(performance, "now").mockImplementation(() => now);
    const m = await fresh(); m.installPerfMonitor();
    observers.find((o) => o.type === "longtask")!.emit([{ startTime: 5, duration: 140 }]);
    now = 1450; vi.advanceTimersByTime(1000); // el tic de 1 s llega 450 ms tarde
    const text = report();
    expect(text).toContain("task 140 ms");
    expect(text).toContain("drift 450 ms");
    vi.advanceTimersByTime(10_000);
    expect(JSON.parse(localStorage.getItem(KEY)!).events.map((e: { kind: string }) => e.kind)).toEqual(["task", "drift"]);
  });

  it("el informe no es una propiedad visible de window (no aparece al listar) y sin PerformanceObserver no falla", async () => {
    vi.stubGlobal("PerformanceObserver", undefined);
    const m = await fresh(); m.installPerfMonitor();
    expect(Object.keys(window)).not.toContain("beatgalerreport");
    expect(typeof report()).toBe("string");
  });
});
