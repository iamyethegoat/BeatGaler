import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebWavMaster } from "../../src/features/import/webWavMaster";
import { readBlobAsArrayBuffer } from "../../src/features/audio/mp3Metadata";
import { UnconvertibleWavError } from "../../src/features/import/unconvertibleWavError";

afterEach(() => vi.unstubAllGlobals());

describe("Web WAV MASTER encoder", () => {
  it.each([1, 2])("encodes %i channel PCM as actual MPEG-1 Layer III at 320 kbps", async channels => {
    // jsdom lacks Web Audio. Only decoding is stubbed; LAME and MP3 bytes are real.
    const samples = Float32Array.from({ length: 4410 }, (_, i) => Math.sin(i * 2 * Math.PI * 440 / 44100) * 0.5);
    vi.stubGlobal("OfflineAudioContext", class {
      async decodeAudioData() {
        return { length: samples.length, numberOfChannels: channels, sampleRate: 44100, getChannelData: () => samples };
      }
    });
    const source = new File(["wav"], "Beat.wav", { type: "audio/wav", lastModified: 77 });
    const master = await createWebWavMaster(source);
    const bytes = new Uint8Array(await readBlobAsArrayBuffer(master));
    expect(master.name).toBe("Beat.mp3");
    expect(master.type).toBe("audio/mpeg");
    expect(master.lastModified).toBe(77);
    expect(bytes.length).toBeGreaterThan(4000);
    // Walk every MPEG frame: sync, MPEG-1 Layer III, bitrate index 14 = 320 kbps.
    let offset = 0;
    let frames = 0;
    while (offset < bytes.length) {
      expect(bytes[offset]).toBe(0xff);
      expect(bytes[offset + 1] & 0xfe).toBe(0xfa);
      expect(bytes[offset + 2] >> 4).toBe(14);
      expect((bytes[offset + 2] >> 2) & 3).toBe(0); // 44.1 kHz
      expect(bytes[offset + 3] >> 6 === 3).toBe(channels === 1);
      offset += Math.floor(144 * 320000 / 44100) + ((bytes[offset + 2] >> 1) & 1);
      frames++;
    }
    expect(offset).toBe(bytes.length);
    expect(frames).toBeGreaterThan(3);
  });

  it("reports decoding failures instead of returning an incomplete MASTER", async () => {
    vi.stubGlobal("OfflineAudioContext", class {
      async decodeAudioData() { throw new Error("Invalid WAV"); }
    });
    await expect(createWebWavMaster(new File(["bad"], "Broken.wav")))
      .rejects.toThrow("Could not convert WAV to MASTER MP3 at 320 kbps. Invalid WAV");
  });

  // Lo definitivo (el navegador no puede decodificarlo, o no es mono ni estéreo) no se reintenta; lo demás sí.
  const failure = async (decode: () => Promise<unknown>, signal?: AbortSignal) => {
    vi.stubGlobal("OfflineAudioContext", class { decodeAudioData = decode; });
    return createWebWavMaster(new File(["bad"], "Broken.wav"), signal).then(() => null, (error: Error) => error);
  };
  it("an undecodable WAV or one with more than two channels is unconvertible for good", async () => {
    const undecodable = await failure(async () => { throw new DOMException("Unable to decode audio data", "EncodingError"); });
    expect(undecodable).toBeInstanceOf(UnconvertibleWavError);
    // jsdom antepone el nombre del DOMException; el navegador no.
    expect(undecodable?.message).toMatch(/^Could not convert WAV to MASTER MP3 at 320 kbps\. (EncodingError: )?Unable to decode audio data$/);
    const surround = await failure(async () => ({ length: 10, numberOfChannels: 6, sampleRate: 44100, getChannelData: () => new Float32Array(10) }));
    expect(surround).toBeInstanceOf(UnconvertibleWavError);
    expect(surround?.message).toBe("Could not convert WAV to MASTER MP3 at 320 kbps. The WAV must contain mono or stereo audio.");
  });
  it("any other failure (no memory, a cancellation, another decoding error) may pass and is not unconvertible", async () => {
    const outOfMemory = await failure(async () => { throw new RangeError("Array buffer allocation failed"); });
    const otherDecode = await failure(async () => { throw new DOMException("The operation was aborted.", "AbortError"); });
    const controller = new AbortController(); controller.abort();
    const cancelled = await failure(async () => { throw new Error("not reached"); }, controller.signal);
    for (const [error, message] of [[outOfMemory, "Array buffer allocation failed"], [otherDecode, "The operation was aborted."], [cancelled, "aborted"]] as const) {
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(UnconvertibleWavError);
      expect(error?.message).toMatch(/^Could not convert WAV to MASTER MP3 at 320 kbps\. /);
      expect(error?.message).toContain(message);
    }
  });
});
