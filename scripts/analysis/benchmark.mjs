#!/usr/bin/env node
// Measures the app's own BPM/key code against beats whose real values are known. Needs ffmpeg on the PATH.
//   node scripts/analysis/benchmark.mjs <folder> [--truth truth.csv] [--out results.csv]
// truth.csv: file,bpm,key (header optional). Without it, the truth is what each file's name says («Dark 140 Cm.mp3»).
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { env, InferenceSession, Tensor } from "onnxruntime-web/wasm";

const args = process.argv.slice(2);
const option = (name) => { const i = args.indexOf(name); return i < 0 ? null : args.splice(i, 2)[1]; };
const truthFile = option("--truth"), outFile = option("--out"), folder = args[0];
if (!folder) { console.error("usage: benchmark.mjs <folder> [--truth truth.csv] [--out results.csv]"); process.exit(2); }

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const src = path.join(root, "src/features/analysis");
const temp = mkdtempSync(path.join(tmpdir(), "bg-analysis-"));
const load = async (name) => {
  const outfile = path.join(temp, `${name}.mjs`);
  await build({ entryPoints: [path.join(src, `${name}.ts`)], bundle: true, format: "esm", platform: "neutral", outfile, logLevel: "error" });
  return import(pathToFileURL(outfile).href);
};
const { analyzeSignal } = await load("analyzeSignal");
const { readFilenameHints } = await load("filenameHints");
rmSync(temp, { recursive: true, force: true });

env.wasm.numThreads = 1;
const model = async (name) => {
  const session = await InferenceSession.create(readFileSync(path.join(src, "models", `${name}.onnx`)), { executionProviders: ["wasm"] });
  return async (data, dims) => (await session.run({ [session.inputNames[0]]: new Tensor("float32", data, dims) }))[session.outputNames[0]].data;
};
const models = { mel: await model("mel"), beats: await model("beats"), key: await model("key") };

const ROOTS = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };
const parseKey = (text) => {
  const m = /^([a-g])([#b]?)\s*(m|min|minor|maj|major)?$/i.exec(String(text).trim());
  return m && { pc: (ROOTS[m[1].toLowerCase()] + (m[2] === "#" ? 1 : m[2] ? 11 : 0)) % 12, minor: /^m(in|inor)?$/i.test(m[3] ?? "") };
};
const keyError = (truth, got) => {
  if (!got) return "none";
  const up = (got.pc - truth.pc + 12) % 12;
  if (truth.minor === got.minor) return up === 0 ? "exact" : up === 7 || up === 5 ? "fifth" : "other";
  if (up === 0) return "parallel";
  return up === (truth.minor ? 3 : 9) ? "relative" : "other";
};
const bpmError = (truth, got) => {
  if (!got) return "none";
  const near = (x) => Math.abs(got / x - 1) <= 0.01;
  if (near(truth)) return "exact";
  return near(truth * 2) || near(truth / 2) ? "octave" : near(truth * 1.5) || near(truth / 1.5) || near(truth * 4 / 3) || near(truth * 3 / 4) ? "triplet" : "other";
};

const truth = new Map();
if (truthFile) for (const line of readFileSync(truthFile, "utf8").split(/\r?\n/)) {
  const m = /^"?(.+?)"?,\s*([\d.]*)\s*,\s*([^,]*)$/.exec(line);
  if (m && (m[2] || parseKey(m[3]))) truth.set(m[1], { bpm: Number(m[2]) || null, key: m[3].trim() });
}

const files = readdirSync(folder, { recursive: true }).map(String).filter((f) => /\.(mp3|wav)$/i.test(f)).sort();
const rows = [];
for (const file of files) {
  const name = path.basename(file), hints = readFilenameHints(name);
  const known = truth.get(file) ?? truth.get(name) ?? { bpm: Number(hints.bpm) || null, key: hints.key };
  const row = { file, trueBpm: known.bpm, trueKey: known.key };
  try {
    const raw = execFileSync("ffmpeg", ["-v", "error", "-i", path.resolve(folder, file), "-ac", "1", "-ar", "44100", "-f", "f32le", "-"], { maxBuffer: 2 ** 30 });
    const mono = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + (raw.byteLength & ~3)));
    const started = performance.now();
    const { tempo, key } = await analyzeSignal(mono, models);
    Object.assign(row, { bpm: tempo?.bpm ?? null, bpmConfidence: tempo?.confidence, key: key?.key ?? "", keyConfidence: key?.confidence, runnerUp: key?.runnerUp, ms: Math.round(performance.now() - started) });
  } catch (error) { row.failure = String(error.message ?? error).split("\n")[0]; }
  if (known.bpm) row.bpmResult = bpmError(known.bpm, row.bpm);
  const trueKey = parseKey(known.key);
  if (trueKey) row.keyResult = keyError(trueKey, parseKey(row.key ?? ""));
  rows.push(row);
  console.log([file, `${row.trueBpm ?? "?"}→${row.bpm ?? "—"} ${row.bpmResult ?? ""}`, `${row.trueKey || "?"}→${row.key || "—"} ${row.keyResult ?? ""}`, row.failure ?? `${row.ms} ms`].join("  |  "));
}

const tally = (label, field, confidence) => {
  const scored = rows.filter((r) => r[field]);
  if (!scored.length) return;
  const count = {};
  for (const r of scored) count[r[field]] = (count[r[field]] ?? 0) + 1;
  console.log(`\n${label} (${scored.length}): ` + Object.entries(count).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n} (${(100 * n / scored.length).toFixed(1)}%)`).join(", "));
  // What each threshold would do: how many beats go without a review, and how many of those are right.
  for (const at of [0.4, 0.5, 0.6, 0.7, 0.8, 0.9]) {
    const sure = scored.filter((r) => (r[confidence] ?? 0) >= at);
    if (sure.length) console.log(`  confidence ≥ ${at}: ${sure.length} beats, ${(100 * sure.filter((r) => r[field] === "exact").length / sure.length).toFixed(1)}% exact`);
  }
};
tally("BPM", "bpmResult", "bpmConfidence");
tally("Key", "keyResult", "keyConfidence");
const times = rows.filter((r) => r.ms).map((r) => r.ms).sort((a, b) => a - b);
if (times.length) console.log(`\nTime per beat, without decoding: median ${times[times.length >> 1]} ms, slowest ${times[times.length - 1]} ms`);

if (outFile) {
  const columns = ["file", "trueBpm", "bpm", "bpmResult", "bpmConfidence", "trueKey", "key", "keyResult", "keyConfidence", "runnerUp", "ms", "failure"];
  const cell = (v) => v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
  writeFileSync(outFile, [columns, ...rows.map((r) => columns.map((c) => r[c]))].map((r) => r.map(cell).join(",")).join("\n") + "\n");
}
