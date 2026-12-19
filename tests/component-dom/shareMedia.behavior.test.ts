// @vitest-environment jsdom
// Ola 3 (W2): archivos del visitante de un enlace. El transporte es un doble que hace de Worker: devuelve en claro los trozos BGE1 que se le piden.
import { describe, expect, it, vi } from "vitest";
import { cipherSizeOf, fileKeyToText, generateFileKey } from "../../src/features/library/catalog/catalogFileCipher";
import type { WebTransportCatalogReadInput } from "../../src/features/cloud/webTransportWorkerProtocol";
import { createShareMedia, ShareMediaError } from "../../src/share/shareMedia";
import type { ShareAccessItem, ShareMediaAccess, ShareSlot } from "../../src/share/shareApi";
import { readBlobAsArrayBuffer } from "../../src/lib/readBlob";
import { P, plainBytes, sameBytes } from "../helpers/bge1Fixture";

/** Un archivo de varias partes en claro, con su concesión pública (§3.3). */
function file(beatId: string, slot: ShareSlot, partSizes: number[], { ttlMs = 900_000, seed = 3 } = {}) {
  const plain = plainBytes(partSizes.reduce((n, size) => n + size, 0), seed);
  const access: ShareMediaAccess = {
    fileId: `f-${beatId}-${slot}`, beatId, role: slot, slotKey: slot, revision: "1", filename: `${beatId}.mp3`, mime: "audio/mpeg",
    plainSize: plain.byteLength, plainSha256: null, cacheKey: `key-${beatId}-${slot}:1`, ttlMs,
    encryption: {
      scheme: "BGE1", keyId: `kid-${beatId}`, key: fileKeyToText(generateFileKey().raw),
      parts: partSizes.map((plainSize, partIndex) => ({
        partIndex, plainSize, cipherSize: cipherSizeOf(plainSize), cipherSha256: `sha-${partIndex}`, documentId: `${9000 + partIndex}`,
        chatId: "-1001234567890", messageId: 100 + partIndex, bytesVerified: false,
      })),
    },
  };
  return { plain, access, partSizes };
}

/** Doble del transporte: cada lectura es de trozos enteros de una parte y devuelve sus bytes en claro (y el SHA en la llamada final). */
function transportFor(files: Array<ReturnType<typeof file>>, sha = (part: number) => `sha-${part}`) {
  const read = vi.fn(async (input: WebTransportCatalogReadInput) => {
    expect(input.offset % P).toBe(0);
    expect(input.cipher.key).toBeInstanceOf(CryptoKey);
    const owner = files.find(f => f.access.encryption!.parts.some(p => p.messageId === input.messageId && p.chatId === input.chatId))!;
    const part = owner.access.encryption!.parts.find(p => p.messageId === input.messageId)!;
    expect(input).toMatchObject({ documentId: part.documentId, cipherSize: part.cipherSize, cipher: { keyId: owner.access.encryption!.keyId, partIndex: part.partIndex, partPlainSize: part.plainSize } });
    const base = owner.partSizes.slice(0, part.partIndex).reduce((n, size) => n + size, 0);
    const bytes = owner.plain.slice(base + input.offset, base + input.offset + input.length);
    return { buffer: bytes.buffer as ArrayBuffer, totalBytes: part.plainSize, ...(input.hash?.final ? { sha256: sha(part.partIndex) } : {}) };
  });
  return { read };
}

const item = (f: ReturnType<typeof file>): ShareAccessItem => ({ beatId: f.access.beatId, slot: f.access.slotKey as ShareSlot, access: f.access });

