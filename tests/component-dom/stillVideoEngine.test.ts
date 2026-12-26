// P-3: el motor de vídeo visto desde la página: arranca el trabajo en segundo plano, cuenta el progreso, entrega el
// vídeo y lo detiene al cancelar. La codificación de verdad necesita un navegador real.
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderStillBeatVideo } from "../../src/features/publishing/stillVideoEngine";

class FakeWorker {
  static last: FakeWorker;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  posted: unknown[] = [];
  terminated = false;
  constructor(public url: URL, public options: { type: string }) { FakeWorker.last = this; }
  postMessage(message: unknown) { this.posted.push(message); }
  terminate() { this.terminated = true; }
  say(data: unknown) { this.onmessage?.({ data }); }
}
const audio = new Blob(["audio"]);
const artwork = new Blob(["cover"]);
const start = (signal = new AbortController().signal) => {
  vi.stubGlobal("Worker", FakeWorker);
  const progress = vi.fn();
  const video = renderStillBeatVideo(audio, artwork, signal, progress);
  return { video, progress, worker: FakeWorker.last };
};
afterEach(() => { vi.unstubAllGlobals(); });

describe("motor de vídeo de imagen fija", () => {
  it("entrega al trabajo en segundo plano el audio y la portada, y devuelve el vídeo MP4 que produce", async () => {
    const { video, progress, worker } = start();
    expect(worker.options).toEqual({ type: "module" });
    expect(String(worker.url)).toMatch(/stillVideoWorker/);
    expect(worker.posted).toEqual([{ audio, artwork }]);
    worker.say({ type: "progress", percent: 40 });
    worker.say({ type: "progress", percent: 90 });
    expect(progress.mock.calls).toEqual([[40], [90]]);
    worker.say({ type: "done", video: new Uint8Array([1, 2, 3]).buffer });
    const result = await video;
    expect(result.type).toBe("video/mp4");
    expect(result.size).toBe(3);
    expect(worker.terminated).toBe(true);
  });
  it("cuenta el motivo cuando el trabajo falla y lo deja parado", async () => {
    const { video, worker } = start();
    worker.say({ type: "error", message: "This beat's audio could not be read." });
    await expect(video).rejects.toThrow("This beat's audio could not be read.");
    expect(worker.terminated).toBe(true);
  });
  it("si el trabajo se rompe sin explicación, falla con un aviso general", async () => {
    const { video, worker } = start();
    worker.onerror?.();
    await expect(video).rejects.toThrow("Could not generate the video.");
    expect(worker.terminated).toBe(true);
  });
  it("cancelar detiene el trabajo en el acto", async () => {
    const controller = new AbortController();
    const { video, worker } = start(controller.signal);
    expect(worker.terminated).toBe(false);
    controller.abort();
    await expect(video).rejects.toThrow("Video generation cancelled.");
    expect(worker.terminated).toBe(true);
  });
  it("con la cancelación ya pedida no arranca nada", async () => {
    const controller = new AbortController();
    controller.abort();
    const Spy = vi.fn();
    vi.stubGlobal("Worker", Spy);
    await expect(renderStillBeatVideo(audio, artwork, controller.signal, () => {})).rejects.toThrow("Video generation cancelled.");
    expect(Spy).not.toHaveBeenCalled();
  });
});
