import { describe, expect, it, vi } from "vitest";
import type { CatalogBeatFile } from "../../src/features/library/catalog/catalogCommandsApi";
import { createGalleryDownloadsStore } from "../../src/features/library/catalog/catalogDownloads";
import { beatFromCatalogDetail } from "../../src/features/library/catalog/catalogMutations";
import type { CatalogBeatDto } from "../../src/features/library/catalog/catalogApi";
import { errorNotice, successNotice, type Notice } from "../../src/lib/notice";
import { readBlobAsArrayBuffer } from "../../src/features/audio/mp3Metadata";

// Caracterizacion del estado de descargas tal como lo ve la UI (cloudFiles, downloadBusy, downloaded, avisos).
const dto = (id: string): CatalogBeatDto => ({
  id, version: "1", name: `Beat ${id}`, state: "ACTIVE", bpm: "120", key: "cm", tags: [], rating: 0, color: null, color2: null,
  artwork: null, playback: null, hasArtwork: false, hasWav: true, hasStems: false, hasProject: true, fileCount: 2,
} as unknown as CatalogBeatDto);
const file = (fileId: string, role: string, filename: string | null = null): CatalogBeatFile => ({
  fileId, role, current: true, revision: "1", filename, mime: null, sizeBytes: "10", status: "AVAILABLE", verified: true, slot: role, partCount: 1,
});
const deferred = <T,>() => { let resolve!: (v: T) => void; let reject!: (e: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

// Adaptador: unico lugar que sabe como se monta el estado de descargas y como se lee lo que ve la UI.
function mount(opts: { offline?: boolean; listBeatFiles?: (id: string) => Promise<CatalogBeatFile[]>; downloadFile?: (id: string) => Promise<{ blob: Blob }>; ownerName?: () => Promise<string | null> } = {}) {
  const notices: Array<Notice | null> = [];
  const save = vi.fn();
  const listBeatFiles = vi.fn(opts.listBeatFiles ?? (async () => []));
  const downloadFile = vi.fn(opts.downloadFile ?? (async (id: string) => ({ blob: new Blob([id]) })));
  const ownerName = vi.fn(opts.ownerName ?? (async () => "purp"));
  const store = createGalleryDownloadsStore(() => ({
    mutations: { listBeatFiles }, media: { downloadFile }, rejectOfflineMutation: () => !!opts.offline, setNotice: (n) => { notices.push(n); }, save, ownerName,
  }));
  const read = () => { const s = store.getSnapshot(); return { cloudFiles: s.cloudFiles, downloadBusy: s.downloadBusy, downloaded: [...s.downloaded] }; };
  return {
    notices, save, listBeatFiles, downloadFile, ownerName, read,
    open: (b: ReturnType<typeof beatFromCatalogDetail>) => store.openDownloads(b),
    download: (k: "MP3" | "WAV" | "PROJECT" | "ALL") => store.downloadKind(k),
    close: () => store.closeDownloads(),
  };
}
const beatA = beatFromCatalogDetail(dto("a")), beatB = beatFromCatalogDetail(dto("b"));

describe("estado de descargas de la Gallery", () => {
  it("offline: no abre ni lista archivos", () => {
    const m = mount({ offline: true });
    m.open(beatA);
    expect(m.listBeatFiles).not.toHaveBeenCalled();
    expect(m.read()).toEqual({ cloudFiles: null, downloadBusy: null, downloaded: [] });
  });

  it("abrir lista los archivos y reinicia downloaded", async () => {
    const files = [file("m", "MASTER")];
    const m = mount({ listBeatFiles: async () => files });
    m.open(beatA);
    await vi.waitFor(() => expect(m.read().cloudFiles).toEqual({ beat: beatA, files }));
    expect(m.listBeatFiles).toHaveBeenCalledExactlyOnceWith("a");
    expect(m.read().downloaded).toEqual([]);
  });

  it("error al abrir: aviso exacto y sin modal", async () => {
    const m = mount({ listBeatFiles: async () => { throw new Error("boom"); } });
    m.open(beatA);
    await vi.waitFor(() => expect(m.notices).toEqual([errorNotice("Couldn't read the beat's files: boom")]));
    expect(m.read().cloudFiles).toBeNull();
  });

  it("descargar: ocupado durante la descarga, luego done y aviso con nombre", async () => {
    const gate = deferred<{ blob: Blob }>();
    const m = mount({ listBeatFiles: async () => [file("w", "WAV", "Mi Beat.wav")], downloadFile: () => gate.promise });
    m.open(beatA); await vi.waitFor(() => expect(m.read().cloudFiles).not.toBeNull());
    m.download("WAV");
    expect(m.read().downloadBusy).toBe("WAV");
    m.download("WAV"); // ignorada mientras hay una en curso
    expect(m.downloadFile).toHaveBeenCalledTimes(1);
    gate.resolve({ blob: new Blob(["x"]) });
    await vi.waitFor(() => expect(m.read().downloadBusy).toBeNull());
    expect(m.read().downloaded).toEqual(["WAV"]);
    expect(m.save).toHaveBeenCalledExactlyOnceWith(expect.any(Blob), "Mi Beat.wav");
    expect(m.notices).toEqual([successNotice("\"Mi Beat.wav\" downloaded.")]);
  });

  it("varias descargas seguidas acumulan downloaded; ALL guarda varios y avisa el total", async () => {
    const m = mount({ listBeatFiles: async () => [file("m", "MASTER", "a.mp3"), file("w", "WAV", "a.wav"), file("p", "PROJECT", "a.zip")] });
    m.open(beatA); await vi.waitFor(() => expect(m.read().cloudFiles).not.toBeNull());
    m.download("WAV"); await vi.waitFor(() => expect(m.read().downloaded).toEqual(["WAV"]));
    await vi.waitFor(() => expect(m.read().downloadBusy).toBeNull());
    m.download("ALL"); await vi.waitFor(() => expect(m.read().downloaded).toEqual(["WAV", "ALL"]));
    await vi.waitFor(() => expect(m.read().downloadBusy).toBeNull());
    expect(m.notices).toEqual([successNotice("\"a.wav\" downloaded."), successNotice("3 files downloaded.")]);
    expect(m.save).toHaveBeenCalledTimes(4);
  });

  it("tipo sin archivo: aviso no disponible y no cuenta como descargado", async () => {
    const m = mount({ listBeatFiles: async () => [file("w", "WAV")] });
    m.open(beatA); await vi.waitFor(() => expect(m.read().cloudFiles).not.toBeNull());
    m.download("PROJECT"); await vi.waitFor(() => expect(m.read().downloadBusy).toBeNull());
    expect(m.notices).toEqual([errorNotice("That file isn't available for this beat.")]);
    expect(m.read().downloaded).toEqual([]);
  });

  it("error al descargar: aviso con el mensaje, libera ocupado, no cuenta", async () => {
    const m = mount({ listBeatFiles: async () => [file("w", "WAV")], downloadFile: async () => { throw new Error("hash"); } });
    m.open(beatA); await vi.waitFor(() => expect(m.read().cloudFiles).not.toBeNull());
    m.download("WAV"); await vi.waitFor(() => expect(m.notices).toEqual([errorNotice("Couldn't download: hash")]));
    await vi.waitFor(() => expect(m.read().downloadBusy).toBeNull());
    expect(m.read().downloaded).toEqual([]);
  });

  it("sin modal abierto descargar no hace nada; cerrar limpia modal y ocupado", async () => {
    const m = mount({ listBeatFiles: async () => [file("w", "WAV")] });
    m.download("WAV");
    expect(m.downloadFile).not.toHaveBeenCalled();
    m.open(beatA); await vi.waitFor(() => expect(m.read().cloudFiles).not.toBeNull());
    m.close();
    expect(m.read()).toEqual({ cloudFiles: null, downloadBusy: null, downloaded: [] });
  });

  it("dos aperturas seguidas: gana la ultima solicitada, aunque la anterior resuelva despues", async () => {
    const ga = deferred<CatalogBeatFile[]>(), gb = deferred<CatalogBeatFile[]>();
    const m = mount({ listBeatFiles: (id) => (id === "a" ? ga.promise : gb.promise) });
    m.open(beatA); m.open(beatB);
    gb.resolve([file("b1", "WAV")]); await vi.waitFor(() => expect(m.read().cloudFiles?.beat.id).toBe("b"));
    ga.resolve([file("a1", "WAV")]); await new Promise((r) => setTimeout(r, 20));
    expect(m.read().cloudFiles?.beat.id).toBe("b");
    expect(m.read().cloudFiles?.files.map((f) => f.fileId)).toEqual(["b1"]);
  });

  it("apertura anterior que falla despues no avisa ni pisa la ultima", async () => {
    const ga = deferred<CatalogBeatFile[]>();
    const m = mount({ listBeatFiles: (id) => (id === "a" ? ga.promise : Promise.resolve([file("b1", "WAV")])) });
    m.open(beatA); m.open(beatB);
    await vi.waitFor(() => expect(m.read().cloudFiles?.beat.id).toBe("b"));
    ga.reject(new Error("tarde")); await new Promise((r) => setTimeout(r, 20));
    expect(m.notices).toEqual([]);
    expect(m.read().cloudFiles?.beat.id).toBe("b");
  });

  it("MP3: el nombre público actual del dueño va como autor (TPE1); sin él, el MP3 se baja igual sin autor; WAV no lo pide", async () => {
    const savedBytes = async (call: number) => new Uint8Array(await readBlobAsArrayBuffer(m.save.mock.calls[call][0] as Blob));
    const has = (hay: Uint8Array, text: string) => { const needle = [...text].flatMap((c) => [c.charCodeAt(0), 0]); return hay.some((_, i) => needle.every((b, j) => hay[i + j] === b)); };
    let fail = false;
    const m = mount({ listBeatFiles: async () => [file("m", "MASTER", "a.mp3"), file("w", "WAV", "a.wav")],
      ownerName: async () => { if (fail) throw new Error("offline"); return "purp"; } });
    m.open(beatA); await vi.waitFor(() => expect(m.read().cloudFiles).not.toBeNull());
    m.download("MP3"); await vi.waitFor(() => expect(m.save).toHaveBeenCalledTimes(1));
    const tagged = await savedBytes(0);
    expect(String.fromCharCode(...tagged.slice(0, 3))).toBe("ID3");
    expect(has(tagged, "purp")).toBe(true);
    await vi.waitFor(() => expect(m.read().downloadBusy).toBeNull());
    fail = true;
    m.download("MP3"); await vi.waitFor(() => expect(m.save).toHaveBeenCalledTimes(2));
    const anonymous = await savedBytes(1);
    expect(String.fromCharCode(...anonymous.slice(0, 3))).toBe("ID3");
    expect(has(anonymous, "purp")).toBe(false);
    await vi.waitFor(() => expect(m.read().downloadBusy).toBeNull());
    expect(m.ownerName).toHaveBeenCalledTimes(2);
    m.download("WAV"); await vi.waitFor(() => expect(m.save).toHaveBeenCalledTimes(3));
    expect(m.ownerName).toHaveBeenCalledTimes(2);
  });

  it("cerrar con una apertura pendiente invalida su respuesta", async () => {
    const ga = deferred<CatalogBeatFile[]>();
    const m = mount({ listBeatFiles: () => ga.promise });
    m.open(beatA); m.close();
    ga.resolve([file("a1", "WAV")]); await new Promise((r) => setTimeout(r, 20));
    expect(m.read().cloudFiles).toBeNull();
  });
});
