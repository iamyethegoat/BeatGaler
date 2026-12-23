// Samples in, BPM and key out. No browser, Worker or model runtime here: the models arrive as functions, so the benchmark runs this same code.
import { BEAT_FPS, estimateTempo, pickBeats, type TempoEstimate } from "./tempo";
import { CQT_BINS, halveRate, logCqt } from "./signal";

export const SAMPLE_RATE = 44100;
/** One pass of the beat model (its limit is 30 s, 1 500 frames), the slowest step. The tempo doesn't change within a beat. */
const TEMPO_SECONDS = 29.5;
/** Under this the middle of the beat may be a break: an earlier part is heard too and the surer of both stays. */
const TEMPO_SURE = 0.8;
const KEY_SECONDS = 150;
const MIN_SECONDS = 8;
const BORDER = 6;
const MELS = 128;

/** `confidence` is that of the key and its relative together: C and Am are the same notes and count as the same key. `runnerUp` is never the relative. */
export interface KeyEstimate { key: string; confidence: number; runnerUp: string }
export interface AudioFacts { tempo: TempoEstimate | null; key: KeyEstimate | null }

type Run = (data: Float32Array, dims: readonly number[]) => Promise<Float32Array>;
export interface AnalysisModels { mel: Run; beats: Run; key: Run }

/** The classes follow the Camelot wheel: 1A–12A, then 1B–12B. Spelt as BeatGaler stores them (minor in lower case), with FL Studio's sharps. */
export const KEY_CLASSES = [
  "g#m", "d#m", "a#m", "fm", "cm", "gm", "dm", "am", "em", "bm", "f#m", "c#m",
  "B", "F#", "C#", "G#", "D#", "A#", "F", "C", "G", "D", "A", "E",
] as const;

export function readKeyLogits(logits: ArrayLike<number>): KeyEstimate {
  const values = Array.from(logits);
  const top = Math.max(...values);
  const weights = values.map((v) => Math.exp(v - top));
  const total = weights.reduce((a, b) => a + b, 0);
  const order = values.map((_, i) => i).sort((a, b) => values[b] - values[a]);
  const best = order[0], relative = (best + 12) % 24;
  return { key: KEY_CLASSES[best], confidence: (weights[best] + weights[relative]) / total, runnerUp: KEY_CLASSES[order.find((i) => i !== best && i !== relative)!] };
}

/** `seconds` of the signal around the point `at` (0–1), or all of it when it is shorter. */
function excerpt(signal: Float32Array, seconds: number, at = 0.5): Float32Array {
  const size = Math.min(signal.length, Math.round(seconds * SAMPLE_RATE));
  const start = Math.max(0, Math.min(signal.length - size, Math.round(signal.length * at - size / 2)));
  return signal.subarray(start, start + size);
}

async function hearTempo(part: Float32Array, models: AnalysisModels): Promise<TempoEstimate | null> {
  const at22k = halveRate(part);
  const mel = await models.mel(at22k, [1, at22k.length]);
  const frames = mel.length / MELS;
  // The model never learnt the outermost frames: as upstream, silence goes around and its output is dropped.
  const padded = new Float32Array((frames + 2 * BORDER) * MELS);
  padded.set(mel, BORDER * MELS);
  const logits = await models.beats(padded, [1, frames + 2 * BORDER, MELS]);
  return estimateTempo(pickBeats(logits.subarray(BORDER, BORDER + frames)), frames / BEAT_FPS);
}

/** `mono` at 44 100 Hz. */
export async function analyzeSignal(mono: Float32Array, models: AnalysisModels, want = { tempo: true, key: true }): Promise<AudioFacts> {
  const facts: AudioFacts = { tempo: null, key: null };
  if (mono.length < MIN_SECONDS * SAMPLE_RATE) return facts;
  let peak = 0;
  for (let i = 0; i < mono.length; i++) peak = Math.max(peak, Math.abs(mono[i]));
  if (!(peak > 1e-3)) return facts;

  if (want.tempo) {
    facts.tempo = await hearTempo(excerpt(mono, TEMPO_SECONDS), models);
    if ((facts.tempo?.confidence ?? 0) < TEMPO_SURE && mono.length > 2 * TEMPO_SECONDS * SAMPLE_RATE) {
      const earlier = await hearTempo(excerpt(mono, TEMPO_SECONDS, 0.25), models);
      if ((earlier?.confidence ?? 0) > (facts.tempo?.confidence ?? 0)) facts.tempo = earlier;
    }
  }
  if (want.key) {
    const at11k = halveRate(halveRate(excerpt(mono, KEY_SECONDS)));
    const { data, frames } = logCqt(at11k, SAMPLE_RATE / 4);
    facts.key = readKeyLogits(await models.key(data, [1, 1, CQT_BINS, frames]));
  }
  return facts;
}
