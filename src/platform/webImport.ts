import { isPhone } from "../lib/phone";
import type { Beat } from "../types";
import { parseId3FromFile } from "../features/import/webAudioMetadata";
import { heardFacts, writtenFacts, type Facts } from "../features/import/beatFacts";
import { createWebWavMaster } from "../features/import/webWavMaster";
import type { PlatformImportCandidate, PlatformBeatEditSlotKind, PlatformImportPort, PlatformImportSlotFiles, PlatformImportSlotKind } from "./contracts";
import { PROJECT_DAW_ACCEPT } from "../features/projects/projectFileTypes";

const webFiles = new Map<string, { file: File; objectUrl: string; slots: PlatformImportSlotFiles; ready: Promise<void>; failure: Error | null; controller: AbortController; hearing: Promise<Facts> | null }>();

function createId(): string {
  const suffix = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `web-import-${suffix}`;
}

function isSupportedAudio(file: File): boolean {
  return /\.(mp3|wav)$/i.test(file.name) || file.type === "audio/mpeg" || file.type === "audio/wav" || file.type === "audio/x-wav";
}

export function createWebImportCandidate(file: File): PlatformImportCandidate {
  if (!isSupportedAudio(file)) {
    throw new Error("Choose one MP3 or WAV file.");
  }

  const id = createId();
  const isWav = /\.wav$/i.test(file.name) || /wav/i.test(file.type);
  const objectUrl = isWav ? "" : URL.createObjectURL(file);
  const name = file.name.replace(/\.[^.]+$/, "");
  const beat: Beat = {
    id,
    name,
    folder_path: `web-file://${id}`,
    mp3_path: isWav ? "" : file.name,
    wav_path: isWav ? file.name : null,
    playback_path: objectUrl,
    ...writtenFacts(name),
    needs_resolution: false,
    tags: [],
    rating: 0,
    image_base64: null,
    has_wav: isWav,
    has_stems: false,
    has_samples: false,
    samples_path: null,
    has_flp: false,
    has_als: false,
    stems_path: null,
    flp_path: null,
    als_path: null,
    other_files: [],
    color: "#7a7a7a",
    color2: "#a0a0a0",
    has_loop: false,
    loop_path: null,
    cloud_status: "PENDING_UPLOAD",
  };

  const entry = {
    file,
    objectUrl,
    slots: (isWav ? { WAV: file } : { MASTER: file }) as PlatformImportSlotFiles,
    ready: Promise.resolve(),
    failure: null as Error | null,
    controller: new AbortController(),
    hearing: null as Promise<Facts> | null,
  };
  webFiles.set(id, entry);
  if (isWav) {
    entry.ready = createWebWavMaster(file, entry.controller.signal).then(master => {
      if (webFiles.get(id) !== entry) throw new Error("The import was cancelled.");
      entry.objectUrl = URL.createObjectURL(master);
      entry.slots.MASTER = master;
    }, (error: unknown) => {
      entry.failure = error instanceof Error ? error : new Error(String(error));
      throw entry.failure;
    });
  }
  const hydrated = Promise.all([parseId3FromFile(file), entry.ready]).then(([metadata]) => ({
    ...beat, mp3_path: entry.slots.MASTER?.name || "", playback_path: entry.objectUrl,
    ...writtenFacts(name, metadata), tags: metadata.tags, rating: metadata.rating, image_base64: metadata.image_base64,
  }));
  // Review opens immediately. Save still observes preparation failures via entry.ready.
  void hydrated.catch(() => {});
  // Nothing waits for the audio. Saving releases the files but not this: the beat still gets what is heard after it is in.
  if (!isPhone()) {
    entry.hearing = hydrated.then((known) => heardFacts(entry.slots.MASTER!, known)).catch(() => ({ bpm: "", key: "" })).finally(() => { entry.hearing = null; });
  }
  return { beat, hydrated };
}

