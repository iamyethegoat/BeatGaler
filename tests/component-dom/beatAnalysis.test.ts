import { afterEach, describe, expect, it, vi } from "vitest";
import { readFilenameHints } from "../../src/features/analysis/filenameHints";
import { estimateTempo, foldTempo, pickBeats } from "../../src/features/analysis/tempo";
import { halveRate, logCqt, CQT_BINS } from "../../src/features/analysis/signal";
import { analyzeSignal, KEY_CLASSES, readKeyLogits, type AudioFacts } from "../../src/features/analysis/analyzeSignal";
import { suggestBeatFacts } from "../../src/features/analysis/suggestBeatFacts";
import { validateMusicKey } from "../../src/lib/metadataValidation";

describe("readFilenameHints", () => {
  it.each([
    ["Dark 140 Cm.mp3", "140", "cm"],
    ["night_145bpm_F#min.wav", "145", "f#m"],
    ["[150] G#m rage.mp3", "150", "g#m"],
    ["BPM 92.5 - Eb major.mp3", "92.5", "Eb"],
    ["midnight (Bb minor) 138 BPM @prod.mp3", "138", "bbm"],
    ["ghost Am 160.mp3", "160", "am"],
    ["ghost 160 am.mp3", "160", "am"],
    ["ghost F# 160bpm.mp3", "160", "F#"],
    ["Drake x 21 Savage type beat 808 2026.mp3", "", ""],
    ["I Am 2 Cold.mp3", "", ""],
    ["A minute in E.mp3", "", ""],
    ["who am i.mp3", "", ""],
    ["Bad Dream.mp3", "", ""],
    ["9 AM in Dallas.mp3", "", ""],
    ["loop 90 vs 120.mp3", "", ""],
    ["Cm to Gm 140bpm.mp3", "140", ""],
    ["take 340bpm.mp3", "", ""],
  ])("%s", (name, bpm, key) => {
    expect(readFilenameHints(name)).toMatchObject({ bpm, key });
  });

  it("tells a number marked as BPM from a bare one", () => {
    expect(readFilenameHints("x 140bpm.mp3").bpmIsExplicit).toBe(true);
    expect(readFilenameHints("x 140.mp3").bpmIsExplicit).toBe(false);
  });
});

describe("tempo", () => {
  const grid = (bpm: number, count: number) => Array.from({ length: count }, (_, i) => Math.round((0.31 + (i * 60) / bpm) * 50) / 50);

  it.each([93, 100, 128, 141, 147, 169, 180])("measures %i BPM through 20 ms frames", (bpm) => {
    const beats = grid(bpm, Math.floor((29 * bpm) / 60));
    expect(estimateTempo(beats, 29.5)?.bpm).toBe(bpm);
  });
  it("reads a half-time beat as its double, and a very fast one as its half", () => {
    expect(estimateTempo(grid(70, 34), 29.5)?.bpm).toBe(140);
    expect([foldTempo(85), foldTempo(90), foldTempo(180), foldTempo(188)]).toEqual([170, 180, 180, 94]);
  });
  it("survives a missed beat and says less when beats are uneven", () => {
    const missed = grid(140, 60).filter((_, i) => i !== 25);
    expect(estimateTempo(missed, 26)?.bpm).toBe(140);
    const uneven = grid(140, 60).map((t, i) => t + (i > 30 && i % 2 ? 0.12 : 0));
    expect(estimateTempo(uneven, 26)!.confidence).toBeLessThan(0.7);
  });
  it("gives nothing for silence or too few beats", () => {
    expect(estimateTempo([], 29)).toBeNull();
    expect(estimateTempo([1, 2, 3], 29)).toBeNull();
  });
  it("merges neighbouring peaks", () => {
    const logits = new Float32Array(100).fill(-5);
    logits[20] = logits[21] = 2; logits[60] = 3; logits[62] = 1;
    expect(pickBeats(logits)).toEqual([0.41, 1.2]);
  });
});

