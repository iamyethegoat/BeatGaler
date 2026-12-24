// Agrupa los archivos de una carpeta en beats con sus rutas y tamaños y, si se conocen, su fecha y quién los exportó (sin red).
// Regla de oro: no se adivina. Lo que no tiene una señal suficiente sale en `doubts` con su motivo, y todo archivo de entrada
// aparece exactamente una vez en el resultado (beat, proyecto sin audio, duda o descarte).
import { validateTag } from "../../lib/metadataValidation";
import { isProjectDawFileName } from "../projects/projectFileTypes";

export type SourceFile = {
  path: string; size: number;
  /** Fecha de modificación, en ms. */ modified?: number;
  /** Programa que lo exportó y duración (audioOrigin.ts). */ madeBy?: string | null; seconds?: number | null;
};
/** name: audio y proyecto se llaman igual · alone: único audio junto a un único proyecto, se llame como se llame · across: unidos por nombre único desde carpetas distintas · date: exportado cuando se guardó ese proyecto · made: exportado por el programa del usuario, sin proyecto claro · audio: solo hay audio. */
export type BeatMatch = "name" | "alone" | "across" | "date" | "made" | "audio";
export type DoubtReason = "OTHER_VERSION" | "VARIANT" | "UNRELATED_AUDIO" | "DOWNLOAD" | "ALBUM_TRACK" | "STEMS_WITHOUT_BEAT" | "SHORT" | "COPY" | "ARCHIVE" | "UNSUPPORTED_AUDIO";
export type DiscardReason = "SYSTEM" | "BACKUP" | "SAMPLE" | "SHORT" | "UNSUPPORTED";
export type ProjectGroup = { files: string[]; content: string[]; sharedContent: boolean };
export type BeatGroup = {
  title: string; dir: string; match: BeatMatch;
  mp3: string | null; wav: string | null; project: ProjectGroup | null; stems: string[];
  /** Carpetas donde estaba, como tags («2k24», «collabs»), sin la propia del beat ni las que no dicen nada («MP3»). */
  tags: string[];
};
export type SilentProject = { title: string; dir: string; project: ProjectGroup };
export type GroupResult = {
  beats: BeatGroup[];
  projectsWithoutAudio: SilentProject[];
  doubts: Array<{ path: string; reason: DoubtReason; suggestion: string | null }>;
  discarded: Array<{ path: string; reason: DiscardReason }>;
};

