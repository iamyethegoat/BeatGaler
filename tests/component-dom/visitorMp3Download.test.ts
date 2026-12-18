// Propietario, 2026-12-18: lo que descarga un visitante (enlace /l, Quick Pack /p, perfil público y carpeta) es el MP3 con sus tags y su
// portada, por el mismo ayudante que la descarga del Inbox (tagVisitorMp3). Nunca pide stems ni proyecto.
import { describe, expect, it, vi } from "vitest";
import { readBlobAsArrayBuffer } from "../../src/features/audio/mp3Metadata";
import { downloadMaster, tagVisitorMp3 } from "../../src/share/downloads";

const AUDIO = [0xff, 0xfb, 0x90, 0x00, 1, 2, 3];
const COVER = [0x89, 0x50, 0x4e, 0x47, 7];
const read = async (blob: Blob) => {
  const bytes = new Uint8Array(await readBlobAsArrayBuffer(blob));
  return { bytes, text: Array.from(bytes).filter((c) => c > 0 && c < 0xfe).map((c) => String.fromCharCode(c)).join("") };
};
const expectTagged = async (blob: Blob, values: string[]) => {
  const { bytes, text } = await read(blob);
  expect(text.startsWith("ID3")).toBe(true);
  for (const frame of ["TIT2", "TPE1", "TBPM", "TKEY", "APIC"]) expect(text).toContain(frame);
  for (const value of values) expect(text).toContain(value);
  expect(text).toContain(String.fromCharCode(...COVER));
  expect(Array.from(bytes.slice(-AUDIO.length))).toEqual(AUDIO);
};

describe("visitor MP3 download", () => {
  it("a shared link, pack or public profile: only the MASTER is read; the MP3 carries name, author, BPM, key and cover", async () => {
    const file = { beatId: "b-1", slot: "MASTER" };
    const media = {
      access: vi.fn(async () => file as never),
      download: vi.fn(async () => new Blob([new Uint8Array(AUDIO)], { type: "audio/mpeg" })),
    };
    const coverUrl = "blob:cover";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      expect(url).toBe(coverUrl);
      return { blob: async () => new Blob([new Uint8Array(COVER)], { type: "image/png" }) } as Response; // jsdom's Blob does not go into Node's Response
    });
    try {
      const got = await downloadMaster({ beatId: "b-1", name: "Haze: night", bpm: 140, key: "Gm" }, { media, ownerName: "mika", artworkUrl: () => coverUrl });
      expect(media.access.mock.calls.map((call) => (call as unknown[]).slice(0, 2))).toEqual([["b-1", "MASTER"]]);
      expect(got.filename).toBe("Haze_ night.mp3");
      await expectTagged(got.blob, ["Haze: night", "mika", "140", "Gm", "image/png"]);
    } finally { fetchSpy.mockRestore(); }
  });

  it("tagVisitorMp3: BPM as text or number; no BPM or key leaves those frames out; a cover that fails still downloads", async () => {
    const audio = new Blob([new Uint8Array(AUDIO)], { type: "audio/mpeg" });
    const cover = async () => ({ mimeType: "image/png", bytes: new Uint8Array(COVER) });
    await expectTagged((await tagVisitorMp3(audio, { name: "A", bpm: "92", key: "C" }, "sol", cover)).blob, ["A", "sol", "92"]);
    const bare = await read((await tagVisitorMp3(audio, { name: "B", bpm: null, key: null }, null, async () => { throw new Error("no cover"); })).blob);
    expect(bare.text).toContain("TIT2");
    for (const frame of ["TBPM", "TKEY", "APIC"]) expect(bare.text).not.toContain(frame);
    expect(Array.from(bare.bytes.slice(-AUDIO.length))).toEqual(AUDIO);
  });
});
