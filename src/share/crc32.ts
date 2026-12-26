import { readBlobAsArrayBuffer } from "../lib/readBlob";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (IEEE) de `bytes`, continuando `crc` si se da. */
export function crc32(bytes: Uint8Array, crc = 0): number {
  let c = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

const PIECE_BYTES = 1024 * 1024;

/** CRC-32 of a Blob, read piece by piece: a file of hundreds of MB is never whole in memory. */
export async function crc32OfBlob(blob: Blob): Promise<number> {
  let crc = 0;
  for (let from = 0; from < blob.size; from += PIECE_BYTES) crc = crc32(new Uint8Array(await readBlobAsArrayBuffer(blob.slice(from, from + PIECE_BYTES))), crc);
  return crc;
}
