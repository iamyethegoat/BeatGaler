// Changes the sample rate of audio that arrives in blocks, with the quality of the browser's own decoder: a windowed sinc
// that leaves nothing above the new limit (mediabunny's resampler draws straight lines between samples, and that is heard).

/** One block of audio: the samples of each channel. */
export type Block = Float32Array[];

const LOBES = 32;
const divisor = (a: number, b: number): number => (b ? divisor(b, a % b) : a);

/** The filter for each of the `up` positions an output sample can have between two input ones; each one adds up to 1. */
function filters(up: number, half: number, cutoff: number): Float32Array[] {
  return Array.from({ length: up }, (_, phase) => {
    const filter = Float32Array.from({ length: 2 * half }, (_, tap) => {
      const x = tap - (half - 1) - phase / up;
      const window = 0.42 + 0.5 * Math.cos((Math.PI * x) / half) + 0.08 * Math.cos((2 * Math.PI * x) / half);
      return window * (x ? Math.sin(Math.PI * cutoff * x) / (Math.PI * x) : cutoff);
    });
    const sum = filter.reduce((total, value) => total + value, 0);
    return filter.map((value) => value / sum);
  });
}

export function createResampler(from: number, to: number, channels: number) {
  const up = to / divisor(from, to), down = from / divisor(from, to);
  const half = Math.ceil(LOBES * Math.max(1, from / to));
  const table = filters(up, half, Math.min(1, to / from));
  // What the next output still needs, starting with the silence before the first sample.
  let held: Block = Array.from({ length: channels }, () => new Float32Array(half - 1));
  let start = 0, phase = 0;

  function push(block: Block): Block {
    const input = held.map((before, channel) => {
      const joined = new Float32Array(before.length + block[channel].length);
      joined.set(before);
      joined.set(block[channel], before.length);
      return joined;
    });
    const last = input[0].length - 2 * half - start;
    const count = Math.max(0, Math.ceil(((last + 1) * up - phase) / down));
    const output = input.map((samples) => {
      const made = new Float32Array(count);
      for (let index = 0, at = start, step = phase; index < count; index++) {
        const filter = table[step];
        let sum = 0;
        for (let tap = 0; tap < filter.length; tap++) sum += samples[at + tap] * filter[tap];
        made[index] = sum;
        step += down;
        at += Math.floor(step / up);
        step %= up;
      }
      return made;
    });
    const end = phase + count * down;
    start += Math.floor(end / up);
    phase = end % up;
    const used = Math.min(start, input[0].length);
    held = input.map((samples) => samples.slice(used));
    start -= used;
    return output;
  }

  /** The end of the audio, which waited for samples that will not come. */
  const flush = () => push(Array.from({ length: channels }, () => new Float32Array(half)));
  return { push, flush };
}
