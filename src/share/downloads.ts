// Cada MP3 se etiqueta en el navegador con nombre, BPM, tonalidad, portada y autor (tagVisitorMp3: la misma etiqueta en todas las descargas de
// un visitante: /p, /l, perfil público y carpeta, Inbox). Un visitante solo descarga el MP3 con sus tags y su portada; stems y proyecto, solo
// quien los compró (propietario, 2026-12-18). «Download all» guarda los MP3 en orden en un ZIP sin compresión (`<título>.zip`); por encima de
// 300 MB en un móvil o 2 GB en un ordenador no se intenta: se descarga cada beat. Un beat cuyo MASTER aún no está verificado llega sin `files`:
// no se ofrece ni entra en el ZIP. Lo que escribe la etiqueta y el ZIP se trae al descargar: la página del enlace abre sin ello.
import type { Mp3Artwork } from "../features/audio/mp3Metadata";
import { readBlobAsArrayBuffer } from "../lib/readBlob";
import type { ShareBeat, ShareFile as ShareFileInfo } from "./shareApi";
import type { ShareMedia } from "./shareMedia";

export const ZIP_LIMIT_BYTES = { phone: 300 * 1024 * 1024, computer: 2 * 1024 * 1024 * 1024 } as const;

/** Un teléfono o una tableta: el ZIP se arma en memoria y ahí hay menos. */
export const lowMemoryDevice = () => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

/** El MASTER verificado del beat (tamaño para el ZIP), o null si aún no está listo. */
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

/** La portada como la pide la etiqueta ID3. */
export async function artworkOfBlob(blob: Blob | null | undefined): Promise<Mp3Artwork | null> {
  if (!blob) return null;
  return { mimeType: blob.type || "image/jpeg", bytes: await readBlobAsArrayBuffer(blob) };
}

async function artworkOf(url: string | null | undefined): Promise<Mp3Artwork | null> {
  if (!url) return null;
  return artworkOfBlob(await (await fetch(url)).blob());
}

/** Lo que lleva la etiqueta de un MP3 descargado por un visitante. */
export interface VisitorMp3Beat { name: string; bpm?: number | string | null; key?: string | null }

/**
 * El MP3 de un beat ajeno, listo para guardar: etiqueta ID3 con nombre, autor (el nombre público del dueño), BPM, tonalidad y portada.
 * La portada se pide solo si hace falta; sin portada legible el MP3 se descarga igual con el resto de tags.
 */
export async function tagVisitorMp3(audio: Blob, beat: VisitorMp3Beat, ownerName: string | null,
  artwork?: () => Promise<Mp3Artwork | null>): Promise<{ blob: Blob; filename: string }> {
  const bpm = beat.bpm === null || beat.bpm === undefined || beat.bpm === "" || beat.bpm === 0 ? null : String(beat.bpm);
  const { withBeatGalerId3 } = await import("../features/audio/mp3Metadata");
  const blob = await withBeatGalerId3(audio, { metadata: { name: beat.name, artist: ownerName, bpm, key: beat.key || null }, artwork });
  return { blob, filename: `${cleanName(beat.name, "beat")}.mp3` };
}

export async function downloadMaster(beat: Pick<ShareBeat, "beatId" | "name" | "bpm" | "key">,
  { media, ownerName, artworkUrl }: ShareDownloadPorts, signal?: AbortSignal) {
  const file = await media.access(beat.beatId, "MASTER", signal);
  const audio = await media.download(file, signal);
  return tagVisitorMp3(audio, beat, ownerName, () => artworkOf(artworkUrl?.(beat.beatId)));
}

export type ZipResult = { status: "done"; blob: Blob; filename: string; /** Los beats que van dentro, en orden. */ beatIds: string[] } | { status: "too-large"; bytes: number } | { status: "empty" };

/** Todos los MP3 listos del pack, en orden, en `<título>.zip`. `onProgress` recibe la fracción hecha (0–1). */
export async function packZip(title: string, all: readonly ShareBeat[], ports: ShareDownloadPorts, { limitBytes, onProgress, signal }: {
  limitBytes: number; onProgress?: (done: number) => void; signal?: AbortSignal;
}): Promise<ZipResult> {
  const beats = all.filter((beat) => mp3Of(beat));
  if (!beats.length) return { status: "empty" };
  const total = beats.reduce((sum, beat) => sum + (mp3Of(beat)?.plainSize ?? 0), 0);
  if (total > limitBytes) return { status: "too-large", bytes: total };
  const { createZipStore } = await import("./zipStore");
  const zip = createZipStore();
  const used = new Set<string>();
  const beatIds: string[] = [];
  let done = 0;
  onProgress?.(0);
  for (const beat of beats) {
    const got = await downloadMaster(beat, ports, signal);
    await zip.add(uniqueName(got.filename, used), got.blob);
    beatIds.push(beat.beatId);
    done += mp3Of(beat)?.plainSize ?? 0;
    onProgress?.(Math.min(1, done / total));
  }
  return { status: "done", blob: zip.finish(), filename: `${cleanName(title, "Quick Pack")}.zip`, beatIds };
}

/** Dos beats con el mismo nombre no se pisan dentro del ZIP: «Name (2).mp3». */
export function uniqueName(filename: string, used: Set<string>): string {
  const dot = filename.lastIndexOf(".");
  const [base, ext] = dot > 0 ? [filename.slice(0, dot), filename.slice(dot)] : [filename, ""];
  let name = filename;
  for (let n = 2; used.has(name.toLowerCase()); n += 1) name = `${base} (${n})${ext}`;
  used.add(name.toLowerCase());
  return name;
}
