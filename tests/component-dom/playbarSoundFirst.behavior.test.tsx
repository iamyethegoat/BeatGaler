// @vitest-environment jsdom
// The sound comes first (owner, 2026-12-16: the first Play took ~20 s on a modest laptop while the playbar's glass compiled its
// shaders on the page's thread). Behaviour checked here, with a fake WebGL2 context that records every call:
//  - the glass creates no WebGL context before the first sound of the page (or before its maximum wait);
//  - its shaders are queued at once and no compile/link result (the read that blocks) is asked before the driver reports them done;
//  - the driver gets only the step of the vendored shader that the glass draws (its nine debugging steps were most of the compile);
//  - a host that leaves while they compile frees them; the audio engine marks the first sound only for a real beat.
import React, { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAudio } from "../helpers/fakeAudio";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPLETION_STATUS_KHR = 0x91b1;
const RESULT_READS = new Set(["getShaderParameter", "getProgramParameter:LINK_STATUS", "getShaderInfoLog", "getProgramInfoLog", "getActiveUniform", "getActiveAttrib"]);

/** A WebGL2 context that answers like a driver and logs the calls. `compiled` says whether the parallel compile has finished. */
function fakeGl({ parallel = true } = {}) {
  const log: string[] = [];
  const state = { compiled: false, lost: false, deletedPrograms: 0, sources: [] as string[] };
  let ids = 0;
  const constants = new Map<string, number>();
  const constant = (name: string) => { if (!constants.has(name)) constants.set(name, 0x1000 + constants.size); return constants.get(name)!; };
  const named = (value: number) => [...constants.entries()].find(([, v]) => v === value)?.[0] ?? String(value);
  const methods: Record<string, (...args: unknown[]) => unknown> = {
    getExtension: (name) => {
      if (name === "KHR_parallel_shader_compile") return parallel ? { COMPLETION_STATUS_KHR } : null;
      return { loseContext() { state.lost = true; } };
    },
    getProgramParameter: (_program, pname) => {
      if (pname === COMPLETION_STATUS_KHR) return state.compiled;
      const name = named(pname as number);
      log.push(`getProgramParameter:${name}`);
      return name === "LINK_STATUS" ? true : 0;
    },
    getShaderParameter: () => { log.push("getShaderParameter"); return true; },
    checkFramebufferStatus: () => constant("FRAMEBUFFER_COMPLETE"),
    getAttribLocation: () => 0,
    isContextLost: () => state.lost,
    deleteProgram: () => { state.deletedPrograms++; },
    shaderSource: (_shader, text) => { state.sources.push(String(text)); },
    getAttachedShaders: () => [],
    getVertexAttrib: () => null,
  };
  const gl = new Proxy({ canvas: { width: 2, height: 2 } } as Record<string, unknown>, {
    get(target, prop) {
      if (typeof prop !== "string") return undefined;
      if (prop in target) return target[prop];
      if (/^[A-Z0-9_]+$/.test(prop)) return constant(prop);
      return (...args: unknown[]) => {
        if (!["getProgramParameter", "getShaderParameter"].includes(prop)) log.push(prop);
        return methods[prop] ? methods[prop](...args) : { id: ++ids };
      };
    },
  });
  return { gl: gl as unknown as WebGL2RenderingContext, log, state };
}

const firstResultRead = (log: string[]) => log.findIndex((call) => RESULT_READS.has(call));

let root: Root | null = null;
beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("MultiPassRenderer.create", () => {
  const configs = [
    { name: "a", shader: { vertex: "v", fragment: "fa" } },
    { name: "b", shader: { vertex: "v", fragment: "fb" }, inputs: { u_prev: "a" }, resolutionScale: .5 },
    { name: "c", shader: { vertex: "v", fragment: "fc" }, outputToScreen: true },
  ];

  it("queues every shader, then reads no result until the driver reports the compile done", async () => {
    const { MultiPassRenderer } = await import("../../src/features/playback/playbar/engine/GLUtils");
    const { gl, log, state } = fakeGl();
    const canvas = { getContext: () => gl } as unknown as HTMLCanvasElement;
    let waits = 0;
    const wait = async () => { waits++; if (waits === 3) state.compiled = true; };
    const renderer = await MultiPassRenderer.create(canvas, configs, wait);
    expect(renderer).toBeInstanceOf(MultiPassRenderer);
    expect(waits).toBe(3);
    const links = log.flatMap((call, index) => (call === "linkProgram" ? [index] : []));
    expect(links).toHaveLength(3);
    // All three programs are linked before the first result is read, and that read comes after the driver said "done".
    expect(firstResultRead(log)).toBeGreaterThan(links[2]);
  });

  it("without the parallel extension still leaves the click's task before reading a result", async () => {
    const { MultiPassRenderer } = await import("../../src/features/playback/playbar/engine/GLUtils");
    const { gl, log } = fakeGl({ parallel: false });
    const canvas = { getContext: () => gl } as unknown as HTMLCanvasElement;
    let readsBeforeWait = -1;
    await MultiPassRenderer.create(canvas, configs, async () => { readsBeforeWait = firstResultRead(log); });
    expect(readsBeforeWait).toBe(-1);
    expect(firstResultRead(log)).toBeGreaterThan(-1);
  });

  it("an abandoned build frees the programs it queued and reads nothing", async () => {
    const { MultiPassRenderer } = await import("../../src/features/playback/playbar/engine/GLUtils");
    const { gl, log, state } = fakeGl();
    const canvas = { getContext: () => gl } as unknown as HTMLCanvasElement;
    await expect(MultiPassRenderer.create(canvas, configs, async () => { throw new Error("left"); })).rejects.toThrow("left");
    expect(state.deletedPrograms).toBe(3);
    expect(firstResultRead(log)).toBe(-1);
  });
});