// Por debajo de esto no es una canción: ~30 s de WAV 44,1 kHz/16 bit y ~20-40 s de MP3.
const MIN_WAV = 5_300_000;
const MIN_MP3 = 700_000;
const DAY = 86_400_000;
/** Tantos proyectos guardados casi a la vez no los guardó una persona: es la fecha en que se copió la carpeta, y no dice nada. */
const COPIED_TOGETHER = 6;
const COPY_SPAN = 90_000;
const SONG_SECONDS = 60;
const ABLETON_DIR = / project$/i;
// Proyectos que se reconocen al agrupar aunque la subida de PROJECT todavía no los acepte sueltos.
const OTHER_PROJECT = /\.(song|cpr|xpj|reason|bwproject|mxprj|band)$/i;
const PACKAGE_DIR = /\.(logicx|band)$/i;
const SYSTEM_DIR = /^(__macosx|\$recycle\.bin|system volume information)$/i;
const CACHE_FILE = /\.(asd|reapeaks|pkf|sfk|wfm|bak|rpp-bak|lnk|tmp)$|^(thumbs\.db|desktop\.ini)$/i;
/** Solo son copias junto a un proyecto: «Backup/Beats 2024» puede ser la biblioteca de alguien. */
const BACKUP_DIR = /^(backups?|session file backups|history|cache|autosave)$/i;
const BACKUP_FILE = /\((overwritten|autosaved|autosave|backup)\b/i;
const STEMS_WORD = "(?:stems|stem[\\s_-]?dump|track[\\s_-]?outs?|tracked[\\s_-]?outs?|multi[\\s_-]?tracks?)";
const STEMS_NAME = new RegExp(`(^|[\\s_\\-([])(?:${STEMS_WORD}(?=$|[\\s_\\-)\\]])|stem$)`, "i");
/** Carpetas que un programa crea dentro de su proyecto: fuera de uno no dicen nada («Audio/Night.mp3»). */
const PROJECT_DIR = /^(audio|audio files|media|recorded|imported|processed|freeze|vox|.*\[projectdata\])$/i;
const SAMPLE_DIR = /^(samples?|kicks?|snares?|claps?|percs?|hats?|hi ?hats?|808s?|fx|rendered files)$|(drum|loop|sound|melody)[\s_-]?(kit|pack)|one[\s_-]?shots?|sample ?pack|\bloops\b/i;
/** Con beat al lado, estas carpetas son sus pistas («Night/Drums/…»). */
const INSTRUMENT_DIR = /^(drums?|melod(?:y|ies)|melodias?|bass|bajos?|vocals?|voces|voz|synths?|keys|guitars?|guitarras?)$/i;
/** Nombres que no dicen de qué beat son: manda la carpeta, salvo que tampoco diga nada. */
const EXPORT_NAME = /^(export|exported|master|final|mix|mixdown|bounce|render|output|beat final|final mix|final master)( \d+)?$/;
const PLAIN_DIR = /^(|\d+|mp3s?|wavs?|flps?|beats?|exports?|exported|bounces?|renders?|masters?|mix(?:es|down)?|audio|music|musica|projects?|proyectos?|finished|unfinished|terminados|ideas?|nueva carpeta|new folder|downloads?|descargas|stems?)( \d+)?$/;
const FL_RECORDING = /_\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}(_|\.)/;
const DOWNLOADED = /y2mate|yt1s|y2meta|ytmp3|snaptik|ssstik|\(\d{2,3} ?kbps\)/i;
const ALBUM_TRACK = /^\d{1,2}\. \S/;
const GENERIC = /^(untitled|sin titulo|project|proyecto|beat|new|nuevo|test|demo|song|track|master|final|idea|loop|intro|outro|hook|verse|verso|interlude|interludio|drums?|bass|melody|melodia|vocals?|voz|voces|guitar|piano|kick|snare|808|\d+)( \d+)?$/;

const split = (path: string) => { const i = path.lastIndexOf("/"); return i < 0 ? ["", path] as const : [path.slice(0, i), path.slice(i + 1)] as const; };
const segmentsOf = (dir: string) => (dir ? dir.split("/") : []);
const stem = (name: string) => name.replace(/\.[a-z0-9]{2,6}$/i, "");
const extension = (name: string) => (/\.([a-z0-9-]+)$/i.exec(name)?.[1] ?? "").toLowerCase();
const isInside = (dir: string, parent: string) => parent === "" || dir === parent || dir.startsWith(`${parent}/`);

