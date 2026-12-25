// From the files of a folder to the beats it holds and what is left out, with the reason. Nothing is sent.
import { BEAT_NAME_MAX } from "../../../lib/metadataValidation";
import { readAudioOrigin, type AudioOrigin } from "../audioOrigin";
import type { BeatGroup, DoubtReason, GroupResult, SourceFile } from "../groupBeatFiles";
import type { FolderFile } from "./folderFiles";
import type { PackageSource } from "./projectPackage";

export type BulkBeat = Pick<BeatGroup, "mp3" | "wav" | "project" | "stems" | "tags"> & { /** Its audio's path. */ id: string; name: string; /** An image of its folder, used when its audio carries none. */ cover?: string };
export interface LeftOut { id: string; name: string; why: string; /** What it would be if the owner wants it in anyway. */ beat: BulkBeat | null }
export interface BulkPlan { beats: BulkBeat[]; leftOut: LeftOut[]; source: PackageSource }

/** Smaller than this is a few seconds of sound: not worth opening. */
const WORTH_OPENING = 400_000;
/** What tells the beats of a folder apart comes the first time a folder is read; failing, reading it fails (bulkImport says so). */
const loadGrouping = () => import("../groupBeatFiles");
type Grouping = Awaited<ReturnType<typeof loadGrouping>>;
const dirName = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
/** The server's own rule: two names that only differ in capitals are the same. */
export const nameKey = (name: string) => name.trim().toLowerCase();

/** A name no other beat has: «Luna», «Luna 2»… within the limit. Marks it as taken. */
export function freeName(title: string, taken: Set<string>): string {
  const cut = (max: number) => Array.from(title.trim() || "Untitled").slice(0, max).join("").trim();
  let name = cut(BEAT_NAME_MAX);
  for (let n = 2; taken.has(nameKey(name)); n++) name = `${cut(BEAT_NAME_MAX - String(n).length - 1)} ${n}`;
  taken.add(nameKey(name));
  return name;
}

const WHY: Record<DoubtReason, string> = {
  OTHER_VERSION: "Another version", VARIANT: "Another version", UNRELATED_AUDIO: "Doesn’t look like a beat", DOWNLOAD: "Doesn’t look like a beat", ALBUM_TRACK: "Doesn’t look like a beat",
  STEMS_WITHOUT_BEAT: "Looks like a stem", SHORT: "Very short", COPY: "Same file twice", ARCHIVE: "Zip file", UNSUPPORTED_AUDIO: "Only MP3 and WAV for now",
};

/** The program that exported a file is only asked for the audio next to a project that its name did not place: opening 60,000 files would take minutes. */
async function groupWithOrigins(files: readonly FolderFile[], origin: (file: File) => Promise<AudioOrigin>, { groupBeatFiles }: Grouping): Promise<GroupResult> {
  const sources: SourceFile[] = files.map(({ path, file }) => ({ path, size: file.size, modified: file.lastModified }));
  const first = groupBeatFiles(sources);
  const projects = new Set([...first.beats, ...first.projectsWithoutAudio].flatMap((b) => b.project?.files.map(dirName) ?? []));
  const placed = new Set(first.beats.flatMap((b) => [b.mp3, b.wav, ...b.stems]));
  const asked = files.map((_, i) => i).filter((i) => /\.(mp3|wav)$/i.test(files[i].path) && files[i].file.size >= WORTH_OPENING && projects.has(dirName(files[i].path)) && !placed.has(files[i].path));
  if (!asked.length) return first;
  const next = asked.values();
  await Promise.all(Array.from({ length: 8 }, async () => { for (const i of next) { try { Object.assign(sources[i], await origin(files[i].file)); } catch { /* unreadable: it stays unplaced */ } } }));
  return groupBeatFiles(sources);
}