describe("PlaybarMaterial", () => {
  /** Mounts the glass on a host and counts the WebGL2 contexts the page asks for. */
  async function mountGlass() {
    vi.stubGlobal("WebGL2RenderingContext", class {});
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const fake = fakeGl();
    const webgl = vi.fn(() => fake.gl);
    const original = HTMLCanvasElement.prototype.getContext;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement, kind: string, ...rest: unknown[]) {
      if (kind === "webgl2") return webgl() as never;
      if (kind === "2d") return { clearRect() {}, fillRect() {}, drawImage() {} } as never;
      return (original as (...a: unknown[]) => unknown).call(this, kind, ...rest) as never;
    } as typeof HTMLCanvasElement.prototype.getContext);
    const firstSound = await import("../../src/features/playback/firstSound");
    const { default: PlaybarMaterial } = await import("../../src/features/playback/playbar/PlaybarMaterial");
    function Host() {
      const ref = useRef<HTMLDivElement>(null);
      return <div ref={ref} className="bg-playbar"><PlaybarMaterial hostRef={ref} /></div>;
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root!.render(<Host />));
    return { webgl, fake, firstSound, host: () => container.querySelector<HTMLElement>(".bg-playbar")! };
  }

  it("creates no WebGL context until the first sound, then builds the glass", async () => {
    const { webgl, fake, firstSound, host } = await mountGlass();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(webgl).not.toHaveBeenCalled();
    expect(host().dataset.studioMaterial).toBeUndefined(); // the CSS glass stays meanwhile

    await act(async () => { firstSound.markSoundStarted(); });
    expect(webgl).toHaveBeenCalled();
    expect(firstResultRead(fake.log)).toBe(-1); // compiling: nothing read yet
    fake.state.compiled = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(firstResultRead(fake.log)).toBeGreaterThan(-1);
  });

  it("hands the driver only the preset's step of the vendored shader, not its ten debugging steps", async () => {
    const { fake, firstSound } = await mountGlass();
    await act(async () => { firstSound.markSoundStarted(); });
    const main = fake.state.sources.filter((text) => text.includes("studioSample"));
    expect(main).toHaveLength(1);
    expect(main[0]).toMatch(/^const int STEP = 9;$/m);
    expect(main[0]).not.toMatch(/uniform int STEP/);
  });

  it("builds anyway if no sound comes", async () => {
    const { webgl } = await mountGlass();
    await act(async () => { await vi.advanceTimersByTimeAsync(3900); });
    expect(webgl).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(webgl).toHaveBeenCalled();
  });

  it("a host that leaves while its shaders compile frees them", async () => {
    const { fake, firstSound } = await mountGlass();
    await act(async () => { firstSound.markSoundStarted(); });
    await act(async () => root!.unmount());
    root = null;
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(fake.state.deletedPrograms).toBe(5);
    expect(firstResultRead(fake.log)).toBe(-1);
  });
});

describe("useAudio and the first sound", () => {
  it("marks the first sound for a playing beat, not for the silent gesture that unlocks audio", async () => {
    vi.stubGlobal("Audio", FakeAudio);
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: () => "blob:silent-gesture" });
    FakeAudio.instances = [];
    vi.doMock("../../src/platform", () => ({ platform: { media: { resolveUrl: (path: string) => path, releasePlayback: () => {} } } }));
    const firstSound = await import("../../src/features/playback/firstSound");
    const { useAudio } = await import("../../src/hooks/useAudio");
    let engine!: ReturnType<typeof useAudio>;
    function Probe() { engine = useAudio(); return null; }
    const container = document.createElement("div");
    root = createRoot(container);
    await act(async () => root!.render(<Probe />));
    const ran = vi.fn();
    firstSound.afterFirstSound(ran, 60_000);

    await act(async () => { await engine.armPlaybackGesture(); });
    expect(ran).not.toHaveBeenCalled();

    await act(async () => { engine.play("beat-1", ["blob:beat-1"]); });
    expect(ran).toHaveBeenCalledTimes(1);
  });
});
