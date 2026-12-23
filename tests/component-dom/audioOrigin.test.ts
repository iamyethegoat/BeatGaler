// @vitest-environment node
import { expect, it } from "vitest";
import { readAudioOrigin } from "../../src/features/import/audioOrigin";

const u32 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24];
const text = (s: string) => [...s].map((c) => c.charCodeAt(0));
const format = [...text("fmt "), ...u32(16), 1, 0, 2, 0, ...u32(44_100), ...u32(100), 4, 0, 16, 0];
const wav = (...chunks: number[][]) => { const body = [...text("WAVE"), ...chunks.flat()]; return new Blob([Uint8Array.from([...text("RIFF"), ...u32(body.length), ...body])]); };

it("Ableton: bloque JUNK de 28 bytes tras la cabecera, diga lo que diga", async () => {
  const file = wav([...text("JUNK"), ...u32(28), ...new Array(28).fill(0)], format, [...text("data"), ...u32(400), ...new Array(400).fill(0)]);
  expect(await readAudioOrigin(file)).toEqual({ madeBy: "Ableton Live", seconds: file.size / 100 });
  expect((await readAudioOrigin(wav([...text("JUNK"), ...u32(92), ...new Array(92).fill(0)], format))).madeBy).toBeNull();
});
it("FL Studio: su nombre al principio o al final del archivo", async () => {
  const audio = new Array(200_000).fill(0);
  expect((await readAudioOrigin(wav(format, audio, text("LISTISFTFL Studio 21")))).madeBy).toBe("FL Studio");
  expect((await readAudioOrigin(wav(format, audio))).madeBy).toBeNull();
});
it("MP3: dura según su primer fotograma, después del ID3", async () => {
  const file = new Blob([Uint8Array.from([...text("ID3"), 3, 0, 0, 0, 0, 0, 10, ...text("FL Studio "), 0xff, 0xfb, 0x90, 0, ...new Array(159_996).fill(0)])]);
  expect(await readAudioOrigin(file)).toEqual({ madeBy: "FL Studio", seconds: 10 });
});
