// The conversion itself: the WAV is read, brought to 44.1 kHz and encoded piece by piece, so the whole beat is never held
// uncompressed in memory. It runs inside wavToMp3Worker.
import { registerMp3Encoder } from "@mediabunny/mp3-encoder";
import {
  ADTS, AudioSample, AudioSampleSink, AudioSampleSource, BlobSource, BufferTarget, FLAC, Input, MP3, MP4, Mp3OutputFormat, OGG, Output, Quality, WAVE,
} from "mediabunny";
import { createResampler, type Block } from "./resample";
import { UnconvertibleWavError } from "./unconvertibleWavError";

const RATE = 44_100;
const BITRATE = 320_000;
/** What goes to the encoder at once: 32 MP3 frames, under a second. */
const PIECE = 1152 * 32;
// A file named .wav that holds another format is converted too, as the browser's decoder did.
const FORMATS = [WAVE, MP3, MP4, FLAC, OGG, ADTS];

registerMp3Encoder();

/** The audio of the file. One that cannot be understood never will be; a file that could not be read may be, later. */
async function openAudio(input: Input) {
  try {
    const track = await input.getPrimaryAudioTrack();
    if (track && await track.canDecode()) return { track, channels: await track.getNumberOfChannels() };
  } catch (cause) {
    if (cause instanceof DOMException) throw cause;
  }
  throw new UnconvertibleWavError("Unable to decode audio data");
}

/** Gathers samples into pieces of 16 bits. */
function createPieces(channels: number, send: (data: Int16Array) => Promise<void>) {
  const piece = new Int16Array(PIECE * channels);
  let filled = 0;
  async function flush() {
    if (!filled) return;
    const data = new Int16Array(filled * channels);
    for (let channel = 0; channel < channels; channel++) data.set(piece.subarray(channel * PIECE, channel * PIECE + filled), channel * filled);
    filled = 0;
    await send(data);
  }
  async function push(block: Block) {
    for (let from = 0; from < block[0].length;) {
      const count = Math.min(PIECE - filled, block[0].length - from);
      for (let channel = 0; channel < channels; channel++) {
        const samples = block[channel], to = channel * PIECE + filled;
        for (let index = 0; index < count; index++) {
          const sample = Math.max(-1, Math.min(1, samples[from + index]));
          piece[to + index] = Math.round(sample * (sample < 0 ? 32768 : 32767));
        }
      }
      from += count;
      filled += count;
      if (filled === PIECE) await flush();
    }
  }
  return { push, flush };
}

/** The bytes of the MP3 (320 kbps, 44.1 kHz, no tags) made from a mono or stereo WAV. */
export async function wavToMp3(wav: Blob): Promise<ArrayBuffer> {
  const input = new Input({ source: new BlobSource(wav), formats: FORMATS });
  const { track, channels } = await openAudio(input);
  if (channels < 1 || channels > 2) throw new UnconvertibleWavError("The WAV must contain mono or stereo audio.");

  const target = new BufferTarget();
  const output = new Output({ format: new Mp3OutputFormat({ xingHeader: false }), target });
  const encoder = new AudioSampleSource({ codec: "mp3", quality: new Quality({ bitrate: BITRATE }) });
  output.addAudioTrack(encoder);
  await output.start();

  let sent = 0;
  const pieces = createPieces(channels, async (data) => {
    const sample = new AudioSample({ data, format: "s16-planar", numberOfChannels: channels, sampleRate: RATE, timestamp: sent / RATE });
    sent += data.length / channels;
    await encoder.add(sample);
    sample.close();
  });
  let resampler: ReturnType<typeof createResampler> | null = null;
  for await (const sample of new AudioSampleSink(track).samples()) {
    const block = Array.from({ length: channels }, (_, planeIndex) => {
      const samples = new Float32Array(sample.numberOfFrames);
      sample.copyTo(samples, { planeIndex, format: "f32-planar" });
      return samples;
    });
    if (sample.sampleRate !== RATE) resampler ??= createResampler(sample.sampleRate, RATE, channels);
    sample.close();
    await pieces.push(resampler ? resampler.push(block) : block);
  }
  if (resampler) await pieces.push(resampler.flush());
  await pieces.flush();
  await output.finalize();
  if (!target.buffer?.byteLength) throw new UnconvertibleWavError("The MP3 encoder returned no audio.");
  return target.buffer;
}
