import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebWavMaster } from "../../src/features/import/webWavMaster";
import { UnconvertibleWavError } from "../../src/features/import/unconvertibleWavError";
import type { WavToMp3Message } from "../../src/features/import/wavToMp3Worker";

// jsdom has no Workers: this one answers what each test says. The conversion itself is in tests/unit/wavToMp3.test.ts.
class FakeWorker {
  static made: FakeWorker[] = [];
  onmessage: ((event: { data: WavToMp3Message }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  postMessage = vi.fn();
  terminate = vi.fn();
  constructor() { FakeWorker.made.push(this); }
}
beforeEach(() => { FakeWorker.made = []; vi.stubGlobal("Worker", FakeWorker); });
afterEach(() => vi.unstubAllGlobals());

const wav = new File(["wav"], "Beat.wav", { type: "audio/wav", lastModified: 77 });
async function convert(answer: (worker: FakeWorker) => void, signal?: AbortSignal) {
  const done = createWebWavMaster(wav, signal).then((master) => ({ master, error: null }), (error: Error) => ({ master: null, error }));
  const worker = await vi.waitFor(() => { expect(FakeWorker.made).toHaveLength(1); return FakeWorker.made[0]; });
  expect(worker.postMessage).toHaveBeenCalledWith(wav);
  expect(worker.terminate).not.toHaveBeenCalled();
  answer(worker);
  const result = await done;
  expect(worker.terminate).toHaveBeenCalledTimes(1);
  return result;
}

describe("Web WAV MASTER encoder", () => {
  it("the MP3 takes the name and the date of the WAV, and the Worker is closed", async () => {
    const { master } = await convert((worker) => worker.onmessage?.({ data: { type: "done", mp3: new ArrayBuffer(9) } }));
    expect(master).toMatchObject({ name: "Beat.mp3", type: "audio/mpeg", lastModified: 77, size: 9 });
  });

  it("what the Worker does not understand is decoded by the browser, and the Worker makes the MP3 of it", async () => {
    const left = new Float32Array([0.1, 0.2]), right = new Float32Array([0.3, 0.4]);
    vi.stubGlobal("OfflineAudioContext", class {
      constructor(_channels: number, _length: number, readonly rate: number) { expect(rate).toBe(44_100); }
      async decodeAudioData() { return { numberOfChannels: 2, getChannelData: (channel: number) => [left, right][channel] }; }
    });
    const done = createWebWavMaster(wav);
    await vi.waitFor(() => expect(FakeWorker.made).toHaveLength(1));
    FakeWorker.made[0].onmessage?.({ data: { type: "error", message: "Unable to decode audio data", final: true } });
    await vi.waitFor(() => expect(FakeWorker.made).toHaveLength(2));
    expect(FakeWorker.made[0].terminate).toHaveBeenCalledTimes(1);
    expect(FakeWorker.made[1].postMessage).toHaveBeenCalledWith([left, right]);
    FakeWorker.made[1].onmessage?.({ data: { type: "done", mp3: new ArrayBuffer(9) } });
    expect(await done).toMatchObject({ name: "Beat.mp3", size: 9 });
    expect(FakeWorker.made[1].terminate).toHaveBeenCalledTimes(1);
  });

  // Lo definitivo (no se puede decodificar, o no es mono ni estéreo) no se reintenta; lo demás sí.
  it.each([true, false])("a refused conversion says why, and whether it is for good (%s)", async (final) => {
    vi.stubGlobal("OfflineAudioContext", class { decodeAudioData = async () => { throw new DOMException("Unable to decode audio data", "EncodingError"); }; });
    const { error } = await convert((worker) => worker.onmessage?.({ data: { type: "error", message: "Unable to decode audio data", final } }));
    expect(error instanceof UnconvertibleWavError).toBe(final);
    // jsdom puts the name of the DOMException first; the browser does not.
    expect(error?.message).toMatch(/^Could not convert WAV to MASTER MP3 at 320 kbps\. (EncodingError: )?Unable to decode audio data$/);
  });

  it("with no memory for the browser to decode it, another try may work", async () => {
    vi.stubGlobal("OfflineAudioContext", class { decodeAudioData = async () => { throw new RangeError("Array buffer allocation failed"); }; });
    const { error } = await convert((worker) => worker.onmessage?.({ data: { type: "error", message: "Unable to decode audio data", final: true } }));
    expect(error).not.toBeInstanceOf(UnconvertibleWavError);
    expect(error?.message).toBe("Could not convert WAV to MASTER MP3 at 320 kbps. Array buffer allocation failed");
  });

  it("a Worker that breaks is closed, and another try may work", async () => {
    const { error } = await convert((worker) => worker.onerror?.({ message: "Uncaught RangeError: Out of memory" }));
    expect(error).not.toBeInstanceOf(UnconvertibleWavError);
    expect(error?.message).toBe("Could not convert WAV to MASTER MP3 at 320 kbps. Uncaught RangeError: Out of memory");
  });

  it("cancelling closes the Worker at once; already cancelled, none is started", async () => {
    const controller = new AbortController();
    const { error } = await convert(() => controller.abort(), controller.signal);
    expect(error).not.toBeInstanceOf(UnconvertibleWavError);
    expect(error?.message).toMatch(/^Could not convert WAV to MASTER MP3 at 320 kbps\. .*aborted/);
    await expect(createWebWavMaster(wav, controller.signal)).rejects.toThrow("aborted");
    expect(FakeWorker.made).toHaveLength(1);
  });
});
