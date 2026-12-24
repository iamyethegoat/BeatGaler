// The audio preparation both models expect: decimation and the constant-Q spectrogram of OpenKeyScan (librosa.cqt with its settings).

/** Windowed-sinc low-pass, then one of every two samples. */
export function halveRate(input: Float32Array, taps = 95): Float32Array {
  const mid = (taps - 1) / 2;
  const h = Float64Array.from({ length: taps }, (_, i) => {
    const t = i - mid;
    const sinc = t === 0 ? 0.47 : Math.sin(0.47 * Math.PI * t) / (Math.PI * t);
    return sinc * (0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (taps - 1)));
  });
  const gain = h.reduce((a, b) => a + b, 0);
  const out = new Float32Array(Math.ceil(input.length / 2));
  for (let n = 0; n < out.length; n++) {
    const at = 2 * n;
    let sum = (at < input.length ? input[at] : 0) * h[mid];
    for (let k = 1; k <= mid; k++) sum += h[mid - k] * ((at - k >= 0 ? input[at - k] : 0) + (at + k < input.length ? input[at + k] : 0));
    out[n] = sum / gain;
  }
  return out;
}

export const CQT_BINS = 105;
const BINS_PER_OCTAVE = 24;
const FMIN = 65;
const HOP_SECONDS = 0.2;

/** log(1 + |CQT|) as [bin][frame] in one array. The highest bin is 1.3 kHz, so a signal at 11 025 Hz holds all of it. */
export function logCqt(signal: Float32Array, rate: number): { data: Float32Array; frames: number } {
  const hop = rate * HOP_SECONDS;
  // As upstream: the last two frames are dropped.
  const frames = Math.max(0, 1 + Math.floor(signal.length / hop) - 2);
  const data = new Float32Array(CQT_BINS * frames);
  const ratio = 2 ** (2 / BINS_PER_OCTAVE);
  const q = (ratio + 1) / (ratio - 1);
  // librosa measures at 44 100 Hz: a filter there is 44 100 / rate times longer, and the scale is the square root of its length.
  const upstream = Math.sqrt(44100 / rate);
  for (let bin = 0; bin < CQT_BINS; bin++) {
    const frequency = FMIN * 2 ** (bin / BINS_PER_OCTAVE);
    const length = (q * rate) / frequency;
    const half = Math.floor(length / 2);
    const cos = new Float32Array(2 * half + 1), sin = new Float32Array(2 * half + 1);
    let norm = 0;
    for (let i = -half; i <= half; i++) {
      const window = 0.5 + 0.5 * Math.cos((2 * Math.PI * i) / length);
      norm += window;
      const phase = (2 * Math.PI * frequency * i) / rate;
      cos[i + half] = window * Math.cos(phase);
      sin[i + half] = window * Math.sin(phase);
    }
    const scale = (Math.sqrt(length) * upstream) / norm;
    for (let frame = 0; frame < frames; frame++) {
      const start = Math.round(frame * hop) - half;
      const from = Math.max(0, -start), to = Math.min(cos.length, signal.length - start);
      let re = 0, im = 0;
      for (let i = from; i < to; i++) { const s = signal[start + i]; re += s * cos[i]; im += s * sin[i]; }
      data[bin * frames + frame] = Math.log1p(Math.sqrt(re * re + im * im) * scale);
    }
  }
  return { data, frames };
}
