// The page's side of the analysis: decodes a file, hands the samples to the Worker and waits its turn. Loaded on demand.
import { SAMPLE_RATE, type AudioFacts } from "./analyzeSignal";
import { readBlobAsArrayBuffer } from "../audio/mp3Metadata";

export interface AnalysisWant { tempo: boolean; key: boolean }
export interface AnalysisRequest { id: number; mono: Float32Array; want: AnalysisWant }
export type AnalysisReply = { id: number; facts: AudioFacts } | { id: number; error: string };

/** The open models hold memory: the Worker goes when there has been nothing to do for this long. */
const IDLE_MS = 30_000;
/** A Worker that says nothing for this long is taken for lost (the first beat also downloads the models). */
const REPLY_MS = 120_000;

let worker: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let nextId = 0;
let turn: Promise<unknown> = Promise.resolve();

function closeWorker(): void {
  worker?.terminate();
  worker = null;
}

function ask(mono: Float32Array, want: AnalysisWant, signal?: AbortSignal): Promise<AudioFacts> {
  clearTimeout(idleTimer);
  const active = worker ??= new Worker(new URL("./audioAnalysis.worker.ts", import.meta.url), { type: "module" });
  const id = ++nextId;
  return new Promise<AudioFacts>((resolve, reject) => {
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      active.removeEventListener("message", onMessage);
      active.removeEventListener("error", onError);
      signal?.removeEventListener("abort", onAbort);
      finish();
    };
    const drop = (reason: unknown) => settle(() => { closeWorker(); reject(reason); });
    const onMessage = (event: MessageEvent<AnalysisReply>) => {
      const reply = event.data;
      if (reply.id !== id) return;
      settle(() => "facts" in reply ? resolve(reply.facts) : reject(new Error(reply.error)));
    };
    const onError = (event: ErrorEvent) => drop(new Error(event.message || "The analysis stopped."));
    // A model can't be interrupted: the Worker goes, and the next beat opens another (its files are in the browser's cache).
    const onAbort = () => drop(signal?.reason);
    const timer = setTimeout(() => drop(new Error("The analysis took too long.")), REPLY_MS);
    active.addEventListener("message", onMessage);
    active.addEventListener("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
    active.postMessage({ id, mono, want } satisfies AnalysisRequest, [mono.buffer as ArrayBuffer]);
  }).finally(() => { idleTimer = setTimeout(closeWorker, IDLE_MS); });
}

async function decodeMono(file: Blob): Promise<Float32Array> {
  const audio = await new OfflineAudioContext(1, 1, SAMPLE_RATE).decodeAudioData(await readBlobAsArrayBuffer(file));
  const mono = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const channel = audio.getChannelData(c);
    for (let i = 0; i < mono.length; i++) mono[i] += channel[i] / audio.numberOfChannels;
  }
  return mono;
}

/** Rejects when the file can't be decoded or the models can't load. Beats are analysed one at a time, in the order they were asked for. */
export function analyzeAudio(file: Blob, want: AnalysisWant, signal?: AbortSignal): Promise<AudioFacts> {
  const run = async () => {
    signal?.throwIfAborted();
    const mono = await decodeMono(file);
    signal?.throwIfAborted();
    return ask(mono, want, signal);
  };
  const job = turn.then(run, run);
  turn = job.catch(() => {});
  return job;
}
