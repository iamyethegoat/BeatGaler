// What a beat's project already says about it: its tempo and the samples it uses.
import { validateBpm } from "../../../lib/metadataValidation";

const valid = (check: typeof validateBpm, value: string | undefined) => { const r = check(value ?? ""); return r.valid ? r.normalized : ""; };

export interface ProjectDetails { bpm: string; /** File names of the samples it uses, without the ones that come with the program; null if this kind of project is not understood. */ samples: string[] | null }

const UNKNOWN: ProjectDetails = { bpm: "", samples: null };
const baseName = (path: string) => path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
const unique = (paths: string[]) => [...new Set(paths.map(baseName).filter(Boolean))];

/** Reads an FL Studio or Ableton Live project. Never fails: a project it cannot read simply says nothing. */
export async function readProjectDetails(file: File): Promise<ProjectDetails> {
  try {
    if (/\.flp$/i.test(file.name)) return readFlp(new Uint8Array(await file.arrayBuffer()));
    if (/\.als$/i.test(file.name)) return readAls(await new Response(file.stream().pipeThrough(new DecompressionStream("gzip"))).text());
  } catch { /* damaged or from an unknown version */ }
  return UNKNOWN;
}

/** An .flp is a list of events: under 64 carry one byte, under 128 two, under 192 four, and the rest their own length. */
function readFlp(bytes: Uint8Array): ProjectDetails {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const latin1 = new TextDecoder("latin1"), utf16 = new TextDecoder("utf-16le");
  if (latin1.decode(bytes.subarray(0, 4)) !== "FLhd") return UNKNOWN;
  const samples: string[] = [];
  let bpm = "";
  for (let at = 8 + view.getUint32(4, true) + 8; at < bytes.length;) {
    const id = bytes[at++];
    let size = id < 64 ? 1 : id < 128 ? 2 : 4;
    if (id >= 192) {
      size = 0;
      for (let shift = 0; ; shift += 7) { const b = bytes[at++]; size += (b & 127) * 2 ** shift; if (!(b & 128)) break; }
    }
    if (id === 156) bpm = String(Math.round(view.getUint32(at, true) / 10) / 100);
    if (id === 196) {
      const text = bytes.subarray(at, at + size);
      const path = (text[1] === 0 ? utf16 : latin1).decode(text).replace(/\0+$/, "");
      if (path && !/^%FLStudio(Factory)?Data%/i.test(path)) samples.push(path);
    }
    at += size;
  }
  return { bpm: valid(validateBpm, bpm), samples: unique(samples) };
}

const XML: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function readAls(xml: string): ProjectDetails {
  const tempo = /<Tempo>[\s\S]*?<Manual Value="([\d.]+)"/.exec(xml)?.[1];
  const paths = Array.from(xml.matchAll(/<Path Value="([^"]+\.(?:wav|aiff?|mp3|flac|ogg|m4a))"/gi), (m) => m[1].replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => XML[name]));
  return { bpm: valid(validateBpm, tempo && String(Math.round(Number(tempo) * 100) / 100)), samples: unique(paths.filter((path) => !/Core Library|Factory Packs/i.test(path))) };
}
