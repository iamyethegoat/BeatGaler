// Ola 3 (W5) — Descargas de la página de un enlace: solo el MP3 (D2) y solo lo que el dueño permitió (el servidor manda en `files` únicamente
// lo descargable). Al bajarlo se antepone un ID3 con nombre, BPM, tonalidad, portada y, como autor (TPE1), el nombre público del dueño: todo en
// el navegador, sin pasar bytes por el servidor. «Download all» guarda los MP3 en orden en un ZIP sin compresión (`<título>.zip`); por encima de
// 300 MB en un móvil o 2 GB en un ordenador no se intenta: se descarga cada beat.
import { readBlobAsArrayBuffer, withBeatGalerId3, type Mp3Artwork } from "../features/audio/mp3Metadata";
import type { ShareBeat, ShareFile as ShareFileInfo } from "./shareApi";
import type { ShareMedia } from "./shareMedia";
import { createZipStore } from "./zipStore";

export const ZIP_LIMIT_BYTES = { phone: 300 * 1024 * 1024, computer: 2 * 1024 * 1024 * 1024 } as const;

/** El MP3 que el dueño deja descargar de un beat, si lo hay. */
export const mp3Of = (beat: ShareBeat): ShareFileInfo | null => beat.files.find((file) => file.slot === "MASTER") ?? null;

/** Nombre limpio para un archivo: sin caracteres que un sistema de archivos rechace. */
export function cleanName(name: string, fallback: string): string {
  return name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").replace(/\s+/g, " ").trim().replace(/^\.+/, "") || fallback;
}

export interface ShareDownloadPorts {
  media: Pick<ShareMedia, "access" | "download">;
  ownerName: string | null;
  /** La portada ya descifrada del beat (URL de objeto), si la hay. */
  artworkUrl?: (beatId: string) => string | null;
}

async function artworkOf(url: string | null | undefined): Promise<Mp3Artwork | null> {
  if (!url) return null;
  const blob = await (await fetch(url)).blob();
  return { mimeType: blob.type || "image/jpeg", bytes: await readBlobAsArrayBuffer(blob) };
}

/** El MP3 de un beat, etiquetado. Null si el enlace no lo deja descargar. */
export async function beatMp3(beat: ShareBeat, ports: ShareDownloadPorts, signal?: AbortSignal): Promise<{ blob: Blob; filename: string } | null> {
  if (!mp3Of(beat)) return null;
  return downloadMaster(beat, ports, signal);
}

export async function downloadMaster(beat: Pick<ShareBeat, "beatId" | "name" | "bpm" | "key">,
  { media, ownerName, artworkUrl }: ShareDownloadPorts, signal?: AbortSignal) {
  const file = await media.access(beat.beatId, "MASTER", signal);
  const audio = await media.download(file, signal);
  const blob = await withBeatGalerId3(audio, {
    metadata: { name: beat.name, artist: ownerName, bpm: beat.bpm ? String(beat.bpm) : null, key: beat.key },
    artwork: () => artworkOf(artworkUrl?.(beat.beatId)),
  });
  return { blob, filename: `${cleanName(beat.name, "beat")}.mp3` };
}

export type ZipResult = { status: "done"; blob: Blob; filename: string; /** Los beats que van dentro, en orden. */ beatIds: string[] } | { status: "too-large"; bytes: number } | { status: "empty" };

/** Todos los MP3 descargables del pack, en orden, en `<título>.zip`. `onProgress` recibe la fracción hecha (0–1). */
export async function packZip(title: string, beats: readonly ShareBeat[], ports: ShareDownloadPorts, { limitBytes, onProgress, signal }: {
  limitBytes: number; onProgress?: (done: number) => void; signal?: AbortSignal;
}): Promise<ZipResult> {
  const wanted = beats.filter((beat) => mp3Of(beat));
  if (!wanted.length) return { status: "empty" };
  const total = wanted.reduce((sum, beat) => sum + (mp3Of(beat)?.plainSize ?? 0), 0);
  if (total > limitBytes) return { status: "too-large", bytes: total };
  const zip = createZipStore();
  const used = new Set<string>();
  const beatIds: string[] = [];
  let done = 0;
  onProgress?.(0);
  for (const beat of wanted) {
    const got = await beatMp3(beat, ports, signal);
    if (!got) continue;
    await zip.add(uniqueName(got.filename, used), got.blob);
    beatIds.push(beat.beatId);
    done += mp3Of(beat)?.plainSize ?? 0;
    onProgress?.(Math.min(1, done / total));
  }
  return { status: "done", blob: zip.finish(), filename: `${cleanName(title, "Quick Pack")}.zip`, beatIds };
}

/** Dos beats con el mismo nombre no se pisan dentro del ZIP: «Name (2).mp3». */
function uniqueName(filename: string, used: Set<string>): string {
  const dot = filename.lastIndexOf(".");
  const [base, ext] = dot > 0 ? [filename.slice(0, dot), filename.slice(dot)] : [filename, ""];
  let name = filename;
  for (let n = 2; used.has(name.toLowerCase()); n += 1) name = `${base} (${n})${ext}`;
  used.add(name.toLowerCase());
  return name;
}
