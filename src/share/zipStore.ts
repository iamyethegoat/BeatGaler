// Ola 3 (W5) — ZIP sin compresión para «Download all» de un pack (§4.2): los MP3 ya están comprimidos, así que basta con guardarlos uno tras
// otro con su CRC-32. Nombres en UTF-8 (bit 11). ZIP32: el tope de la página (2 GB) queda por debajo de sus 4 GiB. Los bytes van en Blobs:
// el navegador decide si los guarda en memoria o en disco; aquí solo se leen una vez, para el CRC.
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

export interface ZipStore {
  /** Añade un archivo; espera a leerlo para su CRC. Llamarlas en orden, sin solaparlas. */
  add(name: string, data: Blob): Promise<void>;
  /** El ZIP entero. */
  finish(): Blob;
}

const UTF8 = 0x0800;
const ZIP32_MAX = 0xffffffff;

function dosDateTime(date: Date): { time: number; day: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    day: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

export function createZipStore(date = new Date()): ZipStore {
  const { time, day } = dosDateTime(date);
  const parts: BlobPart[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  let count = 0;

  return {
    async add(name, data) {
      const nameBytes = new TextEncoder().encode(name);
      const crc = crc32(new Uint8Array(await readBlobAsArrayBuffer(data)));
      if (offset + data.size + 30 + nameBytes.length > ZIP32_MAX || count >= 0xffff) throw new RangeError("ZIP too large");
      const local = new Uint8Array(30 + nameBytes.length);
      const l = new DataView(local.buffer);
      l.setUint32(0, 0x04034b50, true); l.setUint16(4, 20, true); l.setUint16(6, UTF8, true); l.setUint16(8, 0, true);
      l.setUint16(10, time, true); l.setUint16(12, day, true); l.setUint32(14, crc, true);
      l.setUint32(18, data.size, true); l.setUint32(22, data.size, true); l.setUint16(26, nameBytes.length, true); l.setUint16(28, 0, true);
      local.set(nameBytes, 30);
      const entry = new Uint8Array(46 + nameBytes.length);
      const c = new DataView(entry.buffer);
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, UTF8, true); c.setUint16(10, 0, true);
      c.setUint16(12, time, true); c.setUint16(14, day, true); c.setUint32(16, crc, true); c.setUint32(20, data.size, true); c.setUint32(24, data.size, true);
      c.setUint16(28, nameBytes.length, true); c.setUint32(42, offset, true);
      entry.set(nameBytes, 46);
      parts.push(local as BlobPart, data);
      central.push(entry);
      offset += local.length + data.size;
      count += 1;
    },
    finish() {
      const size = central.reduce((n, entry) => n + entry.length, 0);
      const end = new Uint8Array(22);
      const e = new DataView(end.buffer);
      e.setUint32(0, 0x06054b50, true); e.setUint16(8, count, true); e.setUint16(10, count, true);
      e.setUint32(12, size, true); e.setUint32(16, offset, true);
      return new Blob([...parts, ...(central as BlobPart[]), end as BlobPart], { type: "application/zip" });
    },
  };
}