describe("signal and key", () => {
  it("puts a note in its constant-Q bin after decimation", () => {
    const a4 = Float32Array.from({ length: 44100 * 4 }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / 44100));
    const { data, frames } = logCqt(halveRate(halveRate(a4)), 11025);
    const column = Array.from({ length: CQT_BINS }, (_, bin) => data[bin * frames + 8]);
    expect(column.indexOf(Math.max(...column))).toBe(Math.round(24 * Math.log2(440 / 65)));
  });
  it("spells the 24 keys as the catalogue stores them", () => {
    expect(new Set(KEY_CLASSES).size).toBe(24);
    for (const key of KEY_CLASSES) expect(validateMusicKey(key)).toEqual({ valid: true, normalized: key });
    const logits = new Float32Array(24); logits[4] = 9; logits[16] = 8.9; logits[5] = 3;
    // C minor and its relative D# are the same key: they add up, and the other option is a different one.
    const read = readKeyLogits(logits);
    expect(read).toMatchObject({ key: "cm", runnerUp: "gm" });
    expect(read.confidence).toBeGreaterThan(0.98);
  });
  it("doesn't run a model on silence or on a sound of a few seconds", async () => {
    const run = vi.fn();
    const models = { mel: run, beats: run, key: run };
    expect(await analyzeSignal(new Float32Array(44100 * 20), models)).toEqual({ tempo: null, key: null });
    expect(await analyzeSignal(new Float32Array(44100).fill(0.5), models)).toEqual({ tempo: null, key: null });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("suggestBeatFacts", () => {
  const file = new Blob(["x"]);
  const none = { bpm: "", key: "" };
  const heard = (bpm: number, sure = 0.95, key = "cm", keySure = 0.9): AudioFacts => ({ tempo: { bpm, confidence: sure }, key: { key, confidence: keySure, runnerUp: "D#" } });

  it("keeps the file's tags and doesn't analyse", async () => {
    const analyze = vi.fn();
    const out = await suggestBeatFacts({ file, fileName: "x 140bpm Am.mp3", tags: { bpm: "150", key: "C minor" } }, analyze);
    expect(out.bpm).toMatchObject({ value: "150", source: "tags", review: false });
    expect(out.key).toMatchObject({ value: "cm", source: "tags" });
    expect(analyze).not.toHaveBeenCalled();
  });
  it("ignores invalid tags and analyses only what is missing", async () => {
    const analyze = vi.fn().mockResolvedValue(heard(140));
    const out = await suggestBeatFacts({ file, fileName: "x 140bpm.mp3", tags: { bpm: "0", key: "8A" } }, analyze);
    expect(analyze.mock.calls[0][1]).toEqual({ tempo: false, key: true });
    expect(out.bpm).toMatchObject({ value: "140", source: "filename" });
    expect(out.key).toMatchObject({ value: "cm", source: "audio", review: false, alternatives: ["D#"] });
  });
  it("checks a bare number against the audio, half and double included", async () => {
    const at = (bpm: number) => suggestBeatFacts({ file, fileName: "Area 70 Cm.mp3", tags: none }, vi.fn().mockResolvedValue(heard(bpm)));
    expect((await at(140)).bpm).toMatchObject({ value: "70", source: "filename", review: false });
    expect((await at(128)).bpm).toMatchObject({ value: "70", review: true, alternatives: ["128", "140"] });
  });
  it("offers half and double, and asks for a review when unsure", async () => {
    const out = await suggestBeatFacts({ file, fileName: "x.mp3", tags: none }, vi.fn().mockResolvedValue(heard(150, 0.5, "am", 0.4)));
    expect(out.bpm).toEqual({ value: "150", source: "audio", review: true, alternatives: ["75"] });
    expect(out.key).toMatchObject({ value: "am", review: true });
  });
  it("never blocks an import: a failed analysis leaves the field empty, only an abort rejects", async () => {
    const analyze = vi.fn().mockRejectedValue(new Error("no wasm"));
    expect(await suggestBeatFacts({ file, fileName: "x.mp3", tags: none }, analyze)).toEqual({ bpm: null, key: null });
    const aborted = new AbortController(); aborted.abort();
    await expect(suggestBeatFacts({ file, fileName: "x.mp3", tags: none, signal: aborted.signal }, analyze)).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("analyzeAudio", () => {
  class FakeWorker extends EventTarget {
    static all: FakeWorker[] = [];
    sent: { id: number }[] = [];
    terminate = vi.fn();
    constructor() { super(); FakeWorker.all.push(this); }
    postMessage(message: { id: number }) { this.sent.push(message); }
    reply(data: object) { this.dispatchEvent(new MessageEvent("message", { data })); }
  }
  class FakeContext {
    async decodeAudioData() { return { length: 4, numberOfChannels: 2, getChannelData: (c: number) => new Float32Array(4).fill(c ? 0.5 : 0.1) }; }
  }
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); FakeWorker.all = []; });
  const load = async () => {
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("OfflineAudioContext", FakeContext);
    return (await import("../../src/features/analysis/audioAnalysis")).analyzeAudio;
  };
  const want = { tempo: true, key: true };
  const facts = { tempo: null, key: null };

  it("analyses one beat at a time, and one that fails doesn't stop the next", async () => {
    const analyzeAudio = await load();
    const first = analyzeAudio(new Blob(["a"]), want), second = analyzeAudio(new Blob(["b"]), want);
    await vi.waitFor(() => expect(FakeWorker.all[0]?.sent).toHaveLength(1));
    const worker = FakeWorker.all[0];
    worker.reply({ id: worker.sent[0].id, error: "bad" });
    await expect(first).rejects.toThrow("bad");
    await vi.waitFor(() => expect(worker.sent).toHaveLength(2));
    worker.reply({ id: worker.sent[1].id, facts });
    expect(await second).toEqual(facts);
  });
  it("an abort frees the Worker and the next beat opens another", async () => {
    const analyzeAudio = await load();
    const controller = new AbortController();
    const first = analyzeAudio(new Blob(["a"]), want, controller.signal), second = analyzeAudio(new Blob(["b"]), want);
    await vi.waitFor(() => expect(FakeWorker.all[0]?.sent).toHaveLength(1));
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(FakeWorker.all[0].terminate).toHaveBeenCalled();
    await vi.waitFor(() => expect(FakeWorker.all[1]?.sent).toHaveLength(1));
    FakeWorker.all[1].reply({ id: FakeWorker.all[1].sent[0].id, facts });
    expect(await second).toEqual(facts);
  });
});