const NOTE = "[a-g](?:#|b)?";
const MODE = "(?:minor|major|menor|mayor|min|maj)";
const TEMPO = "(?:[6-9]\\d|1\\d\\d|2[01]\\d)";
const START = "(^|[\\s\\-_])";
const SEP = "[\\s\\-_]+";
const END = "(?=$|[\\s\\-_])";
// Una nota suelta («A», «Cm», «8a») solo cuenta como tonalidad pegada a un tempo y al final del nombre: «Plan A» no es La mayor.
const PITCH = `(?:${NOTE}m?|\\d{1,2}[ab])`;
const TAIL = `(?=\\s*(?:$|[([]|${SEP}prod\\b|\\s-\\s))`;
const META = [
  new RegExp(`^(${TEMPO})(?:[\\s\\-_]?bpm)?${SEP}${PITCH}(?=${SEP}\\S)`, "g"), // «140_Am_Night»
  new RegExp(`${START}${NOTE}[\\s\\-_]?${MODE}${END}`, "g"),
  new RegExp(`${START}${PITCH}${SEP}${TEMPO}(?:[\\s\\-_]?bpm)?${TAIL}`, "g"),
  new RegExp(`${START}${TEMPO}(?:[\\s\\-_]?bpm)?${SEP}${PITCH}${TAIL}`, "g"),
  new RegExp(`${START}\\d{2,3}[\\s\\-_]?bpm${END}`, "g"),
];
const isTagged = (path: string) => /(^|[^a-z])tagged/i.test(path.slice(path.lastIndexOf("/") + 1));
const words = (s: string) => s.replace(/[^\p{L}\p{N}#]+/gu, " ").trim();

export type BeatName = { key: string; version: number; revision: boolean; meta: string };
/** Nombre comparable de un beat, su número de copia (0 = sin número; `revision` si era «v2») y el tempo/tonalidad que llevaba escritos. */
export function beatKey(rawName: string): BeatName {
  let s = rawName.normalize("NFKD").replace(/♯/g, "#").replace(/♭/g, "b").replace(/[̀-ͯ]/g, "").toLowerCase();
  let version = 0;
  let revision = false;
  let meta = "";
  const drop = (re: RegExp) => { s = s.replace(re, (m: string) => { meta += ` ${words(m)}`; return " "; }); };
  const copy = (re: RegExp) => { s = s.replace(re, (_m: string, n: string) => { version = Math.max(version, Number(n)); return " "; }); };
  drop(new RegExp(`[[(](?:\\s*${PITCH}\\s+)?\\d{2,3}(?!\\d)[^\\])]*[\\])]`, "g"));
  s = s.replace(/[[(][^\])]*(?:\d{2,3}\s*bpm|minor|major|menor|mayor|prod|tagged|free|consolidated)[^\])]*[\])]/g, " ").trimEnd();
  META.forEach(drop);
  copy(/\s-\spart_(\d{1,2})\s*$/);
  for (let before = ""; before !== s;) {
    before = s;
    copy(/\((\d{1,2})\)\s*$/); copy(/_([1-9]\d?)\s*$/); if (/[\s_-]v\d{1,2}\s*$/.test(s)) { revision = true; copy(/[\s_-]v(\d{1,2})\s*$/); } // «_01» es parte del nombre
    s = s.replace(/[\s_-](?:un)?tagged\s*$|[\s_-](?:master(?:ed|izado)?|mix(?:down)?|final|demo|export|render)\s*$/, " ").trimEnd();
  }
  return { key: words(s) || rawName.trim().toLowerCase(), version, revision, meta: meta.trim() };
}

type Named = BeatName & { path: string; modified?: number };
type Audio = Named & { kind: "mp3" | "wav"; size: number; short: boolean; modified?: number; madeBy?: string | null; seconds?: number | null };
type Dir = { audio: Audio[]; projects: Named[]; content: string[] };
type StemSet = { parent: string; label: string; files: string[]; near: boolean };

