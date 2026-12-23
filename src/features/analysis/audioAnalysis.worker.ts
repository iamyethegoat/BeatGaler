// Runs the BPM and key models off the page's thread. One beat at a time; the client (audioAnalysis.ts) queues.
import { env, InferenceSession, Tensor } from "onnxruntime-web/wasm";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import melUrl from "./models/mel.onnx?url";
import beatsUrl from "./models/beats.onnx?url";
import keyUrl from "./models/key.onnx?url";
import { analyzeSignal } from "./analyzeSignal";
import type { AnalysisReply, AnalysisRequest } from "./audioAnalysis";

env.wasm.wasmPaths = { wasm: new URL(wasmUrl, self.location.href).href };
// Threads need cross-origin isolation, which the site doesn't have.
env.wasm.numThreads = 1;

const sessions = new Map<string, Promise<InferenceSession>>();
function session(url: string): Promise<InferenceSession> {
  let open = sessions.get(url);
  if (!open) {
    open = InferenceSession.create(new URL(url, self.location.href).href, { executionProviders: ["wasm"] });
    open.catch(() => sessions.delete(url));
    sessions.set(url, open);
  }
  return open;
}

const model = (url: string) => async (data: Float32Array, dims: readonly number[]): Promise<Float32Array> => {
  const s = await session(url);
  const out = await s.run({ [s.inputNames[0]]: new Tensor("float32", data, dims) });
  return out[s.outputNames[0]].data as Float32Array;
};
const models = { mel: model(melUrl), beats: model(beatsUrl), key: model(keyUrl) };

self.addEventListener("message", (event: MessageEvent<AnalysisRequest>) => {
  const { id, mono, want } = event.data;
  const reply = (message: AnalysisReply) => self.postMessage(message);
  analyzeSignal(mono, models, want).then((facts) => reply({ id, facts }), (error: unknown) => reply({ id, error: String(error) }));
});
