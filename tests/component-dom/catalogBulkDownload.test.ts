import { describe, expect, it, vi } from "vitest";
import type { CatalogBeatFile } from "../../src/features/library/catalog/catalogCommandsApi";
import type { CatalogBeatDto } from "../../src/features/library/catalog/catalogApi";
import { createBulkDownloadStore } from "../../src/features/library/catalog/catalogBulkDownload";
import { beatFromCatalogDetail } from "../../src/features/library/catalog/catalogMutations";
import { readBlobAsArrayBuffer } from "../../src/lib/readBlob";
import { errorNotice, successNotice, type Notice } from "../../src/lib/notice";

// A ZIP holds 100 bytes of files here, so a download is split without writing gigabytes.
vi.mock("../../src/share/downloads", async (actual) => ({ ...await actual<object>(), ZIP_LIMIT_BYTES: { phone: 100, computer: 100 } }));

const beat = (id: string, name: string, change: Partial<CatalogBeatDto> = {}) => beatFromCatalogDetail({
  id, version: "1", name, state: "ACTIVE", bpm: "120", key: "cm", tags: [], rating: 0, color: null, color2: null, artwork: null, playback: null,
  hasArtwork: false, hasWav: true, hasStems: false, hasProject: false, fileCount: 1, ...change,
} as unknown as CatalogBeatDto);
const file = (fileId: string, role: string, filename: string): CatalogBeatFile => ({
  fileId, role, current: true, revision: "1", filename, mime: null, sizeBytes: "10", status: "AVAILABLE", verified: true, slot: role, partCount: 1,
});
/** The names inside a ZIP, from its central directory. */
async function namesIn(zip: Blob) {
  const bytes = new Uint8Array(await readBlobAsArrayBuffer(zip)), view = new DataView(bytes.buffer), names: string[] = [];
  for (let at = view.getUint32(bytes.length - 6, true); view.getUint32(at, true) === 0x02014b50;) {
    const size = view.getUint16(at + 28, true);
    names.push(new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + size)));
    at += 46 + size;
  }
  return names;
}
function mount(files: Record<string, CatalogBeatFile[]>, { size = 10, offline = false, fail = [] as string[] } = {}) {
  const notices: Array<Notice | null> = [], saved: Array<{ blob: Blob; name: string }> = [];
  const store = createBulkDownloadStore(() => ({
    mutations: { listBeatFiles: async (id) => files[id] ?? [] }, rejectOfflineMutation: () => offline, setNotice: (n) => { notices.push(n); },
    media: { downloadFile: async (id) => { if (fail.includes(id)) throw new Error("gone"); return { blob: new Blob(["x".repeat(size)]) }; } },
    save: (blob, name) => { saved.push({ blob, name }); }, ownerName: async () => "purp",
  }));
  return { store, notices, saved, done: () => vi.waitFor(() => expect(store.getSnapshot().busy).toBeNull()) };
}

describe("download of several beats", () => {
  it("saves the chosen kind of each beat in one ZIP; the same file name twice does not overwrite", async () => {
    const g = mount({ a: [file("w1", "WAV", "Beat.wav")], b: [file("w2", "WAV", "Beat.wav")] });
    g.store.open([beat("a", "One"), beat("b", "Two"), beat("c", "No wav", { hasWav: false })]);
    g.store.download("WAV");
    expect(g.store.getSnapshot().busy).toEqual({ kind: "WAV", done: 0, total: 2 });
    await g.done();
    expect(g.saved.map((s) => s.name)).toEqual(["Beat Galer - 2 beats.zip"]);
    expect(await namesIn(g.saved[0].blob)).toEqual(["Beat.wav", "Beat (2).wav"]);
    expect(g.notices).toEqual([successNotice("2 beats downloaded.")]);
    expect([...g.store.getSnapshot().downloaded]).toEqual(["WAV"]);
  });

  it("everything goes in a folder for each beat", async () => {
    const g = mount({ a: [file("w1", "WAV", "a.wav"), file("p1", "PROJECT", "a.zip")], b: [file("w2", "WAV", "b.wav")] });
    g.store.open([beat("a", "One/1", { hasProject: true }), beat("b", "Two.")]);
    g.store.download("ALL");
    await g.done();
    expect(await namesIn(g.saved[0].blob)).toEqual(["One_1/a.wav", "One_1/a.zip", "Two/b.wav"]);
  });

  it("a beat that fails does not stop the others, and is named", async () => {
    const g = mount({ a: [file("w1", "WAV", "a.wav")], b: [file("w2", "WAV", "b.wav")] }, { fail: ["w1"] });
    g.store.open([beat("a", "One"), beat("b", "Two")]);
    g.store.download("WAV");
    await g.done();
    expect(await namesIn(g.saved[0].blob)).toEqual(["b.wav"]);
    expect(g.notices).toEqual([errorNotice("1 of 2 beats downloaded. Missing: One.")]);
  });

  it("more than one ZIP can hold is saved as several, and a file too big for a ZIP on its own", async () => {
    const files = Object.fromEntries(["a", "b", "c"].map((id) => [id, [file(`w-${id}`, "WAV", `${id}.wav`)]]));
    const beats = ["a", "b", "c"].map((id) => beat(id, id));
    const split = mount(files, { size: 45 });
    split.store.open(beats); split.store.download("WAV"); await split.done();
    expect(split.saved.map((s) => s.name)).toEqual(["Beat Galer - 3 beats.zip", "Beat Galer - 3 beats (2).zip"]);
    const big = mount(files, { size: 101 });
    big.store.open(beats); big.store.download("WAV"); await big.done();
    expect(big.saved.map((s) => s.name)).toEqual(["a.wav", "b.wav", "c.wav"]);
  });

  it("closing the window does not stop it, and opening again shows it; offline it does not open", async () => {
    const g = mount({ a: [file("w1", "WAV", "a.wav")], b: [file("w2", "WAV", "b.wav")] });
    g.store.open([beat("a", "One"), beat("b", "Two")]);
    g.store.download("WAV");
    g.store.close();
    g.store.open([beat("z", "Other")]);
    expect(g.store.getSnapshot()).toMatchObject({ open: true, beats: [{ id: "a" }, { id: "b" }] });
    await g.done();
    expect(g.saved).toHaveLength(1);
    const off = mount({}, { offline: true });
    off.store.open([beat("a", "One")]);
    expect(off.store.getSnapshot().open).toBe(false);
  });
});