/** Lo que queda al quitar el título: una pista o un recorte del beat, no otro beat. */
const CUT = /^(short|extended|snippet|preview|intro|loop|corto|largo|open|slowed|sped up|instrumental)$/;
const INSTRUMENT = /^(\d+|.*\b(kicks?|snares?|claps?|hats?|perc\w*|drums?|808s?|bass|bajo|keys|piano|guitars?|guitarra|synths?|pads?|leads?|melod\w+|fx|crash|rim|toms?|strings|vocals?|vox|voz|voces|voice|acapella|adlibs?|main)\b.*)$/;
/** «voz demo», «luna vocals»: una voz grabada, salvo que el título hable del beat entero («luna with vocals»). */
const VOICE = /^(voz|voces|vocals?|vox|voice|acapella|adlibs?)\b|(?<!\b(?:with|con|no|sin|without) )\b(voz|voces|vocals?|vox|acapella|adlibs?)( \d+)?$/;
/** «kick», «808 bass»: el nombre de una pista suelta, no el de un beat. */
const isTrack = (key: string) => INSTRUMENT.test(key) && key.split(" ").length <= 2 && !/^\d+$/.test(key);
/** Tempo o tonalidad escritos en ambos y distintos; si uno no lo dice, no hay contradicción. */
function metaConflict(a: string, b: string): boolean {
  const differ = (re: RegExp) => { const x = re.exec(a)?.[1], y = re.exec(b)?.[1]; return !!x && !!y && x !== y; };
  return differ(/\b(\d{3}|[6-9]\d)(?=\b|bpm)/) || differ(/\b([a-g](?:#|b)?)(?=m|\s|$)/) || differ(/\b(\d{1,2}[ab])\b/);
}
/** Años distintos en la ruta: dos «Luna» de 2023 y 2025 no son el mismo beat. */
const yearsOf = (dir: string) => (dir.match(/(?<!\d)20\d\d(?!\d)|2k\d\d/gi) ?? []).map((y) => y.slice(-2));
const yearConflict = (a: string, b: string) => { const x = yearsOf(a), y = yearsOf(b); return x.length > 0 && y.length > 0 && !x.some((v) => y.includes(v)); };

/** «luna kick» o «1 luna» contienen «luna» como palabra; «sunset» no contiene «sun». */
const mentions = (key: string, name: string) => name.length >= 3 && ` ${key} `.includes(` ${name} `);

const without = (key: string, name: string) => ` ${key} `.replace(` ${name} `, " ").trim();

/** Un número o un tempo distinto separa beats cuando ninguno es «el original»: Beat_1/Beat_2, Plan A 100/Plan B 100. «v1/v2» son versiones. */
function separateNumbered(items: Named[]) {
  const byKey = new Map<string, Named[]>();
  for (const i of items) byKey.set(i.key, [...(byKey.get(i.key) ?? []), i]);
  for (const [key, list] of byKey) {
    const versions = new Set(list.map((i) => i.version)), clash = list.some((a) => list.some((b) => metaConflict(a.meta, b.meta)));
    if (clash) for (const i of list) { if (i.meta) i.key = `${key} ${i.meta}`; }
    else if (versions.size > 1 && !versions.has(0) && !list.some((i) => i.revision)) for (const i of list) { i.key = `${key} ${i.version}`; i.version = 0; }
  }
}

export function groupBeatFiles(files: readonly SourceFile[]): GroupResult {
  const out: GroupResult = { beats: [], projectsWithoutAudio: [], doubts: [], discarded: [] };
  const dirs = new Map<string, Dir>();
  const dirOf = (d: string) => { let v = dirs.get(d); if (!v) dirs.set(d, v = { audio: [], projects: [], content: [] }); return v; };
  const discard = (path: string, reason: DiscardReason) => out.discarded.push({ path, reason });
  const doubt = (path: string, reason: DoubtReason, suggestion: string | null = null) => out.doubts.push({ path, reason, suggestion });
  const isProject = (name: string) => isProjectDawFileName(name) || OTHER_PROJECT.test(name);

  // 1. Dónde hay proyectos (un .logicx es una carpeta y cuenta como un solo proyecto); después, fuera la basura.
  const projectDirs = new Set<string>();
  for (const { path } of files) {
    const [dir, name] = split(path);
    const segments = segmentsOf(dir), pack = segments.findIndex((s) => PACKAGE_DIR.test(s));
    if (pack >= 0) projectDirs.add(segments.slice(0, pack).join("/"));
    else if (isProject(name) && !name.startsWith(".") && !BACKUP_DIR.test(segments[segments.length - 1] ?? "")) projectDirs.add(dir);
  }
  const usable: SourceFile[] = [];
  const packages = new Set<string>();
  for (const f of files) {
    const [dir, name] = split(f.path);
    const segments = segmentsOf(dir);
    if (segments.some((s) => SYSTEM_DIR.test(s)) || name.startsWith(".")) { discard(f.path, "SYSTEM"); continue; }
    const pack = segments.findIndex((s) => PACKAGE_DIR.test(s));
    if (pack >= 0) {
      const root = dirOf(segments.slice(0, pack).join("/")), path = segments.slice(0, pack + 1).join("/");
      if (!packages.has(path)) { packages.add(path); root.projects.push({ path, ...beatKey(stem(segments[pack])) }); }
      root.content.push(f.path);
      continue;
    }
    const copies = segments.some((s, i) => BACKUP_DIR.test(s) && projectDirs.has(segments.slice(0, i).join("/")));
    if (copies || BACKUP_FILE.test(name)) discard(f.path, "BACKUP");
    else if (CACHE_FILE.test(name)) discard(f.path, "SYSTEM");
    else if (isProject(name)) dirOf(dir).projects.push({ path: f.path, modified: f.modified, ...beatKey(stem(name)) });
    else usable.push(f);
  }

  const saved = [...dirs.values()].flatMap((d) => d.projects.map((p) => p.modified ?? 0)).filter(Boolean);
  const trusted = (t?: number): t is number => t !== undefined && saved.filter((x) => Math.abs(x - t) <= COPY_SPAN).length < COPIED_TOGETHER;
  // Ableton guarda «Night Project/Night.als» y exporta al lado de esa carpeta.
  const beside = new Set([...dirs].flatMap(([dir, d]) => d.projects.flatMap((p) => [`${dir}\n${p.key}`, ...(ABLETON_DIR.test(dir) ? [`${split(dir)[0]}\n${p.key}`] : [])])));
  const nearest = new Map<string, string | null>();
  const projectDir = (dir: string): string | null => {
    const known = nearest.get(dir);
    if (known !== undefined) return known;
    const found = dirs.get(dir)?.projects.length ? dir : dir ? projectDir(split(dir)[0]) : null;
    nearest.set(dir, found);
    return found;
  };
  const stemSets = new Map<string, StemSet>();
  const addStem = (parent: string, label: string, path: string, near = false) => {
    const id = `${parent}\n${label}\n${near}`, set = stemSets.get(id);
    if (set) set.files.push(path); else stemSets.set(id, { parent, label, files: [path], near });
  };
  const stemsLabel = (name: string) => {
    const rest = words(name.replace(new RegExp(`${STEMS_WORD}|stem$|\\b(?:wavs?|mp3|24 ?bit|16 ?bit|beats?)\\b`, "gi"), " "));
    const label = beatKey(rest);
    return !rest || (label.meta && label.key === rest.toLowerCase()) ? "" : label.key; // «STEMS 140bpm» no nombra ningún beat
  };

  // 2. Papel de cada archivo restante: stem, candidato a beat, contenido de su proyecto, duda o descarte.
  for (const f of usable) {
    const [dir, name] = split(f.path);
    const ext = extension(name);
    const segments = segmentsOf(dir);
    const owner = projectDir(dir);
    const inside = owner === null ? segments : segments.slice(segmentsOf(owner).length);
    const kind = ext === "mp3" || ext === "wav" ? ext : null;
    const archive = /^(zip|rar|7z)$/.test(ext);
    const sample = FL_RECORDING.test(name) || inside.some((s) => SAMPLE_DIR.test(s) || (owner !== null && PROJECT_DIR.test(s)));
    // Un proyecto solo se lleva lo que está a su lado, en sus carpetas propias o en una carpeta de proyecto de Ableton.
    const belongs = owner !== null && (!inside.length || SAMPLE_DIR.test(inside[0]) || PROJECT_DIR.test(inside[0]) || / project$/i.test(split(owner)[1]));
    const keep = (reason: DiscardReason) => { if (belongs) dirOf(owner!).content.push(f.path); else discard(f.path, reason); };
    const stemsAt = segments.reduce((at, s, i) => (STEMS_NAME.test(s) ? i : at), -1);
    if (stemsAt >= 0 && (kind || archive)) addStem(segments.slice(0, stemsAt).join("/"), stemsLabel(segments[stemsAt]), f.path);
    else if (archive && STEMS_NAME.test(stem(name))) addStem(dir, stemsLabel(stem(name)), f.path);
    else if (sample) keep("SAMPLE");
    else if (kind && f.size >= (kind === "wav" ? MIN_WAV : MIN_MP3) && INSTRUMENT_DIR.test(segments[segments.length - 1] ?? "")) addStem(split(dir)[0], "", f.path, true);
    else if (archive) doubt(f.path, "ARCHIVE");
    else if (/^(flac|aiff?|m4a|ogg)$/.test(ext) && f.size >= MIN_MP3) doubt(f.path, "UNSUPPORTED_AUDIO");
    else if (!kind) keep("UNSUPPORTED");
    else {
      // Uno corto solo puede ser un beat si se llama como su proyecto o si lo exportó el programa a su lado.
      const named = beatKey(stem(name)), short = f.size < (kind === "wav" ? MIN_WAV : MIN_MP3);
      if (short && !beside.has(`${dir}\n${named.key}`) && !(owner === dir && f.madeBy)) keep("SHORT");
      else dirOf(dir).audio.push({ path: f.path, kind, size: f.size, short, modified: f.modified, madeBy: f.madeBy, seconds: f.seconds, ...named });
    }
  }

  // 3. Dentro de cada carpeta, por nombre comparable.
  const keyOf = new Map<BeatGroup, string>();
  const nameOf = new Map<BeatGroup, { version: number; meta: string }>();
  const loose: BeatGroup[] = [];
  const silent: Array<SilentProject & { key: string; names: Named[] }> = [];
  const projectCount = new Map<string, number>();
  const titled = new Set<string>();
  for (const [dir, d] of dirs) {
    const folder = beatKey(split(dir)[1]);
    if (!PLAIN_DIR.test(folder.key) && d.audio.length && d.audio.every((a) => EXPORT_NAME.test(a.key))) for (const a of d.audio) { a.key = folder.key; a.meta ||= folder.meta; titled.add(a.path); }
    separateNumbered([...d.projects, ...d.audio]);
    const projectKeys = [...new Set(d.projects.map((p) => p.key))];
    for (const key of projectKeys) projectCount.set(key, (projectCount.get(key) ?? 0) + 1);
    const mixKeys = [...new Set([...projectKeys, ...d.audio.filter((a) => a.kind === "mp3").map((a) => a.key)])];
    // Varios WAV del mismo tamaño son pistas exportadas a la vez: stems de la mezcla que nombran; sin nombrarla, duda.
    const bySize = d.audio.filter((a) => a.kind === "wav" && !mixKeys.includes(a.key)).sort((a, b) => a.size - b.size);
    for (let i = 0; i < bySize.length;) {
      let j = i + 1;
      while (j < bySize.length && bySize[j].size <= bySize[i].size * 1.0005) j++;
      const set = bySize.slice(i, j);
      const mix = mixKeys.filter((k) => set.every((a) => mentions(a.key, k) && INSTRUMENT.test(without(a.key, k)))).sort((a, b) => b.length - a.length)[0];
      if (set.length >= (mix ? 3 : 4)) for (const a of set) {
        d.audio.splice(d.audio.indexOf(a), 1);
        if (mix) addStem(dir, mix, a.path); else doubt(a.path, "STEMS_WITHOUT_BEAT");
      }
      i = j;
    }
    const projectFor = (key: string): ProjectGroup => ({ files: d.projects.filter((p) => p.key === key).map((p) => p.path), content: d.content, sharedContent: projectKeys.length > 1 });
    const album = !projectKeys.length && d.audio.filter((a) => ALBUM_TRACK.test(split(a.path)[1])).length >= 3;
    const groups = new Map<string, Audio[]>();
    for (const a of d.audio) {
      const name = split(a.path)[1];
      if (DOWNLOADED.test(name)) doubt(a.path, "DOWNLOAD");
      else if (album && ALBUM_TRACK.test(name)) doubt(a.path, "ALBUM_TRACK");
      else groups.set(a.key, [...(groups.get(a.key) ?? []), a]);
    }
    for (const [key, list] of groups) if (list.some((a) => a.short) && list.some((a) => !a.short)) {
      for (const a of list) if (a.short) doubt(a.path, "SHORT", key);
      groups.set(key, list.filter((a) => !a.short));
    }
    const matched = new Set<string>();
    const add = (key: string, projectKey: string | null, match: BeatMatch) => {
      const list = groups.get(key)!;
      // MP3 y WAV solo van juntos si son la misma copia: «v2.mp3» con «v1.wav» sería otra mezcla.
      const top = Math.max(...list.map((a) => a.version));
      const pick = (k: Audio["kind"]) => list.filter((a) => a.kind === k && a.version === top).sort((a, b) => Number(isTagged(a.path)) - Number(isTagged(b.path)) || a.path.length - b.path.length)[0] ?? null;
      const mp3 = pick("mp3"), wav = pick("wav");
      const beat: BeatGroup = { title: titled.has((mp3 ?? wav)!.path) ? split(dir)[1] : stem(split((mp3 ?? wav)!.path)[1]), dir, match, mp3: mp3?.path ?? null, wav: wav?.path ?? null, project: projectKey === null ? null : projectFor(projectKey), stems: [], tags: [] };
      for (const a of list) if (a !== mp3 && a !== wav) doubt(a.path, "OTHER_VERSION", beat.title);
      if (projectKey !== null) matched.add(projectKey);
      groups.delete(key);
      keyOf.set(beat, key);
      nameOf.set(beat, { version: top, meta: list.find((a) => a.meta)?.meta ?? "" });
      if (projectKey === null) loose.push(beat); else out.beats.push(beat);
    };
    for (const key of [...groups.keys()]) if (projectKeys.includes(key)) add(key, key, "name");
    if (projectKeys.length === 1 && !matched.size && groups.size === 1) {
      // Un solo audio junto a un solo proyecto es su exportación aunque el nombre no coincida («pplastic trees [146 A].wav», «red boner [155].mp3»), salvo que sea una pista o una voz.
      const [key] = groups.keys(), project = projectKeys[0];
      if (key === folder.key || !((mentions(key, project) && INSTRUMENT.test(without(key, project))) || isTrack(key) || VOICE.test(key))) add(key, project, "alone");
    }
    // Con otro nombre, manda la fecha: es del proyecto que se guardó más cerca, antes o después. Si varios son del mismo, el más nuevo.
    const newest = (list: Audio[]) => Math.max(...list.map((a) => a.modified ?? 0));
    const dated = d.projects.filter((p) => trusted(p.modified));
    const byDate = (list: Audio[]) => {
      const t = newest(list), gap = (p: Named) => Math.abs(p.modified! - t);
      const closest = trusted(t) && dated.length ? dated.reduce((a, b) => (gap(b) < gap(a) ? b : a)) : null;
      return closest && gap(closest) <= DAY ? closest.key : null;
    };
    const titles = [...groups.keys()];
    for (const [key, list] of projectKeys.length ? [...groups].sort((a, b) => newest(b[1]) - newest(a[1])) : [...groups]) {
      const base = projectKeys.find((k) => k.length >= 3 && key.startsWith(k))
        ?? titles.find((k) => k !== key && key.startsWith(`${k} `) && mentions(key, k) && (CUT.test(without(key, k)) || (!/^\d+$/.test(without(key, k)) && INSTRUMENT.test(without(key, k)))));
      if (base) for (const a of list) doubt(a.path, "VARIANT", base);
      else if (isTrack(key) || (projectKeys.length && VOICE.test(key))) for (const a of list) doubt(a.path, "STEMS_WITHOUT_BEAT");
      else if (projectKeys.length) {
        const project = byDate(list);
        if (project !== null && !matched.has(project)) add(key, project, "date");
        else if (project !== null) for (const a of list) doubt(a.path, "OTHER_VERSION", project);
        else if (list.some((a) => a.madeBy && (a.seconds ?? 0) >= SONG_SECONDS)) add(key, null, "made");
        else for (const a of list) doubt(a.path, a.short ? "SHORT" : "UNRELATED_AUDIO");
      }
      else add(key, null, "audio");
    }
    for (const key of projectKeys) if (!matched.has(key)) silent.push({ key, names: d.projects.filter((p) => p.key === key), title: stem(split(d.projects.find((p) => p.key === key)!.path)[1]), dir, project: projectFor(key) });
  }

  // 4. Exportaciones en otra carpeta: MP3/, WAV/ y Projects/ se unen solo si el nombre es único en cada lado y no es genérico.
  const looseByKey = new Map<string, BeatGroup[]>();
  for (const beat of loose) looseByKey.set(keyOf.get(beat)!, [...(looseByKey.get(keyOf.get(beat)!) ?? []), beat]);
  const paired = new Set(out.beats.map((b) => keyOf.get(b)));
  const absorbed = new Set<BeatGroup>();
  const used = new Set<ProjectGroup>();
  const sameCopy = (a: BeatGroup, b: BeatGroup) => {
    const x = nameOf.get(a)!, y = nameOf.get(b)!;
    return x.version === y.version && !metaConflict(x.meta, y.meta) && !yearConflict(a.dir, b.dir);
  };
  for (const beat of loose) {
    const project = silent.find((p) => !used.has(p.project) && ABLETON_DIR.test(p.dir) && split(p.dir)[0] === beat.dir && p.key === keyOf.get(beat));
    if (project) { beat.project = project.project; beat.match = "name"; used.add(project.project); }
  }
  for (const [key, group] of looseByKey) {
    if (group.some((b) => b.project)) continue;
    if (key.length < 3 || GENERIC.test(key) || paired.has(key)) continue;
    const mp3s = group.filter((b) => b.mp3), wavs = group.filter((b) => !b.mp3);
    if (mp3s.length === 1 && wavs.length === 1 && !mp3s[0].wav && sameCopy(mp3s[0], wavs[0])) { mp3s[0].wav = wavs[0].wav; mp3s[0].match = "across"; absorbed.add(wavs[0]); }
    else if (group.length !== 1) continue;
    const project = projectCount.get(key) === 1 ? silent.find((p) => p.key === key) : undefined;
    const beat = mp3s[0] ?? wavs[0], name = nameOf.get(beat)!;
    if (!project || yearConflict(beat.dir, project.dir) || !project.names.some((p) => p.version === name.version && !metaConflict(p.meta, name.meta))) continue;
    beat.project = project.project;
    beat.match = "across";
    used.add(project.project);
  }
  out.beats.push(...loose.filter((b) => !absorbed.has(b)));
  for (const { title, dir, project } of silent) if (!used.has(project)) out.projectsWithoutAudio.push({ title, dir, project });

  // El mismo nombre con el mismo número de bytes es una copia («Artista1/Night.mp3», «Artista2/Night.mp3»): se queda uno, mejor el que tiene proyecto.
  const sizes = new Map(files.map((f) => [f.path, f.size]));
  const kept = new Map<string, BeatGroup>();
  const ids = (b: BeatGroup) => [b.mp3, b.wav].filter((p): p is string => p !== null).map((p) => `${keyOf.get(b)}\n${extension(p)}\n${sizes.get(p)}`);
  const copies = new Set<BeatGroup>();
  for (const b of [...out.beats].sort((a, c) => Number(!!c.project) - Number(!!a.project) || ids(c).length - ids(a).length)) {
    const twin = kept.get(ids(b)[0]);
    if (!b.project && twin && ids(b).every((id) => kept.get(id) === twin)) {
      copies.add(b);
      for (const path of [b.mp3, b.wav]) if (path) doubt(path, "COPY", twin.mp3 ?? twin.wav);
    } else for (const id of ids(b)) if (!kept.has(id)) kept.set(id, b);
  }
  out.beats = out.beats.filter((b) => !copies.has(b));

  // 5. Stems: al beat que nombra su carpeta; sin nombre, al único beat que hay en su carpeta (o por debajo de ella).
  for (const { parent, label, files: paths, near: only } of stemSets.values()) {
    const near = out.beats.filter((b) => b.dir === parent);
    const around = near.length || only ? near : out.beats.filter((b) => isInside(b.dir, parent));
    const named = label ? around.filter((b) => keyOf.get(b) === label) : around;
    if (named.length === 1) named[0].stems.push(...paths);
    else for (const path of paths) doubt(path, "STEMS_WITHOUT_BEAT", label || null);
  }

  // 6. Tags automáticos: las carpetas que contienen al beat (la que es solo suya es su título, no un tag).
  const beatsIn = new Map<string, number>();
  for (const b of out.beats) beatsIn.set(b.dir, (beatsIn.get(b.dir) ?? 0) + 1);
  for (const b of out.beats) {
    const segments = segmentsOf(b.dir), key = keyOf.get(b);
    const own = beatsIn.get(b.dir) === 1 && dirs.get(b.dir)?.projects.length ? segments.length - 1 : -1;
    const tags = segments.filter((s, i) => i !== own && beatKey(s).key !== key && (/^(19|20)\d{2}$/.test(s) || !PLAIN_DIR.test(words(s.toLowerCase()))))
      .map((s) => validateTag(s.replace(/^[^\p{L}\p{N}#]+|[^\p{L}\p{N}#)\]]+$/gu, ""))).filter((v) => v.valid).map((v) => v.normalized);
    const unique = [...new Set(tags)].filter((t) => t.length > 1);
    b.tags = unique.length > 3 ? [unique[0], ...unique.slice(-2)] : unique; // la carpeta principal y las dos más cercanas
  }
  return out;
}
