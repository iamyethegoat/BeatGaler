import { describe, expect, it } from "vitest";
import { createResampler } from "../../src/features/import/resample";
import { UnconvertibleWavError } from "../../src/features/import/unconvertibleWavError";
import { wavToMp3 } from "../../src/features/import/wavToMp3";

const tone = (frames: number, rate: number, hz = 440) => Float32Array.from({ length: frames }, (_, i) => Math.sin((i * 2 * Math.PI * hz) / rate) * 0.5);

function wavBytes({ frames = 22_050, rate = 44_100, channels = 2, bits = 16, float = false }) {
  const size = bits / 8, data = new DataView(new ArrayBuffer(44 + frames * channels * size));
  const text = (at: number, value: string) => [...value].forEach((letter, i) => data.setUint8(at + i, letter.charCodeAt(0)));
  text(0, "RIFF"); data.setUint32(4, data.byteLength - 8, true); text(8, "WAVEfmt "); data.setUint32(16, 16, true);
  data.setUint16(20, float ? 3 : 1, true); data.setUint16(22, channels, true); data.setUint32(24, rate, true);
  data.setUint32(28, rate * channels * size, true); data.setUint16(32, channels * size, true); data.setUint16(34, bits, true);
  text(36, "data"); data.setUint32(40, data.byteLength - 44, true);
  tone(frames, rate).forEach((sample, frame) => {
    for (let channel = 0; channel < channels; channel++) {
      const at = 44 + (frame * channels + channel) * size;
      if (float) data.setFloat32(at, sample, true);
      else for (let byte = 0, value = Math.round(sample * (2 ** (bits - 1) - 1)); byte < size; byte++) data.setUint8(at + byte, Math.floor(value / 2 ** (8 * byte)) & 0xff);
    }
  });
  return data.buffer as ArrayBuffer;
}

/** Walks every MPEG frame: sync, MPEG-1 Layer III, 320 kbps (bitrate index 14), 44.1 kHz; from the first byte to the last. */
function mp3Frames(mp3: ArrayBuffer, mono: boolean) {
  const bytes = new Uint8Array(mp3);
  let offset = 0, frames = 0;
  for (; offset < bytes.length; frames++) {
    expect(bytes[offset]).toBe(0xff);
    expect(bytes[offset + 1] & 0xfe).toBe(0xfa);
    expect(bytes[offset + 2] >> 4).toBe(14);
    expect((bytes[offset + 2] >> 2) & 3).toBe(0);
    expect(bytes[offset + 3] >> 6 === 3).toBe(mono);
    offset += Math.floor((144 * 320_000) / 44_100) + ((bytes[offset + 2] >> 1) & 1);
  }
  expect(offset).toBe(bytes.length);
  return frames;
}