describe("share media (Ola 3 W2)", () => {
  it("serves the grants that came with open, batches the rest in one request and says when the link does not give one", async () => {
    const master = file("b1", "MASTER", [3 * P]);
    const cover2 = file("b2", "ARTWORK", [P]);
    const cover3 = file("b3", "ARTWORK", [P]);
    const access = vi.fn(async (items: { beatId: string; slot: ShareSlot }[]) => ({
      items: items.map(({ beatId, slot }) => ({ beatId, slot, access: [cover2, cover3].find(f => f.access.beatId === beatId)?.access ?? null })),
    }));
    const media = createShareMedia({ api: { access }, transport: transportFor([]), prefetch: [item(master)] });

    await expect(media.access("b1", "MASTER")).resolves.toMatchObject({ beatId: "b1", plainSize: 3 * P, key: expect.any(CryptoKey) });
    expect(access).not.toHaveBeenCalled();

    const [two, three, missing] = await Promise.allSettled([media.access("b2", "ARTWORK"), media.access("b3", "ARTWORK"), media.access("b4", "PROJECT" as ShareSlot)]);
    expect(access).toHaveBeenCalledExactlyOnceWith([{ beatId: "b2", slot: "ARTWORK" }, { beatId: "b3", slot: "ARTWORK" }, { beatId: "b4", slot: "PROJECT" }]);
    expect(two).toMatchObject({ status: "fulfilled", value: { beatId: "b2" } });
    expect(three).toMatchObject({ status: "fulfilled", value: { beatId: "b3" } });
    expect(missing).toMatchObject({ status: "rejected", reason: { code: "NOT_AVAILABLE" } });
    // Lo concedido sigue en memoria; lo denegado se vuelve a preguntar.
    await media.access("b2", "ARTWORK");
    await media.access("b4", "PROJECT" as ShareSlot).catch(() => {});
    expect(access).toHaveBeenCalledTimes(2);
  });

  it("asks again for a grant about to expire, and never reads with a key whose parts do not add up", async () => {
    let clock = 0;
    const short = file("b1", "MASTER", [P], { ttlMs: 60_000 });
    const access = vi.fn(async () => ({ items: [item(short)] }));
    const media = createShareMedia({ api: { access }, transport: transportFor([]), now: () => clock });
    await media.access("b1", "MASTER");
    clock = 29_000;
    await media.access("b1", "MASTER");
    expect(access).toHaveBeenCalledTimes(1);
    clock = 31_000; // a menos de 30 s de su TTL
    await media.access("b1", "MASTER");
    expect(access).toHaveBeenCalledTimes(2);

    const broken = file("b9", "MASTER", [P, P]);
    broken.access.plainSize += 1;
    const strict = createShareMedia({ api: { access: async () => ({ items: [item(broken)] }) }, transport: transportFor([]) });
    await expect(strict.access("b9", "MASTER")).rejects.toMatchObject({ code: "FILE_KEY_MISSING" });
  });

  it("reads a plain range across parts as whole chunks and returns exactly the bytes asked for", async () => {
    const song = file("b1", "MASTER", [2 * P + 10, 3 * P]);
    const transport = transportFor([song]);
    const media = createShareMedia({ api: { access: vi.fn() }, transport, prefetch: [item(song)] });
    const handle = await media.access("b1", "MASTER");

    const offset = P + 7;
    const length = 2 * P;
    const bytes = await media.read(handle, offset, length);
    expect(sameBytes(bytes, song.plain.subarray(offset, offset + length))).toBe(true);
    expect(transport.read.mock.calls.map(([input]) => [input.messageId, input.offset, input.length, input.priority])).toEqual([
      [100, P, P + 10, "audio"], // de la parte 0, desde su trozo 1 hasta su final
      [101, 0, P, "audio"],      // de la parte 1, su primer trozo (el rango acaba dentro de él)
    ]);
  });

  it("downloads the whole file and refuses it when the ciphertext hash is not PostgreSQL's", async () => {
    const song = file("b1", "MASTER", [P, P + 5]);
    const media = createShareMedia({ api: { access: vi.fn() }, transport: transportFor([song]), prefetch: [item(song)] });
    const handle = await media.access("b1", "MASTER");
    const blob = await media.download(handle);
    expect(blob.type).toBe("audio/mpeg");
    expect(sameBytes(new Uint8Array(await readBlobAsArrayBuffer(blob)), song.plain)).toBe(true);

    const tampered = createShareMedia({ api: { access: vi.fn() }, transport: transportFor([song], part => (part === 1 ? "other" : `sha-${part}`)), prefetch: [item(song)] });
    await expect(tampered.download(await tampered.access("b1", "MASTER"))).rejects.toBeInstanceOf(ShareMediaError);
    await expect(tampered.download(await tampered.access("b1", "MASTER"))).rejects.toMatchObject({ code: "MEDIA_HASH_MISMATCH" });
  });

  it("decrypts each cover once into an object URL that lives until close", async () => {
    const cover = file("b1", "ARTWORK", [P]);
    const transport = transportFor([cover]);
    const created: Blob[] = [];
    const revokeObjectURL = vi.fn();
    const media = createShareMedia({
      api: { access: async () => ({ items: [{ beatId: "b2", slot: "ARTWORK", access: null }] }) }, transport, prefetch: [item(cover)],
      createObjectURL: blob => { created.push(blob); return `blob:cover-${created.length}`; }, revokeObjectURL,
    });
    const [first, again] = await Promise.all([media.artworkUrl("b1"), media.artworkUrl("b1")]);
    expect(first).toBe("blob:cover-1");
    expect(again).toBe("blob:cover-1");
    expect(transport.read).toHaveBeenCalledTimes(1);
    expect(transport.read.mock.calls[0][0].priority).toBe("background");
    await expect(media.artworkUrl("b2")).resolves.toBeNull();
    media.close();
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:cover-1");
  });

  it("takes a cover this browser already holds (the owner's own) without reading it again, and reads the rest", async () => {
    const own = file("b1", "ARTWORK", [P], { seed: 5 });
    const other = file("b2", "ARTWORK", [P], { seed: 6 });
    other.access.encryption!.parts[0].messageId = 200; // its own message, so the double can tell them apart
    const transport = transportFor([own, other]);
    const created: Blob[] = [];
    const localArtwork = vi.fn(async (wanted: { beatId: string; fileId: string; revision: string; plainSize: number }) =>
      wanted.beatId === "b1" ? new Blob([own.plain as BlobPart]) : null);
    const media = createShareMedia({
      api: { access: async () => ({ items: [] }) }, transport, prefetch: [item(own), item(other)], localArtwork,
      createObjectURL: blob => { created.push(blob); return `blob:cover-${created.length}`; },
    });
    await Promise.all([media.artworkUrl("b1"), media.artworkUrl("b2")]);
    // It is asked by the grant's own file and revision: nothing else picks the copy.
    expect(localArtwork).toHaveBeenCalledWith(expect.objectContaining({ beatId: "b1", fileId: "f-b1-ARTWORK", revision: "1", plainSize: P }));
    expect(transport.read).toHaveBeenCalledTimes(1); // only b2 goes to Telegram
    expect(transport.read.mock.calls[0][0].messageId).toBe(other.access.encryption!.parts[0].messageId);
    const shown = await Promise.all(created.map(async blob => new Uint8Array(await readBlobAsArrayBuffer(blob))));
    expect(shown.some(bytes => sameBytes(bytes, own.plain))).toBe(true); // the cover shown is the local copy's bytes
    // A local copy that fails is the same as none: the cover is read.
    const failing = createShareMedia({ api: { access: async () => ({ items: [] }) }, transport, prefetch: [item(own)],
      localArtwork: async () => { throw new Error("storage gone"); }, createObjectURL: () => "blob:x" });
    await expect(failing.artworkUrl("b1")).resolves.toBe("blob:x");
    expect(transport.read).toHaveBeenCalledTimes(2);
  });

  it("artworkIdle waits for the covers asked for (also those asked later in the same turn) and never longer than its cap", async () => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      const cover = file("b1", "ARTWORK", [P]);
      const slow = { read: vi.fn(() => new Promise<never>((_, reject) => { finish = () => reject(new Error("gone")); })) };
      const media = createShareMedia({ api: { access: async () => ({ items: [] }) }, transport: slow, prefetch: [item(cover)], createObjectURL: () => "blob:x" });
      let idle = false;
      void media.artworkIdle(1_500).then(() => { idle = true; });
      void media.artworkUrl("b1").catch(() => {}); // asked after the wait began, in the same turn
      await vi.advanceTimersByTimeAsync(10);
      expect(idle).toBe(false);
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(idle).toBe(true);

      // Nothing asked: it goes on at once. A cover that never ends: the cap.
      let free = false;
      void media.artworkIdle(1_500).then(() => { free = true; });
      await vi.advanceTimersByTimeAsync(1);
      expect(free).toBe(true);
      const stuck = createShareMedia({ api: { access: () => new Promise(() => {}) }, transport: slow });
      let capped = false;
      void stuck.artworkUrl("b9");
      void stuck.artworkIdle(1_500).then(() => { capped = true; });
      await vi.advanceTimersByTimeAsync(1_499);
      expect(capped).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(capped).toBe(true);
    } finally { vi.useRealTimers(); }
  });
});
