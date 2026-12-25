import { messageOf } from "../../lib/errorCode";
import { UnconvertibleWavError } from "./unconvertibleWavError";
import type { WavToMp3Message } from "./wavToMp3Worker";

/** Runs the conversion in its Worker. However it ends (made, failed or cancelled), the Worker is closed and its memory with it. */
function convert(wav: File, signal?: AbortSignal): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(new URL("./wavToMp3Worker.ts", import.meta.url), { type: "module" });
    const finish = (settle: () => void) => { signal?.removeEventListener("abort", cancel); worker.terminate(); settle(); };
    const cancel = () => finish(() => reject(signal!.reason));
    signal?.addEventListener("abort", cancel, { once: true });
    worker.onmessage = ({ data }: MessageEvent<WavToMp3Message>) => finish(() => {
      if (data.type === "done") resolve(data.mp3);
      else reject(data.final ? new UnconvertibleWavError(data.message) : new Error(data.message));
    });
    worker.onerror = (event) => finish(() => reject(new Error(event.message || "The converter stopped.")));
    worker.postMessage(wav);
  });
}

/** Decode/resample locally, then create the playback MASTER without modifying the HQ WAV. */
export async function encodeWebWavMaster(wav: File, signal?: AbortSignal): Promise<File> {
  try {
    return new File([await convert(wav, signal)], wav.name.replace(/\.wav$/i, "") + ".mp3", {
      type: "audio/mpeg", lastModified: wav.lastModified,
    });
  } catch (cause) {
    const message = `Could not convert WAV to MASTER MP3 at 320 kbps. ${messageOf(cause)}`;
    throw cause instanceof UnconvertibleWavError ? new UnconvertibleWavError(message) : new Error(message);
  }
}
