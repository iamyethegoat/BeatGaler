// @vitest-environment node
// El ZIP sin compresión de «Download all» — CRC-32 estándar, entradas en orden con sus nombres UTF-8, y un archivo que un
// descompresor reconoce (directorio central y fin de directorio coherentes).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { crc32, crc32OfBlob } from "../../src/share/crc32";
import { createZipStore } from "../../src/share/zipStore";
import { cleanName } from "../../src/share/downloads";

const bytes = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());

describe("zipStore", () => {
  it("CRC-32 of the standard check string", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it("the CRC of a large file, read piece by piece, is the one of the whole", async () => {
    const data = new Uint8Array(2 * 1024 * 1024 + 7).map((_, i) => (i * 31) & 0xff);
    expect(await crc32OfBlob(new Blob([data as BlobPart]))).toBe(crc32(data));
    expect(await crc32OfBlob(new Blob([]))).toBe(0);
  });

  it("stores each file as it is, in order, with its UTF-8 name, CRC and sizes in both headers", async () => {
    const files = [["Vanta.mp3", new Uint8Array([0xff, 0xfb, 1, 2, 3])], ["Ñandú (2).mp3", new Uint8Array(70_000).map((_, i) => i & 0xff)]] as const;
    const zip = createZipStore(new Date(2026, 11, 16, 19, 30, 10));
    for (const [name, data] of files) await zip.add(name, new Blob([data as BlobPart]));
    const out = await bytes(zip.finish());
    const view = new DataView(out.buffer);

    const end = out.length - 22;
    expect(view.getUint32(end, true)).toBe(0x06054b50);
    expect(view.getUint16(end + 10, true)).toBe(2);
    let central = view.getUint32(end + 16, true);
    expect(central + view.getUint32(end + 12, true)).toBe(end);
    for (const [name, data] of files) {
      expect(view.getUint32(central, true)).toBe(0x02014b50);
      expect(view.getUint16(central + 8, true) & 0x0800).toBe(0x0800); // UTF-8 names
      expect(view.getUint16(central + 10, true)).toBe(0); // stored
      const nameLength = view.getUint16(central + 28, true);
      expect(new TextDecoder().decode(out.subarray(central + 46, central + 46 + nameLength))).toBe(name);
      const local = view.getUint32(central + 42, true);
      expect(view.getUint32(local, true)).toBe(0x04034b50);
      expect(view.getUint32(local + 14, true)).toBe(crc32(data));
      expect(view.getUint32(central + 16, true)).toBe(crc32(data));
      const start = local + 30 + view.getUint16(local + 26, true);
      const stored = out.subarray(start, start + view.getUint32(local + 18, true));
      expect(createHash("sha256").update(stored).digest("hex")).toBe(createHash("sha256").update(data).digest("hex"));
      central += 46 + nameLength;
    }
  });

  it("file names keep what a file system accepts", () => {
    expect(cleanName('a/b:c*?"<>|', "beat")).toBe("a_b_c_");
    expect(cleanName("  ..hidden  ", "beat")).toBe("hidden");
    expect(cleanName("   ", "beat")).toBe("beat");
  });
});
