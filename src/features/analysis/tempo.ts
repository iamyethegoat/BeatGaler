// From the beat model's activations (50 per second) to a tempo.

export const BEAT_FPS = 50;
/** Exactly one octave: half and double of a tempo can't both fit. 70 becomes 140 and 90 becomes 180. Where it is cut was measured, see README.md. */
export const TEMPO_MIN = 90.5;
export const TEMPO_MAX = TEMPO_MIN * 2;

export interface TempoEstimate {
  bpm: number;
  /** 0–1: how evenly the beats fall and how much of the excerpt they cover. It says nothing about half or double. */
  confidence: number;
}

/** Local maxima within ±70 ms whose probability is over 0.5, as Beat This! does; neighbours merge into their mean. In seconds. */
export function pickBeats(logits: ArrayLike<number>): number[] {
  const frames: number[] = [];
  for (let i = 0; i < logits.length; i++) {
    if (!(logits[i] > 0)) continue;
    let peak = true;
    for (let j = Math.max(0, i - 3); j <= Math.min(logits.length - 1, i + 3); j++) if (logits[j] > logits[i]) { peak = false; break; }
    if (peak) frames.push(i);
  }
  const beats: number[] = [];
  let sum = 0, count = 0;
  frames.forEach((frame, i) => {
    sum += frame; count += 1;
    if (i === frames.length - 1 || frames[i + 1] - frame > 1) { beats.push(sum / count / BEAT_FPS); sum = 0; count = 0; }
  });
  return beats;
}

export function foldTempo(bpm: number): number {
  let value = bpm;
  while (value < TEMPO_MIN) value *= 2;
  while (value >= TEMPO_MAX) value /= 2;
  return value;
}

/** Producers set whole tempos in the DAW: a measurement this close to one is that one. */
function roundTempo(bpm: number): number {
  const whole = Math.round(bpm);
  return Math.abs(bpm - whole) <= 0.25 ? whole : Math.round(bpm * 10) / 10;
}

export function estimateTempo(beats: readonly number[], seconds: number): TempoEstimate | null {
  if (beats.length < 8 || !(seconds > 0)) return null;
  const gaps = beats.slice(1).map((time, i) => time - beats[i]);
  const median = [...gaps].sort((a, b) => a - b)[gaps.length >> 1];
  if (!(median > 0)) return null;

  // Frames are 20 ms apart, too coarse for one gap; a line through the longest run of regular beats measures the period finely.
  const regular = gaps.map((gap) => { const n = Math.round(gap / median); return n >= 1 && n <= 4 && Math.abs(gap / median - n) <= 0.15 ? n : 0; });
  let best = { from: 0, to: 0 };
  for (let from = 0; from < regular.length;) {
    let to = from;
    while (to < regular.length && regular[to]) to += 1;
    if (to - from > best.to - best.from) best = { from, to };
    from = to + 1;
  }
  if (best.to - best.from < 6) return null;
  const xs = [0], ys = [beats[best.from]];
  for (let i = best.from; i < best.to; i++) { xs.push(xs[xs.length - 1] + regular[i]); ys.push(beats[i + 1]); }
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let sxy = 0, sxx = 0;
  xs.forEach((x, i) => { sxy += (x - mx) * (ys[i] - my); sxx += (x - mx) ** 2; });
  const period = sxy / sxx;

  const even = gaps.filter((gap) => Math.abs(gap / median - 1) <= 0.1).length / gaps.length;
  const covered = Math.min(1, (beats.length * median) / seconds);
  return { bpm: roundTempo(foldTempo(60 / period)), confidence: even * covered };
}
