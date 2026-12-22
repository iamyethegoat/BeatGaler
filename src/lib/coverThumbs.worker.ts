// Display-size covers (coverThumbs.ts), made off the page's thread: decode, resize and encode here, where they don't take a scroll's frames.
import { thumbOfBlob } from "./coverThumbMaker";

self.addEventListener("message", (event: MessageEvent<{ id: number; blob: Blob; px: number }>) => {
  const { id, blob, px } = event.data;
  thumbOfBlob(blob, px).then((out) => self.postMessage({ id, blob: out }), (error: unknown) => self.postMessage({ id, error: String(error) }));
});
