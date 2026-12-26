import { crc32OfBlob } from "./crc32";

/** A file this small takes less than opening a Worker. */
const SMALL_BYTES = 1024 * 1024;

/** CRC-32 of a file. The stems of one beat are hundreds of MB: read on the page's thread, they froze the Gallery. */
export function blobCrc32(blob: Blob): Promise<number> {
  if (blob.size <= SMALL_BYTES || typeof Worker === "undefined") return crc32OfBlob(blob);
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./blobCrc32.worker.ts", import.meta.url), { type: "module" });
    const finish = (settle: () => void) => { worker.terminate(); settle(); };
    worker.onmessage = ({ data }: MessageEvent<{ crc: number } | { error: string }>) => finish(() => { if ("crc" in data) resolve(data.crc); else reject(new Error(data.error)); });
    worker.onerror = (event) => finish(() => reject(new Error(event.message || "Could not read the file.")));
    worker.postMessage(blob);
  });
}
