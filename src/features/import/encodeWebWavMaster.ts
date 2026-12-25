import { messageOf } from "../../lib/errorCode";
import { readBlobAsArrayBuffer } from "../audio/mp3Metadata";
import type { Block } from "./resample";
import { UnconvertibleWavError } from "./unconvertibleWavError";
import type { WavToMp3Message } from "./wavToMp3Worker";

/** Runs the conversion in its Worker. However it ends (made, failed or cancelled), the Worker is closed and its memory with it. */
function convert(source: File | Block, signal?: AbortSignal): Promise<ArrayBuffer> {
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
    worker.postMessage(source);
  });
}

/** What the Worker does not understand and this browser does: a WAV with MP3 inside, a file of another kind named .wav. It needs it whole in memory. */
async function decodeInBrowser(wav: File): Promise<Block> {
  const audio = await new OfflineAudioContext(2, 1, 44_100).decodeAudioData(await readBlobAsArrayBuffer(wav));
  return Array.from({ length: audio.numberOfChannels }, (_, channel) => audio.getChannelData(channel));
}

/** The same file fails again: neither the Worker nor the browser could decode it. An abort or a lack of memory may pass. */
const isFinal = (cause: unknown) => cause instanceof UnconvertibleWavError || (cause instanceof DOMException && cause.name === "EncodingError");

/** Decode/resample locally, then create the playback MASTER without modifying the HQ WAV. */
export async function encodeWebWavMaster(wav: File, signal?: AbortSignal): Promise<File> {
  try {
    const mp3 = await convert(wav, signal).catch(async (cause) => {
      if (!isFinal(cause)) throw cause;
      return convert(await decodeInBrowser(wav), signal);
    });
    return new File([mp3], wav.name.replace(/\.wav$/i, "") + ".mp3", {
      type: "audio/mpeg", lastModified: wav.lastModified,
    });
  } catch (cause) {
    const message = `Could not convert WAV to MASTER MP3 at 320 kbps. ${messageOf(cause)}`;
    throw isFinal(cause) ? new UnconvertibleWavError(message) : new Error(message);
  }
}