/** The image next to a beat: the one named like it; otherwise the only one there, if the folder holds no other beat. */
function folderCovers(files: readonly FolderFile[], beats: readonly BeatGroup[], { beatKey }: Grouping): (beat: BeatGroup) => string | undefined {
  const images = new Map<string, string[]>(), beatsIn = new Map<string, number>();
  for (const { path } of files) if (/\.(jpe?g|png|webp)$/i.test(path) && !fileName(path).startsWith(".")) images.set(dirName(path), [...(images.get(dirName(path)) ?? []), path]);
  for (const { dir } of beats) beatsIn.set(dir, (beatsIn.get(dir) ?? 0) + 1);
  return ({ dir, title }) => {
    const found = images.get(dir) ?? [], key = beatKey(title).key;
    return found.find((path) => beatKey(fileName(path).replace(/\.[^.]+$/, "")).key === key) ?? (found.length === 1 && beatsIn.get(dir) === 1 ? found[0] : undefined);
  };
}

const sourceOf = (files: readonly FolderFile[]): PackageSource => {
  const byName = new Map<string, string[]>();
  for (const { path } of files) { const key = fileName(path).toLowerCase(), list = byName.get(key); if (list) list.push(path); else byName.set(key, [path]); }
  return { files: new Map(files.map((f) => [f.path, f.file])), byName };
};

/** Files chosen one by one: each is a beat with its file's name (an MP3 and a WAV of the same name are one). Nothing is guessed nor left out, except what is already in the account. */
export function planPicked(files: readonly FolderFile[], inLibrary: ReadonlySet<string>): BulkPlan {
  const beats: BulkBeat[] = [], leftOut: LeftOut[] = [], taken = new Set<string>();
  const found: { title: string; mp3: string | null; wav: string | null }[] = [];
  for (const { path } of files) {
    const title = fileName(path).replace(/\.[^.]+$/, ""), kind = /\.wav$/i.test(path) ? "wav" : "mp3";
    const pair = found.find((beat) => !beat[kind] && nameKey(beat.title) === nameKey(title));
    if (pair) pair[kind] = path; else found.push({ title, mp3: null, wav: null, [kind]: path });
  }
  for (const { title, mp3, wav } of found) {
    const beat: BulkBeat = { id: (mp3 ?? wav)!, name: freeName(title, taken), mp3, wav, project: null, stems: [], tags: [] };
    if (inLibrary.has(nameKey(beat.name))) leftOut.push({ id: beat.id, name: beat.name, why: "Already in your library", beat });
    else beats.push(beat);
  }
  return { beats, leftOut, source: sourceOf(files) };
}

/** `inLibrary`: the names (nameKey) already in the account, so that choosing the same folder again only adds what is missing. */
export async function planFolder(files: readonly FolderFile[], inLibrary: ReadonlySet<string>, origin = readAudioOrigin): Promise<BulkPlan> {
  const ordered = [...files].sort((a, b) => (a.path < b.path ? -1 : 1)); // the same folder always gives the same names
  const grouping = await loadGrouping();
  const groups = await groupWithOrigins(ordered, origin, grouping);
  const beats: BulkBeat[] = [];
  const leftOut: LeftOut[] = [];
  const taken = new Set<string>(), coverOf = folderCovers(ordered, groups.beats, grouping);
  for (const group of [...groups.beats].sort((a, b) => ((a.mp3 ?? a.wav)! < (b.mp3 ?? b.wav)! ? -1 : 1))) {
    const { title, mp3, wav, project, stems, tags } = group, cover = coverOf(group);
    const beat: BulkBeat = { id: (mp3 ?? wav)!, name: freeName(title, taken), mp3, wav, project, stems, tags, ...(cover ? { cover } : {}) };
    if (inLibrary.has(nameKey(beat.name))) leftOut.push({ id: beat.id, name: beat.name, why: "Already in your library", beat });
    else beats.push(beat);
  }
  for (const { path, reason } of groups.doubts) {
    const name = fileName(path).replace(/\.[^.]+$/, ""), mp3 = /\.mp3$/i.test(path), wav = /\.wav$/i.test(path);
    leftOut.push({ id: path, name: fileName(path), why: WHY[reason], beat: mp3 || wav ? { id: path, name, mp3: mp3 ? path : null, wav: wav ? path : null, project: null, stems: [], tags: [] } : null });
  }
  for (const { title, project } of groups.projectsWithoutAudio) leftOut.push({ id: project.files[0], name: title, why: "Project without an MP3 or WAV", beat: null });
  return { beats, leftOut, source: sourceOf(ordered) };
}
