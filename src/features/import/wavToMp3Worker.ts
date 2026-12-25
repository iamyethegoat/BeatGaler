// Converts one WAV off the main thread: the page stays responsive and a hidden tab does not slow it down.
import { UnconvertibleWavError } from "./unconvertibleWavError";
import type { Block } from "./resample";
import { wavToMp3 } from "./wavToMp3";

export type WavToMp3Message =
  | { readonly type: "done"; readonly mp3: ArrayBuffer }
  /** `final`: the same file would fail again (decoding refused it, or its audio cannot be encoded). */
  | { readonly type: "error"; readonly message: string; readonly final: boolean };

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<Blob | Block>) => void) | null;
  postMessage(message: WavToMp3Message, transfer?: Transferable[]): void;
};
const isFinal = (cause: unknown) => cause instanceof UnconvertibleWavError || (cause instanceof DOMException && cause.name === "EncodingError");
scope.onmessage = ({ data }) => {
  wavToMp3(data).then(
    (mp3) => scope.postMessage({ type: "done", mp3 }, [mp3]),
    (cause) => scope.postMessage({ type: "error", message: cause instanceof Error ? cause.message : String(cause), final: isFinal(cause) }),
  );
};