/** Tras volver el foco a la ventana, Chrome/Edge pueden emitir `focus` ANTES que `change`: se espera la ventana de gracia antes de dar la selección por cancelada. */
export const PICK_FOCUS_GRACE_MS = 1500;
/** The audio picker. `multiple` (phone): several files at once, with the types a phone's picker understands. */
export async function pickAudioFiles({ multiple = false } = {}): Promise<File[]> {
  return new Promise(resolve => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = multiple ? "audio/mpeg,audio/wav,.mp3,.wav" : ".mp3,.wav,audio/mpeg,audio/wav,audio/x-wav";
    input.multiple = multiple;
    input.style.display = "none";
    document.body.appendChild(input);

    let settled = false;
    let graceTimer: number | undefined;
    const finish = (files: File[]) => {
      if (settled) return;
      settled = true;
      window.removeEventListener("focus", onFocus);
      if (graceTimer !== undefined) window.clearTimeout(graceTimer);
      input.remove();
      resolve(files);
    };
    // `change` decide siempre (con archivo). `focus` solo sirve de respaldo para navegadores sin evento `cancel`: espera la ventana de gracia
    // y sondea; si aparece un archivo lo entrega, y solo al vencer sin archivo se interpreta como cancelación.
    const onFocus = () => {
      const started = Date.now();
      const poll = () => {
        if (settled) return;
        const files = Array.from(input.files ?? []);
        if (files.length) { finish(files); return; }
        if (Date.now() - started >= PICK_FOCUS_GRACE_MS) { finish([]); return; }
        graceTimer = window.setTimeout(poll, 100);
      };
      graceTimer = window.setTimeout(poll, 100);
    };
    input.addEventListener("change", () => finish(Array.from(input.files ?? [])), { once: true });
    input.addEventListener("cancel", () => finish([]), { once: true });
    window.addEventListener("focus", onFocus, { once: true });
    input.click();
  });
}

export const pickOneAudioFile = async (): Promise<File | null> => (await pickAudioFiles())[0] ?? null;

export async function pickWebSlotFile(kind: PlatformBeatEditSlotKind): Promise<File | null> {
  const accept = kind === "MASTER"
    ? ".mp3,audio/mpeg"
    : kind === "WAV"
      ? ".wav,audio/wav,audio/x-wav"
      : kind === "STEMS" ? ".zip,application/zip,application/x-zip-compressed"
      : `${PROJECT_DAW_ACCEPT},.zip,application/zip,application/x-zip-compressed`;
  return new Promise(resolve => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = false;
    input.style.display = "none";
    document.body.appendChild(input);
    const finish = (file: File | null) => {
      input.remove();
      resolve(file);
    };
    input.addEventListener("change", () => finish(input.files?.[0] ?? null), { once: true });
    input.addEventListener("cancel", () => finish(null), { once: true });
    input.click();
  });
}

export const webImportPort: PlatformImportPort = {
  async pickBeat() {
    const file = await pickOneAudioFile();
    if (!file) return null;
    return createWebImportCandidate(file);
  },
  fromFile: createWebImportCandidate,
  fileForBeat(id) {
    return webFiles.get(id)?.file ?? null;
  },
  slotFilesForBeat(id) {
    return { ...(webFiles.get(id)?.slots || {}) };
  },
  preparationFailure(id) {
    return webFiles.get(id)?.failure ?? null;
  },
  async preparedFiles(id) {
    const entry = webFiles.get(id);
    if (!entry) throw new Error("The import was cancelled.");
    await entry.ready;
    if (webFiles.get(id) !== entry) throw new Error("The import was cancelled.");
    return { ...entry.slots };
  },
  hearing: (id) => webFiles.get(id)?.hearing ?? null,
  async pickSlotFile(id, kind) {
    const entry = webFiles.get(id);
    if (!entry) throw new Error("The Review file is no longer available.");
    const file = await pickWebSlotFile(kind);
    if (!file) return null;
    entry.slots[kind] = file;
    return file;
  },
  releaseBeat(id) {
    const entry = webFiles.get(id);
    if (!entry) return;
    entry.controller.abort();
    if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl);
    webFiles.delete(id);
  },
};
