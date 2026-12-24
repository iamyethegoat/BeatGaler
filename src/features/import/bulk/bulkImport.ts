// Adding a whole folder of beats: read it, show what was found, and add it beat by beat with the normal import.
// A beat never waits for the others, nor for the analysis: the BPM and key it lacks are listened for once it is in, one beat at a time.
// Two beats travel at a time. One that fails does not stop the rest; one whose arrival could not be confirmed is never sent again.
import { sleep } from "../../../lib/async";
import { reportError } from "../../analytics/analytics";
import { coverFileForUpload } from "../../../lib/coverImage";
import { cleanTags, validateBpm, validateMusicKey } from "../../../lib/metadataValidation";
import { importFailureMessage } from "../../library/catalog/catalogImportSession";
import { readOutcome } from "../../library/catalog/catalogBeatEditor";
import type { CatalogMutations, TransferFiles } from "../../library/catalog/catalogMutations";
import { UnconvertibleWavError } from "../unconvertibleWavError";
import { createWebWavMaster } from "../webWavMaster";
import { parseId3FromFile } from "../webAudioMetadata";
import { readFilenameHints } from "../../analysis/filenameHints";
import { suggestBeatFacts } from "../../analysis/suggestBeatFacts";
import { readProjectDetails } from "./beatDetails";
import { freeName, nameKey, planFolder, type BulkBeat, type BulkPlan, type LeftOut } from "./bulkPlan";
import type { FolderFile } from "./folderFiles";
import { packProject } from "./projectPackage";

export interface BulkLimits { maxBeats: number | null; projects: boolean; maxProjectBytes: number | null }
export interface Facts { bpm: string; key: string }
export interface BulkPorts {
  importBeat: CatalogMutations["importBeat"];
  /** What the account already holds: the names of its beats (nameKey) and how many count for the plan, the trash included. */
  library(): Promise<{ names: ReadonlySet<string>; used: number }>;
  /** null while the plan is not known: the server decides. */
  limits(): BulkLimits | null;
  /** Writes what was heard in a beat already added, only where it still has nothing. */
  fillDetails(beatId: string, found: Facts): Promise<void>;
  onImported(): void;
  refreshLibrary(): void;
  /** Resolves when there is a connection. */
  online(): Promise<void>;
  convertWav?(wav: File, signal: AbortSignal): Promise<File>;
  readTags?: typeof parseId3FromFile;
  plan?: typeof planFolder;
  listen?: typeof suggestBeatFacts;
  wait?(ms: number, signal: AbortSignal): Promise<void>;
}

export interface BulkNote { id: string; name: string; why: string }
export interface BulkState {
  phase: "idle" | "reading" | "ready" | "uploading" | "done";
  /** The window is on screen (it keeps uploading without it). */
  open: boolean;
  beats: readonly BulkBeat[];
  leftOut: readonly LeftOut[];
  used: number;
  added: number;
  /** Whether to listen for the BPM and key that no file or name says. */
  detect: boolean;
  /** Beats already added whose BPM or key is still being listened for. */
  listening: number;
  /** Beats of this upload that are finished, one way or the other. */
  settled: number;
  /** Not added yet: what «Try again» adds. */
  remaining: readonly BulkBeat[];
  notes: readonly BulkNote[];
  stopping: boolean;
  /** The server says the plan is full. */
  full: boolean;
  error: string | null;
}
const EMPTY: BulkState = { phase: "idle", open: false, beats: [], leftOut: [], used: 0, added: 0, detect: true, listening: 0, settled: 0, remaining: [], notes: [], stopping: false, full: false, error: null };

const AT_ONCE = 2;
const RETRY_AFTER_MS = [2_000, 10_000];
const REFRESH_EVERY_MS = 5_000;
/** Trying again would end the same way. */
const FINAL = new Set(["INPUT_INVALID", "PROJECT_TOO_LARGE", "OPERATION_PENDING", "PAYLOAD_TOO_LARGE"]);
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code ?? "";
type Ending = { end: "added"; beatId: string | null } | { end: "taken" } | { end: "pending" } | { end: "full" } | { end: "stopped" } | { end: "failed"; why: string };

export interface BulkImport {
  /** Reads a folder and opens the window with what it holds. While one is uploading, it only shows it. */
  read(files: FolderFile[] | Promise<FolderFile[]>): Promise<void>;
  remove(id: string): void;
  /** Takes back something that was left out. */
  include(id: string): void;
  setDetect(on: boolean): void;
  start(): Promise<void>;
  stop(): void;
  show(): void;
  /** Closes the window; an upload goes on. */
  hide(): void;
  dispose(): void;
  getSnapshot(): BulkState;
  subscribe(listener: () => void): () => void;
}

/** Whether these beats fit in the plan, and how many would. */
export function roomFor(state: Pick<BulkState, "beats" | "used">, limits: BulkLimits | null): { fits: boolean; free: number | null } {
  if (!limits || limits.maxBeats === null) return { fits: true, free: null };
  const free = Math.max(0, limits.maxBeats - state.used);
  return { fits: state.beats.length <= free, free };
}

