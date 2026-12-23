// The BPM and key to propose for a beat being added. What a person wrote always wins: the file's tags, then its name, then the audio.
import { validateBpm, validateMusicKey } from "../../lib/metadataValidation";
import type { AudioFacts } from "./analyzeSignal";
import { readFilenameHints } from "./filenameHints";

export type FactSource = "tags" | "filename" | "audio";
export interface FactSuggestion {
  value: string;
  source: FactSource;
  /** Show it as something to check. Provisional thresholds until the benchmark with real beats, see README.md. */
  review: boolean;
  /** Other likely values, to offer with one click: half and double for a BPM, the runner-up for a key. */
  alternatives: string[];
}
export interface BeatFactSuggestions { bpm: FactSuggestion | null; key: FactSuggestion | null }

/** Below these a detected value is proposed with `review`. */
export const REVIEW_BELOW = { tempo: 0.8, key: 0.6 };

type Analyze = (file: Blob, want: { tempo: boolean; key: boolean }, signal?: AbortSignal) => Promise<AudioFacts>;
const analyzeOnDemand: Analyze = async (...args) => (await import("./audioAnalysis")).analyzeAudio(...args);

/** Half and double, without the ones nobody writes (280). */
const octaves = (bpm: string): string[] => [Number(bpm) / 2, Number(bpm) * 2].filter((n) => n <= 200)
  .map((n) => validateBpm(String(Math.round(n * 100) / 100))).flatMap((r) => r.valid && r.normalized ? [r.normalized] : []);

/** Half and double count as the same: which one to write is a convention. */
const sameTempo = (a: number, b: number): boolean => {
  const apart = Math.log2(a / b);
  return Math.abs(apart - Math.round(apart)) <= 0.028;
};

/**
 * Never rejects for a file it can't analyse (that field stays null); it rejects only when `signal` aborts.
 * `tags` are the values already read from the file: a valid one is final and saves the analysis.
 * `hearKey: false` leaves the key to the tags and the name: its model is neither downloaded nor run.
 */
export async function suggestBeatFacts(
  { file, fileName, tags, hearKey = true, signal }: { file: Blob; fileName: string; tags: { bpm: string; key: string }; hearKey?: boolean; signal?: AbortSignal },
  analyze: Analyze = analyzeOnDemand,
): Promise<BeatFactSuggestions> {
  const hints = readFilenameHints(fileName);
  const tagBpm = validateBpm(tags.bpm), tagKey = validateMusicKey(tags.key);
  const written = (value: string, source: FactSource, alternatives: string[] = []): FactSuggestion | null =>
    value ? { value, source, review: false, alternatives } : null;

  let bpm = (tagBpm.valid ? written(tagBpm.normalized, "tags") : null) ?? written(hints.bpm, "filename", hints.bpm ? octaves(hints.bpm) : []);
  let key = (tagKey.valid ? written(tagKey.normalized, "tags") : null) ?? written(hints.key, "filename");

  const doubtful = bpm?.source === "filename" && !hints.bpmIsExplicit;
  const want = { tempo: !bpm || doubtful, key: hearKey && !key };
  if (!want.tempo && !want.key) return { bpm, key };

  let heard: AudioFacts = { tempo: null, key: null };
  try {
    heard = await analyze(file, want, signal);
  } catch {
    signal?.throwIfAborted();
  }

  if (heard.tempo) {
    if (!bpm) {
      const value = String(heard.tempo.bpm);
      bpm = { value, source: "audio", review: heard.tempo.confidence < REVIEW_BELOW.tempo, alternatives: octaves(value) };
    } else if (!sameTempo(Number(bpm.value), heard.tempo.bpm)) {
      bpm = { ...bpm, review: true, alternatives: [String(heard.tempo.bpm), ...bpm.alternatives] };
    }
  } else if (bpm && doubtful) {
    bpm = { ...bpm, review: true };
  }
  if (!key && heard.key) {
    key = { value: heard.key.key, source: "audio", review: heard.key.confidence < REVIEW_BELOW.key, alternatives: [heard.key.runnerUp] };
  }
  return { bpm, key };
}