describe("WAV to MP3", () => {
  it.each([
    ["16 bits, stereo", {}],
    ["mono", { channels: 1 }],
    ["24 bits", { bits: 24 }],
    ["32 bits, float", { bits: 32, float: true }],
    ["48 kHz", { frames: 24_000, rate: 48_000 }],
    ["96 kHz, 24 bits", { frames: 48_000, rate: 96_000, bits: 24 }],
    ["22 kHz", { frames: 11_025, rate: 22_050 }],
  ])("%s: half a second becomes MPEG-1 Layer III at 320 kbps and 44.1 kHz, whole", async (_, wav) => {
    const frames = mp3Frames(await wavToMp3(new Blob([wavBytes(wav)])), "channels" in wav && wav.channels === 1);
    // 22,050 samples are 19.1 frames; LAME adds its delay and the end of the last one.
    expect(frames).toBeGreaterThanOrEqual(20);
    expect(frames).toBeLessThanOrEqual(22);
  });

  it("a very short WAV is converted, and one cut in half gives the audio it has", async () => {
    expect(mp3Frames(await wavToMp3(new Blob([wavBytes({ frames: 10 })])), false)).toBeGreaterThan(0);
    const whole = wavBytes({ frames: 44_100 });
    const frames = mp3Frames(await wavToMp3(new Blob([whole.slice(0, whole.byteLength / 2)])), false);
    expect(frames).toBeGreaterThanOrEqual(20);
    expect(frames).toBeLessThanOrEqual(22);
  });

  // What some programs leave in the header. [offset, value]: 4 is the size of the file, 40 that of the audio.
  const UNKNOWN = 0xffff_ffff, sound = wavBytes({});
  const patched = (sizes: readonly (readonly [number, number])[]) => {
    const copy = sound.slice(0);
    for (const [at, value] of sizes) new DataView(copy).setUint32(at, value, true);
    return copy;
  };
  it.each([
    ["the file, half", [[4, sound.byteLength / 2]]],
    ["the file, a little short", [[4, sound.byteLength - 1008]]],
    ["the file, only the header", [[4, 36]]],
    ["the file, 0", [[4, 0]]],
    ["the audio, 0", [[40, 0]]],
    ["the audio, 0xFFFFFFFF", [[40, UNKNOWN]]],
    ["the audio, more than there is", [[40, 0x7fff_f000]]],
    ["both, 0", [[4, 0], [40, 0]]],
    ["both, 0xFFFFFFFF", [[4, UNKNOWN], [40, UNKNOWN]]],
    ["only the header and 0", [[4, 36], [40, 0]]],
    ["only the header and 0xFFFFFFFF", [[4, 36], [40, UNKNOWN]]],
  ] as const)("wrong sizes in the header (%s): the MP3 is the same, whole", async (_, sizes) => {
    expect(await wavToMp3(new Blob([patched(sizes)]))).toEqual(await wavToMp3(new Blob([sound])));
  });
  it.each([["well written", null], ["with the size of the file short", 1000], ["never closed", 0]])("RF64 %s: whole", async (_, size) => {
    const head = new DataView(new ArrayBuffer(48)), audio = sound.byteLength - 44;
    [..."RF64\xff\xff\xff\xffWAVEds64"].forEach((letter, i) => head.setUint8(i, letter.charCodeAt(0)));
    head.setUint32(16, 28, true); head.setUint32(20, size ?? sound.byteLength + 28, true); head.setUint32(28, size === 0 ? 0 : audio, true);
    const rf64 = new Blob([head.buffer as ArrayBuffer, patched([[40, UNKNOWN]]).slice(12)]);
    expect(await wavToMp3(rf64)).toEqual(await wavToMp3(new Blob([sound])));
  });

  it("audio already decoded by the browser is encoded as it is", async () => {
    expect(mp3Frames(await wavToMp3([tone(22_050, 44_100)]), true)).toBeGreaterThanOrEqual(20);
  });

  it.each([
    ["not audio", new Blob(["This is not a WAV file, whatever its name says."]), "Unable to decode audio data"],
    ["empty", new Blob([]), "Unable to decode audio data"],
    ["six channels", new Blob([wavBytes({ frames: 100, channels: 6 })]), "The WAV must contain mono or stereo audio."],
    ["no samples", new Blob([wavBytes({ frames: 0 })]), "The WAV has no audio."],
  ])("%s: it is unconvertible for good", async (_, file, message) => {
    const error = await wavToMp3(file).then(() => null, (cause: Error) => cause);
    expect(error).toBeInstanceOf(UnconvertibleWavError);
    expect(error?.message).toBe(message);
  });

  it("a file that cannot be read now may be read later: it is not unconvertible", async () => {
    const gone = new Blob([wavBytes({})]);
    const refuse = () => { throw new DOMException("The file could not be read.", "NotReadableError"); };
    gone.slice = () => Object.assign(new Blob([]), { stream: refuse, arrayBuffer: refuse });
    const error = await wavToMp3(gone).then(() => null, (cause: Error) => cause);
    expect(error?.message).toBe("The file could not be read.");
    expect(error).not.toBeInstanceOf(UnconvertibleWavError);
  });
});

describe("resampler", () => {
  const convert = (input: Float32Array, from: number, size: number) => {
    const resampler = createResampler(from, 44_100, 1), made: number[] = [];
    for (let at = 0; at < input.length; at += size) made.push(...resampler.push([input.subarray(at, at + size)])[0]);
    return Float32Array.from([...made, ...resampler.flush()[0]]);
  };
  const level = (samples: Float32Array) => 10 * Math.log10(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
  const middle = (samples: Float32Array) => samples.subarray(500, samples.length - 500);

  it.each([48_000, 96_000, 88_200, 32_000, 22_050])("from %i Hz the same tone comes out, as long as before, without added noise", (from) => {
    const made = convert(tone(from / 5, from, 5_000), from, 2_048), wanted = tone(8_820, 44_100, 5_000);
    expect(made.length).toBe(8_820);
    expect(level(middle(made.map((value, i) => value - wanted[i])))).toBeLessThan(-75);
  });
  it("what no longer fits (23.9 kHz) disappears instead of turning into another note", () => {
    expect(level(middle(convert(tone(9_600, 48_000, 23_900), 48_000, 2_048)))).toBeLessThan(-70);
  });
  it("the size of the blocks changes nothing", () => {
    const input = tone(9_600, 48_000);
    expect(convert(input, 48_000, 7)).toEqual(convert(input, 48_000, 9_600));
  });
});
