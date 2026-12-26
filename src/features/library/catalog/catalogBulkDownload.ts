// «Download» of several selected beats: the chosen kind of each one, together in a ZIP the browser saves. A download too big for one ZIP is
// saved as several. A beat that fails never stops the others, and closing the window does not stop the download: its notice comes at the end.
import type { Beat } from "../../../types";
import { errorNotice, successNotice } from "../../../lib/notice";
import { beatsOf } from "../../../lib/words";
import type { CatalogBeatFile } from "./catalogCommandsApi";
import { downloadBeatFiles, mp3TagsOf, type DownloadKind, type GalleryDownloadsPorts } from "./catalogDownloads";

interface BulkDownloadSnapshot {
  open: boolean;
  beats: readonly Beat[];
  /** The kind being downloaded and how many of its beats are done. */ busy: { kind: DownloadKind; done: number; total: number } | null;
  downloaded: ReadonlySet<DownloadKind>;
}

/** Whether a beat has a file of that kind. */
export function hasKind({ assets }: Beat, kind: DownloadKind): boolean {
  const has = { MP3: assets?.master, WAV: assets?.wav, STEMS: assets?.stems, PROJECT: assets?.project };
  return kind === "ALL" ? Object.values(has).some(Boolean) : Boolean(has[kind]);
}

export function createBulkDownloadStore(ports: () => GalleryDownloadsPorts) {
  let snap: BulkDownloadSnapshot = { open: false, beats: [], busy: null, downloaded: new Set() };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<BulkDownloadSnapshot>) => { snap = { ...snap, ...patch }; for (const listener of [...listeners]) listener(); };

  /** One download at a time: while one goes on, it is the one the window shows. */
  function open(beats: readonly Beat[]) {
    if (ports().rejectOfflineMutation("Downloading")) return;
    set(snap.busy ? { open: true } : { open: true, beats, downloaded: new Set() });
  }

  async function run(kind: DownloadKind, beats: readonly Beat[]) {
    const { mutations, media, save, ownerName, setNotice } = ports();
    const [{ createZipStore }, { ZIP_LIMIT_BYTES, cleanName, lowMemoryDevice, uniqueName }, artist] = await Promise.all([
      import("../../../share/zipStore"), import("../../../share/downloads"), kind === "MP3" || kind === "ALL" ? ownerName().catch(() => null) : null,
    ]);
    const limit = lowMemoryDevice() ? ZIP_LIMIT_BYTES.phone : ZIP_LIMIT_BYTES.computer;
    const title = `Beat Galer - ${beatsOf(beats.length)}`;
    const used = new Set<string>();
    let zip = createZipStore(), bytes = 0, saved = 0;
    const saveZip = () => {
      if (!bytes) return;
      saved++;
      save(zip.finish(), saved > 1 ? `${title} (${saved}).zip` : `${title}.zip`);
      zip = createZipStore(); bytes = 0;
    };
    const failed: string[] = [];
    for (const [at, beat] of beats.entries()) {
      set({ busy: { kind, done: at, total: beats.length } });
      try {
        const files: CatalogBeatFile[] = await mutations.listBeatFiles(beat.id);
        const got: Array<{ blob: Blob; name: string }> = [];
        const result = await downloadBeatFiles({ files, kind, beatName: beat.name, download: (id) => media.downloadFile(id),
          save: (blob, name) => got.push({ blob, name }), mp3Tags: mp3TagsOf(beat, files, media, artist) });
        if (result.status !== "done") { failed.push(beat.name); continue; }
        // Everything of a beat goes in its own folder; one kind, all together.
        const folder = kind === "ALL" ? `${cleanName(beat.name, "beat").replace(/[. ]+$/, "") || "beat"}/` : "";
        for (const { blob, name } of got) {
          if (blob.size > limit) { save(blob, name); continue; }
          if (bytes + blob.size > limit) saveZip();
          await zip.add(uniqueName(folder + name, used), blob);
          bytes += blob.size;
        }
      } catch { failed.push(beat.name); }
    }
    saveZip();
    const done = beats.length - failed.length;
    if (done) set({ downloaded: new Set(snap.downloaded).add(kind) });
    const missing = failed.slice(0, 3).join(", ") + (failed.length > 3 ? ` and ${failed.length - 3} more` : "");
    setNotice(!failed.length ? successNotice(`${beatsOf(done)} downloaded.`)
      : errorNotice(done ? `${done} of ${beatsOf(beats.length)} downloaded. Missing: ${missing}.` : "Couldn't download the beats. Try again."));
  }
  function download(kind: DownloadKind) {
    const beats = snap.beats.filter((beat) => hasKind(beat, kind));
    if (snap.busy || !beats.length) return;
    set({ busy: { kind, done: 0, total: beats.length } });
    void run(kind, beats).catch(() => ports().setNotice(errorNotice("Couldn't download the beats. Try again."))).finally(() => set({ busy: null }));
  }

  return {
    open, download, close: () => set({ open: false }),
    getSnapshot: () => snap,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
