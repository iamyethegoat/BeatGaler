// The conversion itself: the WAV is read, brought to 44.1 kHz and encoded piece by piece, so the whole beat is never held
// uncompressed in memory. It runs inside wavToMp3Worker.
import { registerMp3Encoder } from "@mediabunny/mp3-encoder";
import {
  AudioSample, AudioSampleSink, AudioSampleSource, BlobSource, BufferTarget, Input, Mp3OutputFormat, Output, Quality, WAVE,
} from "mediabunny";
import { createResampler, type Block } from "./resample";
import { UnconvertibleWavError } from "./unconvertibleWavError";

const RATE = 44_100;
const BITRATE = 320_000;
/** What goes to the encoder at once: 32 MP3 frames, under a second. */
const PIECE = 1152 * 32;

registerMp3Encoder();

/**
 * The same file, with its whole length to read. Some programs write its size wrong in the header, or never write it, and the reader
 * would stop there, with the beat cut or without audio. "0" means "not known": then the real size counts, also for the audio when its
 * own is not written. In RF64, for files over 4 GB, the size is in the first chunk ("ds64").
 */
async function withoutStatedSize(wav: Blob): Promise<Blob> {
  const head = new Uint8Array(await wav.slice(0, 28).arrayBuffer());
  const kind = String.fromCharCode(...head.subarray(0, 4));
  if (kind === "RIFF") head.fill(0, 4, 8);
  else if (kind === "RF64") head.fill(0, 20, 28);
  else return wav;
  return new Blob([head, wav.slice(head.length)]);
}

/** The channels of a WAV and its audio, piece by piece. One that cannot be understood never will be; one that could not be read may be, later. */
async function openWav(wav: Blob) {
  try {
    const input = new Input({ source: new BlobSource(await withoutStatedSize(wav)), formats: [WAVE] });
    const track = await input.getPrimaryAudioTrack();
    if (track && await track.canDecode()) {
      const channels = await track.getNumberOfChannels();
      return { channels, blocks: blocksOf(new AudioSampleSink(track), channels) };
    }
  } catch (cause) {
    if (cause instanceof DOMException) throw cause;
  }
  throw new UnconvertibleWavError("Unable to decode audio data");
}

/** The audio at 44.1 kHz. */
async function* blocksOf(sink: AudioSampleSink, channels: number): AsyncGenerator<Block> {
  let resampler: ReturnType<typeof createResampler> | null = null;
  for await (const sample of sink.samples()) {
    const block = Array.from({ length: channels }, (_, planeIndex) => {
      const samples = new Float32Array(sample.numberOfFrames);
      sample.copyTo(samples, { planeIndex, format: "f32-planar" });
      return samples;
    });
    if (sample.sampleRate !== RATE) resampler ??= createResampler(sample.sampleRate, RATE, channels);
    sample.close();
    yield resampler ? resampler.push(block) : block;
  }
  if (resampler) yield resampler.flush();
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

/** The bytes of the MP3 (320 kbps, 44.1 kHz, no tags) made from a mono or stereo WAV, or from audio already decoded at 44.1 kHz. */
export async function wavToMp3(source: Blob | Block): Promise<ArrayBuffer> {
  const { channels, blocks } = source instanceof Blob ? await openWav(source) : { channels: source.length, blocks: [source] };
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
  for await (const block of blocks) await pieces.push(block);
  await pieces.flush();
  if (!sent) throw new UnconvertibleWavError("The WAV has no audio.");
  await output.finalize();
  return target.buffer!;
}
