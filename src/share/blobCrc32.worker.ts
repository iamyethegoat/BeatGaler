// The CRC-32 of a large file, off the page's thread (blobCrc32.ts).
import { crc32OfBlob } from "./crc32";

self.addEventListener("message", ({ data }: MessageEvent<Blob>) => {
  crc32OfBlob(data).then((crc) => self.postMessage({ crc }), (error: unknown) => self.postMessage({ error: String(error) }));
});
