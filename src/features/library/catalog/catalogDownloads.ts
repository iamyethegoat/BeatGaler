import type { Beat } from "../../../types";
import type { CatalogMutations } from "./catalogMutations";
import { errorNotice, successNotice, type Notice } from "../../../lib/notice";
// «Download» de una BeatCard de la Gallery (MP3 / WAV / PROJECT / todo): lista los archivos actuales del beat y los baja por el
// cliente de medios del catálogo (concesión + partes + verificación de tamaño/hash) guardándolos con el navegador. Copias independientes.
import type { CatalogBeatFile } from "./catalogCommandsApi";
import { readBlobAsArrayBuffer, withBeatGalerId3, type Mp3TagSource } from "../../audio/mp3Metadata";
import { saveBlobWithBrowser } from "../../../lib/saveBlob";

// La Gallery guarda con el mismo enlace de descarga que la página de un enlace compartido (src/lib/saveBlob.ts).
export { saveBlobWithBrowser };

export type DownloadKind = "MP3" | "WAV" | "STEMS" | "PROJECT" | "ALL";
const ROLE_OF: Record<Exclude<DownloadKind, "ALL">, string> = { MP3: "MASTER", WAV: "WAV", STEMS: "STEMS", PROJECT: "PROJECT" };

/** Archivos vigentes (en un slot actual) que corresponden al tipo pedido. */
export function filesForDownload(kind: DownloadKind, files: CatalogBeatFile[]): CatalogBeatFile[] {
  const current = files.filter((f) => f.current && f.status !== "DELETED");
  return kind === "ALL" ? current.filter((f) => ["MASTER", "WAV", "STEMS", "PROJECT"].includes(f.role)) : current.filter((f) => f.role === ROLE_OF[kind]).slice(0, 1);
}

export function safeDownloadName(file: Pick<CatalogBeatFile, "filename" | "role">, beatName: string): string {
  const raw = (file.filename || "").trim();
  const ext = /\.[A-Za-z0-9]{1,8}$/.exec(raw)?.[0] ?? (file.role === "WAV" ? ".wav" : file.role === "PROJECT" || file.role === "STEMS" ? ".zip" : ".mp3");
  const base = (raw ? raw.replace(/\.[A-Za-z0-9]{1,8}$/, "") : beatName).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").trim() || "beat";
  return `${base}${ext}`;
}

export type DownloadResult = { status: "done"; saved: string[] } | { status: "empty" } | { status: "failed"; saved: string[]; message: string };

// Metadatos ID3 del MP3 descargado: salen de PostgreSQL (nombre, BPM, tonalidad, tags, rating), de la portada vigente (withBeatGalerId3) y,
// como autor (TPE1), del nombre público actual del dueño con sesión.

export async function downloadBeatFiles({ files, kind, beatName, download, save, mp3Tags }: {
  files: CatalogBeatFile[]; kind: DownloadKind; beatName: string;
  download: (fileId: string) => Promise<{ blob: Blob }>; save: (blob: Blob, filename: string) => void; mp3Tags?: Mp3TagSource;
}): Promise<DownloadResult> {
  const picked = filesForDownload(kind, files);
  if (!picked.length) return { status: "empty" };
  const saved: string[] = [];
  for (const f of picked) {
    try { let { blob } = await download(f.fileId); if (f.role === "MASTER" && mp3Tags) blob = await withBeatGalerId3(blob, mp3Tags); const name = safeDownloadName(f, beatName); save(blob, name); saved.push(name); }
    catch (e) { return { status: "failed", saved, message: String((e as { message?: unknown })?.message ?? e) }; }
  }
  return { status: "done", saved };
}