export function createBulkImport(ports: BulkPorts): BulkImport {
  const listeners = new Set<() => void>();
  const convertWav = ports.convertWav ?? createWebWavMaster, readTags = ports.readTags ?? parseId3FromFile, wait = ports.wait ?? sleep, listen = ports.listen ?? suggestBeatFacts;
  let state = EMPTY;
  let source: BulkPlan["source"] = { files: new Map(), byName: new Map() };
  let names: ReadonlySet<string> = new Set();
  let reading = 0;
  let running: AbortController | null = null;
  // The analysis outlives the window: it belongs to beats that are already in the library.
  const life = new AbortController();
  let turn: Promise<void> = Promise.resolve();
  const empty = () => ({ ...EMPTY, listening: state.listening });
  const update = (patch: Partial<BulkState>) => { state = { ...state, ...patch }; for (const listener of listeners) listener(); };

  async function filesOf(beat: BulkBeat, signal: AbortSignal) {
    const mp3 = beat.mp3 ? source.files.get(beat.mp3)! : null, wav = beat.wav ? source.files.get(beat.wav)! : null;
    const tags = await readTags((mp3 ?? wav)!);
    const projectFile = beat.project && source.files.get(beat.project.files[0]);
    const details = projectFile ? await readProjectDetails(projectFile) : null;
    const title = readFilenameHints(beat.name);
    const first = (check: typeof validateBpm, ...values: string[]) => { for (const value of values) { const r = check(value); if (r.valid && r.normalized) return r.normalized; } return ""; };
    const metadata = {
      name: beat.name, bpm: first(validateBpm, tags.bpm, title.bpm, details?.bpm ?? ""), key: first(validateMusicKey, tags.key, title.key),
      tags: cleanTags([...beat.tags, ...tags.tags]).tags, rating: tags.rating, color: "#7a7a7a", color2: "#a0a0a0", image_base64: tags.image_base64,
    };
    const files: TransferFiles = { master: mp3 ?? await convertWav(wav!, signal), wav };
    // An exported beat rarely carries its cover inside: then the image of its folder is it.
    if (!tags.image_base64 && beat.cover) files.artwork = await coverFileForUpload(source.files.get(beat.cover)!);
    const notes: string[] = [];
    const limits = ports.limits();
    if ((beat.project || beat.stems.length) && limits?.projects !== false) {
      const packed = await packProject({ name: beat.name, project: beat.project, details, stems: beat.stems, source, maxBytes: limits?.maxProjectBytes ?? null });
      if (packed) { files.project = packed.file; files.projectFlags = packed.flags; }
      if (!packed) notes.push("Added without its project: it’s too large for your plan");
      else if (packed.withoutStems) notes.push("Added without its stems: they’re too large for your plan");
      if (packed?.missing) notes.push(packed.missing === 1 ? "1 sample of its project wasn’t in the folder" : `${packed.missing} samples of its project weren’t in the folder`);
    }
    return { metadata, files, notes };
  }

  /** One beat, until it is in or there is nothing else to try. Stopping lets what is already on its way arrive. */
  async function add(beat: BulkBeat, signal: AbortSignal): Promise<{ ending: Ending; notes: string[]; known?: Facts }> {
    let prepared: Awaited<ReturnType<typeof filesOf>> | null = null;
    let why = "";
    for (let attempt = 0; attempt <= RETRY_AFTER_MS.length; attempt++) {
      try {
        if (attempt) await wait(RETRY_AFTER_MS[attempt - 1], signal);
        await Promise.race([ports.online(), new Promise((_, reject) => signal.addEventListener("abort", reject, { once: true }))]);
        signal.throwIfAborted();
        prepared ??= await filesOf(beat, signal);
        signal.throwIfAborted();
      } catch (error) {
        if (signal.aborted) return { ending: { end: "stopped" }, notes: [] };
        if (error instanceof UnconvertibleWavError) return { ending: { end: "failed", why: "This WAV can’t be opened" }, notes: [] };
        why = "This file couldn’t be read";
        continue;
      }
      let error: unknown;
      try {
        const outcome = await ports.importBeat({ beat: prepared.metadata, files: prepared.files });
        const reading = readOutcome(outcome);
        if (reading.reading === "success") return { ending: { end: "added", beatId: ("beatId" in outcome && outcome.beatId) || null }, notes: prepared.notes, known: prepared.metadata };
        if (reading.reading === "pending") return { ending: { end: "pending" }, notes: [] };
        error = reading.error;
      } catch (thrown) { error = thrown; }
      const code = codeOf(error);
      // After a try whose answer was lost, the name is taken by this very beat.
      if (code === "NAME_TAKEN") return attempt ? { ending: { end: "added", beatId: null }, notes: prepared.notes } : { ending: { end: "taken" }, notes: [] };
      if (code === "QUOTA_EXCEEDED") return { ending: { end: "full" }, notes: [] };
      if (code === "OPERATION_PENDING") return { ending: { end: "pending" }, notes: [] };
      why = error ? importFailureMessage(error) : "It couldn’t be added";
      if (FINAL.has(code)) break;
    }
    return { ending: { end: "failed", why }, notes: [] };
  }

  function listenTo(beat: BulkBeat, beatId: string, known: Facts) {
    // The file on disk, never the MP3 made from it: hundreds of beats waiting their turn would fill the memory.
    const file = source.files.get((beat.mp3 ?? beat.wav)!)!;
    update({ listening: state.listening + 1 });
    turn = turn.then(async () => {
      if (life.signal.aborted) return;
      try {
        const { bpm, key } = await listen({ file, fileName: "", tags: { bpm: known.bpm, key: known.key }, signal: life.signal });
        // Nobody reviews these one by one: what the analysis is not sure of stays empty.
        const sure = (fact: typeof bpm) => fact?.source === "audio" && !fact.review ? fact.value : "";
        const heard = { bpm: sure(bpm), key: sure(key) };
        if (heard.bpm || heard.key) { await ports.online(); await ports.fillDetails(beatId, heard); refreshSoon(); }
      } catch (error) { if (!life.signal.aborted) reportError(error); /* the beat simply stays without it */ }
      if (life.signal.aborted) return;
      update({ listening: state.listening - 1 });
      if (!state.listening) ports.refreshLibrary();
    });
  }

  let refreshed = 0;
  function refreshSoon() { if (Date.now() - refreshed >= REFRESH_EVERY_MS) { refreshed = Date.now(); ports.refreshLibrary(); } }

  async function start() {
    if (running) return;
    const queue = state.phase === "done" ? state.remaining : state.beats;
    if (!queue.length || (state.phase !== "done" && !roomFor(state, ports.limits()).fits)) return;
    const controller = running = new AbortController();
    const { signal } = controller;
    const detect = state.detect;
    const left = new Set(queue);
    update({
      phase: "uploading", beats: queue, settled: 0, stopping: false, full: false, remaining: queue,
      ...(state.phase === "done" ? { notes: state.notes.filter((note) => !queue.some((beat) => beat.id === note.id)) } : { added: 0, notes: [] }),
    });
    const next = queue.values();
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (const beat of next) {
        if (signal.aborted) return;
        const { ending, notes, known } = await add(beat, signal);
        if (running !== controller) return; // disposed
        if (ending.end === "stopped") return;
        if (ending.end === "full") { controller.abort(); update({ full: true }); return; }
        if (ending.end !== "failed") left.delete(beat);
        const more = ending.end === "failed" ? [ending.why] : ending.end === "taken" ? ["Already in your library"] : ending.end === "pending" ? ["Still being confirmed. It will appear in your library if it arrived"] : notes;
        if (ending.end === "added") {
          ports.onImported();
          refreshSoon();
          if (detect && ending.beatId && known && !(known.bpm && known.key)) listenTo(beat, ending.beatId, known);
        }
        update({ settled: state.settled + 1, added: state.added + (ending.end === "added" ? 1 : 0), remaining: queue.filter((b) => left.has(b)), notes: [...state.notes, ...more.map((why) => ({ id: beat.id, name: beat.name, why }))] });
      }
    }));
    if (running !== controller) return;
    running = null;
    update({ phase: "done", stopping: false });
    ports.refreshLibrary();
  }

  return {
    async read(files) {
      if (running) { update({ open: true }); return; }
      const mine = ++reading;
      update({ ...empty(), phase: "reading", open: true });
      try {
        const chosen = await files;
        const library = await ports.library();
        const plan = await (ports.plan ?? planFolder)(chosen, library.names);
        if (mine !== reading) return;
        names = library.names;
        source = plan.source;
        update({ phase: "ready", beats: plan.beats, leftOut: plan.leftOut, used: library.used });
      } catch {
        if (mine === reading) update({ phase: "ready", error: "Check your connection and choose the folder again." });
      }
    },
    remove(id) {
      const beat = state.phase === "ready" && state.beats.find((b) => b.id === id);
      if (beat) update({ beats: state.beats.filter((b) => b !== beat), leftOut: [{ id, name: beat.name, why: "You left it out", beat }, ...state.leftOut] });
    },
    include(id) {
      const item = state.phase === "ready" && state.leftOut.find((x) => x.id === id);
      if (!item || !item.beat) return;
      const name = freeName(item.beat.name, new Set([...names, ...state.beats.map((b) => nameKey(b.name))]));
      update({ beats: [...state.beats, { ...item.beat, name }], leftOut: state.leftOut.filter((x) => x !== item) });
    },
    setDetect: (detect) => update({ detect }),
    start,
    stop() { if (running) { running.abort(); update({ stopping: true }); } },
    show: () => update({ open: true }),
    hide() {
      if (running) { update({ open: false }); return; }
      reading++;
      source = { files: new Map(), byName: new Map() };
      update(empty());
    },
    dispose() { life.abort(); running?.abort(); running = null; reading++; state = EMPTY; },
    getSnapshot: () => state,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