/** What a downloaded MP3 carries: the beat's data, its current cover (asked for only when the MP3 is written) and its author. */
export function mp3TagsOf({ name, bpm, key, tags, rating }: Beat, files: readonly CatalogBeatFile[], media: GalleryDownloadsPorts["media"], artist: string | null): Mp3TagSource {
  const cover = files.find((file) => file.role === "ARTWORK" && file.current && file.status !== "DELETED");
  return { metadata: { name, artist, bpm, key, tags, rating }, artwork: cover && (async () => {
    const { blob } = await media.downloadFile(cover.fileId);
    return { mimeType: blob.type || cover.mime || "image/png", bytes: await readBlobAsArrayBuffer(blob) };
  }) };
}

interface GalleryDownloadFiles {
  beat: Beat;
  files: CatalogBeatFile[];
}

export interface GalleryDownloadsSnapshot {
  cloudFiles: GalleryDownloadFiles | null;
  downloadBusy: DownloadKind | null;
  downloaded: Set<string>;
}

export interface GalleryDownloadsPorts {
  mutations: Pick<CatalogMutations, "listBeatFiles">;
  media: { downloadFile(fileId: string): Promise<{ blob: Blob }> };
  rejectOfflineMutation(action: string): boolean;
  setNotice(value: Notice | null): void;
  save: typeof saveBlobWithBrowser;
  /** El nombre público del dueño con sesión, autor del MP3; si falla, el MP3 se baja sin autor. */
  ownerName(): Promise<string | null>;
}

/** Almacén observable de las descargas de la Gallery: la UI solo se suscribe (useSyncExternalStore). `ports` se lee en cada uso (puertos vivos del render). */
export function createGalleryDownloadsStore(ports: () => GalleryDownloadsPorts) {
  let snap: GalleryDownloadsSnapshot = { cloudFiles: null, downloadBusy: null, downloaded: new Set() };
  const listeners = new Set<() => void>();
  let openToken = 0; // gana la ÚLTIMA apertura solicitada; cerrar también invalida respuestas pendientes
  const set = (patch: Partial<GalleryDownloadsSnapshot>) => { snap = { ...snap, ...patch }; for (const l of [...listeners]) l(); };

  function openDownloads(beat: Beat) {
    const { mutations, rejectOfflineMutation, setNotice } = ports();
    if (rejectOfflineMutation("Downloading")) return;
    set({ downloaded: new Set() });
    const token = ++openToken;
    void mutations.listBeatFiles(beat.id).then((files) => { if (token === openToken) set({ cloudFiles: { beat, files } }); }).catch((error) =>
      token === openToken && setNotice(errorNotice(`Couldn't read the beat's files: ${String((error as { message?: unknown })?.message ?? error)}`)));
  }

  function downloadKind(kind: DownloadKind) {
    const { media, setNotice, save, ownerName } = ports();
    if (!snap.cloudFiles || snap.downloadBusy) return;
    set({ downloadBusy: kind });
    const { beat, files } = snap.cloudFiles;
    const start = (artist: string | null) => downloadBeatFiles({ files, kind, beatName: beat.name, download: (id) => media.downloadFile(id), save,
      mp3Tags: mp3TagsOf(beat, files, media, artist) });
    // Solo un MP3 lleva autor: los demás tipos empiezan sin esperar a nadie.
    const run = kind === "MP3" || kind === "ALL" ? ownerName().catch(() => null).then(start) : start(null);
    void run.then((result) => {
      if (result.status === "done") {
        set({ downloaded: new Set(snap.downloaded).add(kind) });
        setNotice(successNotice(result.saved.length > 1 ? `${result.saved.length} files downloaded.` : `"${result.saved[0]}" downloaded.`));
      } else if (result.status === "empty") setNotice(errorNotice("That file isn't available for this beat."));
      else setNotice(errorNotice(`Couldn't download: ${result.message}`));
    }).finally(() => set({ downloadBusy: null }));
  }

  function closeDownloads() { openToken++; set({ cloudFiles: null, downloadBusy: null }); }

  return {
    openDownloads, downloadKind, closeDownloads,
    getSnapshot: () => snap,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
